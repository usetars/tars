import * as fs from 'fs';
import * as path from 'path';
import { Worker } from 'worker_threads';
import { LocalTraceDb, type LeftOutKept } from './trace-db-local';
import type { ListRules } from './trace-gate';
import type { UploadPayload } from './trace-upload';

/**
 * The main thread's side of the trace store (P0 of 20/12). 2.1.0 read and wrote it on the main thread, where every
 * click and every key waits: 10 s and more for each request an agent sent, at 2 GB.
 *
 * Why a worker thread that owns the store, and nothing less:
 * - an index or a kept total makes one query short, not the write, the checkpoint or the cold disk under it;
 * - a second connection for the light calls would wait, on the main thread, for the other's whole transaction to write;
 * - better-sqlite3 has no asynchronous call, and a process of its own would copy every body through a pipe;
 * - so one thread has the only connection, the main thread sends it one message per call and never opens the file;
 * - and calls keep the order they were made in, which the sessions' records rely on.
 *
 * Each call of the store answers a promise here. A thread that dies (a native crash aside, which takes Tars with it)
 * fails what it had in hand, and the next call starts another (traces-runtime.ts traceStore).
 */

type Asked<F> = F extends (...args: infer A) => infer R ? (...args: A) => Promise<R> : never;
/** The store's calls that only its own thread may make: pieces, transactions and what it is told at its start. */
type Inside = 'close' | 'inTransaction' | 'setBodiesDropped' | 'waitForLock' | 'scanTotals' | 'sweepStep' | 'sweepOrder' | 'freedBy' | 'foreseeing' | 'counted' | 'counting' | 'sweeping' | 'removing' | 'exporting'
  | 'leftOut' | 'countingLeftOut' | 'findingLeftOut' | 'readingQueued';

export type TraceDb = { [K in Exclude<keyof LocalTraceDb, Inside>]: Asked<LocalTraceDb[K]> } & {
  /** The sessions that may be used to train models, as the private list says now: from the next call on. */
  setTrainable(traceIds: string[]): Promise<void>;
  /** What was asked so far that records something of a session, and is not done yet, never is: recording was turned off. */
  dropWaiting(): void;
  /**
   * Every call made so far answered, and those their answers made: true, or false when `ms` ran out first. A count
   * (COUNTS) is not waited for: it writes nothing, and lets the others by.
   */
  idle(ms: number): Promise<boolean>;
  /** What was asked is done, then the store is closed. */
  close(): Promise<void>;
  /** The thread ended without being asked to. */
  readonly dead: boolean;
};

/** The calls that record something of a session: dropWaiting drops those still waiting. Its end is not one of them. */
const RECORDS: ReadonlySet<string> = new Set<keyof LocalTraceDb>([
  'openTrace', 'openSession', 'setStart', 'setHarnessVersion', 'setEnvironment', 'addEvent', 'addLostDemand', 'linkTask',
  'applyPrStates', 'applyHarnessCompactions', 'noteTypedInput', 'ingest', 'addIntervention', 'reviseUnknownCut', 'noteToolCall',
  'addWorkspacePoint', 'addWorkspaceVersion', 'addWorkspaceRename', 'setTurnWorkspace', 'setSurvival',
  'recordVerdict', 'addVerdictLinks', 'refreshGates',
]);

/** The calls that only count, in pieces: a quit does not wait for them (idle). */
const COUNTS: ReadonlySet<string> = new Set<keyof LocalTraceDb>(['readQueued', 'keptLeftOut', 'leftOutOf']);

/** Beside this file once compiled, inside app.asar too, where Electron's worker threads read. */
const WORKER_FILE = path.join(__dirname, 'trace-db-worker.js');

/** `then` with a call's answer: at once when the store answers in place (a unit test's), else when its thread does. */
export function whenAnswered<T, R>(answer: T | Promise<T>, then: (value: T) => R | Promise<R>): R | Promise<R> {
  return answer instanceof Promise ? answer.then(then) : then(answer);
}

/** What went and what is there afterwards; or how many went before it failed, and whether it had begun to delete. */
export type LeftOutRemoval = { deleted: number; kept: LeftOutKept[] } | { deleted: number; failed: { error: string; nothingDeleted: boolean } };
type LeftOutCalls = { [K in 'leftOutOf' | 'removeOneLeftOut' | 'keptLeftOut']: (...args: Parameters<LocalTraceDb[K]>) => ReturnType<LocalTraceDb[K]> | Promise<ReturnType<LocalTraceDb[K]>> };

/**
 * The sessions one harness and model left out are deleted for, on the owner's word: `shown` is the number the window
 * showed, and nothing goes when there are more by now. They are found first, all of them or none. Then each is one call
 * of its own, with the list as it stands at that moment: the store reads the session again and leaves it when the list
 * no longer leaves it out under that model (trace-store.ts removeOneLeftOut). The first failure ends it.
 */
export async function removeLeftOut(db: LeftOutCalls, rules: () => ListRules, what: { harness: string; model: string }, shown: number): Promise<LeftOutRemoval> {
  let deleted = 0;
  let nothingDeleted = true;
  try {
    const found = await db.leftOutOf(rules(), what);
    if (found.length <= shown) {
      for (const traceId of found) {
        nothingDeleted = false;
        deleted += await db.removeOneLeftOut(rules(), what, traceId);
      }
    }
    return { deleted, kept: await db.keptLeftOut(rules()) };
  } catch (err) {
    return { deleted, failed: { error: (err as Error).message, nothingDeleted } };
  }
}

export function openTraceDb(file: string, trainable: { has(traceId: string): boolean; all(): string[] }): TraceDb {
  // The sources, as the unit tests load them, hold no compiled thread: the store answers in place there. Compiled,
  // the file is always there, and a thread that cannot start is an error, never the store on the main thread.
  if (__filename.endsWith('.ts') && !fs.existsSync(WORKER_FILE)) return inPlace(file, trainable);
  return inThread(file, trainable.all());
}

function inThread(file: string, trainable: string[]): TraceDb {
  // Counts the times recording was turned off, read by the thread before each call that records.
  const drops = new Int32Array(new SharedArrayBuffer(4));
  const worker = new Worker(WORKER_FILE, { name: 'tars-traces', workerData: { file, trainable, drops } });
  // Never what keeps Tars from ending: the quit waits for it on its own (traces-runtime.ts flushTraces).
  worker.unref();
  const pending = new Map<number, { call: string; resolve(v: unknown): void; reject(e: Error): void }>();
  let calls = 0;
  let dead = false;
  let closed: Promise<void> | undefined;
  const end = (why: string) => {
    dead = true;
    for (const p of pending.values()) p.reject(new Error(why));
    pending.clear();
  };
  worker.on('message', (m: { id: number; value?: unknown; error?: { message: string; code?: string } }) => {
    const p = pending.get(m.id);
    if (!p) return;
    pending.delete(m.id);
    if (m.error) p.reject(Object.assign(new Error(m.error.message), m.error.code ? { code: m.error.code } : {}));
    else p.resolve(m.value);
  });
  worker.on('error', (err) => { console.error(`[traces] the store's thread stopped: ${(err as Error)?.stack ?? err}`); end(`the trace store's thread stopped: ${(err as Error)?.message ?? err}`); });
  worker.on('exit', () => end('the trace store is closed'));
  const ask = (call: string, args: unknown[]) => new Promise<unknown>((resolve, reject) => {
    if (dead || (closed && call !== 'close')) { reject(new Error('the trace store is closed')); return; }
    const id = ++calls;
    pending.set(id, { call, resolve, reject });
    try { worker.postMessage({ id, call, args, ...(RECORDS.has(call) ? { drops: Atomics.load(drops, 0) } : {}) }); } catch (err) { pending.delete(id); reject(err as Error); }
  });
  const own: Record<string, unknown> = {
    dropWaiting: () => { Atomics.add(drops, 0, 1); },
    idle: async (ms: number) => {
      const until = Date.now() + ms;
      for (let quiet = 0; quiet < 3;) {
        if (Date.now() > until) return false;
        // A few turns with nothing asked: an answer may ask for more.
        quiet = [...pending.values()].some(p => !COUNTS.has(p.call)) ? 0 : quiet + 1;
        await new Promise(r => setTimeout(r, 5));
      }
      return true;
    },
    // Its bytes come back as plain arrays: Buffers again, over the same memory, as the uploader reads them.
    buildUpload: (...args: unknown[]) => ask('buildUpload', args).then((answer) => {
      const payload = answer as UploadPayload | null;
      const bytes = (b: Uint8Array) => Buffer.from(b.buffer, b.byteOffset, b.byteLength);
      return payload && { ...payload, blobs: new Map([...payload.blobs].map(([h, b]) => [h, bytes(b)])), batches: payload.batches.map(b => ({ ...b, body: bytes(b.body) })) };
    }),
    close: () => (closed ??= ask('close', []).then(() => undefined, () => undefined)),
  };
  return new Proxy({} as TraceDb, {
    get: (_t, name) => {
      if (name === 'dead') return dead;
      // The store itself is no promise: awaiting it must not ask its thread for a `then`.
      if (typeof name !== 'string' || name === 'then') return undefined;
      return own[name] ?? ((...args: unknown[]) => ask(name, args));
    },
  });
}

function inPlace(file: string, trainable: { has(traceId: string): boolean }): TraceDb {
  const db = new LocalTraceDb(file, (traceId) => trainable.has(traceId));
  return Object.assign(db, { setTrainable: () => undefined, dropWaiting: () => undefined, idle: async () => true, dead: false }) as unknown as TraceDb;
}

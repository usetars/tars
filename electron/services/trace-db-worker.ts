import { parentPort, workerData } from 'worker_threads';
import { LOCKED, LONG, LocalTraceDb } from './trace-db-local';
import { isLocked } from './trace-store';
import { LAUNCH_MIN_FREE_BYTES, freeSpace } from '../core/disk-space';

/**
 * The thread that owns the trace store (trace-db.ts): the one connection to `~/.tars/traces/traces.db` in Tars. Its
 * calls come one message each and are done in the order they came; those cut in pieces (trace-db-local.ts LONG) go on
 * between the others. A call that another program's lock refuses is tried again before anything after it, for two
 * minutes: a request recorded is never lost to a lock (2.1.0 lost it).
 */

interface Ask { id: number; call: string; args: unknown[] }

const port = parentPort!;
const { file, trainable: ids } = workerData as { file: string; trainable: string[] };
const LOCK_WAIT_MS = 200;
const LOCK_FOR_MS = 2 * 60_000;
const MIGRATION_RETRY_MS = 30_000;

/** The sessions the main thread's private list names (traces-runtime.ts sessionTrainable), sent here as it changes. */
let trainable = new Set(ids);
let db: LocalTraceDb | null = null;
let closing = false;
let migrating = false;
let migrationRetry: NodeJS.Timeout | null = null;
const waiting: Ask[] = [];
let draining = false;

const wait = (ms: number) => new Promise<void>((r) => { if (ms) setTimeout(r, ms); else setImmediate(r); });

/** Opened by the first call, and again by the next when it could not be: a disk full or a file locked may pass. */
function store(): LocalTraceDb {
  if (!db) {
    db = new LocalTraceDb(file, (traceId) => trainable.has(traceId));
    startMigration();
  }
  return db;
}

/** Whether an older store's links may be converted now: never under the disk floor a launch is refused under. */
function migrationAllowed(): boolean {
  const free = freeSpace();
  return free === null || free >= LAUNCH_MIN_FREE_BYTES;
}

function retryMigration(): void {
  if (closing || migrationRetry) return;
  migrationRetry = setTimeout(() => {
    migrationRetry = null;
    if (!closing) startMigration();
  }, MIGRATION_RETRY_MS);
  migrationRetry.unref?.();
}

/** Converts an older store's links in the background, one transaction at a time, between the calls that come. */
function startMigration(): void {
  if (migrating || closing) return;
  migrating = true;
  setImmediate(() => {
    void (async () => {
      let retry = false;
      try {
        if (closing) return;
        if (!migrationAllowed()) { retry = true; return; }
        const pieces = store().migratingLinks();
        for (;;) {
          if (closing) return;
          if (!migrationAllowed()) { retry = true; return; }
          const r = pieces.next();
          if (r.done) return;
          await wait(r.value === LOCKED ? LOCK_WAIT_MS : 0);
        }
      } catch (err) {
        console.error(`[traces] the links of the store were not converted: ${(err as Error).message}`);
        retry = true;
      } finally {
        migrating = false;
        if (retry) retryMigration();
      }
    })();
  });
}

/** A Buffer arrives as a plain Uint8Array: a Buffer again, over the same bytes, in a call's arguments and one level down. */
const revived = (v: unknown): unknown => {
  const buffer = (x: unknown) => (x instanceof Uint8Array && !Buffer.isBuffer(x) ? Buffer.from(x.buffer, x.byteOffset, x.byteLength) : x);
  if (v && typeof v === 'object' && Object.getPrototypeOf(v) === Object.prototype) return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, buffer(x)]));
  return buffer(v);
};

function done(id: number, value: unknown): void {
  port.postMessage({ id, value });
}
function failed(id: number, err: unknown): void {
  const e = err as { message?: string; code?: unknown };
  port.postMessage({ id, error: { message: String(e?.message ?? err), ...(typeof e?.code === 'string' ? { code: e.code } : {}) } });
}

type Calls = Record<string, (...args: unknown[]) => unknown>;

async function inPieces(m: Ask, args: unknown[], until: number): Promise<void> {
  try {
    store();
  } catch (err) {
    if (!isLocked(err) || Date.now() > until) { failed(m.id, err); return; }
    await wait(LOCK_WAIT_MS);
    return inPieces(m, args, until);
  }
  try {
    const pieces = (store() as unknown as Record<string, (...a: unknown[]) => Generator<unknown, unknown, void>>)[LONG[m.call as keyof typeof LONG]](...args);
    for (;;) {
      if (closing) throw new Error('Tars is quitting.');
      const r = pieces.next();
      if (r.done) { done(m.id, r.value); return; }
      await wait(r.value === LOCKED ? LOCK_WAIT_MS : 0);
    }
  } catch (err) {
    failed(m.id, err);
  }
}

async function drain(): Promise<void> {
  if (draining) return;
  draining = true;
  for (let m = waiting.shift(); m; m = waiting.shift()) {
    const args = m.args.map(revived);
    if (m.call === 'setTrainable') { trainable = new Set(args[0] as string[]); done(m.id, undefined); continue; }
    if (m.call === 'close') { close(m.id); return; }
    const until = Date.now() + LOCK_FOR_MS;
    if (m.call in LONG) { void inPieces(m, args, until); continue; }
    for (;;) {
      try {
        // Told of a lock rather than having the request dropped: it is tried again below.
        if (m.call === 'ingest') args[1] = { locked: 'throw' };
        done(m.id, (store() as unknown as Calls)[m.call](...args));
        break;
      } catch (err) {
        if (!isLocked(err) || Date.now() > until) { failed(m.id, err); break; }
        await wait(LOCK_WAIT_MS);
      }
    }
  }
  draining = false;
}

/** Everything asked before is done by now; what goes on in pieces stops between two of them. */
function close(id: number): void {
  closing = true;
  if (migrationRetry) { clearTimeout(migrationRetry); migrationRetry = null; }
  try { db?.close(); } catch (err) { console.error(`[traces] the store did not close: ${(err as Error).message}`); }
  db = null;
  done(id, undefined);
  port.close();
}

port.on('message', (m: Ask) => { waiting.push(m); void drain(); });

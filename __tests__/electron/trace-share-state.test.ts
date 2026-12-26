// First: the home's guard, before anything loads electron/constants (throwaway-home.ts).
import '../setup/throwaway-home';
import { describe, it, expect, beforeAll, beforeEach, afterAll, afterEach, vi } from 'vitest';
import { execFileSync } from 'node:child_process';
import { createRequire } from 'node:module';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import Database from 'better-sqlite3';
import { TraceStore } from '../../electron/services/trace-store';
import { ShareStateLog, TraceUploader, type UploaderDeps, type UploadStateView } from '../../electron/services/trace-upload';
import { DATA_DIR, PRIVATE_DIR } from '../../electron/constants';
import { sessionRequestsTraced, type TracePair } from '../../electron/services/trace-gate';
import type { TraceDb } from '../../electron/services/trace-db';
import { assertThrowaway } from '../setup/throwaway-dirs';

// The log's own test writes and removes ~/.tars/logs/traces.log: only in a throwaway home.
assertThrowaway({ DATA_DIR, PRIVATE_DIR });

/**
 * The share state Settings shows is read at once whatever the store holds, and holds nothing else back: a session
 * recorded meanwhile is written, and a quit loses nothing.
 *
 *   npx vitest run __tests__/electron/trace-share-state.test.ts
 *   TRACES_SESSIONS=6000 TRACES_REQUESTS=170 npx vitest run __tests__/electron/trace-share-state.test.ts   (the gate's size)
 *
 * How it fails, written before the code:
 *  1. Two asks at once make two readings of the store; or ten leave ten in its queue; or a later ask is answered with
 *     a reading that ended before it.
 *  2. A reading that fails is told to nobody, or to the first asker alone; or no ask after it reads again. The same for
 *     the count of the sessions to send, which goes on after the answer.
 *  3. The state waits for the models of every request to be read; or it gives a number before they are: 0, or a part.
 *  4. The models are read with sharing off, when no number is shown; or twice at once; or again by itself.
 *  5. A session recorded while they are read waits for the end of it, or more than 2 s.
 *  6. A quit while they are read loses what was recorded, or waits for the count; or the store's thread ends on an error
 *     in the log, or never ends.
 *  7. The number is not the one the sending pass's own rule gives: a session sent, sent then grown, refused, refused then
 *     changed, refused by another version, started before the deletion, asking for or served by a closed model, on an
 *     endpoint no longer there, off the owner's list, or deleted.
 *  8. What was read before is kept past a change: a request recorded since is not looked at, or a deleted session stays;
 *     or past its use, once the session is sent or refused; or a session forgotten so is read again in part only.
 *  9. Read in several goes, with sessions changing between two, the number differs from the one read in one go.
 * 10. A deletion made during a reading: the state counts from the moment before it.
 * 11. A reading or a count that fails leaves no line in ~/.tars/logs/traces.log, where an installed Tars keeps it, or a
 *     line without its reason or its time, or one that runs over several lines.
 * 12. A failure that lasts writes a line at each ask, or at each new uploader; its end is not said; or a count that
 *     fails and a state that is read say each other's end in turn.
 * 13. The line holds a path, a quotation, or anything after one; or, as the error's code, anything but a code.
 * 14. A reading cut by a quit is written as a failure.
 * 15. Recording turned off while the state is read (dropWaiting): what waited to be recorded is written all the same, or
 *     the state or the count is dropped with it, and the number never comes.
 */

const VERSION = '2.1.2-test';
const SHARING = '2026-12-25T00:00:00Z';
const ALL = Number.MAX_SAFE_INTEGER;

let settings: { consentAt?: string; since?: number };
let pairs: TracePair[];
let excludeClosedModels: boolean;

const eligible: UploaderDeps['eligible'] = (q) => sessionRequestsTraced({
  provider: q.harness, model: q.model, endpoint: q.endpointId === 'ep-000001' ? { approved: true } : undefined,
  recording: true, excludeClosedModels, pairs,
}, q.requests ?? []);

function uploaderOn(store: unknown, shareLog?: ShareStateLog): TraceUploader {
  return new TraceUploader({
    store: store as TraceDb,
    installFile: path.join(os.tmpdir(), 'trace-share-state-no-install.json'),
    settings: () => ({ url: 'http://127.0.0.1:9', ...settings }),
    setDeletion: () => {},
    eligible,
    scrubContext: () => ({ homeDirs: [], knownSecrets: [], envValues: [] }),
    client: { name: 'tars', version: VERSION, platform: process.platform },
    withdrawConsent: () => {},
    training: () => ({ value: false, owed: false }),
    trainingSent: () => {},
    shareLog,
  });
}

const body = (o: unknown) => Buffer.from(JSON.stringify(o));
const request = (traceId: string, asked: string, served: string, at = 9000) => ({
  traceId, agentId: 'agent-1', surface: 'openai_chat' as const, startedAt: at, endedAt: at + 100, status: 200, contentType: 'application/json',
  requestBody: body({ model: asked, messages: [{ role: 'user', content: 'go on' }] }),
  responseBody: body({ model: served, choices: [{ message: { role: 'assistant', content: 'done' }, finish_reason: 'stop' }], usage: { prompt_tokens: 5, completion_tokens: 1 } }),
  attempts: 1, heldMs: 0,
});
const session = (traceId: string, startedAt = 9000, over: { endpointId?: string; model?: string } = {}) => ({
  traceId, projectPath: '/work/project-a', agentId: 'agent-1', agentName: 'Q', harness: 'qwen-code', endpointId: 'ep-000001', model: 'open-coder-1', startedAt, ...over,
});

beforeEach(() => {
  settings = { consentAt: SHARING };
  pairs = [];
  excludeClosedModels = true;
});
afterEach(() => { vi.restoreAllMocks(); });

describe('one reading at a time', () => {
  const EMPTY = { counts: { sent: 0 }, refused: [], queue: [] };
  /** A store whose readings are answered by hand. */
  const held = () => {
    const asked: Array<{ since: unknown; resolve(v: unknown): void; reject(e: Error): void }> = [];
    return { asked, uploadView: (_version: string, since: unknown) => new Promise((resolve, reject) => { asked.push({ since, resolve, reject }); }) };
  };

  it('1: ten asks at once make one reading, all get its answer, and the next ask reads again', async () => {
    const store = held();
    const u = uploaderOn(store);
    const states = Array.from({ length: 10 }, () => u.state());
    expect(store.asked).toHaveLength(1);
    store.asked[0].resolve(EMPTY);
    expect(new Set(await Promise.all(states)).size).toBe(1);
    void u.state();
    expect(store.asked).toHaveLength(2);
  });

  it('2, 11 and 12: a reading that fails is told to every asker, its log says it once while it lasts, and once when it is over', async () => {
    const lines: string[] = [];
    const log = new ShareStateLog(line => { lines.push(line); });
    const store = held();
    let u = uploaderOn(store, log);
    const fail = async () => {
      const states = [u.state(), u.state()].map(s => Promise.resolve(s).then(() => 'answered', (e: Error) => e.message));
      store.asked.at(-1)!.reject(Object.assign(new Error('disk I/O\n error'), { code: 'SQLITE_IOERR_READ' }));
      expect(await Promise.all(states)).toEqual(['disk I/O\n error', 'disk I/O\n error']);
    };
    await fail();
    await fail();
    // As the runtime makes one on a store opened again.
    u = uploaderOn(store, log);
    await fail();
    expect(store.asked).toHaveLength(3);
    expect(lines).toEqual(['[traces] reading the share state: failed, disk I/O error, SQLITE_IOERR_READ']);
    for (let i = 0; i < 2; i++) {
      const again = u.state();
      store.asked.at(-1)!.resolve(EMPTY);
      expect(await again).toMatchObject({ pendingSessions: 0 });
    }
    expect(lines.slice(1)).toEqual(['[traces] reading the share state: works again']);
    await fail();
    expect(lines).toHaveLength(3);
  });

  it('13: the line has the reason up to a path or a quotation, and nothing after it', () => {
    const said = (e: unknown) => { let line = ''; new ShareStateLog(l => { line = l; }).failed('reading the share state', e); return line.replace('[traces] reading the share state: failed, ', ''); };
    expect(said(Object.assign(new Error("ENOENT: no such file or directory, open '/work/project-a/a title.db'"), { code: 'ENOENT' }))).toBe('ENOENT: no such file or directory, open, ENOENT');
    expect(said(new Error('unable to open C:\\work\\project-a now'))).toBe('unable to open');
    expect(said(new Error('unable to open /work/project-a now'))).toBe('unable to open');
    expect(said(new Error(`Unexpected token 'g', "go on" is not valid JSON`))).toBe('Unexpected token');
    expect(said(new Error("the trace store's thread stopped: out of memory"))).toBe("the trace store's thread stopped: out of memory");
    expect(said(new Error('"go on" is not valid JSON'))).toBe('no reason given');
    expect(said(undefined)).toBe('no reason given');
    expect(said(new Error('x'.repeat(5000))).length).toBe(200);
  });

  it('13: a code is written only in capitals, digits and underscores', () => {
    const said = (code: unknown) => { let line = ''; new ShareStateLog(l => { line = l; }).failed('reading the share state', Object.assign(new Error('disk I/O error'), { code })); return line.replace('[traces] reading the share state: failed, ', ''); };
    expect(said('SQLITE_IOERR_READ')).toBe('disk I/O error, SQLITE_IOERR_READ');
    expect(said('ERR_2')).toBe('disk I/O error, ERR_2');
    for (const code of ['/work/project-a', 'C:\\work', 'a title', 'EIO /work', 'EIO\nEIO', 'eio', '', { path: '/work' }, null, undefined]) {
      expect(said(code), JSON.stringify(code)).toBe('disk I/O error');
    }
  });

  it('10: a deletion made during a reading: the state is read from its moment', async () => {
    const store = held();
    const state = uploaderOn(store).state();
    settings.since = 5000;
    store.asked[0].resolve(EMPTY);
    await vi.waitFor(() => expect(store.asked.map(a => a.since)).toEqual([undefined, 5000]));
    store.asked[1].resolve(EMPTY);
    expect(await state).toMatchObject({ pendingSessions: 0 });
  });

  /** A store that has not read every model yet: no queue in its answer. */
  const unread = () => {
    const counts: Array<{ resolve(): void; reject(e: Error): void }> = [];
    return {
      counts, uploadView: async () => ({ counts: { sent: 3, lastAt: 9 }, refused: [] }),
      readQueued: () => new Promise<void>((resolve, reject) => { counts.push({ resolve, reject }); }),
    };
  };

  it('3 and 4: with models still to read, the state is given without a number, and one count goes on', async () => {
    const store = unread();
    const u = uploaderOn(store);
    const s = await u.state();
    expect(s).toMatchObject({ consentAt: SHARING, sentSessions: 3, lastUploadAt: 9 });
    expect(s.pendingSessions).toBeUndefined();
    await u.state();
    await u.state();
    expect(store.counts).toHaveLength(1);
    store.counts[0].resolve();
    await new Promise(r => setTimeout(r, 20));
    expect(store.counts, 'nothing starts again by itself').toHaveLength(1);
  });

  it('4: with sharing off, no model is read for a number nobody is shown', async () => {
    settings.consentAt = undefined;
    const store = unread();
    expect((await uploaderOn(store).state()).sentSessions).toBe(3);
    expect(store.counts).toHaveLength(0);
  });

  it('2, 11 and 12: a count that fails is said once while it lasts, whatever states are read, and the next ask starts another', async () => {
    const lines: string[] = [];
    const store = unread();
    const u = uploaderOn(store, new ShareStateLog(line => { lines.push(line); }));
    for (let i = 0; i < 3; i++) {
      await u.state();
      expect(store.counts).toHaveLength(i + 1);
      store.counts[i].reject(new Error('disk I/O error'));
      await new Promise(r => setTimeout(r, 5));
    }
    expect(lines).toEqual(['[traces] counting the sessions to send: failed, disk I/O error']);
    await u.state();
    store.counts[3].resolve();
    await vi.waitFor(() => expect(lines.slice(1)).toEqual(['[traces] counting the sessions to send: works again']));
  });
});

describe('the log an installed Tars keeps', () => {
  const LOG = path.join(DATA_DIR, 'logs', 'traces.log');
  afterEach(() => { fs.rmSync(LOG, { force: true }); });

  it('11, 12 and 14: ~/.tars/logs/traces.log has the time and the reason, once, and nothing of a quit', async () => {
    vi.spyOn(console, 'log').mockImplementation(() => {});
    const runtime = await import('../../electron/services/traces-runtime');
    const { beginQuit } = await import('../../electron/core/quit-state');
    const written = () => (fs.existsSync(LOG) ? fs.readFileSync(LOG, 'utf8').split('\n').filter(Boolean) : []);
    try {
      const read = vi.spyOn(runtime.traceStore() as unknown as { uploadView(): Promise<unknown> }, 'uploadView');
      const ask = () => Promise.resolve(runtime.traceUploader().state()).then(() => 'answered', () => 'failed');
      read.mockRejectedValue(new Error('disk I/O error'));
      expect([await ask(), await ask()]).toEqual(['failed', 'failed']);
      expect(written()).toEqual([expect.stringMatching(/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z \[traces\] reading the share state: failed, disk I\/O error$/)]);
      read.mockResolvedValue({ counts: { sent: 0 }, refused: [], queue: [] });
      expect(await ask()).toBe('answered');
      expect(written()).toHaveLength(2);
      beginQuit();
      read.mockRejectedValue(new Error('the trace store is closed'));
      expect(await ask()).toBe('failed');
      expect(written()).toHaveLength(2);
    } finally {
      runtime.stopTracesRuntime();
      fs.rmSync(path.dirname(runtime.TRACES_DB_FILE), { recursive: true, force: true });
    }
  });
});

describe("the number is the sending pass's own", () => {
  let dir: string;
  let store: TraceStore;

  /** What a pass would send, read as it reads it: its queue, then the models of each session. */
  const byThePass = (): number => {
    const refused = new Set(store.refusedSessions(VERSION, ALL).map(r => r.traceId));
    return store.uploadQueue(ALL, { since: settings.since })
      .filter(q => !refused.has(q.traceId) && eligible({ ...q, requests: store.requestModels(q.traceId) })).length;
  };
  /** The sessions sent, as 2.1.1 counted them. */
  const sentIn211 = (): number => {
    const db = new Database(path.join(dir, 'traces.db'), { readonly: true });
    try {
      return (db.prepare('SELECT COUNT(*) AS n FROM uploads u JOIN traces t ON t.trace_id = u.trace_id WHERE t.started_at > ? AND u.uploaded_seq > 0')
        .get(settings.since ?? Number.MIN_SAFE_INTEGER) as { n: number }).n;
    } finally { db.close(); }
  };
  const open = (traceId: string, asked = 'open-coder-1', served = asked, startedAt = 9000, over: Parameters<typeof session>[2] = {}) => {
    store.openTrace(session(traceId, startedAt, over));
    store.ingest(request(traceId, 'open-coder-1', 'open-coder-1'));
    store.ingest(request(traceId, asked, served));
  };
  const sent = (traceId: string) => store.markUploaded(traceId, store.seqOf(traceId)!, 9500);
  const refuse = (traceId: string, clientVersion = VERSION) => store.markRefused({ traceId, seq: store.seqOf(traceId)!, clientVersion, status: 422, code: 'invalid_batch', at: 9600 });

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'trace-share-state-'));
    store = new TraceStore(path.join(dir, 'traces.db'));
    open('new');
    store.openTrace(session('opened-only'));
    open('sent'); sent('sent');
    open('grown'); sent('grown'); store.ingest(request('grown', 'open-coder-1', 'open-coder-1'));
    open('sending'); store.markSending('sending', 9400);
    open('refused'); refuse('refused');
    open('refused-changed'); refuse('refused-changed'); store.ingest(request('refused-changed', 'open-coder-1', 'open-coder-1'));
    open('refused-by-another'); refuse('refused-by-another', '2.1.1');
    open('before', 'open-coder-1', 'open-coder-1', 1000);
    open('before-sent', 'open-coder-1', 'open-coder-1', 1000); sent('before-sent');
    open('asked-closed', 'gpt-5', 'open-coder-1');
    open('served-closed', 'open-coder-1', 'claude-opus-4');
    open('endpoint-gone', 'open-coder-1', 'open-coder-1', 9000, { endpointId: 'ep-000002' });
    open('off-list', 'other-9', 'other-9', 9000, { model: 'other-9' });
    open('deleted'); store.remove({ traceIds: ['deleted'] });
  });
  afterEach(() => {
    store.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it('7: on sessions of every kind, under each setting that changes it', () => {
    const u = uploaderOn(store);
    const state = () => u.state() as UploadStateView;
    settings.since = 5000;
    // new, opened-only, grown, sending, refused-changed, refused-by-another, off-list
    expect(state().pendingSessions).toBe(7);
    expect(state().sentSessions, 'sent, grown').toBe(2);
    expect(state().lastUploadAt).toBe(9500);
    expect(state().refused.map(r => r.sessionId)).toEqual(['refused']);
    for (const since of [undefined, 5000, 9000]) {
      for (const list of [[], [{ harness: 'qwen-code', models: 'open-*' }], [{ harness: 'codex', models: '*' }]]) {
        for (const closed of [true, false]) {
          settings.since = since;
          pairs = list;
          excludeClosedModels = closed;
          const which = JSON.stringify({ since, list, closed });
          expect(state().pendingSessions, which).toBe(byThePass());
          expect(state().sentSessions, which).toBe(sentIn211());
        }
      }
    }
  });

  it('8: what changes after a first count is counted: a closed model since, a sending, a refusal, a deletion', () => {
    settings.since = 5000;
    const u = uploaderOn(store);
    const pending = () => (u.state() as UploadStateView).pendingSessions;
    expect(pending()).toBe(7);
    store.ingest(request('new', 'open-coder-1', 'gpt-5'));
    expect(pending(), 'a request served by a closed model since').toBe(6);
    sent('grown');
    expect(pending(), 'sent since').toBe(5);
    refuse('sending');
    expect(pending(), 'refused since').toBe(4);
    store.remove({ traceIds: ['off-list'] });
    expect(pending(), 'deleted since').toBe(3);
    open('off-list');
    expect(pending(), 'recorded since').toBe(4);
    expect(pending()).toBe(byThePass());
  });

  it('8: what is sent or refused is kept no longer, and is read again whole once it changes', () => {
    settings.since = 5000;
    excludeClosedModels = false;
    open('closed-first', 'gpt-5');
    const u = uploaderOn(store);
    const pending = () => (u.state() as UploadStateView).pendingSessions;
    const kept = () => [...(store as unknown as { sendFacts: Map<string, unknown> }).sendFacts.keys()].sort();
    const queued = ['asked-closed', 'closed-first', 'endpoint-gone', 'grown', 'new', 'off-list', 'opened-only', 'refused-by-another', 'refused-changed', 'sending', 'served-closed'];
    pending();
    expect(kept(), 'what a pass would look at').toEqual(queued);
    sent('closed-first');
    refuse('sending');
    store.remove({ traceIds: ['new'] });
    const left = queued.filter(id => !['closed-first', 'sending', 'new'].includes(id));
    expect(kept(), 'before any other state is read').toEqual(left);
    expect(pending()).toBe(byThePass());
    expect(kept(), 'and after').toEqual(left);
    // Its closed model is in its first requests, read before it was sent.
    excludeClosedModels = true;
    const before = pending();
    store.ingest(request('closed-first', 'open-coder-1', 'open-coder-1'));
    expect(pending(), 'a closed model of before it was sent').toBe(before);
    store.ingest(request('sending', 'open-coder-1', 'open-coder-1'));
    expect(pending(), 'refused, then changed').toBe(before! + 1);
    expect(pending()).toBe(byThePass());
  });

  it('3 and 9: read in several goes with changes between two, no number until the last, and then the same', () => {
    settings.since = 5000;
    // Longer than one go reads, its closed model last.
    store.openTrace(session('long'));
    for (let i = 0; i < 250; i++) store.ingest(request('long', 'open-coder-1', i === 249 ? 'gpt-5' : 'open-coder-1'));
    // One go of the store reads as little as it can.
    const view = () => store.uploadView(VERSION, settings.since, 0);
    let goes = 1;
    let v = view();
    expect(v.queue, 'nothing is said of the sessions to send yet').toBeUndefined();
    expect(v.counts.sent, 'what is known at once is').toBe(2);
    for (; !v.queue && goes < 1000; goes++) {
      if (goes === 3) store.ingest(request('new', 'gpt-5', 'gpt-5'));
      if (goes === 5) open('late');
      v = view();
    }
    expect(goes).toBeGreaterThan(8);
    const counted = v.queue!.filter(g => eligible(g)).reduce((n, g) => n + g.sessions, 0);
    expect(counted).toBe(byThePass());
    expect(counted, 'less new, and late since; long is served by a closed model').toBe(7);
  });
});

/**
 * The store on its own thread, as the application runs it: compiled, with the shape that takes long to read, a session's
 * requests spread over the file between the others'.
 */
describe('on the store\'s own thread', () => {
  const SESSIONS = Number(process.env.TRACES_SESSIONS) || 3000;
  const REQUESTS = Number(process.env.TRACES_REQUESTS) || 200;
  const ROOT = process.cwd();
  const WORK = path.join(ROOT, 'node_modules', '.cache', `trace-share-state-${process.pid}`);
  const DIST = path.join(WORK, 'dist');
  const DB = path.join(WORK, 'traces.db');
  /** One session in ten was served by a closed model, at its last request. */
  const SENDABLE = SESSIONS - Math.ceil(SESSIONS / 10);
  let db: TraceDb | undefined;

  const openDb = async (): Promise<TraceDb> => {
    const { openTraceDb } = createRequire(import.meta.url)(path.join(DIST, 'services', 'trace-db.js')) as typeof import('../../electron/services/trace-db');
    const opened = openTraceDb(DB, { has: () => false, all: () => [] });
    // Its thread started and its file open: neither is what is measured.
    await opened.hasTrace('none');
    return opened;
  };
  const rows = (sql: string): number => {
    const file = new Database(DB, { readonly: true });
    try { return (file.prepare(sql).get() as { n: number }).n; } finally { file.close(); }
  };

  beforeAll(() => {
    fs.mkdirSync(WORK, { recursive: true });
    // Inside node_modules: the compiled files find better-sqlite3 there, and the thread's file is beside trace-db.js.
    execFileSync(process.execPath, [path.join(ROOT, 'node_modules', 'typescript', 'bin', 'tsc'), '-p', path.join(ROOT, 'electron', 'tsconfig.json'), '--outDir', DIST, '--sourceMap', 'false'], { cwd: ROOT, stdio: 'pipe' });
    new TraceStore(DB).close();
    const file = new Database(DB);
    file.pragma('synchronous = OFF');
    file.transaction(() => {
      file.prepare(`WITH RECURSIVE s(n) AS (SELECT 0 UNION ALL SELECT n + 1 FROM s WHERE n + 1 < @sessions)
        INSERT INTO traces (trace_id, project_path, agent_id, harness, endpoint_id, model, started_at, updated_seq)
        SELECT printf('tr_%06d', n), '/seed/project-' || (n % 8), 'seed-' || (n % 40), 'qwen-code', 'ep-000001', 'open-coder-1', 9000, n + 1 FROM s`).run({ sessions: SESSIONS });
      file.prepare(`WITH RECURSIVE s(n) AS (SELECT 0 UNION ALL SELECT n + 1 FROM s WHERE n + 1 < @sessions),
          r(n) AS (SELECT 0 UNION ALL SELECT n + 1 FROM r WHERE n + 1 < @requests)
        INSERT INTO requests (request_id, trace_id, seq, surface, model_requested, model_served, params_json, started_at)
        SELECT printf('treq_%05d_%06d', r.n, s.n), printf('tr_%06d', s.n), r.n, 'openai_chat', 'open-coder-1',
          CASE WHEN r.n = @requests - 1 AND s.n % 10 = 0 THEN 'gpt-5' ELSE 'open-coder-1' END, '{"model":"open-coder-1"}', 9000
        FROM r CROSS JOIN s`).run({ sessions: SESSIONS, requests: REQUESTS });
      file.prepare(`INSERT INTO meta (k, v) VALUES ('seq', ?) ON CONFLICT(k) DO UPDATE SET v = excluded.v`).run(String(SESSIONS + 1));
    })();
    file.close();
  }, 15 * 60_000);

  afterEach(async () => { await db?.close(); db = undefined; });
  afterAll(() => { fs.rmSync(WORK, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 }); });

  it('3 and 5: the state comes within a second, a session recorded meanwhile is written within two, then the number is the right one', async () => {
    db = await openDb();
    const u = uploaderOn(db);
    const began = performance.now();
    const since = () => Math.round(performance.now() - began);
    const states = Array.from({ length: 10 }, () => u.state());
    const answered = Promise.all(states).then(all => ({ ms: since(), all }));
    const written = Promise.all([db.openTrace(session('tr_meanwhile')), db.ingest(request('tr_meanwhile', 'open-coder-1', 'open-coder-1'))]).then(() => since());
    const [first, writtenMs] = await Promise.all([answered, written]);
    expect(first.ms).toBeLessThan(1000);
    expect(writtenMs).toBeLessThan(2000);
    expect(first.all[0].pendingSessions, 'written before the count ended').toBeUndefined();
    let slowest = 0;
    let state = first.all[0];
    while (state.pendingSessions === undefined && since() < 5 * 60_000) {
      await new Promise(r => setTimeout(r, 100));
      const asked = performance.now();
      state = await u.state();
      slowest = Math.max(slowest, performance.now() - asked);
    }
    const numberMs = since();
    console.log(`${SESSIONS} sessions, ${SESSIONS * REQUESTS} requests: the state in ${first.ms} ms, the session written in ${writtenMs} ms, the number in ${numberMs} ms, the slowest state after it ${Math.round(slowest)} ms`);
    expect(state.pendingSessions).toBe(SENDABLE + 1);
    expect(numberMs, 'the number, within two minutes').toBeLessThan(120_000);
    expect(slowest).toBeLessThan(1000);
  }, 15 * 60_000);

  it('15: recording turned off meanwhile, what waited is not written, and the state and its number still come', async () => {
    db = await openDb();
    const right = SENDABLE + rows(`SELECT COUNT(*) AS n FROM traces WHERE trace_id = 'tr_meanwhile'`);
    const u = uploaderOn(db);
    const first = u.state();
    const waited = Promise.all([db.openTrace(session('tr_dropped')), db.ingest(request('tr_dropped', 'open-coder-1', 'open-coder-1'))]);
    db.dropWaiting();
    let state = await first;
    await waited;
    expect(state.pendingSessions, 'dropped before the count ended').toBeUndefined();
    for (const began = Date.now(); state.pendingSessions === undefined && Date.now() - began < 5 * 60_000;) {
      await new Promise(r => setTimeout(r, 100));
      state = await u.state();
    }
    expect(state.pendingSessions).toBe(right);
    expect(rows(`SELECT COUNT(*) AS n FROM traces WHERE trace_id = 'tr_dropped'`)).toBe(0);
  }, 6 * 60_000);

  it('6: a quit while the count goes on writes everything asked before it, within its 3 s', async () => {
    db = await openDb();
    const before = rows('SELECT COUNT(*) AS n FROM requests');
    const u = uploaderOn(db);
    const states = Array.from({ length: 10 }, () => Promise.resolve(u.state()).catch(() => undefined));
    const lost: string[] = [];
    const ask = (p: Promise<unknown>) => { p.catch((e: Error) => lost.push(e.message)); };
    for (let i = 0; i < 20; i++) {
      ask(db.openTrace(session(`tr_quit_${i}`)));
      for (let k = 0; k < 5; k++) ask(db.ingest(request(`tr_quit_${i}`, 'open-coder-1', 'open-coder-1')));
    }
    const errors = vi.spyOn(console, 'error').mockImplementation(() => {});
    const quitting = db;
    const began = performance.now();
    // What a quit does (traces-runtime.ts flushTraces, then stopTracesRuntime).
    const finished = await db.idle(3000);
    const waited = performance.now() - began;
    await db.close();
    const closed = performance.now() - began;
    db = undefined;
    const last = await states[0];
    expect(finished).toBe(true);
    expect(waited).toBeLessThan(3000);
    expect(closed).toBeLessThan(5000);
    expect(lost).toEqual([]);
    expect(last?.pendingSessions, 'the count was still going on').toBeUndefined();
    await vi.waitFor(() => expect(quitting.dead, 'its thread has ended').toBe(true), 10_000);
    expect(errors.mock.calls, 'and on no error').toEqual([]);
    expect(rows(`SELECT COUNT(*) AS n FROM traces WHERE trace_id LIKE 'tr_quit_%'`)).toBe(20);
    expect(rows('SELECT COUNT(*) AS n FROM requests')).toBe(before + 100);
  }, 5 * 60_000);
});

import { describe, it, expect, beforeAll, beforeEach, afterAll, afterEach } from 'vitest';
import { execFileSync } from 'node:child_process';
import { createRequire } from 'node:module';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import Database from 'better-sqlite3';
import { LocalTraceDb } from '../../electron/services/trace-db-local';
import { removeLeftOut, type TraceDb } from '../../electron/services/trace-db';
import { TraceStore } from '../../electron/services/trace-store';
import { modelLeftOut, type ListRules } from '../../electron/services/trace-gate';

/**
 * The sessions of a model the owner's list leaves out are deleted on the owner's word, and never one too many: each is
 * read again in the store, by the list as it stands then, in the transaction that deletes it. The count that finds them
 * is made in pieces, and holds nothing back.
 *
 *   npx vitest run __tests__/electron/trace-left-out-deletion.test.ts
 *   TRACES_SESSIONS=1191 TRACES_REQUESTS=145 TRACES_ROW=50000 npx vitest run __tests__/electron/trace-left-out-deletion.test.ts
 *     (the shape and the size of a long used store: about 9 GB on the disk)
 *
 * How it fails, written before the code:
 * 1. The model is let through again after its sessions were found: they go all the same, or those still to come do.
 * 2. A session that came after they were found goes; or one that by then counts under another model.
 * 3. What was kept in memory of a session decides that it goes, where the store says otherwise.
 * 4. The sessions could not all be read, or Tars quits meanwhile: something goes on a part of the answer, or the call
 *    does not say that it could not be done.
 * 5. A deletion fails in the middle: the next ones go on, or the call says all is done, or that nothing was.
 * 6. Counted in several goes, with sessions recorded, grown and deleted between two, the count is not the one made in one
 *    go; or a part of it is given as the whole.
 * 7. A session recorded during the count, or during the deletion, waits for its end, or more than 2 s.
 * 8. A quit during the count waits for it, or loses what was recorded.
 */

const RULES: ListRules = { excludeClosedModels: true, pairs: [{ harness: 'codex', models: 'model-a' }] };
const EVERY: ListRules = { excludeClosedModels: false, pairs: [] };
const B = { harness: 'codex', model: 'model-b' };

const body = (o: unknown) => Buffer.from(JSON.stringify(o));
const request = (traceId: string, asked: string, served = asked) => ({
  traceId, agentId: 'a1', surface: 'openai_chat' as const, startedAt: 9000, endedAt: 9100, status: 200, contentType: 'application/json',
  requestBody: body({ model: asked, messages: [{ role: 'user', content: `the words of ${traceId}` }] }),
  responseBody: body({ model: served, choices: [{ message: { role: 'assistant', content: 'done' }, finish_reason: 'stop' }], usage: { prompt_tokens: 3, completion_tokens: 1 } }),
  attempts: 1, heldMs: 0,
});
const session = (traceId: string, model: string, startedAt = 9000, harness = 'codex') => ({ traceId, projectPath: '/p/one', agentId: 'a1', harness, endpointId: 'ep-1', model, startedAt });

/** What is left out, by the rule itself on every request read in one go. */
function inOneGo(file: string, rules: ListRules): string[] {
  const db = new Database(file, { readonly: true });
  try {
    return (db.prepare('SELECT trace_id AS id, harness, model FROM traces ORDER BY started_at, trace_id').all() as Array<{ id: string; harness: string; model: string }>).flatMap((t) => {
      const requests = (db.prepare('SELECT model_requested AS asked, model_served AS served FROM requests WHERE trace_id = ?').all(t.id) as Array<{ asked: string | null; served: string | null }>)
        .map(r => ({ asked: r.asked ?? undefined, served: r.served ?? undefined }));
      const model = modelLeftOut(rules, { harness: t.harness, model: t.model, requests });
      return model === undefined ? [] : [`${t.id} ${model}`];
    });
  } finally { db.close(); }
}

describe('never one too many', () => {
  let dir: string;
  let file: string;
  let store: LocalTraceDb;
  const kept = () => store.list({ limit: 200 }).sessions.map(x => x.traceId).sort();
  /** The store, with `then` done once `call` has answered. */
  const after = (call: keyof LocalTraceDb, then: () => void) => new Proxy(store, {
    get: (s, name) => {
      const own = Reflect.get(s, name, s) as unknown;
      if (typeof own !== 'function') return own;
      return (...args: unknown[]) => { const answer = own.apply(s, args) as unknown; if (name === call) then(); return answer; };
    },
  });
  const ALL = ['a-1', 'a-by-b', 'b-1', 'b-2'];

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'trace-left-out-'));
    file = path.join(dir, 'traces.db');
    store = new LocalTraceDb(file, () => false);
    for (const [id, model, served] of [['b-1', 'model-b', 'model-b'], ['b-2', 'model-b', 'model-b'], ['a-by-b', 'model-a', 'model-b'], ['a-1', 'model-a', 'model-a']]) {
      store.openTrace(session(id, model));
      store.ingest(request(id, model, served));
    }
  });
  afterEach(() => { store.close(); fs.rmSync(dir, { recursive: true, force: true }); });

  it('1: let through again once they were found, none goes; let through after the first went, no other does', async () => {
    let rules = RULES;
    expect(await removeLeftOut(after('leftOutOf', () => { rules = EVERY; }), () => rules, B, 3)).toEqual({ deleted: 0, kept: [] });
    expect(kept()).toEqual(ALL);
    rules = RULES;
    expect(await removeLeftOut(after('removeOneLeftOut', () => { rules = EVERY; }), () => rules, B, 3)).toEqual({ deleted: 1, kept: [] });
    expect(kept()).toHaveLength(3);
    expect(kept()).toContain('a-1');
  });

  it('2: a session come since stays, and so does one that counts under another model by then', async () => {
    const answer = await removeLeftOut(after('leftOutOf', () => {
      store.openTrace(session('b-new', 'model-b', 9500));
      store.ingest(request('a-by-b', 'another-model'));
    }), () => RULES, B, 3);
    expect(kept()).toEqual(['a-1', 'a-by-b', 'b-new']);
    expect(answer).toEqual({
      deleted: 2,
      kept: [{ harness: 'codex', model: 'another-model', sessions: 1, from: 9000, to: 9000 }, { harness: 'codex', model: 'model-b', sessions: 1, from: 9500, to: 9500 }],
    });
  });

  it('3: a session goes by what the store says of it, never by what was read of it before', async () => {
    expect(store.keptLeftOut(RULES)).toMatchObject([{ model: 'model-b', sessions: 3 }]);
    const other = new Database(file);
    other.prepare(`UPDATE requests SET model_served = 'model-a' WHERE trace_id = 'a-by-b'`).run();
    other.close();
    expect(await removeLeftOut(store, () => RULES, B, 3)).toMatchObject({ deleted: 2 });
    expect(kept()).toEqual(['a-1', 'a-by-b']);
  });

  it('4: sessions that could not all be read, nothing goes, and the call says so', async () => {
    const answer = await removeLeftOut(after('leftOutOf', () => { throw new Error('disk I/O error'); }), () => RULES, B, 3);
    expect(answer).toEqual({ deleted: 0, failed: { error: 'disk I/O error', nothingDeleted: true } });
    expect(kept()).toEqual(ALL);
  });

  it('5: a deletion that fails ends it there, and the call says how many went before', async () => {
    let calls = 0;
    const answer = await removeLeftOut(after('removeOneLeftOut', () => { if (++calls === 2) throw new Error('database is locked'); }), () => RULES, B, 3);
    expect(answer).toEqual({ deleted: 1, failed: { error: 'database is locked', nothingDeleted: false } });
    expect(calls, 'none asked after it').toBe(2);
  });

  it('6: counted in several goes, with changes between two, the answer is the one of a single go', () => {
    // Longer than one go reads, its left out model last.
    store.openTrace(session('long', 'model-a', 8000));
    for (let i = 0; i < 450; i++) store.ingest(request('long', 'model-a', i === 449 ? 'model-b' : 'model-a'));
    for (let i = 0; i < 12; i++) { store.openTrace(session(`more-${i}`, 'model-a')); store.ingest(request(`more-${i}`, 'model-a', i % 3 ? 'model-a' : 'model-b')); }
    // As little as one go can read.
    let left = store.leftOut(RULES, 0);
    let goes = 1;
    for (; !left && goes < 1000; goes++) {
      if (goes === 4) store.ingest(request('a-1', 'model-a', 'model-b'));
      if (goes === 6) store.remove({ traceIds: ['b-1'] });
      if (goes === 8) store.openTrace(session('late', 'model-b', 7000));
      left = store.leftOut(RULES, 0);
    }
    expect(goes, 'in several goes').toBeGreaterThan(8);
    expect(left!.map(s => `${s.traceId} ${s.model}`)).toEqual(inOneGo(file, RULES));
    expect(left!.map(s => s.traceId)).toEqual(expect.arrayContaining(['late', 'long', 'a-1']));
    expect(left!.map(s => s.traceId)).not.toContain('b-1');
  });
});

/** The store on its own thread, compiled, a session's requests spread over the file between the others'. */
describe('on the store\'s own thread', () => {
  const SESSIONS = Number(process.env.TRACES_SESSIONS) || 3000;
  const REQUESTS = Number(process.env.TRACES_REQUESTS) || 200;
  const ROW = Number(process.env.TRACES_ROW) || 0;
  const ROOT = process.cwd();
  const WORK = path.join(ROOT, 'node_modules', '.cache', `trace-left-out-${process.pid}`);
  const DIST = path.join(WORK, 'dist');
  const DB = path.join(WORK, 'traces.db');
  /**
   * While this file is there, no count comes to its end: each piece reads as it always does, then says there is more to
   * read. How fast a machine counts then decides nothing: a fast one had counted all of it before the quit was asked.
   */
  const HOLD = path.join(WORK, 'hold-the-counts');
  /** One session in ten was served by a closed model, at its last request. */
  const LEFT_OUT = Math.ceil(SESSIONS / 10);
  const LIST: ListRules = { excludeClosedModels: true, pairs: [] };
  const CLOSED = { harness: 'codex', model: 'gpt-5' };
  let compiled: typeof import('../../electron/services/trace-db');
  let db: TraceDb | undefined;

  const openDb = async (): Promise<TraceDb> => {
    const opened = compiled.openTraceDb(DB, { has: () => false, all: () => [] });
    // Its thread started and its file open: neither is what is measured.
    await opened.hasTrace('none');
    return opened;
  };
  const rows = (sql: string): number => {
    const file = new Database(DB, { readonly: true });
    try { return (file.prepare(sql).get() as { n: number }).n; } finally { file.close(); }
  };
  /** New requests recorded one after the other until `done`: the longest one of them took, in ms. */
  const recordUntil = async (store: TraceDb, traceId: string, done: Promise<unknown>): Promise<{ slowest: number; recorded: number }> => {
    let over = false;
    void done.then(() => { over = true; }, () => { over = true; });
    let [slowest, recorded] = [0, 0];
    do {
      const asked = performance.now();
      await store.ingest(request(traceId, 'model-a'));
      slowest = Math.max(slowest, performance.now() - asked);
      recorded++;
      await new Promise(r => setTimeout(r, 20));
    } while (!over);
    return { slowest: Math.round(slowest), recorded };
  };

  beforeAll(() => {
    fs.mkdirSync(WORK, { recursive: true });
    // Inside node_modules: the compiled files find better-sqlite3 there, and the thread's file is beside trace-db.js.
    execFileSync(process.execPath, [path.join(ROOT, 'node_modules', 'typescript', 'bin', 'tsc'), '-p', path.join(ROOT, 'electron', 'tsconfig.json'), '--outDir', DIST, '--sourceMap', 'false'], { cwd: ROOT, stdio: 'pipe' });
    fs.appendFileSync(path.join(DIST, 'services', 'trace-db-local.js'), `
{ const real = LocalTraceDb.prototype.leftOut;
  LocalTraceDb.prototype.leftOut = function (...args) { const left = real.apply(this, args); return require('fs').existsSync(${JSON.stringify(HOLD)}) ? undefined : left; }; }
`);
    compiled = createRequire(import.meta.url)(path.join(DIST, 'services', 'trace-db.js')) as typeof compiled;
    new TraceStore(DB).close();
    const file = new Database(DB);
    file.pragma('synchronous = OFF');
    // Written once, straight to the file: a log as long as the file would double it on the disk.
    file.pragma('journal_mode = MEMORY');
    file.transaction(() => {
      file.prepare(`WITH RECURSIVE s(n) AS (SELECT 0 UNION ALL SELECT n + 1 FROM s WHERE n + 1 < @sessions)
        INSERT INTO traces (trace_id, project_path, agent_id, harness, endpoint_id, model, started_at, updated_seq)
        SELECT printf('tr_%06d', n), '/seed/project-' || (n % 8), 'seed-' || (n % 40), 'codex', 'ep-1', 'model-a', 9000, n + 1 FROM s`).run({ sessions: SESSIONS });
      file.prepare(`WITH RECURSIVE s(n) AS (SELECT 0 UNION ALL SELECT n + 1 FROM s WHERE n + 1 < @sessions),
          r(n) AS (SELECT 0 UNION ALL SELECT n + 1 FROM r WHERE n + 1 < @requests)
        INSERT INTO requests (request_id, trace_id, seq, surface, model_requested, model_served, params_json, started_at)
        SELECT printf('treq_%05d_%06d', r.n, s.n), printf('tr_%06d', s.n), r.n, 'openai_chat', 'model-a',
          CASE WHEN r.n = @requests - 1 AND s.n % 10 = 0 THEN 'gpt-5' ELSE 'model-a' END, @params, 9000
        FROM r CROSS JOIN s`).run({ sessions: SESSIONS, requests: REQUESTS, params: JSON.stringify({ pad: 'x'.repeat(ROW) }) });
      file.prepare(`INSERT INTO meta (k, v) VALUES ('seq', ?) ON CONFLICT(k) DO UPDATE SET v = excluded.v`).run(String(SESSIONS + 1));
    })();
    file.close();
  }, 30 * 60_000);

  afterEach(async () => { await db?.close(); db = undefined; fs.rmSync(HOLD, { force: true }); });
  afterAll(() => { fs.rmSync(WORK, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 }); });

  it('4 and 8: a quit while the sessions are found waits for neither, deletes none, and writes what was recorded', async () => {
    db = await openDb();
    const before = rows('SELECT COUNT(*) AS n FROM traces');
    // Held until the store is closed: the quit comes while both are under way, whatever the machine.
    fs.writeFileSync(HOLD, '');
    const removal = compiled.removeLeftOut(db, () => LIST, CLOSED, LEFT_OUT);
    const count = Promise.resolve(db.keptLeftOut(LIST)).then(() => 'counted', () => 'cut');
    const written = db.openTrace(session('tr_quit', 'model-a'));
    const began = performance.now();
    // What a quit does (traces-runtime.ts flushTraces, then stopTracesRuntime).
    const finished = await db.idle(3000);
    await db.close();
    const ms = Math.round(performance.now() - began);
    await written;
    console.log(`the quit in ${ms} ms`);
    expect(finished, 'neither is waited for').toBe(true);
    expect(ms).toBeLessThan(3000);
    expect(await count, 'still counting then').toBe('cut');
    expect(await removal).toMatchObject({ deleted: 0, failed: { nothingDeleted: true } });
    expect(rows('SELECT COUNT(*) AS n FROM traces')).toBe(before + 1);
  }, 5 * 60_000);

  it('7: a request recorded meanwhile is written within two seconds, before the count ends, and the count is right', async () => {
    db = await openDb();
    await db.openTrace(session('tr_live', 'model-a'));
    const order: string[] = [];
    const began = performance.now();
    const count = Promise.resolve(db.keptLeftOut(LIST)).then((k) => { order.push('counted'); return k; });
    const first = db.ingest(request('tr_live', 'model-a')).then(() => { order.push('written'); });
    const recording = recordUntil(db, 'tr_live', count);
    const kept = await count;
    const ms = Math.round(performance.now() - began);
    await first;
    const { slowest, recorded } = await recording;
    console.log(`${SESSIONS} sessions, ${SESSIONS * REQUESTS} requests: counted in ${ms} ms, ${recorded} requests recorded meanwhile, the slowest in ${slowest} ms`);
    expect(order).toEqual(['written', 'counted']);
    expect(slowest).toBeLessThan(2000);
    expect(ms, 'the count, within two minutes').toBeLessThan(120_000);
    expect(kept).toEqual([{ ...CLOSED, sessions: LEFT_OUT, from: 9000, to: 9000 }]);
  }, 15 * 60_000);

  it('7: nor does it wait for the deletion, which takes those found and no other', async () => {
    db = await openDb();
    await db.openTrace(session('tr_live', 'model-a'));
    const others = rows('SELECT COUNT(*) AS n FROM traces') - LEFT_OUT;
    const began = performance.now();
    const removal = compiled.removeLeftOut(db, () => LIST, CLOSED, LEFT_OUT);
    const { slowest, recorded } = await recordUntil(db, 'tr_live', removal);
    const answer = await removal;
    console.log(`${LEFT_OUT} sessions deleted in ${Math.round(performance.now() - began)} ms, ${recorded} requests recorded meanwhile, the slowest in ${slowest} ms`);
    expect(answer).toEqual({ deleted: LEFT_OUT, kept: [] });
    expect(slowest).toBeLessThan(2000);
    expect(rows('SELECT COUNT(*) AS n FROM traces')).toBe(others);
    expect(rows(`SELECT COUNT(*) AS n FROM requests WHERE model_served = 'gpt-5'`)).toBe(0);
  }, 30 * 60_000);
});

import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { execFileSync, spawnSync } from 'child_process';
import * as fs from 'fs';
import * as path from 'path';
import Database from 'better-sqlite3';

/**
 * The trace store never holds Tars's main thread (P0 of 20/12). The main thread draws nothing itself, but every click,
 * every key and every agent's output goes through it: in 2.1.0 each request an agent sent through the endpoint proxy
 * summed the whole `blobs` table there, 10 s and more at 2 GB, so the window froze for as long as agents worked.
 *
 * The compiled runtime runs in a process of its own on a store seeded as 2.1.0 leaves one
 * (__tests__/fixtures/traces-main-thread): agents' requests through the real proxy, the window's handlers, the reader's
 * routes, an export, a share pass, a deletion, requests in a store past the number of the settings, the session's end and the quit.
 *
 *   npx vitest run __tests__/electron/traces-main-thread.test.ts                     64 MiB, in every `npm test`
 *   TRACES_STORE_GIB=5 npx vitest run __tests__/electron/traces-main-thread.test.ts   5 GiB: played at the gate
 *
 * How it fails, written before the code:
 *  1. Any step holds the main thread more than 100 ms: a request recorded, the size, the list, a search, a session or a
 *     request read, the reader's routes, an export, the share state, a share pass, a deletion, a store past the number of the settings.
 *  2. The start does: a 2.1.0 store with no total counted at once, its new indexes made, its first sweep.
 *  3. The main thread runs any statement of its own on the store, however fast on a small one: at 5 GB on a busy disk
 *     each can wait, and a second connection that writes waits for the first one's whole transaction.
 *  4. The thread is free because the work is not done: requests lost, the size wrong, a session gone for the size, the session not
 *     ended, nothing shared, an export empty, an upload's preview unreadable (its bytes changed type between threads). A request recorded while another program holds the store is lost: 2.1.0
 *     read before it wrote, was refused at once, and never tried again.
 *  5. The quit loses what was still on its way to the store.
 *  6. The bench measures nothing: its steps did not run, or the store is not the size said.
 */

const LIMIT_MS = 100;
const GIB = Number(process.env.TRACES_STORE_GIB) || 0.0625;
const ROOT = process.cwd();
const FIXTURES = path.join(ROOT, '__tests__', 'fixtures', 'traces-main-thread');
// Inside the repository: the compiled files find better-sqlite3 in its node_modules.
const WORK = path.join(ROOT, 'node_modules', '.cache', `traces-main-thread-${process.pid}`);
const DIST = path.join(WORK, 'dist');
const HOME = path.join(WORK, 'home');
const DB = path.join(HOME, '.tars', 'traces', 'traces.db');

interface Step { worstMs: number; over100: number; over50: number; tookMs?: number }
interface Result {
  error?: string; worstMs: number; steps: Record<string, Step>; ownSql: Record<string, number>;
  facts: {
    sent: number; requestsInSession: number; messagesShown: number; readerStatus: number; capSet: number; storeSize: number;
    first: { bytes: number; sessions: number }; last: { bytes: number }; exported: { ok: boolean; sessions: number }; previewed: { requests: number; blobs: number }; consent: { ok: boolean };
    pass: { sent: number; failed: number }; shareAfter: { lastError?: string }; peer: { batches: number }; removed: { deleted: number; bytesFreed: number }; ended: { requests: number; endedAt?: number };
  };
}
let seeded: { shareSince: number; bytes: number; fileBytes: number; sessions: number; blobs: number; requests: number };
let result: Result;

const kept = (name: string) => (process.env.TRACES_BENCH_OUT ? path.join(process.env.TRACES_BENCH_OUT, name) : path.join(WORK, name));

beforeAll(() => {
  fs.mkdirSync(path.dirname(DB), { recursive: true });
  if (process.env.TRACES_BENCH_OUT) fs.mkdirSync(process.env.TRACES_BENCH_OUT, { recursive: true });
  execFileSync(process.execPath, [path.join(ROOT, 'node_modules', 'typescript', 'bin', 'tsc'), '-p', path.join(ROOT, 'electron', 'tsconfig.json'), '--outDir', DIST, '--sourceMap', 'false'], { cwd: ROOT, stdio: 'pipe' });
  seeded = JSON.parse(execFileSync(process.execPath, [path.join(FIXTURES, 'seed.cjs'), DIST, DB, String(GIB)], { cwd: ROOT, encoding: 'utf8', maxBuffer: 1 << 20 }));
  const out = kept('traces-main-thread.json');
  // The HOME the runtime takes, on each system, and a port of its own, the proxy's and the bridge's beside it.
  const env = {
    ...process.env, HOME, USERPROFILE: HOME, APPDATA: path.join(HOME, 'AppData', 'Roaming'), LOCALAPPDATA: path.join(HOME, 'AppData', 'Local'), XDG_CONFIG_HOME: path.join(HOME, '.config'),
    DOROTHY_API_PORT: String(33000 + (process.pid % 9000) * 3), BENCH_STORE_BYTES: String(seeded.bytes), BENCH_SHARE_SINCE: String(seeded.shareSince), NODE_OPTIONS: '',
  };
  const ran = spawnSync(process.execPath, [path.join(FIXTURES, 'main.cjs'), DIST, out], { cwd: ROOT, env, encoding: 'utf8', timeout: 45 * 60_000, maxBuffer: 1 << 26 });
  if (!fs.existsSync(out)) throw new Error(`the bench wrote no result (exit ${ran.status}, ${ran.signal}): ${ran.stderr?.slice(-2000)}`);
  result = JSON.parse(fs.readFileSync(out, 'utf8'));
  if (result.error) throw new Error(`the bench stopped: ${result.error}\n${ran.stderr?.slice(-2000)}`);
  const lines = Object.entries(result.steps).map(([name, s]) => `  ${String(s.worstMs).padStart(9)} ms  ${name}${s.tookMs !== undefined ? ` (done in ${s.tookMs} ms)` : ''}`);
  console.log(`the main thread's longest hold, per step, on a store of ${(seeded.bytes / 1024 ** 3).toFixed(2)} GiB (${seeded.blobs} blobs, ${(seeded.fileBytes / 1024 ** 3).toFixed(2)} GiB on disk):\n${lines.join('\n')}`);
}, 60 * 60_000);

afterAll(() => { fs.rmSync(WORK, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 }); });

describe(`the main thread, on a trace store of ${GIB} GiB`, () => {
  it('1 and 2: no step holds it more than 100 ms', () => {
    const held = Object.entries(result.steps).filter(([name, s]) => name !== 'loading' && s.worstMs > LIMIT_MS).map(([name, s]) => `${name}: ${s.worstMs} ms`);
    expect(held).toEqual([]);
  });

  it('3: it runs no statement of its own on the store', () => {
    expect(result.ownSql).toEqual({});
  });

  it('4: the work is done all the same: recorded, counted, read, shared, deleted, and nothing gone for the size', () => {
    const f = result.facts;
    expect(f.requestsInSession, 'the requests sent before the read').toBe(16);
    expect(f.messagesShown).toBeGreaterThan(200);
    expect(f.readerStatus).toBe(200);
    expect(f.first.sessions).toBe(seeded.sessions + 1);
    expect(f.first.bytes).toBeGreaterThan(seeded.bytes);
    expect(f.previewed, 'the preview of what an upload sends').toMatchObject({ requests: 16 });
    expect(f.previewed.blobs).toBeGreaterThan(200);
    expect(f.exported).toMatchObject({ ok: true });
    expect(f.exported.sessions).toBeGreaterThan(0);
    expect(f.consent.ok).toBe(true);
    expect(f.pass.failed, JSON.stringify(f.shareAfter)).toBe(0);
    expect(f.pass.sent).toBeGreaterThan(0);
    expect(f.peer.batches, "the bench's own back-office got them").toBeGreaterThanOrEqual(f.pass.sent);
    expect(f.removed.deleted).toBe(1);
    expect(f.removed.bytesFreed).toBeGreaterThan(0);
    expect(f.set, 'the number lowered').toMatchObject({ ok: true });
    expect(f.pastCap.sessions, 'a session gone past the number of the settings').toBe(f.first.sessions - 1);
    expect(f.last, 'a session gone once it is lowered').toMatchObject({ sessions: f.first.sessions - 1 });
    expect(f.last.bytes).toBeGreaterThan(f.last.capBytes);
    expect(f.ended.requests, 'a request lost').toBe(f.sent);
    expect(f.ended.endedAt).toBeTypeOf('number');
  });

  it('4 and 5: after the quit, the file holds every request, and its size said is the sum of its rows', () => {
    const db = new Database(DB, { readonly: true });
    try {
      const one = (sql: string) => (db.prepare(sql).get() as { n: number }).n;
      expect(one(`SELECT COUNT(*) AS n FROM requests WHERE request_id NOT LIKE 'treq_seed%'`)).toBe(result.facts.sent);
      expect(one('SELECT COALESCE(SUM(stored), 0) AS n FROM blobs') + 512 * one('SELECT COUNT(*) AS n FROM requests')
        + one('SELECT COALESCE(SUM(length(CAST(tool_call_id AS BLOB)) + length(CAST(part_json AS BLOB))), 0) AS n FROM tool_calls')
        + one('SELECT COALESCE(SUM(length(data)), 0) AS n FROM workspace_versions')).toBe(result.facts.storeSize);
    } finally { db.close(); }
  }, 10 * 60_000);

  it('6: the bench ran every step, on a store of the size said', () => {
    expect(Object.keys(result.steps).length).toBeGreaterThan(18);
    expect(seeded.bytes).toBeGreaterThanOrEqual(GIB * 1024 ** 3);
  });
});

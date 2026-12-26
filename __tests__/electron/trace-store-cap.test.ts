import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { randomBytes } from 'crypto';
import Database from 'better-sqlite3';
import { TraceStore, type TraceMeta, type WireRecord } from '../../electron/services/trace-store';

/**
 * What the size of the recorded sessions counts, and that it deletes nothing: past the number of bytes in the settings,
 * every session stays, sent or not, and the next ones are recorded whole. Only the days take one.
 *
 * How it fails, written before the code:
 *  1. The same work counts for more than it did in 2.1.1: the links from each request to its messages, resent whole on
 *     every request, come into the size an earlier Tars, opened later, deletes by. Or their weight is no longer written,
 *     and nobody can say what the file really holds.
 *  2. A store past that number loses a session, never sent or held by the back-office, in one sweep or in the days after.
 *  3. Past it, the requests of the next sessions lose their messages.
 *  5. The days' rule changes: one past its days stays, or it takes account of what was sent.
 *  6. A store a trial build of 2.1.2 opened keeps that build's totals or its triggers: the links stay in the size, or
 *     come back with the next request. The same with a count of older rows that build had not finished.
 */

// Each write reaches the disk, on a machine shared with other runs.
vi.setConfig({ testTimeout: 120_000, hookTimeout: 60_000 });

const DAY = 86_400_000;
let dir: string;
let file: string;
let store: TraceStore;
let clock: number;

const meta = (traceId: string): TraceMeta => ({
  traceId, projectPath: '/p/one', agentId: 'a1', harness: 'codex', endpointId: 'ep-1', model: 'm', startedAt: clock,
});
function rec(traceId: string, messages: unknown[]): WireRecord {
  return {
    traceId, agentId: 'a1', surface: 'openai_chat', startedAt: clock, firstByteAt: clock + 5, endedAt: clock + 10, status: 200, contentType: 'application/json',
    requestBody: Buffer.from(JSON.stringify({ model: 'm', messages: [{ role: 'system', content: 'You are an agent.' }, ...messages], tools: [{ type: 'function', function: { name: 'sh', parameters: {} } }] })),
    responseBody: Buffer.from(JSON.stringify({ choices: [{ message: { role: 'assistant', content: `done ${clock}` }, finish_reason: 'stop' }], usage: { prompt_tokens: 3, completion_tokens: 1 } })),
    attempts: 1, heldMs: 0,
  };
}
const said = (n: number) => ({ role: 'user', content: randomBytes(n).toString('hex') });

/** A session of `requests` requests, each resending `history` and adding one message of `bytes` random bytes. */
function session(traceId: string, o: { history?: unknown[]; requests?: number; bytes?: number; open?: boolean } = {}): void {
  store.openTrace(meta(traceId));
  const history = [...(o.history ?? [])];
  for (let i = 0; i < (o.requests ?? 3); i++) {
    history.push(said(o.bytes ?? 400));
    store.ingest(rec(traceId, history));
    clock += 20;
  }
  store.addToolCall(traceId, { callId: `${traceId}-c1`, itemStartedAt: clock });
  store.addToolCall(traceId, { callId: `${traceId}-c1`, itemEndedAt: clock + 5, exit: 0, wallMs: 5 });
  store.addWorkspaceVersion(traceId, 0, 'a.txt', { id: 'x1', text: randomBytes(200).toString('hex') });
  if (!o.open) store.endTrace(traceId, clock);
  clock += 1000;
}

function one(sql: string): number {
  const db = new Database(file, { readonly: true });
  try { return (db.prepare(sql).get() as { n: number }).n; } finally { db.close(); }
}
/** The size as 2.1.1's stats() summed it. */
const as211 = () => one('SELECT COALESCE(SUM(stored), 0) AS n FROM blobs') + 512 * one('SELECT COUNT(*) AS n FROM requests')
  + one('SELECT COALESCE(SUM(length(CAST(tool_call_id AS BLOB)) + length(CAST(part_json AS BLOB))), 0) AS n FROM tool_calls')
  + one('SELECT COALESCE(SUM(length(data)), 0) AS n FROM workspace_versions');
const links = () => one('SELECT COALESCE(SUM(link_bytes), 0) AS n FROM requests');

/** The file as 2.1.1 leaves it: no total, none of what keeps it, no weight of the links. */
function leftBy211(): void {
  store.close();
  const db = new Database(file);
  for (const t of db.prepare(`SELECT name FROM sqlite_master WHERE type = 'trigger'`).all() as Array<{ name: string }>) db.exec(`DROP TRIGGER "${t.name}"`);
  db.exec('DROP TABLE store_totals');
  db.exec('ALTER TABLE requests DROP COLUMN link_bytes');
  db.close();
}

/** The file as a trial build of 2.1.2 leaves it: that build's own triggers on the requests, and the links in the total. */
function leftByTrial(): void {
  store.close();
  const db = new Database(file);
  for (const [name, event, row, sign] of [['after_new', 'INSERT', 'NEW', '+'], ['after_old', 'DELETE', 'OLD', '-']]) {
    db.exec(`DROP TRIGGER IF EXISTS requests_total_${name}`);
    db.exec(`CREATE TRIGGER requests_total_${name} AFTER ${event} ON requests BEGIN
  UPDATE store_totals SET bytes = bytes ${sign} (512 + COALESCE(${row}.link_bytes, 0)), n = n ${sign} 1 WHERE src = 'requests' AND (${row}.rowid <= scanned OR ${row}.rowid > upto);
END;`);
  }
  db.exec(`UPDATE store_totals SET bytes = 512 * n + (SELECT COALESCE(SUM(r.link_bytes), 0) FROM requests r WHERE r.rowid <= scanned OR r.rowid > upto) WHERE src = 'requests'`);
  db.close();
}

const CAP = 1024 * 1024;
/** What every session of an agent starts from: a long history, stored once and linked again by each request. */
let past: unknown[];
let day: number;
/** A day of work, and the sweep at its end: a session whose ten requests each resend more than 170 messages. */
function passDay(): { deleted: number; over: boolean } {
  day++;
  session(`day-${day}`, { history: past, requests: 10, bytes: 7000 });
  clock += DAY;
  const over = as211() > CAP;
  return { over, deleted: store.sweep({ capBytes: CAP, retentionDays: 30, now: clock }).deleted };
}
const kept = () => store.list({ limit: 200 }).sessions.map(s => s.traceId);

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'trace-cap-'));
  file = path.join(dir, 'traces.db');
  clock = Date.UTC(2026, 0, 1);
  day = 0;
  past = Array.from({ length: 170 }, () => said(20));
  store = new TraceStore(file);
});
afterEach(() => {
  try { store.close(); } catch { /* closed by the test */ }
  fs.rmSync(dir, { recursive: true, force: true });
});

describe('the size of the recorded sessions', () => {
  it('1: the same work counts for what it did in 2.1.1, and the weight of its links is still written', () => {
    session('t1', { history: past });
    session('t2', { history: past });
    expect(store.bytes()).toBe(as211());
    expect(store.stats().bytes).toBe(as211());
    expect(links(), 'the weight of the links, written with each request').toBeGreaterThan(6 * 170 * 200);
    store.remove({ traceIds: ['t1'] });
    expect(store.bytes()).toBe(as211());
    // Written by 2.1.1, then by this one.
    leftBy211();
    store = new TraceStore(file);
    session('t3', { history: past });
    expect(store.stats().bytes).toBe(as211());
  });

  it('2, 3: past the number of the settings, no session goes for days, and the new ones keep their messages', () => {
    let past211 = 0;
    // Five days past it, and never a session's thirtieth.
    while (past211 < 5) {
      const r = passDay();
      expect(day, 'the store never passes the number').toBeLessThan(29);
      if (r.over) past211++;
      if (day === 1) store.markUploaded('day-1', store.seqOf('day-1')!, clock);
      expect(r.deleted, `day ${day}`).toBe(0);
    }
    expect(as211()).toBeGreaterThan(CAP);
    expect(kept().sort()).toEqual(Array.from({ length: day }, (_, i) => `day-${i + 1}`).sort());
    const last = store.session(`day-${day}`)!.turns.flatMap(t => t.requests);
    expect(last).toHaveLength(10);
    for (const r of last) {
      expect(r.bodiesDropped).toBe(false);
      expect(store.requestMessages(r.requestId)!.raw.input.length, 'its whole history').toBeGreaterThan(170);
    }
  });

  it.each([['whole', false], ['cut by a quit', true]])('6: a store a trial build of 2.1.2 opened, its count %s, comes back to the count of 2.1.1', (_name, cut) => {
    session('t1', { history: past });
    session('t2', { history: past });
    leftBy211();
    store = new TraceStore(file);
    for (let i = 0; cut && i < 4; i++) expect(store.scanTotals(2)).toBe(false);
    while (!cut && !store.scanTotals(100)) { /* to its end */ }
    session('t3', { history: past });
    leftByTrial();
    store = new TraceStore(file);
    if (cut) expect(store.bytes(), 'a part read as the size').toBeUndefined();
    else expect(store.bytes()).toBe(as211());
    // Written and deleted after it, and the count taken to its end.
    session('t4', { history: past });
    expect(store.stats().bytes).toBe(as211());
    expect(store.remove({ traceIds: ['t3'] }).deleted).toBe(1);
    expect(store.bytes()).toBe(as211());
    store.close();
    store = new TraceStore(file);
    expect(store.bytes()).toBe(as211());
  });
});

describe('the days', () => {
  it('5: past its days a session goes, sent or not, whatever the size', () => {
    session('never-old');
    clock += 31 * DAY;
    session('sent-new');
    store.markUploaded('sent-new', store.seqOf('sent-new')!, clock);
    expect(store.sweep({ capBytes: 1, retentionDays: 30, now: clock }).deleted).toBe(1);
    expect(kept()).toEqual(['sent-new']);
  });
});

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { randomBytes } from 'crypto';
import Database from 'better-sqlite3';
import { TraceStore, type TraceMeta, type WireRecord } from '../../electron/services/trace-store';

/**
 * What the cap of the recorded sessions counts, and which session it takes first (BAC-1113): an update never makes a
 * session go sooner than it went before it, and what was never sent goes last.
 *
 * How it fails, written before the code:
 *  1. The same work counts for more than it did in 2.1.1: the links from each request to its messages, resent whole on
 *     every request, reach the cap in days instead of weeks. Or their weight is no longer written, and nobody can say
 *     what the file really holds.
 *  2. A store over the cap by the count with the links, and under it by 2.1.1's, loses a session in the days after.
 *  3. A store none of which was ever sent loses one while 2.1.1's count is under the cap; or, once it is over, loses
 *     another than the oldest.
 *  4. At the cap, an older session never sent goes before one the back-office holds. One whose sending was only begun
 *     passes for sent; one sent, then grown, goes before one sent whole.
 *  5. The order puts an open session in it, because it was sent; or changes the days' rule, which takes no account of it.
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
  linksToOld(db);
  for (const t of db.prepare(`SELECT name FROM sqlite_master WHERE type = 'trigger'`).all() as Array<{ name: string }>) db.exec(`DROP TRIGGER "${t.name}"`);
  db.exec('DROP TABLE store_totals');
  db.exec('ALTER TABLE requests DROP COLUMN link_bytes');
  db.close();
}

/** A new-format store put back in the 2.1.1 shape: its links as request_messages rows, no message_links or new columns. */
function linksToOld(db: Database.Database): void {
  const requests = db.prepare('SELECT request_id, links_version, link_head, input_links FROM requests').all() as Array<{
    request_id: string; links_version: number | null; link_head: number | null; input_links: number | null;
  }>;
  const chain = db.prepare(`WITH RECURSIVE c(id, parent_id, message_hash, depth) AS (
      SELECT id, parent_id, message_hash, depth FROM message_links WHERE id = ?
      UNION ALL SELECT m.id, m.parent_id, m.message_hash, m.depth FROM message_links m JOIN c ON m.id = c.parent_id
    ) SELECT message_hash FROM c ORDER BY depth`);
  const insert = db.prepare('INSERT OR REPLACE INTO request_messages (request_id, position, message_hash, direction) VALUES (?, ?, ?, ?)');
  db.transaction(() => {
    for (const r of requests) {
      if (r.links_version !== 1) continue;
      db.prepare('DELETE FROM request_messages WHERE request_id = ?').run(r.request_id);
      if (r.link_head === null) continue;
      const hashes = (chain.all(r.link_head) as Array<{ message_hash: string }>).map(x => x.message_hash);
      hashes.forEach((h, i) => insert.run(r.request_id, i, h, i < (r.input_links ?? 0) ? 'input' : 'output'));
    }
    db.prepare('UPDATE requests SET links_version = 0, link_head = NULL, input_links = NULL, link_count = NULL').run();
    db.prepare(`DELETE FROM meta WHERE k LIKE 'links_mig_%'`).run();
  }).immediate();
  db.exec('DROP TABLE IF EXISTS message_links');
  for (const c of ['links_version', 'link_head', 'input_links', 'link_count']) db.exec(`ALTER TABLE requests DROP COLUMN ${c}`);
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
function passDay(): { deleted: number; over211: boolean; overWithLinks: boolean } {
  day++;
  session(`day-${day}`, { history: past, requests: 10, bytes: 7000 });
  clock += DAY;
  const size = as211();
  const over = { over211: size > CAP, overWithLinks: size + links() > CAP };
  return { ...over, deleted: store.sweep({ capBytes: CAP, retentionDays: 30, now: clock }).deleted };
}
const kept = () => store.list({ limit: 200 }).sessions.map(s => s.traceId);
/** One session taken by the cap: the size one byte over it. */
function capTakes(): string[] {
  const before = kept();
  store.sweep({ capBytes: store.bytes()! - 1, retentionDays: 30, now: clock });
  const after = new Set(kept());
  return before.filter(t => !after.has(t));
}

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

describe('what the cap of the recorded sessions counts', () => {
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

  it('2: a store over the cap by the count with the links, and under it by the one of 2.1.1, loses nothing for days', () => {
    for (let i = 0; i < 4; i++) passDay();
    leftByTrial();
    expect(one('SELECT SUM(bytes) AS n FROM store_totals'), 'the store is not over the cap with its links').toBeGreaterThan(CAP);
    expect(as211()).toBeLessThan(CAP);
    store = new TraceStore(file);
    expect(store.sweep({ capBytes: CAP, retentionDays: 30, now: clock })).toEqual({ deleted: 0, bodiesDropped: false });
    let held = 0;
    for (;;) {
      const r = passDay();
      expect(r.deleted > 0, `day ${day}: a session deleted, or none, against the count of 2.1.1`).toBe(r.over211);
      if (r.over211) break;
      held++;
      expect(kept(), `day ${day}`).toHaveLength(day);
    }
    console.log(`a store already over the cap with its links: ${held} more days of work, no session deleted`);
    expect(held, 'days of work with no session deleted').toBeGreaterThanOrEqual(5);
  });

  it('3: a store never sent loses nothing while the count of 2.1.1 is under the cap, then its oldest session first', () => {
    let overWithLinks = 0;
    let r: ReturnType<typeof passDay>;
    do {
      r = passDay();
      if (!overWithLinks && r.overWithLinks) overWithLinks = day;
      if (!r.over211) expect(r.deleted, `day ${day}: a session deleted under the cap`).toBe(0);
    } while (!r.over211);
    console.log(`the cap is reached on day ${day}; with the links counted it was on day ${overWithLinks}`);
    expect(overWithLinks).toBeGreaterThan(0);
    expect(day - overWithLinks, 'days the links would have taken away').toBeGreaterThanOrEqual(7);
    expect(r.deleted).toBeGreaterThan(0);
    expect(kept().sort()).toEqual(Array.from({ length: day - r.deleted }, (_, i) => `day-${i + 1 + r.deleted}`).sort());
    expect(store.bytes()).toBeLessThanOrEqual(CAP);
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

describe('which session the cap takes first', () => {
  const sent = (traceId: string, behind = 0) => store.markUploaded(traceId, store.seqOf(traceId)! - behind, clock);

  it('4 and 5: the ones sent, the oldest first, then the ones never sent, the oldest first, and never an open one', () => {
    session('open', { open: true });
    for (const t of ['never-1', 'sent-2', 'never-3', 'sent-4']) session(t);
    for (const t of ['open', 'sent-4', 'sent-2']) sent(t);
    expect([capTakes(), capTakes(), capTakes(), capTakes()]).toEqual([['sent-2'], ['sent-4'], ['never-1'], ['never-3']]);
    expect(capTakes()).toEqual([]);
    expect(kept()).toEqual(['open']);
  });

  it('4: one whose sending was only begun was never sent, and one sent in part goes after those sent whole', () => {
    for (const t of ['begun-1', 'part-2', 'never-3', 'whole-4']) session(t);
    store.markSending('begun-1', clock);
    sent('part-2', 1);
    sent('whole-4');
    expect([capTakes(), capTakes(), capTakes(), capTakes()]).toEqual([['whole-4'], ['part-2'], ['begun-1'], ['never-3']]);
  });

  it('5: past its days a session goes, sent or not, whatever the cap', () => {
    session('never-old');
    clock += 31 * DAY;
    session('sent-new');
    sent('sent-new');
    expect(store.sweep({ capBytes: 1024 ** 3, retentionDays: 30, now: clock })).toEqual({ deleted: 1, bodiesDropped: false });
    expect(kept()).toEqual(['sent-new']);
  });
});

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { randomBytes } from 'crypto';
import Database from 'better-sqlite3';
import { TraceStore, type TraceMeta, type WireRecord } from '../../electron/services/trace-store';

/**
 * The trace store's size, kept as it is written instead of summed (P0 of 20/12: in 2.1.0, every request recorded ran
 * `SELECT SUM(stored) FROM blobs` over the whole table, 10 s and more at 2 GB).
 *
 * How it fails, written before the code:
 *  1. The total drifts from the sum of the rows: a message already stored is counted twice; a tool call's row that
 *     grows, or a file version written again at the same place (INSERT OR REPLACE), is counted twice or not at all; a
 *     deletion takes away more or less than it counted.
 *  2. A transaction that does not finish (a crash, an error in the middle) leaves the total changed and the rows not,
 *     or the other way round.
 *  3. A store 2.1.0 wrote, which has no total, reads 0 or a part as its size, and the cap is then not held, or sessions
 *     are deleted on a wrong size.
 *  4. The first count of such a store is one long piece: nothing else is answered meanwhile. Cut in pieces, a row
 *     written or deleted between two of them is counted twice, or missed, on either side of where the count has got.
 *  5. The count cut by a quit starts again from a total already half filled.
 *  6. An older Tars writes the store after this one (a downgrade): its rows are missing from the total.
 *  7. A blob two sessions share goes with the first one deleted; or one only a deleted session used stays for ever.
 *  8. The size of a request recorded is still read by going over a table: the plan of any query of that path scans one
 *     (2.1.0 had two: the SUM, and the count of a turn's requests, with no index on the turn).
 *  9. What the size leaves out of the file is written nowhere: 2.1.0 counted neither the links from each request to its
 *     messages nor their two indexes (423 MB counted for a file of 2,008 MB). This case first asked for them in the
 *     size; since BAC-1113 it asks for the opposite, because counted they bring the cap several times sooner and delete
 *     sessions 2.1.1 kept (trace-store-cap.test.ts). Their weight is still written, and is what the file is short of.
 * 10. The size put right makes a store of 2.1.0 pass its cap at the update, and its sessions are deleted.
 * 11. A store that has the indexes put on by hand on 20/12 (two, then five) does not open, loses one of them (a 2.1.0 put
 *     back would freeze again), or counts otherwise than a store that has none.
 * 12. Another program holds the store for a moment: the request being recorded reads, then finds the store locked, is
 *     refused at once whatever the wait allowed, and is lost with a line in the log.
 */

// Each write reaches the disk: a busy one made the suite's 5 s too short (a machine shared with other runs).
vi.setConfig({ testTimeout: 60_000, hookTimeout: 60_000 });

let dir: string;
let file: string;
let store: TraceStore;
let clock: number;

const meta = (traceId: string): TraceMeta => ({
  traceId, projectPath: '/p/one', agentId: 'a1', harness: 'codex', endpointId: 'ep-1', model: 'm', startedAt: clock,
});
function rec(traceId: string, messages: unknown[], at: number): WireRecord {
  return {
    traceId, agentId: 'a1', surface: 'openai_chat', startedAt: at, firstByteAt: at + 5, endedAt: at + 10, status: 200, contentType: 'application/json',
    requestBody: Buffer.from(JSON.stringify({ model: 'm', messages: [{ role: 'system', content: 'You are an agent.' }, ...messages], tools: [{ type: 'function', function: { name: 'sh', parameters: {} } }] })),
    responseBody: Buffer.from(JSON.stringify({ choices: [{ message: { role: 'assistant', content: `done ${at}` }, finish_reason: 'stop' }], usage: { prompt_tokens: 3, completion_tokens: 1 } })),
    attempts: 1, heldMs: 0,
  };
}
const said = (n: number) => ({ role: 'user', content: randomBytes(n).toString('hex') });

/** A session with its requests, a tool call that grows and file versions, one of them written again. */
function session(traceId: string, shared: unknown[] = []): void {
  store.openTrace(meta(traceId));
  const history: unknown[] = [...shared];
  for (let i = 0; i < 4; i++) {
    history.push(said(300 + i * 400));
    store.ingest(rec(traceId, history, clock));
    clock += 20;
  }
  store.addToolCall(traceId, { callId: `${traceId}-c1`, itemStartedAt: clock });
  store.addToolCall(traceId, { callId: `${traceId}-c1`, itemEndedAt: clock + 5, exit: 0, wallMs: 5 });
  store.addWorkspaceVersion(traceId, 0, 'a.txt', { id: 'x1', text: randomBytes(500).toString('hex') });
  store.addWorkspaceVersion(traceId, 0, 'a.txt', { id: 'x2', text: randomBytes(90).toString('hex') });
  store.addWorkspaceVersion(traceId, 1, 'a.txt', null);
  store.endTrace(traceId, clock);
}

/** The size by going over every row, as 2.1.0 and 2.1.1 read it. */
function summed(at = file): number {
  const db = new Database(at, { readonly: true });
  try {
    const one = (sql: string) => (db.prepare(sql).get() as { n: number }).n;
    return one('SELECT COALESCE(SUM(stored), 0) AS n FROM blobs') + 512 * one('SELECT COUNT(*) AS n FROM requests')
      + one('SELECT COALESCE(SUM(length(CAST(tool_call_id AS BLOB)) + length(CAST(part_json AS BLOB))), 0) AS n FROM tool_calls')
      + one('SELECT COALESCE(SUM(length(data)), 0) AS n FROM workspace_versions');
  } finally { db.close(); }
}

/** The file as 2.1.0 leaves it: no total, none of what keeps it. */
function as210(): void {
  store.close();
  const db = new Database(file);
  linksToOld(db);
  for (const t of db.prepare(`SELECT name FROM sqlite_master WHERE type = 'trigger'`).all() as Array<{ name: string }>) db.exec(`DROP TRIGGER "${t.name}"`);
  db.exec('DROP TABLE IF EXISTS store_totals');
  for (const i of ['requests_turn', 'requests_system', 'requests_tools']) db.exec(`DROP INDEX IF EXISTS ${i}`);
  if ((db.prepare('PRAGMA table_info(requests)').all() as Array<{ name: string }>).some(c => c.name === 'link_bytes')) db.exec('ALTER TABLE requests DROP COLUMN link_bytes');
  db.close();
}

/** A new-format store put back in the 2.1.0 shape: its links as request_messages rows, no message_links or new columns. */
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
/** The bytes the file holds: its pages in use. */
function inFile(): number {
  const db = new Database(file, { readonly: true });
  try { return (Number(db.pragma('page_count', { simple: true })) - Number(db.pragma('freelist_count', { simple: true }))) * Number(db.pragma('page_size', { simple: true })); } finally { db.close(); }
}

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'trace-totals-'));
  file = path.join(dir, 'traces.db');
  clock = 1_000_000;
  store = new TraceStore(file);
});
afterEach(() => {
  try { store.close(); } catch { /* closed by the test */ }
  fs.rmSync(dir, { recursive: true, force: true });
});

describe("the trace store's size, kept as it is written", () => {
  it('1: is the sum of the rows after every kind of write and after a deletion', () => {
    expect(store.bytes()).toBe(0);
    const shared = [said(2000)];
    session('t1', shared);
    expect(store.bytes()).toBe(summed());
    session('t2', shared);
    expect(store.bytes()).toBe(summed());
    expect(store.stats().bytes).toBe(summed());
    const before = store.bytes()!;
    const r = store.remove({ traceIds: ['t1'] });
    expect(store.bytes()).toBe(summed());
    expect(r.bytesFreed).toBe(before - summed());
    store.remove({ filter: {} });
    expect(store.bytes()).toBe(0);
  });

  it('2: a transaction that does not finish changes neither the rows nor the total', () => {
    session('t1');
    const before = store.bytes();
    expect(() => store.inTransaction(() => {
      store.openTrace(meta('t2'));
      store.ingest(rec('t2', [said(5000)], clock));
      expect(store.bytes()).toBeGreaterThan(before!);
      throw new Error('cut in the middle');
    })).toThrow('cut in the middle');
    expect(store.bytes()).toBe(before);
    expect(store.bytes()).toBe(summed());
  });

  it('2: a process killed in the middle of a write leaves the total equal to the rows', () => {
    session('t1');
    // What a kill leaves: the database and its log as they are on disk, a write begun and not committed.
    const db = new Database(file);
    db.exec('BEGIN IMMEDIATE');
    db.prepare(`INSERT INTO blobs (hash, size, stored, codec, data) VALUES ('cut', 10, 10, 'br', x'00')`).run();
    const copy = path.join(dir, 'killed');
    fs.mkdirSync(copy);
    for (const f of ['traces.db', 'traces.db-wal']) if (fs.existsSync(path.join(dir, f))) fs.copyFileSync(path.join(dir, f), path.join(copy, f));
    db.exec('ROLLBACK');
    db.close();
    const again = new TraceStore(path.join(copy, 'traces.db'));
    const size = again.bytes();
    again.close();
    expect(size).toBe(summed(path.join(copy, 'traces.db')));
  });

  it('3: a store of 2.1.0 says no size until it is counted, and deletes no session for its cap before that', () => {
    session('t1');
    session('t2');
    as210();
    store = new TraceStore(file);
    expect(store.bytes(), 'a part, or 0, read as the size').toBeUndefined();
    expect(store.sweepStep({ capBytes: 1, retentionDays: 30, now: clock })).toMatchObject({ deleted: 0, more: false });
    while (!store.scanTotals(3)) { /* a piece at a time */ }
    expect(store.bytes()).toBe(summed());
    expect(store.bytes()).toBeGreaterThan(0);
  });

  it('3: its size asked for at once is the whole size, never a part', () => {
    session('t1');
    as210();
    store = new TraceStore(file);
    expect(store.stats().bytes).toBe(summed());
  });

  it('4: rows written and deleted between two pieces of the count are counted once', () => {
    for (const t of ['t1', 't2', 't3', 't4']) session(t);
    as210();
    store = new TraceStore(file);
    let pieces = 0;
    while (!store.scanTotals(2)) {
      pieces++;
      // On both sides of where the count has got: the oldest rows go, the newest go (their places taken again), others come.
      // As a sweep deletes them: the window's own deletion finishes the count first.
      const gone = (id: string) => (store as unknown as { deleteTraces(ids: string[], reason: string, at: number): number }).deleteTraces([id], 'retention', clock);
      if (pieces === 2) expect(gone('t1')).toBe(1);
      if (pieces === 4) expect(gone('t4')).toBe(1);
      if (pieces === 5 || pieces === 8) session(`n${pieces}`);
      expect(pieces, 'the count never ends').toBeLessThan(5000);
    }
    expect(pieces).toBeGreaterThan(8);
    expect(store.bytes()).toBe(summed());
  });

  it('5: a count cut by a quit goes on from where it was', () => {
    session('t1');
    session('t2');
    as210();
    store = new TraceStore(file);
    for (let i = 0; i < 5; i++) expect(store.scanTotals(2)).toBe(false);
    store.close();
    store = new TraceStore(file);
    expect(store.bytes()).toBeUndefined();
    while (!store.scanTotals(2)) { /* to its end */ }
    expect(store.bytes()).toBe(summed());
  });

  it('6: what an older Tars writes afterwards is in the total', () => {
    session('t1');
    store.close();
    // 2.1.0's own statements, on a connection that knows nothing of the total.
    const old = new Database(file);
    old.prepare('INSERT INTO blobs (hash, size, stored, codec, data) VALUES (?, ?, ?, ?, ?)').run('old', 9, 7, 'br', Buffer.alloc(7));
    old.prepare('INSERT OR REPLACE INTO workspace_versions (trace_id, idx, path, id, binary, codec, data) VALUES (?, ?, ?, ?, ?, ?, ?)').run('t1', 0, 'a.txt', 'x3', 0, 'br', Buffer.alloc(33));
    old.prepare(`DELETE FROM requests WHERE request_id = (SELECT request_id FROM requests LIMIT 1)`).run();
    old.close();
    store = new TraceStore(file);
    expect(store.bytes()).toBe(summed());
  });

  it('7: a deletion takes the blobs its session alone used, and no other', () => {
    const shared = [said(3000), said(3000)];
    session('t1', shared);
    session('t2', shared);
    const kept = store.session('t2')!.turns.flatMap(t => t.requests);
    store.remove({ traceIds: ['t1'] });
    for (const r of kept) {
      const m = store.requestMessages(r.requestId)!;
      expect(m.raw.system, 'the shared system prompt went').toBeDefined();
      expect(m.raw.tools, 'the shared tools went').toBeDefined();
      expect(m.raw.input.every(x => x !== undefined), 'a shared message went').toBe(true);
    }
    const db = new Database(file, { readonly: true });
    const orphans = (db.prepare(`SELECT COUNT(*) AS n FROM blobs WHERE hash NOT IN (SELECT message_hash FROM request_messages)
      AND hash NOT IN (SELECT message_hash FROM message_links)
      AND hash NOT IN (SELECT system_hash FROM requests WHERE system_hash IS NOT NULL) AND hash NOT IN (SELECT tools_hash FROM requests WHERE tools_hash IS NOT NULL)`).get() as { n: number }).n;
    db.close();
    expect(orphans, 'blobs nothing uses').toBe(0);
  });

  it('8: no query of a request recorded, its size read, goes over a table of the store', () => {
    session('t1');
    store.openTrace(meta('t2'));
    const seen = new Set<string>();
    const raw = (store as unknown as { db: Database.Database }).db;
    const prepare = raw.prepare.bind(raw);
    (raw as unknown as { prepare: (sql: string) => unknown }).prepare = (sql: string) => { seen.add(sql); return prepare(sql); };
    store.ingest(rec('t2', [said(100)], clock));
    store.ingest(rec('t2', [said(100), said(100)], clock + 20));
    expect(store.bytes()).toBeGreaterThan(0);
    expect(seen.size).toBeGreaterThan(5);
    const scans: string[] = [];
    for (const sql of seen) {
      if (/^\s*(PRAGMA|BEGIN|COMMIT)/i.test(sql)) continue;
      const args = (sql.match(/\?/g) ?? []).map(() => null);
      const plan = prepare(`EXPLAIN QUERY PLAN ${sql}`).all(...args) as Array<{ detail: string }>;
      // `meta` and the totals hold a few rows each; the four tables below grow with every request.
      for (const p of plan) if (/^SCAN (blobs|requests|request_messages|message_links|tool_calls|turns|traces)\b/.test(p.detail)) scans.push(`${p.detail}: ${sql.replace(/\s+/g, ' ').slice(0, 120)}`);
    }
    expect(scans).toEqual([]);
  });

  it('9: leaves out what the links of a long session weigh, which is written, while the file keeps each prefix once', () => {
    store.openTrace(meta('long'));
    const before = { file: inFile(), counted: store.bytes()! };
    // An agent's history, resent whole on every request: 400 short messages are 80,000 links.
    const history: unknown[] = [];
    for (let i = 0; i < 400; i++) { history.push(said(60)); store.ingest(rec('long', history, clock)); clock += 20; }
    const grew = inFile() - before.file;
    const counted = store.bytes()! - before.counted;
    const db = new Database(file, { readonly: true });
    const links = (db.prepare('SELECT SUM(link_bytes) AS n FROM requests').get() as { n: number }).n;
    const nodes = (db.prepare('SELECT COUNT(*) AS n FROM message_links').get() as { n: number }).n;
    const oldRows = (db.prepare('SELECT COUNT(*) AS n FROM request_messages').get() as { n: number }).n;
    db.close();
    expect(links, 'the logical weight of the links is still written with each request').toBeGreaterThan(235 * 80_000);
    expect(nodes, 'one node per unique prefix: two per request here').toBe(800);
    expect(oldRows, 'no request_messages rows for the new requests').toBe(0);
    expect(store.bytes()).toBe(summed());
    expect(counted / grew, `${counted} counted for ${grew} in the file`).toBeLessThan(0.5);
    expect(grew, 'the file grows far less than the logical weight of the links').toBeLessThan(links);
    expect(store.list({ traceId: 'long' }).sessions[0].bytes, "the session's own size").toBe(counted);
  }, 120_000);

  it('10: an update deletes no session: what 2.1.0 wrote counts as 2.1.0 counted it', () => {
    for (const t of ['t1', 't2', 't3']) session(t);
    as210();
    const asBefore = (() => {
      const db = new Database(file, { readonly: true });
      const one = (sql: string) => (db.prepare(sql).get() as { n: number }).n;
      const n = one('SELECT SUM(stored) AS n FROM blobs') + 512 * one('SELECT COUNT(*) AS n FROM requests')
        + one('SELECT SUM(length(CAST(tool_call_id AS BLOB)) + length(CAST(part_json AS BLOB))) AS n FROM tool_calls') + one('SELECT SUM(length(data)) AS n FROM workspace_versions');
      db.close();
      return n;
    })();
    store = new TraceStore(file);
    // A cap the old size just held: the first sweep after the update finds nothing to delete.
    expect(store.sweep({ capBytes: asBefore, retentionDays: 30, now: clock })).toEqual({ deleted: 0, bodiesDropped: false });
    expect(store.stats()).toMatchObject({ sessions: 3, bytes: asBefore });
  });

  // The very statements of the files run on the owner's store (p0-traces-2012/create.sql and create2.sql).
  const TWO = ['CREATE INDEX IF NOT EXISTS blobs_stored ON blobs(stored)', 'CREATE INDEX IF NOT EXISTS requests_turn ON requests(turn_id, side)'];
  const FIVE = [...TWO,
    'CREATE INDEX IF NOT EXISTS tool_calls_bytes ON tool_calls(length(CAST(tool_call_id AS BLOB)) + length(CAST(part_json AS BLOB)))',
    'CREATE INDEX IF NOT EXISTS workspace_versions_bytes ON workspace_versions(length(data))',
    'CREATE INDEX IF NOT EXISTS traces_project_bytes ON traces(project_path, bytes)'];
  it.each([['none', []], ['two', TWO], ['five', FIVE]] as Array<[string, string[]]>)('11: a store of 2.1.0 with %s of the indexes put on by hand opens, keeps them, and works the same', (_name, indexes) => {
    session('t1');
    session('t2');
    as210();
    const byHand = new Database(file);
    for (const sql of indexes) byHand.exec(sql);
    byHand.close();
    store = new TraceStore(file);
    expect(store.stats()).toMatchObject({ bytes: summed(), sessions: 2, requests: 8 });
    session('t3');
    expect(store.remove({ traceIds: ['t1'] }).deleted).toBe(1);
    expect(store.sweep({ capBytes: 1, retentionDays: 30, now: clock })).toMatchObject({ deleted: 2 });
    expect(store.bytes()).toBe(summed());
    expect(store.bytes()).toBe(0);
    const db = new Database(file, { readonly: true });
    const names = (db.prepare(`SELECT name FROM sqlite_master WHERE type = 'index'`).all() as Array<{ name: string }>).map(x => x.name);
    expect(db.pragma('integrity_check', { simple: true })).toBe('ok');
    db.close();
    expect(names).toEqual(expect.arrayContaining(indexes.map(sql => /EXISTS (\w+)/.exec(sql)![1])));
  });

  it('12: a request recorded while another program holds the store says so, and is taken once it lets go', () => {
    store.openTrace(meta('t1'));
    const other = new Database(file);
    other.exec('BEGIN IMMEDIATE');
    store.waitForLock(50);
    try {
      expect(() => store.ingest(rec('t1', [said(50)], clock), { locked: 'throw' })).toThrow(expect.objectContaining({ code: expect.stringMatching(/^SQLITE_BUSY/) }));
    } finally { other.exec('COMMIT'); other.close(); }
    expect(store.ingest(rec('t1', [said(50)], clock), { locked: 'throw' })).toBeTruthy();
    expect(store.session('t1')!.session.requestCount).toBe(1);
  });
});

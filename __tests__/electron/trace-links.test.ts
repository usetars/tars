import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { createHash } from 'crypto';
import Database from 'better-sqlite3';
import { TraceStore, type TraceMeta, type WireRecord } from '../../electron/services/trace-store';
import { sessionDocument, traceExportLines } from '../../electron/services/trace-export';

/**
 * BAC-1118: the links from a request to its messages are stored once, as a prefix chain per trace (message_links).
 * A request points at the head of its chain, its number of input links and its total links; a new request reuses every
 * prefix already present and inserts only its new suffix.
 *
 * How it fails, written before the code:
 *  1. A request resends its whole history and every prefix is stored again: message_links grows like request_messages
 *     did, and a retry of the same history adds nodes.
 *  2. A growing history stores more than the new suffix; a rewritten or compacted history loses the old branch or reads
 *     back differently.
 *  3. A request's messages are read out of order, duplicated, or with an output array split into separate hashes.
 *  4. Deleting a trace leaves its message_links behind, or drops a blob another trace still uses.
 *  5. A store of 2.1.1 or 2.1.2 is not converted by pieces, loses a request, does not resume after a crash, or leaves an
 *     invalid old row unreadable instead of keeping it on the old path.
 *  6. The conversion is not atomic: a failed piece leaves half its rows converted or its cursor moved.
 *  7. The cap count of #1071 changes: the size counted is no longer blobs + 512 B per request + tool calls + file
 *     versions, or link_bytes stops being written with its logical value.
 *  8. A prefix collision is trusted instead of verified.
 */

vi.setConfig({ testTimeout: 60_000, hookTimeout: 60_000 });

let dir: string;
let file: string;
let store: TraceStore;
let clock: number;

const meta = (traceId: string, harness = 'qwen-code'): TraceMeta => ({
  traceId, projectPath: '/p/one', agentId: 'a1', harness, endpointId: 'ep-1', model: 'm', startedAt: clock,
});
const SYSTEM = { role: 'system', content: 'You are an agent.' };
const TOOLS = [{ type: 'function', function: { name: 'sh', parameters: {} } }];
const user = (text: string) => ({ role: 'user', content: text });
const assistant = (text: string) => ({ role: 'assistant', content: text });
const call = (id: string) => ({ role: 'assistant', content: null, tool_calls: [{ id, type: 'function', function: { name: 'sh', arguments: '{}' } }] });
const result = (id: string, content = 'ok') => ({ role: 'tool', tool_call_id: id, content });

function rec(
  traceId: string,
  messages: unknown[],
  at: number,
  opts: { answer?: unknown; promptTokens?: number; tools?: boolean; surface?: WireRecord['surface']; body?: Buffer; response?: Buffer } = {},
): WireRecord {
  const surface = opts.surface ?? 'openai_chat';
  const answer = opts.answer ?? assistant(`done ${at}`);
  const body = opts.body ?? Buffer.from(JSON.stringify({
    model: 'm', stream: false, messages: [SYSTEM, ...messages], ...(opts.tools === false ? {} : { tools: TOOLS }),
  }));
  const response = opts.response ?? Buffer.from(JSON.stringify({
    model: 'm', choices: [{ index: 0, message: answer, finish_reason: 'stop' }],
    usage: { prompt_tokens: opts.promptTokens ?? 100, completion_tokens: 10 },
  }));
  return {
    traceId, agentId: 'a1', surface, startedAt: at, firstByteAt: at + 5, endedAt: at + 10, status: 200,
    contentType: 'application/json', requestBody: body, responseBody: response, attempts: 1, heldMs: 0,
  };
}

type LinkMigration = {
  migrateLinksPiece?: (rows?: number) => { done: boolean; converted: number };
  linksMigrationDone?: () => boolean;
};

function migrator(s: TraceStore): { piece(rows: number): { done: boolean; converted: number }; done(): boolean } {
  const m = s as unknown as LinkMigration;
  expect(typeof m.migrateLinksPiece, 'the store has no links migration').toBe('function');
  expect(typeof m.linksMigrationDone, 'the store has no links migration status').toBe('function');
  return { piece: (rows) => m.migrateLinksPiece!(rows), done: () => m.linksMigrationDone!() };
}

function one(sql: string, ...args: unknown[]): number {
  const db = new Database(file, { readonly: true });
  try { return Number((db.prepare(sql).get(...args) as { n?: number } | undefined)?.n ?? 0); } finally { db.close(); }
}
const nodes = (traceId?: string) => traceId === undefined
  ? one('SELECT COUNT(*) AS n FROM message_links')
  : one('SELECT COUNT(*) AS n FROM message_links WHERE trace_id = ?', traceId);
const oldLinks = (traceId?: string) => traceId === undefined
  ? one('SELECT COUNT(*) AS n FROM request_messages')
  : one('SELECT COUNT(*) AS n FROM request_messages WHERE request_id IN (SELECT request_id FROM requests WHERE trace_id = ?)', traceId);
const requestCount = () => one('SELECT COUNT(*) AS n FROM requests');
const blobCount = () => one('SELECT COUNT(*) AS n FROM blobs');
const logicalLinks = () => one('SELECT COALESCE(SUM(link_count), 0) AS n FROM requests');
const linkBytes = () => one('SELECT COALESCE(SUM(link_bytes), 0) AS n FROM requests');

/** The size #1071 counts: blobs + 512 B per request + tool calls + kept file versions. */
function counted(): number {
  const db = new Database(file, { readonly: true });
  try {
    const n = (sql: string) => (db.prepare(sql).get() as { n: number }).n;
    return n('SELECT COALESCE(SUM(stored), 0) AS n FROM blobs') + 512 * n('SELECT COUNT(*) AS n FROM requests')
      + n('SELECT COALESCE(SUM(length(CAST(tool_call_id AS BLOB)) + length(CAST(part_json AS BLOB))), 0) AS n FROM tool_calls')
      + n('SELECT COALESCE(SUM(length(data)), 0) AS n FROM workspace_versions');
  } finally { db.close(); }
}

/** The blobs no request, old link, new link, system prompt or tools set uses. */
function orphans(): number {
  const db = new Database(file, { readonly: true });
  try {
    return (db.prepare(`SELECT COUNT(*) AS n FROM blobs WHERE hash NOT IN (SELECT message_hash FROM request_messages)
      AND hash NOT IN (SELECT message_hash FROM message_links)
      AND hash NOT IN (SELECT system_hash FROM requests WHERE system_hash IS NOT NULL)
      AND hash NOT IN (SELECT tools_hash FROM requests WHERE tools_hash IS NOT NULL)`).get() as { n: number }).n;
  } finally { db.close(); }
}

/** Turns the store's new rows back into the 2.1.1/2.1.2 shape: request_messages rows, no message_links, no migration. */
function downgradeFile(p: string): void {
  const db = new Database(p);
  const requests = db.prepare('SELECT request_id, links_version, link_head, input_links FROM requests').all() as Array<{
    request_id: string; links_version: number; link_head: number | null; input_links: number | null;
  }>;
  const chain = db.prepare(`WITH RECURSIVE c(id, parent_id, message_hash, depth) AS (
      SELECT id, parent_id, message_hash, depth FROM message_links WHERE id = ?
      UNION ALL SELECT m.id, m.parent_id, m.message_hash, m.depth FROM message_links m JOIN c ON m.id = c.parent_id
    ) SELECT message_hash FROM c ORDER BY depth`);
  const insert = db.prepare('INSERT INTO request_messages (request_id, position, message_hash, direction) VALUES (?, ?, ?, ?)');
  db.transaction(() => {
    for (const r of requests) {
      if (r.links_version !== 1 || r.link_head === null) continue;
      const hashes = (chain.all(r.link_head) as Array<{ message_hash: string }>).map(x => x.message_hash);
      hashes.forEach((h, i) => insert.run(r.request_id, i, h, i < (r.input_links ?? 0) ? 'input' : 'output'));
    }
    db.prepare('UPDATE requests SET links_version = 0, link_head = NULL, input_links = NULL, link_count = NULL').run();
    db.prepare('DELETE FROM message_links').run();
    db.prepare(`DELETE FROM meta WHERE k LIKE 'links_mig_%'`).run();
  }).immediate();
  db.close();
}

function downgradeToOld(): void {
  store.close();
  downgradeFile(file);
  store = new TraceStore(file);
}

const idsOf = (traceId: string) => store.session(traceId)!.turns.flatMap(t => t.requests).map(r => r.requestId);

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'trace-links-'));
  file = path.join(dir, 'traces.db');
  clock = 1_000_000;
  store = new TraceStore(file);
});
afterEach(() => {
  try { store.close(); } catch { /* closed by the test */ }
  fs.rmSync(dir, { recursive: true, force: true });
});

describe('BAC-1118: the links of a request, stored once', () => {
  it('1: a growing history stores only its new suffix, and an identical retry adds no node', () => {
    store.openTrace(meta('t1'));
    const history: unknown[] = [];
    let lastInput: unknown[] = [];
    let lastAnswer: unknown;
    for (let i = 0; i < 20; i++) {
      history.push(user(`message ${i}`));
      const answer = assistant(`answer ${i}`);
      lastInput = [...history];
      lastAnswer = answer;
      const before = nodes('t1');
      store.ingest(rec('t1', lastInput, clock, { answer }));
      clock += 20;
      expect(nodes('t1') - before, `request ${i} stores only its new suffix`).toBe(2);
      history.push(answer);
    }
    expect(nodes('t1'), 'one node per unique prefix').toBe(40);
    expect(logicalLinks(), 'the logical links of 20 requests').toBe(420);
    expect(oldLinks(), 'no old request_messages rows for new requests').toBe(0);

    const before = { nodes: nodes('t1'), blobs: blobCount(), requests: requestCount() };
    const first = idsOf('t1')[19];
    const retry = store.ingest(rec('t1', lastInput, clock, { answer: lastAnswer }));
    expect(retry).toBeTruthy();
    expect({ nodes: nodes('t1'), blobs: blobCount() }).toEqual({ nodes: before.nodes, blobs: before.blobs });
    expect(requestCount()).toBe(before.requests + 1);
    expect(store.requestMessages(retry!)).toEqual(store.requestMessages(first));
  });

  it('2: a rewritten or compacted history branches without losing the old one', () => {
    store.openTrace(meta('t1'));
    const first = store.ingest(rec('t1', [user('a'), assistant('b')], clock))!;
    clock += 20;
    const firstMessages = store.requestMessages(first);
    expect(nodes('t1')).toBe(3);

    const compacted = [user('a'), user('summary'), assistant('c')];
    const second = store.ingest(rec('t1', compacted, clock))!;
    clock += 20;
    expect(nodes('t1'), 'one shared prefix node and three new ones').toBe(6);
    expect(store.requestMessages(first), 'the old branch is unchanged').toEqual(firstMessages);
    expect(store.requestMessages(second)!.raw.input).toEqual(compacted);

    const grown = [...compacted, user('next')];
    const third = store.ingest(rec('t1', grown, clock))!;
    clock += 20;
    expect(nodes('t1'), 'a grown history adds its new suffix only').toBe(8);
    expect(store.requestMessages(third)!.raw.input).toEqual(grown);
    expect(store.requestMessages(second)!.raw.input).toEqual(compacted);
  });

  it('3: requestMessages reads inputs, outputs and output arrays back exactly, and empty bodies stay empty', () => {
    store.openTrace(meta('resp', 'codex'));
    const input = [{ role: 'user', content: 'hi' }];
    const output = [
      { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'one' }] },
      { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'two' }] },
    ];
    const req = store.ingest(rec('resp', [], clock, {
      surface: 'openai_responses',
      body: Buffer.from(JSON.stringify({ model: 'm', stream: false, instructions: SYSTEM, input, tools: TOOLS })),
      response: Buffer.from(JSON.stringify({ model: 'm', status: 'completed', output, usage: { input_tokens: 3, output_tokens: 2 } })),
    }))!;
    const read = store.requestMessages(req)!;
    expect(read.raw.system).toEqual(SYSTEM);
    expect(read.raw.input).toEqual(input);
    expect(read.raw.output).toEqual(output);
    expect(read.output).toHaveLength(2);
    expect(new Set(read.output.map(m => m.hash)).size, 'one output array, one hash').toBe(1);
    expect(read.output.map(m => m.role)).toEqual(['assistant', 'assistant']);

    store.openTrace(meta('empty'));
    const bad = store.ingest(rec('empty', [], clock, { body: Buffer.from('not json'), response: Buffer.from('{oops') }));
    expect(bad).toBeTruthy();
    expect(store.requestMessages(bad!)).toMatchObject({ input: [], output: [], raw: { input: [] } });
    expect(one('SELECT COALESCE(SUM(link_count), 0) AS n FROM requests WHERE trace_id = ?', 'empty')).toBe(0);

    store.setBodiesDropped(true);
    const dropped = store.ingest(rec('empty', [user('not kept')], clock))!;
    expect(store.requestMessages(dropped)!.raw.input).toEqual([]);
    store.setBodiesDropped(false);
    const kept = store.ingest(rec('empty', [user('kept')], clock))!;
    expect(store.requestMessages(kept)!.raw.input).toEqual([user('kept')]);
  });

  it('4: deleting a trace removes its links and keeps blobs another trace uses', () => {
    const shared = [user('shared one'), assistant('shared two')];
    for (const id of ['t1', 't2']) {
      store.openTrace(meta(id));
      store.ingest(rec(id, [...shared, user(`only ${id}`)], clock));
      clock += 20;
    }
    const kept = idsOf('t2')[0];
    const before = store.requestMessages(kept);
    expect(nodes('t1')).toBeGreaterThan(0);
    expect(nodes('t2')).toBeGreaterThan(0);
    store.remove({ traceIds: ['t1'] });
    expect(nodes('t1')).toBe(0);
    expect(oldLinks('t1')).toBe(0);
    expect(store.requestMessages(kept)).toEqual(before);
    expect(orphans(), 'blobs nothing uses after the deletion').toBe(0);
    expect(blobCount(), 'the shared blobs stay for t2').toBeGreaterThan(0);
    store.remove({ traceIds: ['t2'] });
    expect(nodes()).toBe(0);
    expect(blobCount()).toBe(0);
  });

  it('5: a 2.1.1 store is converted by pieces, reads the same throughout, and resumes after a crash', () => {
    store.openTrace(meta('old'));
    const history: unknown[] = [];
    const ids: string[] = [];
    for (let i = 0; i < 12; i++) {
      history.push(user(`m${i}`));
      const answer = assistant(`a${i}`);
      ids.push(store.ingest(rec('old', [...history], clock, { answer }))!);
      history.push(answer);
      clock += 20;
    }
    const expected = new Map(ids.map(id => [id, store.requestMessages(id)]));
    expect(nodes('old')).toBe(24);
    downgradeToOld();
    expect(oldLinks('old')).toBeGreaterThan(0);
    expect(nodes('old')).toBe(0);
    expect(store.requestMessages(ids[0])).toEqual(expected.get(ids[0]));

    const first = migrator(store);
    expect(first.done()).toBe(false);
    let converted = 0;
    let pieces = 0;
    for (;;) {
      const r = first.piece(3);
      converted += r.converted;
      if (r.done) break;
      pieces++;
      expect(pieces).toBeLessThan(50);
      for (const id of ids) expect(store.requestMessages(id), `after piece ${pieces}`).toEqual(expected.get(id));
    }
    expect(converted).toBe(12);
    expect(first.done()).toBe(true);
    expect(oldLinks('old')).toBe(0);
    expect(nodes('old')).toBe(24);
    for (const id of ids) expect(store.requestMessages(id)).toEqual(expected.get(id));

    downgradeToOld();
    const cut = migrator(store);
    expect(cut.piece(4).done).toBe(false);
    store.close();
    store = new TraceStore(file);
    const resumed = migrator(store);
    expect(resumed.done(), 'a crash between pieces does not finish the conversion').toBe(false);
    for (const id of ids) expect(store.requestMessages(id)).toEqual(expected.get(id));
    while (!resumed.piece(4).done) { /* to its end */ }
    expect(resumed.done()).toBe(true);
    for (const id of ids) expect(store.requestMessages(id)).toEqual(expected.get(id));
    expect(nodes('old')).toBe(24);
  });

  it('6: a failed piece rolls back, cursor and rows together', () => {
    store.openTrace(meta('old'));
    store.ingest(rec('old', [user('one')], clock));
    store.ingest(rec('old', [user('one'), assistant('done'), user('two')], clock + 20));
    const ids = idsOf('old');
    const expected = new Map(ids.map(id => [id, store.requestMessages(id)]));
    downgradeToOld();

    const firstHash = (new Database(file, { readonly: true }).prepare('SELECT message_hash FROM request_messages WHERE request_id = ? ORDER BY position LIMIT 1').get(ids[0]) as { message_hash: string }).message_hash;
    const prefix = createHash('sha256').update('').update('\0').update(firstHash).digest('hex').slice(0, 32);
    const db = new Database(file);
    db.prepare('INSERT INTO message_links (trace_id, parent_id, message_hash, depth, prefix_hash) VALUES (?, 0, ?, 1, ?)').run('old', 'collision', prefix);
    db.close();

    const log = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      expect(() => migrator(store).piece(1), 'a prefix collision fails the piece').toThrow(/prefix collision/);
    } finally { log.mockRestore(); }
    expect(nodes('old'), 'only the conflicting row is there').toBe(1);
    expect(one('SELECT links_version AS n FROM requests WHERE request_id = ?', ids[0])).toBe(0);
    expect(oldLinks('old')).toBeGreaterThan(0);
    expect(store.requestMessages(ids[0])).toEqual(expected.get(ids[0]));
    expect(one(`SELECT COUNT(*) AS n FROM meta WHERE k = 'links_mig_cursor'`)).toBe(0);

    const clean = new Database(file);
    clean.prepare('DELETE FROM message_links WHERE message_hash = ?').run('collision');
    clean.close();
    const again = migrator(store);
    while (!again.piece(1).done) { /* to its end */ }
    expect(again.done()).toBe(true);
    for (const id of ids) expect(store.requestMessages(id)).toEqual(expected.get(id));
  });

  it('7: an old row with unexpected directions stays on the old path and stays readable', () => {
    store.openTrace(meta('old'));
    const a = store.ingest(rec('old', [user('a')], clock))!;
    const b = store.ingest(rec('old', [user('a'), assistant('done 1000000'), user('b')], clock + 20))!;
    downgradeToOld();
    const db = new Database(file);
    db.prepare(`UPDATE request_messages SET direction = CASE WHEN position = 0 THEN 'output' ELSE 'input' END WHERE request_id = ?`).run(a);
    db.close();
    const expectedInvalid = store.requestMessages(a);
    expect(expectedInvalid!.output.length, 'the invalid row now has an output first').toBeGreaterThan(0);

    const mig = migrator(store);
    while (!mig.piece(2).done) { /* to its end */ }
    expect(mig.done()).toBe(true);
    expect(one('SELECT links_version AS n FROM requests WHERE request_id = ?', a), 'left old').toBe(0);
    expect(oldLinks('old')).toBeGreaterThan(0);
    expect(store.requestMessages(a)).toEqual(expectedInvalid);
    expect(one('SELECT links_version AS n FROM requests WHERE request_id = ?', b)).toBe(1);
    expect(store.requestMessages(b)!.raw.input).toEqual([user('a'), assistant('done 1000000'), user('b')]);
  });

  it('8: rewrite detection reads the previous output from message_links and from old rows', () => {
    for (const id of ['new', 'old']) {
      store.openTrace(meta(id));
      const u = user('Fix the parser.');
      store.ingest(rec(id, [u], clock, { answer: call('c1'), promptTokens: 5000 }));
      store.ingest(rec(id, [u, call('c1'), result('c1')], clock + 20, { answer: assistant('ok'), promptTokens: 6000 }));
    }
    const resets = (id: string) => store.session(id)!.turns.flatMap(t => t.requests).sort((a, b) => a.startedAt - b.startedAt).map(r => r.contextReset ?? null);
    expect(resets('new'), 'a tool continuation is not a rewrite, read from message_links').toEqual([null, null]);

    downgradeToOld();
    expect(resets('new'), 'the old path reads the same').toEqual([null, null]);
    store.ingest(rec('old', [call('c1'), result('c1')], clock + 40, { promptTokens: 2000 }));
    expect(resets('old'), 'rewrite detection with an old previous row').toEqual([null, null, { kind: 'truncate', droppedTokens: 4000 }]);
    store.ingest(rec('old', [result('c1')], clock + 60, { promptTokens: 500 }));
    expect(resets('old'), 'rewrite detection with a new previous row').toEqual([null, null, { kind: 'truncate', droppedTokens: 4000 }, { kind: 'truncate', droppedTokens: 1500 }]);
  });

  it('9: the cap count of #1071 and the logical link_bytes do not change', () => {
    store.openTrace(meta('cap'));
    const history: unknown[] = [];
    for (let i = 0; i < 10; i++) {
      history.push(user(`message ${i}`));
      store.ingest(rec('cap', [...history], clock));
      clock += 20;
    }
    const links = logicalLinks();
    const weight = linkBytes();
    expect(links, '2 + 3 + ... + 11 links across the ten requests').toBe(65);
    expect(weight, 'link_bytes still carries the logical links').toBeGreaterThanOrEqual(235 * links);
    expect(nodes('cap')).toBe(20);
    expect(store.bytes(), 'the size #1071 counts').toBe(counted());
    expect(store.stats().bytes).toBe(counted());
    expect(store.list({ traceId: 'cap' }).sessions[0].bytes).toBe(counted());
    store.remove({ traceIds: ['cap'] });
    expect(store.bytes()).toBe(0);
    expect(nodes('cap')).toBe(0);
  });

  it('10: a prefix hash collision is verified, never trusted', () => {
    store.openTrace(meta('t1'));
    const u = user('same history');
    const answer = assistant('same answer');
    store.ingest(rec('t1', [u], clock, { answer }));
    const before = { requests: requestCount(), blobs: blobCount(), nodes: nodes('t1') };
    const original = (new Database(file, { readonly: true }).prepare(`SELECT message_hash FROM message_links WHERE trace_id = 't1' AND depth = 1`).get() as { message_hash: string }).message_hash;
    const db = new Database(file);
    db.prepare(`UPDATE message_links SET message_hash = 'collision' WHERE trace_id = 't1' AND depth = 1`).run();
    db.close();
    const log = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      expect(store.ingest(rec('t1', [u], clock + 20, { answer })), 'the ingest is refused and rolled back').toBeUndefined();
    } finally { log.mockRestore(); }
    expect({ requests: requestCount(), blobs: blobCount(), nodes: nodes('t1') }).toEqual(before);
    const fix = new Database(file);
    fix.prepare(`UPDATE message_links SET message_hash = ? WHERE message_hash = 'collision'`).run(original);
    fix.close();
    expect(store.ingest(rec('t1', [u], clock + 40, { answer }))).toBeTruthy();
    expect(requestCount()).toBe(before.requests + 1);
  });

  it('11: the same session reads, exports and deletes the same before and after the conversion', () => {
    const seed = (s: TraceStore) => {
      let at = 2_000_000;
      for (const id of ['t1', 't2']) {
        s.openTrace(meta(id));
        const shared = [user('shared one'), assistant('shared two')];
        s.ingest(rec(id, [...shared, user(`only ${id}`)], at));
        s.ingest(rec(id, [...shared, user(`only ${id}`), assistant(`done ${id}`), user('more')], at + 20));
        at += 100;
      }
    };
    const readAll = (s: TraceStore, id: string) => s.session(id)!.turns.flatMap(t => t.requests).map(r => [r.requestId, s.requestMessages(r.requestId)]);
    const exportOf = (s: TraceStore, id: string) => [...traceExportLines(s, { traceId: id })];

    seed(store);
    store.close();
    // One seed, copied: the control and the converted store must share the generated request and turn ids.
    const controlFile = path.join(dir, 'control.db');
    fs.copyFileSync(file, controlFile);

    // Control: the same old store, deleting t1 before any conversion.
    downgradeFile(controlFile);
    const control = new TraceStore(controlFile);
    const controlDelete = control.remove({ traceIds: ['t1'] });
    const controlT2 = { doc: sessionDocument(control, 't2'), export: exportOf(control, 't2') };
    control.close();

    downgradeFile(file);
    store = new TraceStore(file);
    const before = {
      t1: readAll(store, 't1'),
      t2: readAll(store, 't2'),
      doc: sessionDocument(store, 't1'),
      export: exportOf(store, 't1'),
      exportAll: [...traceExportLines(store, {})],
    };
    const m = migrator(store);
    while (!m.piece(2).done) { /* to its end */ }
    expect(m.done()).toBe(true);
    expect(readAll(store, 't1'), 'the same requests read the same after conversion').toEqual(before.t1);
    expect(readAll(store, 't2'), 'the other session reads the same too').toEqual(before.t2);
    expect(sessionDocument(store, 't1'), 'the session document is identical').toEqual(before.doc);
    expect(exportOf(store, 't1'), 'the export is identical').toEqual(before.export);
    expect([...traceExportLines(store, {})], 'the whole export is identical').toEqual(before.exportAll);

    const after = store.remove({ traceIds: ['t1'] });
    expect(after.deleted).toBe(controlDelete.deleted);
    expect(sessionDocument(store, 't2'), 'deleting after conversion leaves t2 exactly as deleting before did').toEqual(controlT2.doc);
    expect(exportOf(store, 't2')).toEqual(controlT2.export);
    expect(nodes('t1'), 'no links of the deleted session stay').toBe(0);
    expect(oldLinks('t1')).toBe(0);
    expect(orphans(), 'no blob is left unused').toBe(0);
    expect(blobCount(), 'only the blobs t2 still uses stay').toBe(controlT2.doc!.messages.length);
  });

  it('12: going back to 2.1.1 or 2.1.2 after conversion opens the file, shows converted sessions without messages, and coming forward shows everything', () => {
    store.openTrace(meta('t1'));
    const history: unknown[] = [];
    const ids: string[] = [];
    for (let i = 0; i < 5; i++) {
      history.push(user(`m${i}`));
      const answer = assistant(`a${i}`);
      ids.push(store.ingest(rec('t1', [...history], clock, { answer }))!);
      history.push(answer);
      clock += 20;
    }
    const beforeDoc = sessionDocument(store, 't1');
    const beforeExport = [...traceExportLines(store, {})];
    downgradeToOld();
    const m = migrator(store);
    while (!m.piece(2).done) { /* to its end */ }
    expect(m.done()).toBe(true);

    // What a 2.1.1 or 2.1.2 binary opens: the same file, valid, with the sessions and their requests still there.
    const oldReader = new Database(file, { readonly: true });
    expect((oldReader.prepare('PRAGMA integrity_check').get() as { integrity_check: string }).integrity_check).toBe('ok');
    expect((oldReader.prepare('SELECT COUNT(*) AS n FROM traces').get() as { n: number }).n).toBe(1);
    expect((oldReader.prepare('SELECT COUNT(*) AS n FROM requests').get() as { n: number }).n).toBe(5);
    expect((oldReader.prepare(`SELECT COUNT(*) AS n FROM request_messages WHERE request_id IN (SELECT request_id FROM requests WHERE trace_id = 't1')`).get() as { n: number }).n,
      'a previous version sees no links for the converted requests: their messages read empty').toBe(0);
    oldReader.close();

    // A previous version keeps recording in its own shape: requests without links_version, their links in request_messages.
    const hash = beforeDoc!.messages[0].message_hash;
    const db = new Database(file);
    db.transaction(() => {
      db.prepare(`INSERT INTO traces (trace_id, project_path, agent_id, harness, endpoint_id, model, started_at) VALUES ('t2', '/p/one', 'a1', 'qwen-code', 'ep-1', 'm', ?)`).run(clock + 1000);
      db.prepare(`INSERT INTO turns (turn_id, trace_id, turn_index, started_at, author) VALUES ('turn_t2', 't2', 0, ?, 'user')`).run(clock + 1000);
      db.prepare(`INSERT INTO requests (request_id, trace_id, turn_id, seq, surface, started_at, new_messages) VALUES ('treq_old', 't2', 'turn_t2', 0, 'openai_chat', ?, 1)`).run(clock + 1000);
      db.prepare(`INSERT INTO request_messages (request_id, position, message_hash, direction) VALUES ('treq_old', 0, ?, 'input')`).run(hash);
    }).immediate();
    db.close();

    // Coming forward again: the converted session is whole, and the previous version's own rows stay readable.
    store.close();
    store = new TraceStore(file);
    expect(sessionDocument(store, 't1'), 'every converted message is shown again').toEqual(beforeDoc);
    expect([...traceExportLines(store, { traceId: 't1' })]).toEqual(beforeExport);
    const oldRow = store.requestMessages('treq_old');
    expect(oldRow!.raw.input, 'a request recorded by the previous version is read by the fallback').toEqual([beforeDoc!.messages[0].content]);
    expect(one('SELECT links_version AS n FROM requests WHERE request_id = ?', 'treq_old'), 'left on the old path').toBe(0);
    expect(store.list({}).sessions.map(s => s.traceId).sort(), 'both sessions are shown').toEqual(['t1', 't2']);
    expect(migrator(store).done(), 'the finished conversion is not run again').toBe(true);
  });
});

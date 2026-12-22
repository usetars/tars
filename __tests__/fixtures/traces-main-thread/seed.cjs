/* eslint-disable @typescript-eslint/no-require-imports -- run by Node as they are */
'use strict';
/**
 * A trace store of the size asked, as Tars 2.1.0 leaves one: sessions, turns, requests, the links to their messages,
 * and messages that hold their data in their row (what made 2.1.0's SUM read the whole table).
 *
 *   node seed.cjs <compiled electron folder> <traces.db> <GiB>
 *
 * Its tables are the compiled TraceStore's own; the total a later Tars keeps is taken out, so the same file is what an
 * owner who updates from 2.1.0 has. Prints one line of JSON: its size as the cap counts it, and its counts.
 */
const path = require('path');
const zlib = require('zlib');
const { randomBytes } = require('crypto');

const [dist, file, gib] = [process.argv[2], process.argv[3], Number(process.argv[4])];
const Database = require('better-sqlite3');
const { TraceStore } = require(path.join(dist, 'services', 'trace-store.js'));

new TraceStore(file).close();
const db = new Database(file);
for (const t of db.prepare(`SELECT name FROM sqlite_master WHERE type = 'trigger'`).all()) db.exec(`DROP TRIGGER "${t.name}"`);
db.exec('DROP TABLE IF EXISTS store_totals');
const added = db.prepare(`SELECT name FROM sqlite_master WHERE type = 'index' AND sql IS NOT NULL AND name IN ('requests_turn', 'requests_system', 'requests_tools')`).all();
for (const i of added) db.exec(`DROP INDEX "${i.name}"`);
if (db.prepare('PRAGMA table_info(requests)').all().some(c => c.name === 'link_bytes')) db.exec('ALTER TABLE requests DROP COLUMN link_bytes');
db.pragma('journal_mode = OFF');
db.pragma('synchronous = OFF');
db.pragma('cache_size = -1000000');
// Put back at the end: random hashes into an index of every link is most of the time this takes.
db.exec('DROP INDEX request_messages_hash');

// Messages as Tars stores them, readable: small ones that fit their row's page, and larger ones past it.
const message = (bytes) => {
  const raw = Buffer.from(JSON.stringify({ role: 'user', content: randomBytes(Math.ceil(bytes * 3 / 4)).toString('base64') }));
  return { size: raw.length, data: zlib.brotliCompressSync(raw, { params: { [zlib.constants.BROTLI_PARAM_QUALITY]: 1 } }) };
};
const small = Array.from({ length: 400 }, () => message(4200));
const large = Array.from({ length: 400 }, () => message(12_000));

const REQUESTS = 100;
const HISTORY = 12;
const PROJECTS = 8;
const target = gib * 1024 ** 3;
const DAY = 86_400_000;
const blob = db.prepare('INSERT INTO blobs (hash, size, stored, codec, data) VALUES (?, ?, ?, ?, ?)');
const link = db.prepare('INSERT INTO request_messages (request_id, position, message_hash, direction) VALUES (?, ?, ?, ?)');
const turn = db.prepare(`INSERT INTO turns (turn_id, trace_id, turn_index, started_at, ended_at, request_count, final_status, author) VALUES (?, ?, ?, ?, ?, 10, 'done', 'user')`);
const request = db.prepare(`INSERT INTO requests (request_id, trace_id, turn_id, seq, surface, model_requested, model_served, params_json, started_at, ttft_ms, total_ms,
  tokens_in, tokens_out, status, streamed, req_bytes, resp_bytes, new_messages, history_keys) VALUES (?, ?, ?, ?, 'openai_chat', 'open-model-1', 'open-model-1', '{"model":"open-model-1"}', ?, 100, 900, 900, 40, 200, 0, 9000, 400, 2, ?)`);
const trace = db.prepare(`INSERT INTO traces (trace_id, project_path, agent_id, agent_name, harness, endpoint_id, model, started_at, ended_at, last_end_at, turn_count, request_count,
  tokens_in, tokens_out, final_status, outcome_json, bytes, updated_seq, training) VALUES (?, ?, ?, ?, 'qwen-code', 'ep-aaaaaa', 'open-model-1', ?, ?, ?, 10, ?, 90000, 4000, 'done', ?, ?, ?, 0)`);
const call = db.prepare('INSERT INTO tool_calls (trace_id, tool_call_id, part_json) VALUES (?, ?, ?)');
const version = db.prepare(`INSERT INTO workspace_versions (trace_id, idx, path, id, binary, codec, data) VALUES (?, ?, ?, ?, 0, 'br', ?)`);

let total = 0;
let sessions = 0;
let blobs = 0;
const start = Date.now() - 20 * DAY;
const one = db.transaction((n) => {
  const id = `tr_seed${String(n).padStart(6, '0')}`;
  const at = start + n * 60_000;
  let bytes = 0;
  const said = [];
  for (let r = 0; r < REQUESTS; r++) {
    const requestId = `treq_seed${String(n).padStart(6, '0')}x${String(r).padStart(4, '0')}`;
    const turnId = `turn_seed${String(n).padStart(6, '0')}x${Math.floor(r / 10)}`;
    if (r % 10 === 0) turn.run(turnId, id, r / 10, at + r * 1000, at + r * 1000 + 9900);
    for (let k = 0; k < 2; k++) {
      const m = (blobs % 10 < 6 ? small : large)[blobs % 400];
      const hash = randomBytes(32).toString('hex');
      blob.run(hash, m.size, m.data.length, 'br', m.data);
      bytes += m.data.length;
      blobs++;
      said.push(hash);
    }
    const history = said.slice(-HISTORY);
    history.forEach((h, i) => link.run(requestId, i, h, i === history.length - 1 ? 'output' : 'input'));
    request.run(requestId, id, turnId, r % 10, at + r * 1000, JSON.stringify(history));
    bytes += 512;
  }
  for (let k = 0; k < 50; k++) {
    const part = JSON.stringify({ callId: `c${k}`, exit: 0, itemEndedAt: at + k * 900, itemStartedAt: at + k * 890 });
    call.run(id, `c${k}`, part);
    bytes += Buffer.byteLength(`c${k}`) + Buffer.byteLength(part);
  }
  for (let k = 0; k < 4; k++) { version.run(id, k, 'src/a.ts', `v${k}`, small[k].data); bytes += small[k].data.length; }
  trace.run(id, `/seed/project-${n % PROJECTS}`, `seed-${n % 40}`, `Seed ${n % 40}`, at, at + REQUESTS * 1000, at + REQUESTS * 1000, REQUESTS,
    JSON.stringify({ branch: `feat/s${n}`, head: 'a'.repeat(40) }), bytes, n + 1);
  total += bytes;
});
db.exec('BEGIN');
while (total < target) {
  one(sessions++);
  if (sessions % 200 === 0) db.exec('COMMIT; BEGIN');
}
db.prepare(`INSERT INTO meta (k, v) VALUES ('seq', ?) ON CONFLICT(k) DO UPDATE SET v = excluded.v`).run(String(sessions + 1));
db.exec('COMMIT');
db.exec('CREATE INDEX request_messages_hash ON request_messages(message_hash)');
db.pragma('journal_mode = WAL');
db.close();
// The last six sessions are shared by the bench's pass, with its own.
console.log(JSON.stringify({ shareSince: start + (sessions - 6) * 60_000 - 1, bytes: total, fileBytes: require('fs').statSync(file).size, sessions, blobs, requests: sessions * REQUESTS, links: sessions * REQUESTS * HISTORY }));

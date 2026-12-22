import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import * as http from 'node:http';
import * as zlib from 'node:zlib';
import { createHash } from 'node:crypto';
import type { AddressInfo } from 'node:net';
import { TraceStore } from '../../electron/services/trace-store';
import { TraceUploader, type UploaderDeps } from '../../electron/services/trace-upload';

/**
 * BAC-876: one refused session never holds the others back, a size limit for a session's start list, and a whole
 * deletion that finishes on its own. The stand-in below answers as the back-office's protocol says: a batch that does
 * not match it is refused whole with `422` and its `details`; a start list past 262,144 bytes of its JSON refuses its
 * batch; « delete everything sent » answers `503` with `Retry-After` while it still deletes, then `200`, or `401` once
 * the install is gone.
 *
 * How it fails, written before the code (17/12):
 * The start list (`start.startContext`; the server takes at most 262,144 bytes of its JSON, and refuses the whole
 * batch past it, `422 invalid_batch`, never cutting it):
 *  1. A list past the limit is sent whole: its session is refused for good.
 *  2. It is cut: a list missing files names another context.
 *  3. Its stand-in is not the one form the server keeps: `{ sha256: <the whole list's own hash>, files:
 *     [{ path: 'tars:start-context', sha256: 'unreadable' }] }`.
 *  4. A list at the limit, or under it, is replaced: only one past it is.
 *  5. It is measured before the scrub, which can make it longer.
 * A refused session (`422`, a field the server will refuse whatever the number of tries):
 *  6. It holds every later session back: the pass stops at it, and the next pass starts again with it (three passes
 *     in a row were seen sending nothing).
 *  7. It is asked again at every pass though nothing changed.
 *  8. It is never asked again, even once the session changed, or once Tars is another version.
 *  9. The window does not name it, or not why: its status, the server's code, and the server's own `details`.
 * 10. It is said as the upload's failure (lastError, a wait before the next pass), which delays the others.
 * 11. A refused blob (`422 hash_mismatch`) holds the others back in the same way.
 * 12. A pause (a `503`, a `429`) is taken for a refusal, and the session skipped for good.
 * 13. A session deleted here is still named refused.
 * « Delete everything sent » (`DELETE /v1/installs/me`: `503` with `Retry-After` while the back-office still deletes,
 * `200` or `401` once nothing is left on its disk):
 * 14. A `503` is not asked again: the user has to click again.
 * 15. It is asked again before its `Retry-After`, or in a loop.
 * 16. After a restart (the deletion still owed in the settings), it is never asked again.
 * 17. Meanwhile the window says it failed: it says it is running, and when it asks again.
 * 18. An answer that asking again will not change (a `403`) is asked again for ever, or said running: it failed,
 *     and why.
 * 19. While it runs, something else goes: a session, a per-session delete, the training value.
 * 20. A `200` or a `401` at a later try does not end it: the install forgotten, the consent still withdrawn, no
 *     deletion owed any more.
 * 21. The back-office out of reach at a later try ends it as failed, rather than asking again later.
 * Added before their code after the Audit's M3 and M4 on a71bcf10e1 (17/12):
 * 22. This install's record there but unreadable (emptied when its removal was refused, cut mid-write) is said running
 *     and asked again every second, for as long as it stays so: it is failed, with why, and not asked again by itself.
 * 23. A Retry-After of 0 asks again at once, every second; one past what a timer can wait (about 24.8 days) fires at
 *     once and loops: the wait is held between 5 seconds and 30 minutes.
 * Added before its code at Tars-Backend-5's word (BAC-877, #934), 17/12:
 * 24. A refusal of every session from this Tars (`422 masking_version_too_old`: its masking is older than the
 *     back-office takes) is taken for one session's: each session is passed over and named, and the pass goes on asking
 *     for every one. It stops the pass instead, as any other failure, and the sessions stay here until Tars is updated.
 * Added with the default address (the rule the client keeps for an address it cannot reach yet), 17/12:
 * 25. « Delete everything sent » that meets no back-office (a refused connection, no valid certificate, a 404 or a
 *     redirect at the address) is said failed, or drops the install as if it were done: it is running, the install
 *     kept, and it is asked again later.
 * 26. A 401 that is not the back-office's own answer (a page's) is taken for « nothing is left there »: only a 401
 *     whose body is `{"error":"unauthorized"}`, to this install's token, ends it.
 */

const LIMIT = 262_144;

type Fail = { status: number; code: string; retryAfter?: string };

class BackOffice {
  server!: http.Server;
  base = '';
  seen: Array<{ method: string; url: string }> = [];
  tokens = new Set<string>();
  blobs = new Set<string>();
  /** The session rows taken, the last one for each session. */
  sessions = new Map<string, Record<string, unknown>>();
  /** Sessions whose batches this server refuses as invalid (a field it does not take). */
  refuse = new Set<string>();
  /** Blobs whose bytes hold this text are refused as not matching their hash. */
  refuseBlobsWith?: string;
  /** The text of every blob put, its first 200 characters: what reached this server. */
  blobTexts: string[] = [];
  /** The next batches answered with these, whatever they hold. */
  failBatches: Fail[] = [];
  /** One session's batches answered with this. */
  failSession?: { id: string; fail: Fail };
  /** `DELETE /v1/installs/me` answered 503 deleting this many times, then done. */
  deletingLeft = 0;
  /** `DELETE /v1/installs/me` answered with this, while it is set. */
  deleteAnswer?: Fail;
  /** `DELETE /v1/installs/me` answered with these bytes, not the back-office's JSON (a page in front of the address). */
  deleteRaw?: { status: number; body: string; type: string };
  /** A deletion begun and not finished: every other call of the install gets 503 deleting. */
  deleting = false;
  down = false;

  async start() {
    this.server = http.createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on('data', c => chunks.push(c));
      req.on('end', () => this.handle(req, res, Buffer.concat(chunks)));
    });
    await new Promise<void>(r => this.server.listen(0, '127.0.0.1', () => r()));
    this.base = `http://127.0.0.1:${(this.server.address() as AddressInfo).port}`;
  }
  stop() { return new Promise(r => this.server.close(() => r(undefined))); }
  private send(res: http.ServerResponse, status: number, body: unknown, headers: Record<string, string> = {}) {
    res.writeHead(status, { 'Content-Type': 'application/json', ...headers });
    res.end(JSON.stringify(body));
  }
  private body(req: http.IncomingMessage, raw: Buffer): Buffer {
    const enc = String(req.headers['content-encoding'] ?? '');
    if (enc === 'zstd') return (zlib as unknown as { zstdDecompressSync: (b: Buffer) => Buffer }).zstdDecompressSync(raw);
    if (enc === 'gzip') return zlib.gunzipSync(raw);
    return raw;
  }
  private handle(req: http.IncomingMessage, res: http.ServerResponse, raw: Buffer) {
    if (this.down) { req.socket.destroy(); return; }
    const url = req.url ?? '';
    const method = req.method ?? '';
    this.seen.push({ method, url });
    if (method === 'POST' && url === '/v1/installs') {
      const token = `tbi_${this.tokens.size + 1}`;
      this.tokens.add(token);
      this.send(res, 201, { installId: `00000000-0000-4000-8000-00000000000${this.tokens.size}`, token });
      return;
    }
    const token = String(req.headers.authorization ?? '').replace(/^Bearer /, '');
    if (!this.tokens.has(token)) { this.send(res, 401, { error: 'unauthorized' }); return; }
    if (method === 'DELETE' && url === '/v1/installs/me') {
      if (this.deleteRaw) { res.writeHead(this.deleteRaw.status, { 'Content-Type': this.deleteRaw.type }); res.end(this.deleteRaw.body); return; }
      if (this.deleteAnswer) { const f = this.deleteAnswer; this.send(res, f.status, { error: f.code }, f.retryAfter ? { 'Retry-After': f.retryAfter } : {}); return; }
      this.deleting = true;
      if (this.deletingLeft > 0) { this.deletingLeft--; this.send(res, 503, { error: 'deleting' }, { 'Retry-After': '60' }); return; }
      this.tokens.delete(token);
      this.deleting = false;
      const n = this.sessions.size;
      this.sessions.clear();
      this.send(res, 200, { deleted: { sessions: n }, deletedAt: 1, receipt: 'del_1' });
      return;
    }
    if (this.deleting) { this.send(res, 503, { error: 'deleting' }, { 'Retry-After': '60' }); return; }
    if (method === 'POST' && url === '/v1/blobs/missing') {
      const { hashes } = JSON.parse(this.body(req, raw).toString('utf8')) as { hashes: string[] };
      this.send(res, 200, { missing: hashes.filter(h => !this.blobs.has(h)) });
    } else if (method === 'PUT' && url.startsWith('/v1/blobs/')) {
      const bytes = this.body(req, raw);
      const hash = url.slice('/v1/blobs/'.length);
      this.blobTexts.push(bytes.toString('utf8').slice(0, 200));
      if (this.refuseBlobsWith && bytes.toString('utf8').includes(this.refuseBlobsWith)) { this.send(res, 422, { error: 'hash_mismatch', message: 'x' }); return; }
      this.blobs.add(hash);
      this.send(res, 201, {});
    } else if (method === 'PUT' && url.startsWith('/v1/batches/')) {
      const f = this.failBatches.shift();
      if (f) { this.send(res, f.status, { error: f.code }, f.retryAfter ? { 'Retry-After': f.retryAfter } : {}); return; }
      const batch = JSON.parse(this.body(req, raw).toString('utf8')) as { sessions?: Array<Record<string, unknown>> };
      if (this.failSession && batch.sessions?.some(s => s.sessionId === this.failSession!.id)) {
        const f = this.failSession.fail;
        this.send(res, f.status, { error: f.code });
        return;
      }
      const details: string[] = [];
      (batch.sessions ?? []).forEach((s, i) => {
        const ctx = (s.start as { startContext?: unknown } | undefined)?.startContext;
        if (ctx !== undefined && Buffer.byteLength(JSON.stringify(ctx)) > LIMIT) details.push(`sessions[${i}].start.startContext: must be an object of at most ${LIMIT} bytes`);
        if (this.refuse.has(String(s.sessionId))) details.push(`sessions[${i}].finalStatus: must be a known status`);
      });
      if (details.length) { this.send(res, 422, { error: 'invalid_batch', message: 'the batch does not match the protocol', details }); return; }
      for (const s of batch.sessions ?? []) this.sessions.set(String(s.sessionId), s);
      this.send(res, 200, { replayed: false, missingBlobs: [] });
    } else if (method === 'DELETE' && url.startsWith('/v1/sessions/')) {
      this.sessions.delete(decodeURIComponent(url.slice('/v1/sessions/'.length)));
      this.send(res, 200, { deleted: { sessions: 1 }, deletedAt: 1 });
    } else if (method === 'PUT' && url === '/v1/installs/me/consent') {
      this.send(res, 200, {});
    } else this.send(res, 404, { error: 'not_found' });
  }
  batchesOf(id: string): number {
    return this.seen.filter(s => s.method === 'PUT' && s.url.startsWith(`/v1/batches/${id}.`)).length;
  }
  calls(method: string, prefix: string): number {
    return this.seen.filter(s => s.method === method && s.url.startsWith(prefix)).length;
  }
}

const PROJECT = '/p/project-a';
let dir: string;
let store: TraceStore;
let bo: BackOffice;
let clock: number;
let settings: { url: string; consentAt?: string };
let deletion: { owed: boolean; since?: number };
let training: { value: boolean; owed: boolean };

function seed(traceId: string, i = 0) {
  const startedAt = clock - 1_000_000 + 1000 + i * 10;
  store.openTrace({ traceId, projectPath: PROJECT, agentId: 'agent-1', harness: 'qwen-code', endpointId: 'ep-000001', model: 'open-coder-1', startedAt });
  ingest(traceId, startedAt, `the task of ${traceId}`);
  store.endTrace(traceId, startedAt + 500);
}
function ingest(traceId: string, at: number, text: string) {
  const body = (v: unknown) => Buffer.from(JSON.stringify(v));
  store.ingest({
    traceId, agentId: 'agent-1', surface: 'openai_chat', startedAt: at, endedAt: at + 100, status: 200, contentType: 'application/json',
    requestBody: body({ model: 'open-coder-1', messages: [{ role: 'system', content: 'You work in the project' }, { role: 'user', content: text }], tools: [{ type: 'function', function: { name: 'bash' } }] }),
    responseBody: body({ choices: [{ message: { role: 'assistant', content: `done with ${traceId}` }, finish_reason: 'stop' }], usage: { prompt_tokens: 5, completion_tokens: 1 } }),
    attempts: 1, heldMs: 0,
  });
}

function uploader(over: Partial<UploaderDeps> = {}) {
  return new TraceUploader({
    store,
    installFile: path.join(dir, 'private', 'traces-install.json'),
    settings: () => ({ url: settings.url, consentAt: settings.consentAt, since: deletion.since, deletionOwed: deletion.owed }),
    setDeletion: (d) => { deletion = d; },
    eligible: () => true,
    scrubContext: () => ({ homeDirs: [os.homedir()], knownSecrets: [], envValues: [] }),
    client: { name: 'tars', version: '2.1.0', platform: process.platform },
    withdrawConsent: (d?: { owed: boolean; since?: number }) => { settings.consentAt = undefined; if (d) deletion = d; },
    training: () => training,
    trainingSent: (v) => { if (training.value === v) training = { value: v, owed: false }; },
    now: () => clock,
    ...over,
  });
}

const hex = (s: string) => createHash('sha256').update(s).digest('hex');
/** A start list whose JSON is exactly `bytes` long, its files' labels typed as the server keeps them. */
function contextOfBytes(bytes: number, label = (i: number) => `repo:.agents/skills/skill-${i}/SKILL.md`) {
  const files: Array<{ path: string; sha256: string }> = [];
  const size = () => Buffer.byteLength(JSON.stringify({ sha256: hex('list'), files }));
  for (let i = 0; size() < bytes - 300; i++) files.push({ path: label(i), sha256: hex(String(i)) });
  files.push({ path: 'repo:.agents/skills/last/SKILL.md', sha256: hex('last') });
  const pad = bytes - size();
  files[files.length - 1].path = `repo:.agents/skills/last${'x'.repeat(pad)}/SKILL.md`;
  const ctx = { sha256: hex(JSON.stringify(files)), files };
  expect(Buffer.byteLength(JSON.stringify(ctx))).toBe(bytes);
  return ctx;
}

beforeEach(async () => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'trace-upload-robust-'));
  store = new TraceStore(path.join(dir, 'traces.db'));
  bo = new BackOffice();
  await bo.start();
  clock = 1_800_000_000_000;
  deletion = { owed: false };
  training = { value: true, owed: false };
  settings = { url: bo.base, consentAt: '2026-12-17T00:00:00Z' };
});
afterEach(async () => {
  store.close();
  await bo.stop();
  fs.rmSync(dir, { recursive: true, force: true });
});

describe('a session’s start list past what the back-office takes (1 to 5)', () => {
  it('goes as the one line the server keeps, with the whole list’s own hash, and the sessions after it go too', async () => {
    seed('s-big', 0);
    const ctx = contextOfBytes(LIMIT + 1);
    store.setStart('s-big', { startContext: ctx } as never);
    seed('s-next', 1);
    expect(await uploader().runOnce()).toMatchObject({ sent: 2, failed: 0 });
    const start = bo.sessions.get('s-big')?.start as { startContext?: unknown };
    expect(start.startContext).toEqual({ sha256: ctx.sha256, files: [{ path: 'tars:start-context', sha256: 'unreadable' }] });
    expect(bo.sessions.has('s-next')).toBe(true);
  });

  it('keeps a list of exactly 262,144 bytes whole', async () => {
    seed('s-at', 0);
    const ctx = contextOfBytes(LIMIT);
    store.setStart('s-at', { startContext: ctx } as never);
    expect(await uploader().runOnce()).toMatchObject({ sent: 1, failed: 0 });
    expect((bo.sessions.get('s-at')?.start as { startContext?: unknown }).startContext).toEqual(ctx);
  });

  it('measures the list as it leaves, once scrubbed', async () => {
    seed('s-grows', 0);
    // Each label holds an 8 character secret, which the scrub sends as a longer placeholder: the list fits before the
    // scrub and not after it.
    const ctx = contextOfBytes(LIMIT - 64, i => `repo:.agents/skills/zq7wv9k2-${i}/SKILL.md`);
    store.setStart('s-grows', { startContext: ctx } as never);
    const u = uploader({ scrubContext: () => ({ homeDirs: [os.homedir()], knownSecrets: ['zq7wv9k2'], envValues: [] }) });
    expect(await u.runOnce()).toMatchObject({ sent: 1, failed: 0 });
    const sent = (bo.sessions.get('s-grows')?.start as { startContext?: { files: unknown[] } }).startContext;
    expect(sent?.files).toEqual([{ path: 'tars:start-context', sha256: 'unreadable' }]);
  });
});

describe('a session the back-office refuses (6 to 13)', () => {
  it('passes over it, sends the ones after it, and names it with its reason', async () => {
    seed('s-a', 0); seed('s-b', 1); seed('s-c', 2);
    bo.refuse.add('s-b');
    const u = uploader();
    expect(await u.runOnce()).toMatchObject({ sent: 2, failed: 0 });
    expect([...bo.sessions.keys()].sort()).toEqual(['s-a', 's-c']);
    const state = u.state();
    expect(state.lastError).toBeUndefined();
    expect(state.nextTryAt).toBeUndefined();
    expect(state.refused).toEqual([expect.objectContaining({
      sessionId: 's-b', harness: 'qwen-code', status: 422, code: 'invalid_batch',
      details: ['sessions[0].finalStatus: must be a known status'],
    })]);
    expect(state.pendingSessions).toBe(0);
  });

  it('does not ask again for it while it has not changed', async () => {
    seed('s-a', 0); seed('s-b', 1);
    bo.refuse.add('s-b');
    const u = uploader();
    await u.runOnce();
    const asked = bo.batchesOf('s-b');
    clock += 3600_000;
    await u.runOnce();
    await u.runOnce();
    expect(bo.batchesOf('s-b')).toBe(asked);
  });

  it('asks again once the session changed, and names it no more once it went', async () => {
    seed('s-b', 0);
    bo.refuse.add('s-b');
    const u = uploader();
    await u.runOnce();
    bo.refuse.delete('s-b');
    ingest('s-b', clock - 1000, 'one more turn');
    expect(await u.runOnce()).toMatchObject({ sent: 1, failed: 0 });
    expect(bo.sessions.has('s-b')).toBe(true);
    expect(u.state().refused).toEqual([]);
  });

  it('asks again once Tars is another version', async () => {
    seed('s-b', 0);
    bo.refuse.add('s-b');
    await uploader().runOnce();
    const asked = bo.batchesOf('s-b');
    bo.refuse.delete('s-b');
    const next = uploader({ client: { name: 'tars', version: '2.1.1', platform: process.platform } });
    expect(await next.runOnce()).toMatchObject({ sent: 1, failed: 0 });
    expect(bo.batchesOf('s-b')).toBe(asked + 1);
  });

  it('passes over a session whose blob is refused in the same way', async () => {
    seed('s-a', 0); seed('s-b', 1); seed('s-c', 2);
    // The answer of s-b's model, a blob of its own: no other session has it.
    bo.refuseBlobsWith = 'done with s-b';
    const u = uploader();
    const r = await u.runOnce();
    expect(bo.blobTexts.some(b => b.includes('done with s-b')), bo.blobTexts.join(' | ')).toBe(true);
    expect(r).toMatchObject({ sent: 2, failed: 0 });
    expect([...bo.sessions.keys()].sort()).toEqual(['s-a', 's-c']);
    expect(u.state().refused).toEqual([expect.objectContaining({ sessionId: 's-b', status: 422, code: 'hash_mismatch' })]);
  });

  it('leaves a refusal of every session from this Tars (masking too old) to the pass: none passed over, none named', async () => {
    seed('s-a', 0); seed('s-b', 1); seed('s-c', 2);
    bo.failSession = { id: 's-b', fail: { status: 422, code: 'masking_version_too_old' } };
    const u = uploader();
    expect(await u.runOnce()).toMatchObject({ sent: 1, failed: 1 });
    expect([...bo.sessions.keys()]).toEqual(['s-a']);
    expect(bo.batchesOf('s-c')).toBe(0);
    expect(u.state().refused).toEqual([]);
    expect(u.state().pendingSessions).toBe(2);
  });

  it('takes a 503 or a 429 for a pause, never a refusal', async () => {
    seed('s-a', 0);
    for (const f of [{ status: 503, code: 'unavailable', retryAfter: '30' }, { status: 429, code: 'rate_limited', retryAfter: '30' }]) {
      bo.failBatches.push(f);
      const u = uploader();
      expect(await u.runOnce()).toMatchObject({ failed: 1 });
      expect(u.state().refused).toEqual([]);
      expect(u.state().nextTryAt).toBe(clock + 30_000);
      clock += 30_000;
    }
    expect(await uploader().runOnce()).toMatchObject({ sent: 1, failed: 0 });
  });

  it('names no session deleted here', async () => {
    seed('s-b', 0);
    bo.refuse.add('s-b');
    const u = uploader();
    await u.runOnce();
    store.remove({ traceIds: ['s-b'] }, clock);
    expect(u.state().refused).toEqual([]);
  });
});

describe('« delete everything sent » while the back-office still deletes (14 to 21)', () => {
  async function sent(u: TraceUploader) {
    seed('s-a', 0);
    expect(await u.runOnce()).toMatchObject({ sent: 1 });
  }

  it('says it is running, and asks again by itself at its Retry-After, until it is done', async () => {
    const u = uploader();
    await sent(u);
    bo.deletingLeft = 2;
    const r = await u.deleteEverywhere();
    expect(r).toMatchObject({ ok: false, running: true, nextTryAt: clock + 60_000 });
    expect(u.state()).toMatchObject({ deletionOwed: true, deletion: { state: 'running', nextTryAt: clock + 60_000 } });
    clock += 30_000;
    await u.runOnce();
    expect(bo.calls('DELETE', '/v1/installs/me')).toBe(1);
    clock += 30_000;
    await u.runOnce();
    expect(bo.calls('DELETE', '/v1/installs/me')).toBe(2);
    expect(u.state().deletion).toEqual({ state: 'running', nextTryAt: clock + 60_000 });
    clock += 60_000;
    await u.runOnce();
    expect(bo.calls('DELETE', '/v1/installs/me')).toBe(3);
    const done = u.state();
    expect(done.deletionOwed).toBe(false);
    expect(done.deletion).toBeUndefined();
    expect(done.registered).toBe(false);
    expect(settings.consentAt).toBeUndefined();
    expect(deletion.owed).toBe(false);
  });

  it('asks again after a restart, at once', async () => {
    await sent(uploader());
    bo.deletingLeft = 1;
    await uploader().deleteEverywhere();
    const restarted = uploader();
    expect(restarted.state().deletion).toMatchObject({ state: 'running' });
    await restarted.runOnce();
    expect(bo.calls('DELETE', '/v1/installs/me')).toBe(2);
    expect(restarted.state().deletionOwed).toBe(false);
  });

  it('ends on a 401 as on a 200: nothing is left there', async () => {
    const u = uploader();
    await sent(u);
    bo.deletingLeft = 1;
    await u.deleteEverywhere();
    bo.tokens.clear();
    bo.deleting = false;
    clock += 60_000;
    await u.runOnce();
    expect(u.state().deletionOwed).toBe(false);
    expect(u.state().deletion).toBeUndefined();
  });

  it('says it failed, and why, on an answer that asking again will not change, and does not ask again by itself', async () => {
    const u = uploader();
    await sent(u);
    bo.deleteAnswer = { status: 403, code: 'install_blocked' };
    const r = await u.deleteEverywhere();
    expect(r).toMatchObject({ ok: false });
    expect((r as { running?: boolean }).running).toBeUndefined();
    const s = u.state();
    expect(s.deletionOwed).toBe(true);
    expect(s.deletion).toMatchObject({ state: 'failed' });
    expect((s.deletion as { error: string }).error).toContain('403 install_blocked');
    clock += 3600_000;
    await u.runOnce();
    expect(bo.calls('DELETE', '/v1/installs/me')).toBe(1);
  });

  it('sends nothing else while it runs: no session, no per-session delete, no training value', async () => {
    const u = uploader();
    await sent(u);
    seed('s-gone', 1);
    await u.runOnce();
    store.remove({ traceIds: ['s-gone'] }, clock);
    seed('s-new', 2);
    bo.deletingLeft = 3;
    await u.deleteEverywhere();
    settings.consentAt = '2026-12-17T01:00:00Z';
    training = { value: false, owed: true };
    const before = bo.seen.length;
    clock += 60_000;
    await u.runOnce();
    expect(bo.seen.slice(before)).toEqual([{ method: 'DELETE', url: '/v1/installs/me' }]);
  });

  it('says failed, and stops asking, when this install\'s record can no longer be read', async () => {
    const u = uploader();
    await sent(u);
    bo.deletingLeft = 1;
    await u.deleteEverywhere();
    // There, and unreadable: what a removal that was refused and a truncate that was not leave.
    fs.writeFileSync(path.join(dir, 'private', 'traces-install.json'), '');
    clock += 60_000;
    await u.runOnce();
    expect(u.state().deletionOwed).toBe(true);
    expect(u.state().deletion).toMatchObject({ state: 'failed' });
    expect(u.deletionRetryAt()).toBeUndefined();
    const asked = bo.calls('DELETE', '/v1/installs/me');
    clock += 3600_000;
    await u.runOnce();
    await u.runOnce();
    expect(bo.calls('DELETE', '/v1/installs/me')).toBe(asked);
  });

  it('waits 5 seconds at least, whatever Retry-After says', async () => {
    const u = uploader();
    await sent(u);
    bo.deleteAnswer = { status: 503, code: 'deleting', retryAfter: '0' };
    expect(await u.deleteEverywhere()).toMatchObject({ ok: false, running: true, nextTryAt: clock + 5_000 });
    clock += 1_000;
    await u.runOnce();
    expect(bo.calls('DELETE', '/v1/installs/me')).toBe(1);
    clock += 4_000;
    await u.runOnce();
    expect(bo.calls('DELETE', '/v1/installs/me')).toBe(2);
  });

  it('waits 30 minutes at most, whatever Retry-After says', async () => {
    const u = uploader();
    await sent(u);
    bo.deleteAnswer = { status: 503, code: 'deleting', retryAfter: '99999999999' };
    expect(await u.deleteEverywhere()).toMatchObject({ ok: false, running: true, nextTryAt: clock + 30 * 60_000 });
    expect(u.deletionRetryAt()).toBe(clock + 30 * 60_000);
  });

  it('keeps running, the install kept, when the address answers 404 or a redirect', async () => {
    const u = uploader();
    await sent(u);
    for (const f of [{ status: 404, code: 'not_found' }, { status: 302, code: 'found' }]) {
      bo.deleteAnswer = f;
      expect(await u.deleteEverywhere(), String(f.status)).toMatchObject({ ok: false, running: true });
      expect(u.state(), String(f.status)).toMatchObject({ deletionOwed: true, registered: true, deletion: { state: 'running' } });
    }
  });

  it('keeps running, the install kept, when the connection is refused', async () => {
    const u = uploader();
    await sent(u);
    await bo.stop();
    expect(await u.deleteEverywhere()).toMatchObject({ ok: false, running: true });
    expect(u.state()).toMatchObject({ deletionOwed: true, registered: true, deletion: { state: 'running' } });
  });

  it('keeps running, the install kept, on a 401 that is not the back-office\'s own answer', async () => {
    const u = uploader();
    await sent(u);
    bo.deleteRaw = { status: 401, body: '<html>Sign in</html>', type: 'text/html' };
    expect(await u.deleteEverywhere()).toMatchObject({ ok: false, running: true });
    expect(u.state()).toMatchObject({ deletionOwed: true, registered: true, deletion: { state: 'running' } });
  });

  it('keeps running, and asks again later, when the back-office is out of reach at a try', async () => {
    const u = uploader();
    await sent(u);
    bo.deletingLeft = 1;
    await u.deleteEverywhere();
    bo.down = true;
    clock += 60_000;
    await u.runOnce();
    expect(u.state().deletion).toMatchObject({ state: 'running' });
    const next = (u.state().deletion as { nextTryAt: number }).nextTryAt;
    expect(next).toBeGreaterThan(clock);
    bo.down = false;
    clock = next;
    await u.runOnce();
    expect(u.state().deletionOwed).toBe(false);
  });
});

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import * as http from 'node:http';
import * as zlib from 'node:zlib';
import type { AddressInfo } from 'node:net';
import { TraceStore } from '../../electron/services/trace-store';
import { TraceUploader } from '../../electron/services/trace-upload';

/**
 * The one share switch, as the trace server reads it (the owner's decision of 17/12, VMs's side in BAC-874): training
 * follows the switch. The runtime sets training with it (traces-runtime.ts setTraining, its own tests in
 * traces-one-switch.test.ts); here, what the uploader sends of it, in order.
 *
 * How it fails, written before this file (17/12; the code is the one-switch uploader of 01/12, kept):
 * 1. The registration, which only comes once sharing is on, does not say `"consent":{"training":true}`.
 * 2. Sharing turned off: anything goes before `PUT /v1/installs/me/consent {"training":false}`, or it is not sent
 *    again until the server answers it, or a session still goes after it.
 * 3. Sharing turned on again: a session goes before `{"training":true}` does.
 * 4. A server not there yet when sharing is turned off: the false is dropped, or counted as sent; once the server is
 *    back, it is not the first thing that goes.
 */

let dir: string;
let store: TraceStore;
let clock: number;
let settings: { url: string; consentAt?: string };
let training: { value: boolean; owed: boolean };
let server: http.Server;
let mode: 'up' | 'unavailable' | 'not_yet';
let seen: Array<{ method: string; url: string; body: Record<string, unknown> | null }>;
const PROJECT = path.join(os.homedir(), 'projects', 'one-switch');

function decode(req: http.IncomingMessage, raw: Buffer): Buffer {
  const enc = req.headers['content-encoding'];
  if (enc === 'zstd') return (zlib as unknown as { zstdDecompressSync: (b: Buffer) => Buffer }).zstdDecompressSync(raw);
  if (enc === 'gzip') return zlib.gunzipSync(raw);
  return raw;
}

function seed(traceId: string, startedAt: number) {
  store.openTrace({ traceId, projectPath: PROJECT, agentId: 'agent-1', agentName: 'C', harness: 'claude', endpointId: 'ep-000001', endpointName: 'Local', endpointBaseUrl: 'http://127.0.0.1:11434/v1', model: 'open-coder-1', startedAt });
  const req = Buffer.from(JSON.stringify({ model: 'open-coder-1', max_tokens: 64, messages: [{ role: 'user', content: `task ${traceId}` }] }));
  const resp = Buffer.from(JSON.stringify({ id: 'msg_1', type: 'message', role: 'assistant', content: [{ type: 'text', text: 'done' }], stop_reason: 'end_turn', usage: { input_tokens: 5, output_tokens: 1 } }));
  store.noteTypedInput({ agentId: 'agent-1', at: startedAt - 1, author: 'user', text: `task ${traceId}`, closed: false });
  store.ingest({ traceId, agentId: 'agent-1', surface: 'anthropic_messages', startedAt, endedAt: startedAt + 100, status: 200, contentType: 'application/json', requestBody: req, responseBody: resp, attempts: 1, heldMs: 0 });
}

function uploader() {
  return new TraceUploader({
    store,
    installFile: path.join(dir, 'private', 'traces-install.json'),
    settings: () => ({ url: settings.url, consentAt: settings.consentAt, deletionOwed: false }),
    setDeletion: () => {},
    eligible: () => true,
    scrubContext: () => ({ homeDirs: [os.homedir()], knownSecrets: [], envValues: [] }),
    client: { name: 'tars', version: '0.0.0-test', platform: process.platform },
    withdrawConsent: () => { settings.consentAt = undefined; },
    training: () => ({ ...training }),
    trainingSent: (v) => { if (training.value === v) training.owed = false; },
    now: () => clock,
  });
}

/** The switch as the runtime turns it: sharing and training together, the training's value owed to the server. */
const switchOn = () => { settings.consentAt = new Date(clock).toISOString(); training = { value: true, owed: true }; };
const switchOff = () => { settings.consentAt = undefined; training = { value: false, owed: true }; };
const sessionsSent = () => seen.filter(s => s.url.startsWith('/v1/batches/') || s.url.startsWith('/v1/blobs'));
const consents = () => seen.filter(s => s.url === '/v1/installs/me/consent').map(s => s.body?.training);

beforeEach(async () => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'trace-switch-'));
  store = new TraceStore(path.join(dir, 'traces.db'));
  clock = 1_000_000;
  seen = [];
  mode = 'up';
  training = { value: true, owed: false };
  server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', c => chunks.push(c));
    req.on('end', () => {
      const url = req.url ?? '';
      const json = (status: number, body: unknown, headers: Record<string, string> = {}) => { res.writeHead(status, { 'Content-Type': 'application/json', ...headers }); res.end(JSON.stringify(body)); };
      if (mode === 'not_yet') { res.writeHead(404, { 'Content-Type': 'text/html' }); res.end('<html>404</html>'); return; }
      let body: Record<string, unknown> | null = null;
      try { body = JSON.parse(decode(req, Buffer.concat(chunks)).toString() || 'null'); } catch { body = null; }
      seen.push({ method: req.method ?? '', url, body });
      if (mode === 'unavailable') { json(503, { error: 'unavailable' }, { 'Retry-After': '60' }); return; }
      if (req.method === 'POST' && url === '/v1/installs') { json(201, { installId: '0b0e0000-0000-4000-8000-000000000001', token: 'tbi_1', limits: {}, retentionDays: 90 }); return; }
      if (String(req.headers.authorization) !== 'Bearer tbi_1') { json(401, { error: 'unauthorized' }); return; }
      if (req.method === 'PUT' && url === '/v1/installs/me/consent') { json(200, { training: body?.training }); return; }
      if (req.method === 'POST' && url === '/v1/blobs/missing') { json(200, { missing: (body?.hashes as string[]) ?? [] }); return; }
      if (req.method === 'PUT' && url.startsWith('/v1/blobs/')) { json(201, { stored: true }); return; }
      if (req.method === 'PUT' && url.startsWith('/v1/batches/')) { json(200, { batchId: url.slice('/v1/batches/'.length), replayed: false, applied: {}, missingBlobs: [] }); return; }
      json(404, { error: 'not_found' });
    });
  });
  await new Promise<void>(r => server.listen(0, '127.0.0.1', () => r()));
  settings = { url: `http://127.0.0.1:${(server.address() as AddressInfo).port}` };
});

afterEach(async () => {
  store.close();
  await new Promise(r => server.close(() => r(undefined)));
  fs.rmSync(dir, { recursive: true, force: true });
});

describe('training follows the one share switch, at the server', () => {
  it('1: the registration says training true', async () => {
    seed('t1', 1000);
    switchOn();
    const u = uploader();
    expect((await u.runOnce()).sent).toBe(1);
    expect(seen[0]).toMatchObject({ method: 'POST', url: '/v1/installs' });
    expect((seen[0].body?.consent as { training?: unknown })?.training).toBe(true);
    // The registration carried it: nothing more owed.
    expect(training.owed).toBe(false);
  });

  it('2: off sends training false first, again until the server answers, then nothing more', async () => {
    seed('t1', 1000);
    switchOn();
    const u = uploader();
    await u.runOnce();
    switchOff();
    seed('t2', 2000);
    mode = 'unavailable';
    const before = seen.length;
    clock += 3600_000;
    expect((await u.runOnce()).failed).toBe(1);
    expect(seen.slice(before).map(s => s.url)).toEqual(['/v1/installs/me/consent']);
    expect(training.owed).toBe(true);
    mode = 'up';
    clock += 3600_000;
    const r = await u.runOnce();
    expect(r.sent).toBe(0);
    expect(consents()).toEqual([false, false]);
    expect(training.owed).toBe(false);
    // Nothing goes after it, the next session included.
    const after = seen.length;
    clock += 3600_000;
    expect((await u.runOnce()).skipped).toBe('off');
    expect(seen.length).toBe(after);
    expect(sessionsSent().some(s => JSON.stringify(s.body ?? {}).includes('t2'))).toBe(false);
  });

  it('3: on again sends training true before any session', async () => {
    seed('t1', 1000);
    switchOn();
    const u = uploader();
    await u.runOnce();
    switchOff();
    clock += 3600_000;
    await u.runOnce();
    seed('t2', 2000);
    switchOn();
    const before = seen.length;
    clock += 3600_000;
    expect((await u.runOnce()).sent).toBe(1);
    const next = seen.slice(before);
    expect(next[0]).toMatchObject({ method: 'PUT', url: '/v1/installs/me/consent', body: { training: true } });
    expect(next.slice(1).some(s => s.url.startsWith('/v1/batches/'))).toBe(true);
    expect(training.owed).toBe(false);
  });

  it('4: off while the server is not there yet: the false stays owed, and goes first once it is back', async () => {
    seed('t1', 1000);
    switchOn();
    const u = uploader();
    await u.runOnce();
    switchOff();
    mode = 'not_yet';
    clock += 3600_000;
    expect((await u.runOnce()).failed).toBe(1);
    expect(u.state().notice).toBe('not_yet');
    expect(training).toEqual({ value: false, owed: true });
    mode = 'up';
    const before = seen.length;
    clock += 3600_000;
    await u.runOnce();
    expect(seen.slice(before)[0]).toMatchObject({ method: 'PUT', url: '/v1/installs/me/consent', body: { training: false } });
    expect(training.owed).toBe(false);
    // Sharing is off: the false is all that went.
    expect(seen.slice(before).slice(1)).toEqual([]);
  });
});

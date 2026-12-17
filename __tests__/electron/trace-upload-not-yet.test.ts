import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import * as http from 'node:http';
import * as net from 'node:net';
import type { AddressInfo } from 'node:net';
import { TraceStore } from '../../electron/services/trace-store';
import { TraceUploader, type UploaderDeps } from '../../electron/services/trace-upload';

/**
 * A trace server that is not there yet (VMs, 17/12, for 2.1.0): the default address names a server that is not
 * installed today. Until it is, it answers with no valid certificate, or not at all, or with a page that is not the
 * server's. The real server never answers 401 for a fault (its design, « never 401 for a fault »: 503 with
 * Retry-After); its 401 is `{"error":"unauthorized"}` to a call that presents an install's token, and means that
 * install is deleted. Anything else is « not yet ».
 *
 * How it fails, written before the code (17/12):
 * 1. A TLS failure, a refused connection or a 404 turns sharing off (the consent withdrawn), drops the install, says
 *    the back-office forgot this Tars, or loses a session; or it is retried at once in a loop instead of later.
 * 2. The registration is not tried again later, by the same backoff, after one of those; or the window is not told
 *    it is « not yet » (an error code it cannot word).
 * 3. A 401 that is not the real server's turns sharing off: one answered to the registration (no install token was
 *    presented, so no install of ours can be meant), or one whose body is not the server's `{"error":"unauthorized"}`
 *    (a placeholder's page).
 * 4. A registration answered 2xx without an install id and a token (a placeholder's page) is kept as an install.
 * 5. Something goes anywhere but the address set: a redirect followed, or a second host asked.
 * 6. The real server's 401, to a call with this install's token, no longer means the install is deleted.
 */

let dir: string;
let store: TraceStore;
let clock: number;
let withdrawn: number;
let settings: { url: string; consentAt?: string };
const servers: Array<http.Server | net.Server> = [];
const PROJECT = path.join(os.homedir(), 'projects', 'not-yet');

function seed(traceId: string, startedAt = 1000) {
  store.openTrace({ traceId, projectPath: PROJECT, agentId: 'agent-1', agentName: 'Q', harness: 'claude', endpointId: 'ep-000001', endpointName: 'Local', endpointBaseUrl: 'http://127.0.0.1:11434/v1', model: 'open-coder-1', startedAt });
  const req = Buffer.from(JSON.stringify({ model: 'open-coder-1', max_tokens: 64, messages: [{ role: 'user', content: 'list the files' }] }));
  const resp = Buffer.from(JSON.stringify({ id: 'msg_1', type: 'message', role: 'assistant', content: [{ type: 'text', text: 'done' }], stop_reason: 'end_turn', usage: { input_tokens: 5, output_tokens: 1 } }));
  store.noteTypedInput({ agentId: 'agent-1', at: startedAt - 1, author: 'user', text: 'list the files', closed: false });
  store.ingest({ traceId, agentId: 'agent-1', surface: 'anthropic_messages', startedAt, endedAt: startedAt + 100, status: 200, contentType: 'application/json', requestBody: req, responseBody: resp, attempts: 1, heldMs: 0 });
}

/** The uploader on `url`, every request it makes recorded in `asked`. */
function uploader(asked: string[], over: Partial<UploaderDeps> = {}) {
  const recording = (async (url: string | URL | Request, init?: RequestInit) => {
    asked.push(String(url));
    return fetch(url, init);
  }) as typeof fetch;
  return new TraceUploader({
    store,
    installFile: path.join(dir, 'private', 'traces-install.json'),
    settings: () => ({ url: settings.url, consentAt: settings.consentAt, deletionOwed: false }),
    setDeletion: () => {},
    eligible: () => true,
    scrubContext: () => ({ homeDirs: [os.homedir()], knownSecrets: [], envValues: [] }),
    client: { name: 'tars', version: '0.0.0-test', platform: process.platform },
    withdrawConsent: () => { withdrawn++; settings.consentAt = undefined; },
    training: () => ({ value: true, owed: false }),
    trainingSent: () => {},
    now: () => clock,
    fetch: recording,
    ...over,
  });
}

async function listen<T extends http.Server | net.Server>(server: T): Promise<number> {
  servers.push(server);
  await new Promise<void>(r => server.listen(0, '127.0.0.1', () => r()));
  return (server.address() as AddressInfo).port;
}

/** A host that takes the connection and answers a TLS hello with plain HTTP: no handshake, as a name with no certificate. */
async function noTls(): Promise<{ url: string; connections: () => number }> {
  let n = 0;
  const port = await listen(net.createServer((socket) => {
    n++;
    socket.once('data', () => socket.end('HTTP/1.1 400 Bad Request\r\nContent-Length: 0\r\n\r\n'));
    socket.on('error', () => {});
  }));
  return { url: `https://127.0.0.1:${port}`, connections: () => n };
}

/** A plain server whose every answer is `answer` (status, content type, body). */
async function answering(answer: { status: number; type: string; body: string; headers?: Record<string, string> }): Promise<string> {
  const port = await listen(http.createServer((req, res) => {
    req.resume();
    req.on('end', () => {
      res.writeHead(answer.status, { 'Content-Type': answer.type, ...(answer.headers ?? {}) });
      res.end(answer.body);
    });
  }));
  return `http://127.0.0.1:${port}`;
}

/** The real server's shape, enough for a registration and a 401 to a token it no longer knows. */
async function realServer(): Promise<{ url: string; forget: () => void }> {
  const tokens = new Set<string>();
  const port = await listen(http.createServer((req, res) => {
    req.resume();
    req.on('end', () => {
      const json = (status: number, body: unknown) => { res.writeHead(status, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(body)); };
      if (req.method === 'POST' && req.url === '/v1/installs') {
        tokens.add('tbi_1');
        json(201, { installId: '0b0e0000-0000-4000-8000-000000000001', token: 'tbi_1', limits: {}, retentionDays: 90 });
        return;
      }
      const token = String(req.headers.authorization ?? '').replace(/^Bearer /, '');
      if (!tokens.has(token)) { json(401, { error: 'unauthorized' }); return; }
      json(503, { error: 'unavailable' });
    });
  }));
  return { url: `http://127.0.0.1:${port}`, forget: () => tokens.clear() };
}

const installFile = () => path.join(dir, 'private', 'traces-install.json');

/** One pass that finds the server not there yet: nothing withdrawn, nothing kept as an install, tried again later. */
async function expectNotYet(u: TraceUploader): Promise<void> {
  const r = await u.runOnce();
  expect(r).toMatchObject({ sent: 0, failed: 1 });
  expect(withdrawn).toBe(0);
  expect(settings.consentAt).toBeDefined();
  expect(fs.existsSync(installFile())).toBe(false);
  const s = u.state();
  expect(s.notice).toBe('not_yet');
  expect(s.registered).toBe(false);
  expect(s.nextTryAt).toBeGreaterThan(clock);
  expect(store.list({}).sessions.map(x => x.traceId)).toEqual(['t1']);
  // Not at once: the next pass before the time waits.
  expect((await u.runOnce()).skipped).toBe('waiting');
}

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'trace-not-yet-'));
  store = new TraceStore(path.join(dir, 'traces.db'));
  clock = 1_000_000;
  withdrawn = 0;
  settings = { url: '', consentAt: '2026-12-17T08:00:00Z' };
  seed('t1');
});

afterEach(async () => {
  store.close();
  for (const s of servers.splice(0)) await new Promise(r => s.close(() => r(undefined)));
  fs.rmSync(dir, { recursive: true, force: true });
});

describe('a trace server that is not there yet', () => {
  it('1 and 2: a refused TLS handshake is « not yet », and the registration is tried again later', async () => {
    const host = await noTls();
    settings.url = host.url;
    const asked: string[] = [];
    const u = uploader(asked);
    await expectNotYet(u);
    expect(host.connections()).toBe(1);
    clock = u.state().nextTryAt! + 1;
    await u.runOnce();
    expect(host.connections()).toBe(2);
    expect(withdrawn).toBe(0);
    expect(asked.every(a => a.startsWith(host.url))).toBe(true);
  });

  it('1 and 2: a refused connection is « not yet »', async () => {
    const port = await listen(net.createServer());
    await new Promise(r => servers.pop()!.close(() => r(undefined)));
    settings.url = `https://127.0.0.1:${port}`;
    await expectNotYet(uploader([]));
  });

  it('1 and 2: a 404, the server\'s JSON or a placeholder\'s page, is « not yet », registration included', async () => {
    for (const answer of [{ status: 404, type: 'application/json', body: '{"error":"not_found"}' }, { status: 404, type: 'text/html', body: '<html>404 Not Found</html>' }]) {
      withdrawn = 0;
      settings.url = await answering(answer);
      await expectNotYet(uploader([]));
    }
  });

  it('3: a 401 to the registration, or a 401 that is a placeholder\'s page, is « not yet »', async () => {
    for (const answer of [{ status: 401, type: 'application/json', body: '{"error":"unauthorized"}' }, { status: 401, type: 'text/html', body: '<html>401 Authorization Required</html>' }]) {
      withdrawn = 0;
      settings.url = await answering(answer);
      await expectNotYet(uploader([]));
    }
  });

  it('3: after a registration, a 401 that is not the server\'s own body does not take the consent back', async () => {
    const real = await realServer();
    settings.url = real.url;
    const u = uploader([]);
    await u.runOnce();
    expect(fs.existsSync(installFile())).toBe(true);
    // The name now answers with someone else's page, a 401 in HTML.
    const placeholder = await answering({ status: 401, type: 'text/html', body: '<html>401</html>' });
    const held = JSON.parse(fs.readFileSync(installFile(), 'utf8'));
    fs.writeFileSync(installFile(), JSON.stringify({ ...held, url: placeholder }));
    settings.url = placeholder;
    clock += 3600_000;
    const r = await u.runOnce();
    expect(r.failed).toBe(1);
    expect(withdrawn).toBe(0);
    expect(u.state().notice).toBe('not_yet');
    expect(fs.existsSync(installFile())).toBe(true);
  });

  it('4: a registration answered 2xx without an install id and a token is no install', async () => {
    settings.url = await answering({ status: 200, type: 'text/html', body: '<html>Welcome</html>' });
    await expectNotYet(uploader([]));
    settings.url = await answering({ status: 201, type: 'application/json', body: '{"installId":"","token":42}' });
    withdrawn = 0;
    await expectNotYet(uploader([]));
  });

  it('5: a redirect is not followed, and nothing goes to another host', async () => {
    const elsewhere = await answering({ status: 201, type: 'application/json', body: '{"installId":"0b0e0000-0000-4000-8000-000000000009","token":"tbi_9"}' });
    settings.url = await answering({ status: 307, type: 'text/plain', body: '', headers: { Location: `${elsewhere}/v1/installs` } });
    const asked: string[] = [];
    await expectNotYet(uploader(asked));
    expect(asked.length).toBeGreaterThan(0);
    expect(asked.every(a => a.startsWith(settings.url))).toBe(true);
  });

  it('6: the real server\'s 401, to this install\'s token, still means the install is deleted', async () => {
    const real = await realServer();
    settings.url = real.url;
    const u = uploader([]);
    await u.runOnce();
    expect(fs.existsSync(installFile())).toBe(true);
    real.forget();
    seed('t2', 2000);
    clock += 3600_000;
    const r = await u.runOnce();
    expect(r.failed).toBe(1);
    expect(withdrawn).toBe(1);
    expect(u.state().notice).toBe('forgotten');
    expect(fs.existsSync(installFile())).toBe(false);
  });
});

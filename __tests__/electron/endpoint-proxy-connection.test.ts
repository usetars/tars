import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import * as crypto from 'node:crypto';
import * as http from 'node:http';
import * as https from 'node:https';
import * as net from 'node:net';
import type { AddressInfo } from 'node:net';
import { createEndpointProxy, startEndpointProxy, stopEndpointProxy, type HoldEvent, type ProxyDeps, type ProxySession } from '../../electron/services/endpoint-proxy';
import type { WireRecord } from '../../electron/services/trace-store';
import { heldPort } from '../setup/held-port';

/**
 * The endpoint proxy's connections, when Tars is held for tens of seconds or the computer has no network for as long.
 * The rule: a connection that fails before one byte of the request has left is made again, within the endpoint's hold
 * ceiling; a request of which a byte has left is never sent again, for it could run and be billed twice. "Has left"
 * is read on the connection, never guessed from the error's name: the same ETIMEDOUT comes from a connection that was
 * never made and from an answer that never came.
 *
 * How it fails, written before the code (25/12):
 *
 * Between a harness and the proxy
 *  1. A kept-alive connection is closed at 6 s of rest (Node's 5 s and its 1 s of grace). Tars held past it runs that
 *     timer before it reads the request that waits on the connection: the harness reads ECONNRESET, for a request Tars
 *     never saw.
 *  2. The harness is told another `Keep-Alive: timeout` than before.
 *  3. The connections kept longer hold the quit: stopping the proxy waits for them.
 *
 * Between the proxy and the endpoint, before a byte of the request has left
 *  4. Tars is held while it connects to a name with two addresses: the 250 ms Node gives an attempt are over before it
 *     looks at the first one, the other address does not answer, and a POST ends on a 502 ETIMEDOUT.
 *  5. No network for tens of seconds: the name does not resolve (ENOTFOUND, EAI_AGAIN) or the connection fails
 *     (ENETDOWN, ENETUNREACH, EHOSTUNREACH, EHOSTDOWN, EADDRNOTAVAIL, ETIMEDOUT, ECONNRESET), and a POST ends at once.
 *  6. The TLS handshake is cut: the TCP connection was made, the request never left, and it is not tried again.
 *  7. The window is not told that the agent waits, or is not told that the wait is over.
 *
 * Once a byte has left
 *  8. A POST is sent again because the error has the name of a failed connection (EHOSTUNREACH, ENETUNREACH, ETIMEDOUT,
 *     on a connection that was up): two generations, billed twice. Over TLS too.
 *  9. A POST on a connection taken back from the pool, which has no connecting step to watch, passes for one that never
 *     left, and is sent again.
 *
 * An endpoint that is really away
 * 10. It is held forever, or past the ceiling; the error does not say why, or holds the key.
 * 11. It takes the connection and never answers the handshake: the request waits with no end.
 * 12. The time given to a connection runs while Tars is held: a connection that was made meanwhile is thrown away.
 * 13. The time given to a connection cuts an answer that takes longer than it.
 * 14. A certificate that is refused is taken for a network failure, and asked again until the ceiling.
 * 15. A harness that hangs up while the proxy connects leaves it connecting.
 *
 * What a request says of its session, chosen as it leaves and never as it came (26/12)
 * 16. Recording turned off while the request is held, for the network or for a pause of the endpoint: the next try still
 *     names the agent and the install (X-Agent-Id, X-Install-Id).
 * 17. The same, turned off while the connection is being made, which can take 30 s: chosen before it, they still go.
 * 18. Sharing turned off, or the install deleted, meanwhile: the ids still go; or the harness's own X-Session-Id, which
 *     Tars's had replaced, does not come back.
 * 19. What tells the ids fails at that moment: the error is thrown out of a connection's event, and ends Tars.
 * 20. A harness sends `Expect: 100-continue`: Node writes the headers before the connection, the ids cannot be added
 *     any more, and the request fails.
 *
 * Where a request may go, read as it leaves and never as it came (26/12)
 * 21. The owner takes back his approval of the endpoint, or removes it, while the request is held: it still goes there
 *     at the next try, with the key; or it is held on until the ceiling; or the harness is not told why; or the window
 *     still says that the agent waits.
 * 22. The same while the connection is being made: the approval was read before it, and the request still goes.
 * 23. The endpoint is approved at another address, or with other headers or another key, meanwhile: the request still
 *     goes to the old address, or with the old headers or key; or it is lost, where the new ones are approved.
 * 24. A request that did not leave because the approval was gone is recorded as one the endpoint failed.
 *
 * The end of the hold (26/12; the PC's run of e2e/model-relay-survives-a-freeze.spec.ts: held 14 s of 40)
 * 25. The next wait would pass the ceiling: the request is given up there, up to 36 s before it, and the harness reads
 *     an error although the endpoint is back before the ceiling.
 * 26. The last try, at the ceiling, is followed by another, or its answer is not passed as it came.
 * 27. The harness is stopped during that last wait: the request goes all the same, or the window still says it waits.
 * 28. The endpoint itself asks for a wait past the ceiling: it is asked sooner than it said.
 */

const SESSION: ProxySession = { token: 'tok-agent-1', traceId: 'trace-01', agentId: 'agent-1', endpointId: 'ep-000001', traced: true };
const KEY = 'real-endpoint-key-123';
/** A name only the tests' own lookup answers. */
const NAME = 'model.test';

/** Holds the event loop, as a long synchronous call does. */
function holdLoop(ms: number): void {
  const until = Date.now() + ms;
  while (Date.now() < until) { /* held */ }
}
const wait = (ms: number) => new Promise<void>(r => setTimeout(r, ms));

// ── A certificate for the TLS endpoint, made for the run: DER by hand, so that no tool and no key in the repo is needed.
const der = (tag: number, ...parts: Buffer[]): Buffer => {
  const body = Buffer.concat(parts);
  const n = body.length;
  const size = n < 0x80 ? [n] : n < 0x100 ? [0x81, n] : [0x82, n >> 8, n & 0xff];
  return Buffer.concat([Buffer.from([tag, ...size]), body]);
};
function selfSigned(): { key: string; cert: string } {
  const { privateKey, publicKey } = crypto.generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
  const seq = (...p: Buffer[]) => der(0x30, ...p);
  const oid = (hex: string) => der(0x06, Buffer.from(hex, 'hex'));
  const ecdsaSha256 = seq(oid('2a8648ce3d040302'));
  const name = seq(der(0x31, seq(oid('550403'), der(0x0c, Buffer.from(NAME)))));
  const validity = seq(der(0x17, Buffer.from('250101000000Z')), der(0x17, Buffer.from('491231235959Z')));
  const altNames = seq(oid('551d11'), der(0x04, seq(der(0x82, Buffer.from(NAME)), der(0x87, Buffer.from([127, 0, 0, 1])))));
  const tbs = seq(
    der(0xa0, der(0x02, Buffer.from([2]))), der(0x02, Buffer.from([1])), ecdsaSha256, name, validity, name,
    publicKey.export({ type: 'spki', format: 'der' }), der(0xa3, seq(altNames)),
  );
  const signed = seq(tbs, ecdsaSha256, der(0x03, Buffer.from([0]), crypto.sign('sha256', tbs, privateKey)));
  const lines = signed.toString('base64').match(/.{1,64}/g)!.join('\n');
  return {
    key: privateKey.export({ type: 'pkcs8', format: 'pem' }).toString(),
    cert: `-----BEGIN CERTIFICATE-----\n${lines}\n-----END CERTIFICATE-----\n`,
  };
}

// ── The endpoint
type Handler = (req: http.IncomingMessage, res: http.ServerResponse, n: number) => void;
interface Endpoint { server: http.Server; port: number; bodies: string[]; connections: number; handler: Handler; onConnection?: (socket: net.Socket, n: number) => void }

async function endpoint(tlsOptions?: https.ServerOptions): Promise<Endpoint> {
  const e = { bodies: [], connections: 0 } as unknown as Endpoint;
  e.handler = (_q, res) => { res.writeHead(200, { 'Content-Type': 'application/json' }); res.end('{"ok":true}'); };
  const listener: http.RequestListener = (req, res) => {
    const chunks: Buffer[] = [];
    req.on('error', () => { /* the connection was cut on purpose */ });
    req.on('data', c => chunks.push(c as Buffer));
    req.on('end', () => { e.bodies.push(Buffer.concat(chunks).toString()); e.handler(req, res, e.bodies.length); });
  };
  e.server = tlsOptions ? https.createServer(tlsOptions, listener) as unknown as http.Server : http.createServer(listener);
  e.server.on('connection', (socket: net.Socket) => { e.connections++; e.onConnection?.(socket, e.connections); });
  await new Promise<void>(r => e.server.listen(0, '127.0.0.1', () => r()));
  e.port = (e.server.address() as AddressInfo).port;
  return e;
}

// ── The names and the proxy's own connections: it uses Node's global agents, whose options reach net.connect.
interface Address { address: string; family: 4 | 6 }
const HERE: Address = { address: '127.0.0.1', family: 4 };
/** Nothing listens there on the endpoint's port. */
const NOT_THERE: Address = { address: '::1', family: 6 };
type Lookup = (host: string, options: unknown, done: (err: Error | null, found?: Address[]) => void) => void;
const agentOptions = [http.globalAgent, https.globalAgent].map(a => (a as unknown as { options: { lookup?: Lookup; ca?: string } }).options);

/** What each look-up of a name answers, the first being 1: an error's code, or addresses and how long Tars is held just after the connection starts. */
function resolveWith(answer: (n: number) => { error?: string; addresses?: Address[]; holdMs?: number }): () => number {
  let looked = 0;
  for (const options of agentOptions) {
    options.lookup = (_host, _options, done) => {
      const a = answer(++looked);
      // From the check phase, so that the timers run before the sockets are read again, as after a long call.
      setImmediate(() => {
        if (a.error) done(Object.assign(new Error(`getaddrinfo ${a.error} ${NAME}`), { code: a.error }));
        else done(null, a.addresses ?? [HERE]);
        if (a.holdMs) holdLoop(a.holdMs);
      });
    };
  }
  return () => looked;
}

let up: Endpoint;
let proxy: http.Server | undefined;
let base: string;
let records: WireRecord[];
let holds: HoldEvent[];
let sleeps: number[];
/** The proxy's clock: only its waits move it. */
let clock: number;

async function startProxy(target: { scheme?: 'http' | 'https'; port?: number; hold?: number } = {}, over: Partial<ProxyDeps> = {}) {
  proxy = createEndpointProxy({
    sessionOf: (t) => (t === SESSION.token ? SESSION : undefined),
    targetOf: () => ({ baseUrl: `${target.scheme ?? 'http'}://${NAME}:${target.port ?? up.port}/v1`, key: KEY, holdMaxSeconds: target.hold ?? 120 }),
    record: (r) => { records.push(r); },
    onHold: (e) => { holds.push(e); },
    sleep: async (ms) => { sleeps.push(ms); clock += ms; },
    now: () => clock,
    ...over,
  });
  await new Promise<void>(r => proxy!.listen(0, '127.0.0.1', () => r()));
  base = `http://127.0.0.1:${(proxy.address() as AddressInfo).port}`;
}

async function post(body = '{"model":"m"}', signal?: AbortSignal) {
  const res = await fetch(`${base}/v1/responses`, { method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${SESSION.token}` }, body, signal });
  return { status: res.status, text: await res.text() };
}
const slept = () => sleeps.reduce((a, b) => a + b, 0);

beforeEach(async () => {
  records = []; holds = []; sleeps = []; clock = 0;
  up = await endpoint();
  resolveWith(() => ({}));
});
afterEach(async () => {
  for (const options of agentOptions) { delete options.lookup; delete options.ca; }
  http.globalAgent.destroy();
  https.globalAgent.destroy();
  for (const server of [proxy, up.server]) {
    if (!server) continue;
    await new Promise(r => { server.close(() => r(undefined)); server.closeAllConnections(); });
  }
  proxy = undefined;
});

describe('a harness\'s connection to the endpoint proxy', () => {
  it('1, 2 and 3: is kept while Tars is held, as told before, and ends when the proxy stops', async () => {
    const port = await heldPort();
    const server = startEndpointProxy(port, { sessionOf: () => undefined, targetOf: () => ({ refused: { status: 403, type: 'test', message: 'none' } }) });
    try {
      if (!server.listening) await new Promise(r => server.once('listening', r));
      const client = net.connect(port, '127.0.0.1');
      let read = '';
      let ended: string | undefined;
      client.on('data', d => { read += d.toString(); });
      client.on('error', (err: NodeJS.ErrnoException) => { ended ??= err.code; });
      client.on('close', () => { ended ??= 'closed'; });
      await new Promise(r => client.once('connect', r));
      // No token is needed: a refusal is an answer, on the same connection.
      const ask = () => client.write('GET /v1/models HTTP/1.1\r\nHost: 127.0.0.1\r\n\r\n');
      const answers = () => read.match(/HTTP\/1\.1 401/g)?.length ?? 0;
      ask();
      await expect.poll(answers).toBe(1);
      expect(read).toMatch(/^Keep-Alive: timeout=5\r$/im);

      // The second request is written, then Tars is held past the 6 s, and only then can it read it.
      await new Promise<void>(r => setImmediate(() => { ask(); holdLoop(6_500); r(); }));
      await expect.poll(() => ended ?? answers(), { timeout: 3_000 }).toBe(2);

      const stoppedAt = Date.now();
      stopEndpointProxy();
      await expect.poll(() => ended, { timeout: 2_000 }).toBeDefined();
      expect(Date.now() - stoppedAt).toBeLessThan(2_000);
    } finally {
      stopEndpointProxy();
    }
  }, 30_000);
});

describe('a connection that fails before a byte of the request has left', () => {
  it('4: is made again after Tars was held while connecting, and the request arrives once', async () => {
    const looked = resolveWith(n => (n === 1 ? { addresses: [HERE, NOT_THERE], holdMs: 600 } : {}));
    await startProxy();
    const r = await post('{"model":"m","held":1}');
    expect(r).toEqual({ status: 200, text: '{"ok":true}' });
    expect(looked()).toBe(2);
    expect(up.bodies).toEqual(['{"model":"m","held":1}']);
    expect(holds[0]).toMatchObject({ lastError: 'ETIMEDOUT', attempts: 1 });
  });

  it('5 and 7: is made again until the network is back, tens of seconds later, and the window is told', async () => {
    resolveWith(() => (clock < 40_000 ? { error: 'ENOTFOUND' } : {}));
    await startProxy();
    const r = await post();
    expect(r.status).toBe(200);
    expect(slept()).toBeGreaterThanOrEqual(40_000);
    expect(slept()).toBeLessThanOrEqual(120_000);
    expect(up.bodies).toHaveLength(1);
    expect(holds[0]).toMatchObject({ agentId: 'agent-1', lastError: 'ENOTFOUND', giveUpAt: 120_000 });
    expect(holds[holds.length - 1]).toMatchObject({ agentId: 'agent-1', cleared: true });
    await expect.poll(() => records.length).toBe(1);
    expect(records[0]).toMatchObject({ status: 200, attempts: sleeps.length + 1, heldMs: slept() });
  });

  it.each(['EAI_AGAIN', 'ENETDOWN', 'ENETUNREACH', 'EHOSTUNREACH', 'EHOSTDOWN', 'EADDRNOTAVAIL', 'ETIMEDOUT', 'ECONNRESET', 'ECONNREFUSED'])('5: is made again on %s', async (error) => {
    resolveWith(n => (n === 1 ? { error } : {}));
    await startProxy();
    expect((await post()).status).toBe(200);
    expect(sleeps).toHaveLength(1);
    expect(up.bodies).toHaveLength(1);
  });

  it('6: is made again when the TLS handshake was cut, and the request arrives once', async () => {
    const tls = selfSigned();
    const secure = await endpoint(tls);
    try {
      agentOptions[1].ca = tls.cert;
      secure.onConnection = (socket, n) => { if (n === 1) socket.destroy(); };
      await startProxy({ scheme: 'https', port: secure.port });
      expect(await post()).toEqual({ status: 200, text: '{"ok":true}' });
      expect(secure.connections).toBe(2);
      expect(secure.bodies).toHaveLength(1);
    } finally {
      await new Promise(r => { secure.server.close(() => r(undefined)); secure.server.closeAllConnections(); });
    }
  });
});

describe('a request of which a byte has left', () => {
  /** Ends the proxy's own connection to the endpoint with this error, once the endpoint has the request. */
  const cutWith = (agent: http.Agent, port: number, code: string) => {
    const mine = Object.values(agent.sockets).flat().filter(s => s?.remotePort === port);
    expect(mine).toHaveLength(1);
    mine[0]!.destroy(Object.assign(new Error(`read ${code}`), { code }));
  };

  it.each(['EHOSTUNREACH', 'ENETUNREACH', 'ENETDOWN', 'EADDRNOTAVAIL', 'ETIMEDOUT', 'ECONNRESET', 'EPIPE'])('8: is never sent again on %s', async (code) => {
    up.handler = () => cutWith(http.globalAgent, up.port, code);
    await startProxy();
    const r = await post();
    expect(r.status).toBe(502);
    expect(JSON.parse(r.text).error.message).toContain(code);
    expect(up.bodies).toHaveLength(1);
    expect(sleeps).toEqual([]);
  });

  it('8: is never sent again over TLS', async () => {
    const tls = selfSigned();
    const secure = await endpoint(tls);
    try {
      agentOptions[1].ca = tls.cert;
      secure.handler = () => cutWith(https.globalAgent, secure.port, 'ETIMEDOUT');
      await startProxy({ scheme: 'https', port: secure.port });
      expect((await post()).status).toBe(502);
      expect(secure.bodies).toHaveLength(1);
      expect(sleeps).toEqual([]);
    } finally {
      await new Promise(r => { secure.server.close(() => r(undefined)); secure.server.closeAllConnections(); });
    }
  });

  it('9: is never sent again on a connection taken back from the pool', async () => {
    up.handler = (req, res, n) => {
      if (n === 2) { req.socket.destroy(); return; }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end('{"ok":true}');
    };
    await startProxy();
    expect((await post('{"n":1}')).status).toBe(200);
    await wait(50);
    expect((await post('{"n":2}')).status).toBe(502);
    // One connection for both: the second request did take the pool's.
    expect(up.connections).toBe(1);
    expect(up.bodies).toEqual(['{"n":1}', '{"n":2}']);
    expect(sleeps).toEqual([]);
  });
});

describe('what a request says of its session', () => {
  const INSTALL = '0a0b0c0d-1111-4222-8333-444455556666';
  let sharing: boolean;
  let installId: string | undefined;
  let named: { session: boolean; agent: boolean };
  /** The three ids of each request the endpoint got, and what each was answered. */
  let ids: Array<Record<string, unknown>>;
  let answers: number[];
  const naming: Partial<ProxyDeps> = {
    targetOf: () => ({ baseUrl: `http://${NAME}:${up.port}/v1`, key: KEY, holdMaxSeconds: 120, sendSessionHeaders: sharing, installId }),
    namesSession: () => named,
  };
  const own = async () => {
    const res = await fetch(`${base}/v1/responses`, { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Session-Id': 'harness-own', Authorization: `Bearer ${SESSION.token}` }, body: '{}' });
    await res.text();
    return res.status;
  };
  const all = { session: 'trace-01', agent: 'agent-1', install: INSTALL };

  beforeEach(() => {
    sharing = true; installId = INSTALL; named = { session: true, agent: true }; ids = []; answers = [];
    up.handler = (req, res) => {
      ids.push({ session: req.headers['x-session-id'], agent: req.headers['x-agent-id'], install: req.headers['x-install-id'] });
      const status = answers.shift() ?? 200;
      res.writeHead(status, { 'Content-Type': 'application/json' });
      res.end('{"ok":true}');
    };
  });

  it('16: recording turned off while there is no network: the request leaves without the agent and the install', async () => {
    resolveWith(n => (n === 1 ? { error: 'ENOTFOUND' } : {}));
    await startProxy({}, { ...naming, sleep: async () => { named = { session: true, agent: false }; } });
    expect(await own()).toBe(200);
    expect(ids).toEqual([{ session: 'trace-01', agent: undefined, install: undefined }]);
  });

  it('16: recording turned off while the endpoint pauses: the first try named them, the next does not', async () => {
    answers = [503];
    await startProxy({}, { ...naming, sleep: async () => { named = { session: true, agent: false }; } });
    expect(await own()).toBe(200);
    expect(ids).toEqual([all, { session: 'trace-01', agent: undefined, install: undefined }]);
  });

  it('17: recording turned off while the connection is being made', async () => {
    resolveWith(() => { named = { session: true, agent: false }; return {}; });
    await startProxy({}, naming);
    expect(await own()).toBe(200);
    expect(ids).toEqual([{ session: 'trace-01', agent: undefined, install: undefined }]);
  });

  it("18: sharing turned off while the request is held: none of the three goes, and the harness's own number is back", async () => {
    answers = [503];
    await startProxy({}, { ...naming, sleep: async () => { sharing = false; } });
    expect(await own()).toBe(200);
    expect(ids).toEqual([all, { session: 'harness-own', agent: undefined, install: undefined }]);
  });

  it('18: the install deleted while the request is held', async () => {
    answers = [503];
    await startProxy({}, { ...naming, sleep: async () => { installId = undefined; } });
    await own();
    expect(ids).toEqual([all, { ...all, install: undefined }]);
  });

  it('19: what tells the ids fails as the request leaves: it does not go, and the harness reads why', async () => {
    await startProxy({}, { ...naming, namesSession: () => { throw new Error('not readable'); } });
    expect(await own()).toBe(502);
    expect(ids).toEqual([]);
    expect(sleeps).toEqual([]);
  });

  it('20: a harness that waits for a 100 before its body gets its answer, and the ids go', async () => {
    await startProxy({}, naming);
    const status = await new Promise((resolve, reject) => {
      const req = http.request(`${base}/v1/responses`, { method: 'POST', headers: { Expect: '100-continue', 'Content-Length': 2, Authorization: `Bearer ${SESSION.token}` } }, res => { res.resume(); resolve(res.statusCode); });
      req.on('continue', () => req.end('{}'));
      req.on('error', reject);
    });
    expect(status).toBe(200);
    expect(ids).toEqual([all]);
    expect(up.bodies).toEqual(['{}']);
  });
});

describe('where a request may go, once it was held', () => {
  const REFUSED = { refused: { status: 403, type: 'endpoint_not_approved', message: 'Up waits for your approval.' } };
  let target: ReturnType<ProxyDeps['targetOf']>;
  let answers: number[];
  /** What each request the endpoint got carried: the key, and the owner's extra header. */
  let carried: Array<{ key: unknown; extra: unknown }>;
  const approvedAt = (port: number, over: { key?: string; extraHeaders?: Record<string, string> } = {}) =>
    ({ baseUrl: `http://${NAME}:${port}/v1`, key: KEY, holdMaxSeconds: 120, ...over });

  beforeEach(() => {
    target = approvedAt(up.port); answers = []; carried = [];
    up.handler = (req, res) => {
      carried.push({ key: req.headers.authorization, extra: req.headers['x-team'] });
      res.writeHead(answers.shift() ?? 200, { 'Content-Type': 'application/json' });
      res.end('{"ok":true}');
    };
  });

  it.each([
    ['no longer approved', REFUSED],
    ['removed', { refused: { status: 404, type: 'endpoint_not_found', message: 'This endpoint is no longer in Tars.' } }],
  ])('21 and 24: %s while the endpoint pauses: it does not go again, and the harness reads why at once', async (_why, gone) => {
    answers = [503];
    await startProxy({}, { targetOf: () => target, sleep: async (ms) => { sleeps.push(ms); clock += ms; target = gone; } });
    const res = await post();
    expect(res.status).toBe(gone.refused.status);
    expect(JSON.parse(res.text)).toEqual({ error: { type: gone.refused.type, message: gone.refused.message } });
    expect(up.bodies).toHaveLength(1);
    expect(sleeps).toHaveLength(1);
    expect(holds.at(-1)).toMatchObject({ cleared: true });
    await wait(20);
    expect(records).toEqual([]);
  });

  it('21: no longer approved while there is no network: nothing ever reaches the endpoint', async () => {
    resolveWith(n => (n === 1 ? { error: 'ENOTFOUND' } : {}));
    await startProxy({}, { targetOf: () => target, sleep: async (ms) => { sleeps.push(ms); target = REFUSED; } });
    expect((await post()).status).toBe(403);
    expect(up.bodies).toEqual([]);
    expect(sleeps).toHaveLength(1);
  });

  it('22 and 24: no longer approved while the connection is being made', async () => {
    resolveWith(() => { target = REFUSED; return {}; });
    await startProxy({}, { targetOf: () => target });
    const res = await post();
    expect(res.status).toBe(403);
    expect(res.text).toContain('endpoint_not_approved');
    expect(up.bodies).toEqual([]);
    expect(sleeps).toEqual([]);
    await wait(20);
    expect(records).toEqual([]);
  });

  it('23: approved at another address while it is held, or while the connection is being made: it goes there alone', async () => {
    const other = await endpoint();
    try {
      answers = [503];
      await startProxy({}, { targetOf: () => target, sleep: async () => { target = approvedAt(other.port); } });
      expect((await post()).status).toBe(200);
      expect([up.bodies.length, other.bodies.length]).toEqual([1, 1]);
      target = approvedAt(up.port);
      http.globalAgent.destroy();
      let moved = false;
      resolveWith(() => { if (!moved) { moved = true; target = approvedAt(other.port); } return {}; });
      expect((await post()).status).toBe(200);
      expect([up.bodies.length, other.bodies.length]).toEqual([1, 2]);
      expect(sleeps).toEqual([]);
    } finally {
      await new Promise(r => { other.server.close(() => r(undefined)); other.server.closeAllConnections(); });
    }
  });

  it('23: another key and other headers while it is held: the next try carries the new ones, and not the old', async () => {
    answers = [503];
    target = approvedAt(up.port, { extraHeaders: { 'X-Team': 'old' } });
    await startProxy({}, { targetOf: () => target, sleep: async () => { target = approvedAt(up.port, { key: 'another-key' }); } });
    expect((await post()).status).toBe(200);
    expect(carried).toEqual([{ key: `Bearer ${KEY}`, extra: 'old' }, { key: 'Bearer another-key', extra: undefined }]);
  });
});

describe('an endpoint that is really away', () => {
  it('10: gives a clear error at the hold\'s ceiling, without the key', async () => {
    resolveWith(() => ({ error: 'ENOTFOUND' }));
    await startProxy({ hold: 30 });
    const r = await post();
    expect(r.status).toBe(502);
    expect(JSON.parse(r.text).error).toEqual({ type: 'endpoint_unreachable', message: 'The endpoint could not be reached (ENOTFOUND).' });
    expect(sleeps.length).toBeGreaterThan(0);
    expect(slept()).toBeLessThanOrEqual(30_000);
    expect(up.bodies).toHaveLength(0);
    await expect.poll(() => records.length).toBe(1);
    expect(JSON.stringify(records[0])).not.toContain(KEY);
  });

  // A ceiling of 30 s: the first three waits end between 11.2 s and 16.8 s, and the fourth, 24 s at least, would pass it.
  it('25: is held to the ceiling when the next wait would pass it: back before it, it answers', async () => {
    resolveWith(() => (clock < 20_000 ? { error: 'ENOTFOUND' } : {}));
    await startProxy({ hold: 30 });
    expect(await post()).toEqual({ status: 200, text: '{"ok":true}' });
    expect(slept()).toBe(30_000);
    expect(up.bodies).toHaveLength(1);
    expect(holds.at(-1)).toMatchObject({ cleared: true });
  });

  it('25 and 26: gone for good, it is asked a last time at the ceiling, and no more', async () => {
    const looked = resolveWith(() => ({ error: 'ENOTFOUND' }));
    await startProxy({ hold: 30 });
    expect((await post()).status).toBe(502);
    expect(slept()).toBe(30_000);
    expect(looked()).toBe(5);
    await expect.poll(() => records.length).toBe(1);
    expect(records[0]).toMatchObject({ attempts: 5, cancel: { by: 'proxy', cause: 'hold_ceiling' } });
  });

  it('26: still busy at the ceiling, its answer passes as it came', async () => {
    up.handler = (_q, res) => { res.writeHead(503, { 'Content-Type': 'application/json' }); res.end('{"busy":true}'); };
    await startProxy({ hold: 30 });
    expect(await post()).toEqual({ status: 503, text: '{"busy":true}' });
    expect(slept()).toBe(30_000);
    expect(up.bodies).toHaveLength(5);
  });

  it('27: a harness stopped during the last wait: nothing more is asked, and the window no longer says it waits', async () => {
    const looked = resolveWith(() => ({ error: 'ENOTFOUND' }));
    const harness = new AbortController();
    await startProxy({ hold: 30 }, {
      sleep: async (ms, signal) => {
        sleeps.push(ms);
        clock += ms;
        if (clock < 30_000) return;
        harness.abort();
        if (!signal.aborted) await new Promise<void>(r => signal.addEventListener('abort', () => r(), { once: true }));
      },
    });
    expect(await post('{}', harness.signal).catch((err: Error) => err.name)).toBe('AbortError');
    await expect.poll(() => records.length).toBe(1);
    expect(records[0]).toMatchObject({ status: 499, attempts: 4, cancel: { by: 'harness', cause: 'abandoned_while_held' } });
    expect(looked()).toBe(4);
    expect(holds.at(-1)).toMatchObject({ cleared: true });
  });

  it('28: busy, and asking for a wait past the ceiling: its answer passes at once', async () => {
    up.handler = (_q, res) => { res.writeHead(503, { 'Retry-After': '45' }); res.end('{}'); };
    await startProxy({ hold: 30 });
    expect((await post()).status).toBe(503);
    expect(sleeps).toEqual([]);
    expect(up.bodies).toHaveLength(1);
  });

  it('11: is given up when it takes the connection and never answers the handshake', async () => {
    const taken: net.Socket[] = [];
    let closed = 0;
    const silent = net.createServer(s => { taken.push(s); s.on('error', () => undefined); s.on('close', () => { closed++; }); s.resume(); });
    await new Promise<void>(r => silent.listen(0, '127.0.0.1', () => r()));
    try {
      await startProxy({ scheme: 'https', port: (silent.address() as AddressInfo).port, hold: 5 }, { connectLimitMs: 300 });
      const r = await post();
      expect(r.status).toBe(502);
      expect(JSON.parse(r.text).error.message).toBe('The endpoint could not be reached (ETIMEDOUT).');
      expect(taken.length).toBe(sleeps.length + 1);
      expect(taken.length).toBeGreaterThan(1);
      await expect.poll(() => closed).toBe(taken.length);
    } finally {
      for (const s of taken) s.destroy();
      await new Promise(r => silent.close(() => r(undefined)));
    }
  }, 15_000);

  it('12: a connection made while Tars was held is kept, however long it was held', async () => {
    resolveWith(() => ({ holdMs: 1_500 }));
    await startProxy({ hold: 0 }, { connectLimitMs: 900 });
    expect((await post()).status).toBe(200);
    expect(up.connections).toBe(1);
  });

  it('13: the time given to a connection never cuts an answer, on a new connection or one of the pool', async () => {
    up.handler = (_q, res) => { setTimeout(() => { res.writeHead(200, { 'Content-Type': 'application/json' }); res.end('{"slow":true}'); }, 900); };
    await startProxy({ hold: 0 }, { connectLimitMs: 300 });
    expect(await post()).toEqual({ status: 200, text: '{"slow":true}' });
    await wait(50);
    expect(await post()).toEqual({ status: 200, text: '{"slow":true}' });
    expect(up.connections).toBe(1);
  });

  it('14: a certificate that is refused fails at once, and the request never leaves', async () => {
    const secure = await endpoint(selfSigned());
    try {
      await startProxy({ scheme: 'https', port: secure.port });
      const r = await post();
      expect(r.status).toBe(502);
      expect(JSON.parse(r.text).error.message).toMatch(/SELF_SIGNED/);
      expect(sleeps).toEqual([]);
      expect(secure.bodies).toHaveLength(0);
    } finally {
      await new Promise(r => { secure.server.close(() => r(undefined)); secure.server.closeAllConnections(); });
    }
  });

  it('15: a harness that hangs up while the proxy connects ends the connection, and no other is made', async () => {
    const taken: net.Socket[] = [];
    let closed = 0;
    const silent = net.createServer(s => { taken.push(s); s.on('error', () => undefined); s.on('close', () => { closed++; }); s.resume(); });
    await new Promise<void>(r => silent.listen(0, '127.0.0.1', () => r()));
    try {
      await startProxy({ scheme: 'https', port: (silent.address() as AddressInfo).port }, { connectLimitMs: 600 });
      const harness = new AbortController();
      const asked = post('{}', harness.signal).catch((err: Error) => err.name);
      await expect.poll(() => taken.length).toBe(1);
      harness.abort();
      expect(await asked).toBe('AbortError');
      await expect.poll(() => closed).toBe(1);
      await wait(900);
      expect(taken).toHaveLength(1);
      expect(records[0]).toMatchObject({ status: 499, attempts: 1 });
    } finally {
      for (const s of taken) s.destroy();
      await new Promise(r => silent.close(() => r(undefined)));
    }
  });
});

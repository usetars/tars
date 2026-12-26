import { test, expect, _electron as electron, type ElectronApplication, type Page } from '@playwright/test';
import * as fs from 'fs';
import * as net from 'net';
import * as path from 'path';
import { randomBytes } from 'crypto';
import { execFileSync } from 'child_process';
import { launchSandboxed, recordValues, removeHome, stepShot } from './fixture.mjs';
import { writeFakeClis } from './fake-clis.mjs';
import { startStandIn, MODEL_ID } from './stand-in-openai-endpoint.mjs';
import { DEV_URL, apiPort } from './ports.mjs';

/**
 * A model request does not fail because Tars was held, or the network was away, for tens of seconds: the agent waits,
 * then has its answer. The real app, a stand-in Qwen Code (Q) on a stand-in endpoint named `localhost` (loopback, a
 * dummy key), so that each connection of the endpoint proxy looks a name up: the spec answers that look-up inside
 * Tars, and holds Tars's own event loop.
 *
 * How it fails, written before the code (25/12):
 * 1. Tars held 8 s between two requests on one kept-alive connection of a harness: the connection is closed on the
 *    request that waits on it, and the harness reads ECONNRESET.
 * 2. Tars held 3 s while the proxy connects to a name of two addresses, one of which does not answer: Q's call ends on
 *    a 502.
 * 3. No network for 20 s (the name does not resolve): Q's call ends on a 502 at once.
 * 4. In 2 and 3, a request reaches the endpoint more than once.
 * 5. An endpoint that stays away: Q's call never ends, or ends past the hold ceiling and one connection's own limit
 *    (40 s and 30 s here), or its key is written in Tars's log.
 * The artefact: values.json (each step's statuses, durations, look-ups and requests that arrived), the stand-in's
 * request log, the fake's log, the app's log, a picture of the window while Q waits.
 */

const Q = 'eeee5555-0000-4000-8000-0000000000b3';
const EP = 'ep-0e2eb3';
const HOLD_S = 40;
const CONNECT_LIMIT_S = 30;
type Api = { electronAPI: Record<string, Record<string, (...a: unknown[]) => Promise<unknown>>> };
type Entry = Record<string, unknown> & { method?: string };
type Net = { mode: 'up' | 'held' | 'away'; heldMs: number; awayUntil: number; looked: number };

test('a model request waits while Tars is held or the network is away, and reaches the endpoint once', async () => {
  test.setTimeout(8 * 60_000);
  const home = fs.mkdtempSync('/tmp/dorothy-e2e-relay-freeze-');
  const project = path.join(home, 'projects', 'project-a');
  const dir = path.join(home, '.tars');
  for (const d of [project, dir]) fs.mkdirSync(d, { recursive: true });
  execFileSync('git', ['init', '-q', project]);
  const fakes = writeFakeClis(home, ['qwen-code']);
  const fakeLog = path.join(home, 'fake-cli.jsonl');
  const endpointLog = test.info().outputPath('endpoint-requests.jsonl');
  const appLog = test.info().outputPath('app.log');
  const key = `e2e-endpoint-key-${randomBytes(6).toString('hex')}`;
  const standin = await startStandIn({ key, log: endpointLog });
  const baseUrl = `http://localhost:${standin.port}/v1`;

  fs.writeFileSync(path.join(dir, 'agents.json'), JSON.stringify([{
    id: Q, name: 'Q', character: 'robot', status: 'idle', permissionMode: 'bypass', projectPath: project, skills: [],
    provider: 'qwen-code', model: MODEL_ID, endpointId: EP, cliPath: fakes['qwen-code'],
    createdAt: '2026-12-01T08:00:00.000Z', lastActivity: '2026-12-01T08:00:00.000Z',
  }], null, 2));
  fs.writeFileSync(path.join(dir, 'projects.json'), JSON.stringify([project]));
  fs.writeFileSync(path.join(dir, 'hermes-connection.json'), JSON.stringify({ mode: 'local', localPort: 9, authMode: 'token' }));
  fs.writeFileSync(path.join(dir, 'app-settings.json'), JSON.stringify({
    autoStartAgentsOnLaunch: false, ollamaBaseUrl: 'http://127.0.0.1:9', cliPaths: { qwencode: fakes['qwen-code'] },
    inferenceEndpoints: [{ id: EP, name: 'Remote host', baseUrl, models: [MODEL_ID], approved: true, approvedBaseUrl: baseUrl, holdMaxSeconds: HOLD_S, extraHeaders: {}, approvedExtraHeaders: {} }],
  }, null, 2));

  const port = apiPort(32084);
  const lines = (file: string) => (fs.existsSync(file) ? fs.readFileSync(file, 'utf8').trim().split('\n').filter(Boolean).map(l => JSON.parse(l)) : []) as Entry[];
  const arrived = () => lines(endpointLog).filter(e => e.method === 'POST').length;
  const calls = () => lines(fakeLog).filter(e => e.model && e.agent === Q);
  let app: ElectronApplication | undefined;
  let page: Page;
  const api = <T>(group: string, name: string, ...args: unknown[]) =>
    page.evaluate(({ group, name, args }) => ((window as unknown as Api).electronAPI[group][name] as (...a: unknown[]) => Promise<unknown>)(...args), { group, name, args }) as Promise<T>;
  const setNet = (more: Partial<Net>) => app!.evaluate((_e, m) => { Object.assign((globalThis as unknown as { e2eNet: Net }).e2eNet, { looked: 0 }, m); }, more);
  const looked = () => app!.evaluate(() => (globalThis as unknown as { e2eNet: Net }).e2eNet.looked);
  /** One task typed into Q's pane, until its turn is over (the call that carries its tool's result, or an error): each
   *  model call's status, how long the first took, and the requests that arrived at the endpoint. */
  const turn = async (words: string, during?: () => Promise<void>) => {
    const [before, arrivedBefore] = [calls().length, arrived()];
    await api('agent', 'sendInput', { id: Q, input: words });
    await new Promise(r => setTimeout(r, 300));
    await api('agent', 'sendInput', { id: Q, input: '\r' });
    await during?.();
    const over = () => { const made = calls().slice(before); return made.length >= 2 || made.some(e => e.status !== 200); };
    await expect.poll(over, { timeout: 120_000, message: `the end of Q's turn for "${words}"` }).toBe(true);
    // A request too many would arrive at once.
    await new Promise(r => setTimeout(r, 1_500));
    const made = calls().slice(before);
    return { statuses: made.map(e => e.status), firstMs: Number(made[0].endAt) - Number(made[0].sentAt), arrived: arrived() - arrivedBefore, looked: await looked() };
  };

  try {
    app = await launchSandboxed(electron, home, { env: { NODE_ENV: 'development', DOROTHY_DEV_URL: DEV_URL, DOROTHY_API_PORT: port, DOROTHY_E2E: '1' } });
    app.process().stdout?.on('data', (d) => fs.appendFileSync(appLog, d));
    app.process().stderr?.on('data', (d) => fs.appendFileSync(appLog, d));
    page = await app.firstWindow();
    // The look-up of `localhost`, answered here for Tars's own requests: Node's global agent hands it to each connection.
    await app.evaluate(() => {
      const state: Net = { mode: 'up', heldMs: 0, awayUntil: 0, looked: 0 };
      (globalThis as unknown as { e2eNet: Net }).e2eNet = state;
      const http = process.mainModule!.require('http') as { globalAgent: { options: Record<string, unknown> } };
      const dns = process.mainModule!.require('dns') as { lookup: (...a: unknown[]) => void };
      http.globalAgent.options.lookup = (host: string, options: unknown, done: (err: Error | null, found?: unknown) => void) => {
        if (host !== 'localhost') { dns.lookup(host, options, done); return; }
        state.looked++;
        const { mode, heldMs } = state;
        // From the check phase, so that the timers run before the sockets are read again, as after a long call.
        setImmediate(() => {
          if (mode === 'away' && Date.now() < state.awayUntil) { done(Object.assign(new Error('getaddrinfo ENOTFOUND localhost'), { code: 'ENOTFOUND' })); return; }
          if (mode !== 'held') { done(null, [{ address: '127.0.0.1', family: 4 }]); return; }
          state.mode = 'up';
          done(null, [{ address: '127.0.0.1', family: 4 }, { address: '::1', family: 6 }]);
          const until = Date.now() + heldMs;
          while (Date.now() < until) { /* Tars is held */ }
        });
      };
    });
    expect((await api<{ ok: boolean; error?: string }>('endpoints', 'setKey', EP, key)).ok, 'the key set').toBe(true);
    await api('agent', 'start', { id: Q, prompt: '' });
    await expect.poll(() => lines(fakeLog).filter(e => e.hook === 'SessionStart' && e.agent === Q).length, { timeout: 60_000 }).toBeGreaterThan(0);

    // 1. A harness's kept-alive connection: the second request is written while Tars is held. A refusal is an answer.
    const client = net.connect(Number(port) + 2, '127.0.0.1');
    let read = '';
    let ended: string | undefined;
    client.on('data', d => { read += d.toString(); });
    client.on('error', (err: NodeJS.ErrnoException) => { ended ??= err.code; });
    client.on('close', () => { ended ??= 'closed'; });
    const ask = () => client.write('GET /v1/models HTTP/1.1\r\nHost: 127.0.0.1\r\n\r\n');
    const answers = () => read.match(/HTTP\/1\.1 401/g)?.length ?? 0;
    ask();
    await expect.poll(answers, { timeout: 10_000 }).toBe(1);
    // A moment later, so that this call has answered; from the check phase, so that the timers run before the sockets are read.
    await app.evaluate(() => { setTimeout(() => setImmediate(() => { const until = Date.now() + 8_000; while (Date.now() < until) { /* Tars is held */ } }), 300); });
    await new Promise(r => setTimeout(r, 1_500));
    ask();
    await expect.poll(() => ended !== undefined || answers() === 2, { timeout: 20_000 }).toBe(true);
    const kept = { answers: answers(), ended: ended ?? null };
    recordValues({ kept });
    expect.soft(kept, '1: the second request answered on the same connection').toEqual({ answers: 2, ended: null });
    client.destroy();

    // The endpoint works: a turn is two calls, the tool's and the answer.
    const plain = await turn('Run the probe.');
    recordValues({ plain });
    expect(plain, 'a turn with nothing in its way').toMatchObject({ statuses: [200, 200], arrived: 2 });

    // 2. Tars held while it connects. The pool's connection has had its rest (5 s): the next call makes one.
    await new Promise(r => setTimeout(r, 7_000));
    await setNet({ mode: 'held', heldMs: 3_000 });
    const held = await turn('Run the probe while Tars is held.');
    recordValues({ held });
    expect.soft(held.statuses, '2: Q\'s calls').toEqual([200, 200]);
    expect.soft(held.arrived, '2 and 4: each arrived once').toBe(2);
    expect.soft(held.looked, '2: the connection was made again').toBeGreaterThanOrEqual(2);

    // 3. No network for 20 s.
    await new Promise(r => setTimeout(r, 7_000));
    await setNet({ mode: 'away', awayUntil: Date.now() + 20_000 });
    const away = await turn('Run the probe while the network is away.', async () => { await new Promise(r => setTimeout(r, 4_000)); await stepShot(page, 'q-waits'); });
    recordValues({ away });
    expect.soft(away.statuses, '3: Q\'s calls').toEqual([200, 200]);
    expect.soft(away.arrived, '3 and 4: each arrived once').toBe(2);
    expect.soft(away.firstMs, '3: it waited for the network').toBeGreaterThan(15_000);

    // 5. The endpoint stays away.
    await new Promise(r => setTimeout(r, 7_000));
    await setNet({ mode: 'away', awayUntil: Date.now() + 60 * 60_000 });
    const gone = await turn('Run the probe while the endpoint stays away.');
    recordValues({ gone, keyInAppLog: fs.readFileSync(appLog, 'utf8').includes(key) });
    expect.soft(gone.statuses, '5: a clear error').toEqual([502]);
    expect.soft(gone.arrived, '5: nothing arrived').toBe(0);
    expect.soft(gone.looked, '5: it was tried again').toBeGreaterThan(1);
    expect.soft(gone.firstMs, '5: in a bounded time').toBeLessThan((HOLD_S + CONNECT_LIMIT_S) * 1000);
    expect.soft(fs.readFileSync(appLog, 'utf8').includes(key), '5: the key in Tars\'s log').toBe(false);
  } finally {
    await app?.close().catch(() => {});
    await standin.close();
    if (fs.existsSync(fakeLog)) fs.copyFileSync(fakeLog, test.info().outputPath('fake-cli.jsonl'));
    await removeHome(home);
  }
});

import { test, expect, _electron as electron } from '@playwright/test';
import * as fs from 'fs';
import * as http from 'http';
import * as path from 'path';
import { randomBytes } from 'crypto';
import { execFileSync } from 'child_process';
import { LATEST_RELEASE, WHATS_NEW_STORAGE_KEY } from '@/data/changelog';
import { launchSandboxed, listenForErrors, markWhatsNewSeen, recordValues, removeHome, stepShot } from './fixture.mjs';
import { writeFakeClis } from './fake-clis.mjs';
import { startStandIn, MODEL_ID } from './stand-in-openai-endpoint.mjs';
import { DEV_URL, apiPort } from './ports.mjs';

/**
 * Another process holds the endpoint proxy's port (API_PORT + 2): the window says so, no agent on a model server
 * starts until the proxy listens (its token would go to whatever holds the port), and Tars comes back on its own once
 * the port is free, or on the next start after it stopped trying (BAC-922; frames S2sGq and vPtLP, whose words these
 * are).
 *
 * How it can fail, written before the code:
 *  1. While the port is held, the window says nothing, or not the drawn words, or they name a port.
 *  2. An endpoint agent starts while the proxy is not listening, or its token reaches the holder; or the Dashboard
 *     does not say why it was not started.
 *  3. After the holder releases the port, the proxy does not listen or the line stays.
 *  4. Qwen Code's message does not reach the stand-in endpoint, or the holder sees a request.
 *  5. The port held for good: the line never says that Tars stopped trying, or the proxy reads as listening.
 *  6. After Tars stopped trying and the port is free, a start does not make it try again, or is refused.
 *  7. An install whose endpoint is not approved binds the port; or, approved in the window, its first agent is refused
 *     because the proxy starts to listen only then.
 *  8. An uncaught error in the page.
 *  9. Tars started again while the one just quit holds both its ports (the local API's and the proxy's): a start asked
 *     meanwhile is refused at the instant both are given back, because the API listens one tick before the proxy (the
 *     Audit's refusal of #995); or the holder receives anything.
 * 10. The refused agent does not say why on its panel.
 * The artefact: values.json (the states, the line, the refusals, what the endpoint and the holder received),
 * endpoint-requests.jsonl, screenshots, app.log. Red on the build before BAC-922: every test, at its first state.
 */

type ProxyState = {
  phase: string;
  port: number;
  attempts: number;
  maxAttempts: number;
  lastError: string | null;
  nextRetryInMs: number | null;
  listeningSince: number | null;
};
type Api = { electronAPI: {
  endpointProxy: { state(): Promise<ProxyState> };
  endpoints: {
    setKey(id: string, key: string): Promise<{ ok: boolean; error?: string }>;
    approve(id: string, seen: { baseUrl: string; extraHeaders: Record<string, string> }): Promise<{ ok: boolean; error?: string }>;
  };
  agent: {
    start(o: { id: string; prompt: string }): Promise<unknown>;
    sendInput(o: { id: string; input: string }): Promise<unknown>;
  };
} };
type Entry = Record<string, unknown> & {
  method?: string; url?: string; headers?: Record<string, string>; agent?: string;
  launch?: boolean; hook?: string; model?: boolean; status?: number;
};

const Q = 'eeee5555-0000-4000-8000-0000000000b2';
const EP = 'ep-bac922';
const TRYING = 'Model servers:Agents that use them cannot start yet. Tars keeps trying on its own.';
const STOPPED = 'Model servers:Agents that use them cannot start. Start one again to retry, or restart your computer.';
const REFUSED = 'Q was not started: your model servers are not ready yet. Try again in a minute.';

/** Tars on a seeded home with one Qwen Code agent on a stand-in endpoint, its proxy port held first when asked. */
async function boot(o: { port: number; held: boolean; approved: boolean; retryMs: string; apiHeld?: boolean }) {
  const proxyPort = o.port + 2;
  const received: Array<{ url?: string; authorization: boolean }> = [];
  const holder = http.createServer((req, res) => { received.push({ url: req.url, authorization: !!req.headers.authorization }); res.end('not tars'); });
  if (o.held) await new Promise<void>((resolve) => holder.listen(proxyPort, '127.0.0.1', resolve));
  const apiHolder = http.createServer((req, res) => { received.push({ url: `api ${req.url}`, authorization: !!req.headers.authorization }); res.end('not tars'); });
  if (o.apiHeld) await new Promise<void>((resolve) => apiHolder.listen(o.port, '127.0.0.1', resolve));
  const release = async () => {
    await Promise.all([apiHolder, holder].map(async (h) => { if (h.listening) await new Promise<void>((resolve) => h.close(() => resolve())); }));
  };

  const home = fs.mkdtempSync('/tmp/dorothy-e2e-proxy-port-');
  const project = path.join(home, 'projects', 'harbor');
  const dir = path.join(home, '.tars');
  for (const d of [project, dir]) fs.mkdirSync(d, { recursive: true });
  execFileSync('git', ['init', '-q', project]);
  const fakes = writeFakeClis(home, ['qwen-code']);
  const fakeLog = path.join(home, 'fake-cli.jsonl');
  const endpointLog = test.info().outputPath('endpoint-requests.jsonl');
  const key = `e2e-endpoint-key-${randomBytes(6).toString('hex')}`;
  const standin = await startStandIn({ key, log: endpointLog });
  fs.writeFileSync(path.join(dir, 'agents.json'), JSON.stringify([{
    id: Q, name: 'Q', character: 'robot', status: 'idle', permissionMode: 'bypass', projectPath: project, skills: [],
    provider: 'qwen-code', model: MODEL_ID, endpointId: EP, traces: true, cliPath: fakes['qwen-code'],
    createdAt: '2026-12-20T08:00:00.000Z', lastActivity: '2026-12-20T08:00:00.000Z',
  }], null, 2));
  fs.writeFileSync(path.join(dir, 'projects.json'), JSON.stringify([project]));
  fs.writeFileSync(path.join(dir, 'hermes-connection.json'), JSON.stringify({ mode: 'local', localPort: 9, authMode: 'token' }));
  fs.writeFileSync(path.join(dir, 'app-settings.json'), JSON.stringify({
    autoStartAgentsOnLaunch: false, ollamaBaseUrl: 'http://127.0.0.1:9', cliPaths: { qwencode: fakes['qwen-code'] },
    inferenceEndpoints: [{
      id: EP, name: 'Remote host', baseUrl: standin.baseUrl, models: [MODEL_ID], holdMaxSeconds: 30, extraHeaders: {},
      ...(o.approved ? { approved: true, approvedBaseUrl: standin.baseUrl, approvedExtraHeaders: {} } : { approved: false }),
    }],
    traces: { record: true, projects: [project], capBytes: 1024 ** 3, retentionDays: 30, pairs: [{ harness: 'qwen-code', models: '*' }] },
  }, null, 2));

  const values: Record<string, unknown> = { apiPort: o.port, proxyPort };
  const keep = (more: Record<string, unknown>) => { Object.assign(values, more); recordValues(values); };
  const lines = (file: string) => (fs.existsSync(file) ? fs.readFileSync(file, 'utf8').trim().split('\n').filter(Boolean).map(l => JSON.parse(l)) : []) as Entry[];
  const errors: string[] = [];
  const app = await launchSandboxed(electron, home, {
    env: { NODE_ENV: 'development', DOROTHY_DEV_URL: DEV_URL, DOROTHY_API_PORT: String(o.port), DOROTHY_E2E: '1', DOROTHY_API_RETRY_MS: o.retryMs },
  });
  const appLog = test.info().outputPath('app.log');
  app.process().stdout?.on('data', (d) => fs.appendFileSync(appLog, d));
  app.process().stderr?.on('data', (d) => fs.appendFileSync(appLog, d));
  const end = async () => {
    await app.close().catch(() => {});
    await release();
    await standin.close();
    await removeHome(home);
  };
  try {
    const page = await app.firstWindow();
    listenForErrors(page, errors);
    await markWhatsNewSeen(page, WHATS_NEW_STORAGE_KEY, String(LATEST_RELEASE.id));
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.goto(`${DEV_URL}/`, { waitUntil: 'domcontentloaded' });
    await page.waitForFunction(() => !!(window as unknown as Partial<Api>).electronAPI);
    const proxyState = () => page.evaluate(() => (window as unknown as Api).electronAPI.endpointProxy.state());
    const start = () => page.evaluate(async (id) => {
      try {
        const r = await (window as unknown as Api).electronAPI.agent.start({ id, prompt: '' }) as { success?: boolean; error?: string } | undefined;
        return r?.success === false ? `answered: ${r.error}` : 'started';
      }
      catch (err) { return String((err as Error)?.message ?? err).replace(/^Error invoking remote method '[^']+':\s*(Error:\s*)?/, ''); }
    }, Q);
    const launches = () => lines(fakeLog).filter(e => e.launch && e.agent === Q).length;
    const notice = page.getByRole('status', { name: 'Model servers' });
    return { page, proxyPort, received, release, lines, fakeLog, endpointLog, key, standin, keep, errors, end, proxyState, start, launches, notice };
  } catch (err) {
    await end();
    throw err;
  }
}

test('the endpoint proxy port held: the window says so, no endpoint agent starts, and the message reaches its endpoint once the port frees', async () => {
  test.setTimeout(240_000);
  const { page, proxyPort, received, release, lines, fakeLog, endpointLog, key, keep, errors, end, proxyState, start, launches, notice } =
    await boot({ port: Number(apiPort(31680)), held: true, approved: true, retryMs: '4000' });
  try {
    // 1. While the port is held, the window says that Tars keeps trying, in the drawn words.
    await expect.poll(async () => (await proxyState()).phase, { timeout: 60_000 }).toBe('retrying');
    await expect(notice).toHaveText(TRYING, { timeout: 30_000 });
    const heldState = await proxyState();
    keep({ heldState, notice: await notice.textContent() });
    expect(heldState.port).toBe(proxyPort);
    expect(heldState.lastError).toMatch(/EADDRINUSE|in use/i);

    // 2. An endpoint agent does not start while the proxy is not listening: no launch, nothing to the holder, and the
    //    Dashboard says why when the start is its panel's own.
    const refused = await start();
    keep({ refused });
    expect(refused).toBe(REFUSED);
    const panel = page.locator(`[data-agent-panel="${Q}"]`);
    await panel.getByRole('button', { name: 'Panel actions', exact: true }).click({ timeout: 60_000 });
    // The menu is drawn over the page from the panel's button (FloatingPanel, #989), outside the panel.
    await page.getByRole('button', { name: /^start\b/ }).click();
    await expect(page.locator('p').getByText(REFUSED, { exact: true })).toBeVisible({ timeout: 20_000 });
    await expect(panel.getByTitle(REFUSED, { exact: true })).toBeVisible();
    await expect(notice).toHaveText(TRYING);
    await stepShot(page, 'endpoint-proxy-port-held');
    await page.waitForTimeout(1_500);
    expect(launches()).toBe(0);
    expect(received).toEqual([]);

    // 3. The holder releases the port: the proxy listens and the line goes.
    await release();
    await expect.poll(async () => (await proxyState()).phase, { timeout: 30_000 }).toBe('listening');
    const listening = await proxyState();
    keep({ listening });
    expect(listening.port).toBe(proxyPort);
    await expect(notice).toHaveCount(0, { timeout: 10_000 });
    await stepShot(page, 'endpoint-proxy-listening');

    // 4. The agent starts, and its message reaches the endpoint through the proxy with the endpoint's own key.
    expect((await page.evaluate(({ id, key }) => (window as unknown as Api).electronAPI.endpoints.setKey(id, key), { id: EP, key })).ok).toBe(true);
    expect(await start()).toBe('started');
    await expect.poll(launches, { timeout: 30_000 }).toBeGreaterThan(0);
    await expect.poll(() => lines(fakeLog).filter(e => e.hook === 'SessionStart' && e.agent === Q).length, { timeout: 30_000 }).toBeGreaterThan(0);

    const calls = lines(fakeLog).filter(e => e.model && e.agent === Q).length;
    await page.evaluate((id) => (window as unknown as Api).electronAPI.agent.sendInput({ id, input: 'Say hello to the endpoint.' }), Q);
    await page.waitForTimeout(300);
    await page.evaluate((id) => (window as unknown as Api).electronAPI.agent.sendInput({ id, input: '\r' }), Q);
    await expect.poll(() => lines(fakeLog).filter(e => e.model && e.agent === Q).length, { timeout: 60_000 }).toBeGreaterThan(calls);
    const statuses = [...new Set(lines(fakeLog).filter(e => e.model && e.agent === Q).slice(calls).map(e => e.status))];
    const reached = lines(endpointLog).filter(e => e.method === 'POST');
    keep({ statuses, reached: reached.length, endpointKeySeen: reached.some(e => e.headers?.authorization === `Bearer ${key}`), holderReceived: received });
    expect(statuses).toEqual([200]);
    expect(reached.length).toBeGreaterThan(0);
    expect(reached.some(e => e.headers?.authorization === `Bearer ${key}`)).toBe(true);
    expect(received).toEqual([]);
    await stepShot(page, 'endpoint-proxy-message-delivered');

    expect(errors).toEqual([]);
  } finally {
    await end();
  }
});

test('the port held for good: the window says Tars stopped trying, and a start makes it try again', async () => {
  test.setTimeout(240_000);
  const { page, proxyPort, received, release, keep, errors, end, proxyState, start, launches, notice } =
    await boot({ port: Number(apiPort(31684)), held: true, approved: true, retryMs: '400' });
  try {
    // 5. The whole schedule, then the final words; never listening.
    await expect.poll(async () => (await proxyState()).phase, { timeout: 60_000 }).toBe('failed');
    const failed = await proxyState();
    await expect(notice).toHaveText(STOPPED, { timeout: 20_000 });
    keep({ failed, notice: await notice.textContent() });
    expect(failed).toMatchObject({ port: proxyPort, attempts: 8, maxAttempts: 8, listeningSince: null });
    await stepShot(page, 'endpoint-proxy-stopped-trying');

    // 6. The port still held, a start is refused and makes Tars try the whole schedule again.
    const refusedHeld = await start();
    expect(refusedHeld).toBe(REFUSED);
    await expect.poll(async () => (await proxyState()).phase, { timeout: 10_000 }).toBe('retrying');
    await expect.poll(async () => (await proxyState()).phase, { timeout: 60_000 }).toBe('failed');
    expect(launches()).toBe(0);
    expect(received).toEqual([]);
    // The port free: the next start makes Tars try again, waits for it, and goes on.
    await release();
    const started = await start();
    const back = await proxyState();
    keep({ refusedHeld, started, back, holderReceived: received });
    expect(started).toBe('started');
    expect(back.phase).toBe('listening');
    await expect(notice).toHaveCount(0, { timeout: 10_000 });
    await expect.poll(launches, { timeout: 30_000 }).toBe(1);
    await stepShot(page, 'endpoint-proxy-back-after-a-start');
    expect(received).toEqual([]);
    expect(errors).toEqual([]);
  } finally {
    await end();
  }
});

test('an endpoint approved in the window: the proxy listens from then on, and its first agent starts at once', async () => {
  test.setTimeout(240_000);
  const { page, proxyPort, standin, keep, errors, end, proxyState, start, launches, notice } =
    await boot({ port: Number(apiPort(31700)), held: false, approved: false, retryMs: '1000' });
  try {
    // 7. No approved endpoint: no port bound, and no line.
    const before = await proxyState();
    keep({ before });
    expect(before.phase).toBe('stopped');
    await expect(notice).toHaveCount(0);

    const approved = await page.evaluate(({ id, baseUrl }) => (window as unknown as Api).electronAPI.endpoints.approve(id, { baseUrl, extraHeaders: {} }), { id: EP, baseUrl: standin.baseUrl });
    const first = await start();
    const after = await proxyState();
    keep({ approved: approved.ok, first, after });
    expect(approved.ok).toBe(true);
    expect(first).toBe('started');
    expect(after).toMatchObject({ phase: 'listening', port: proxyPort });
    await expect.poll(launches, { timeout: 30_000 }).toBe(1);
    await stepShot(page, 'first-agent-after-approval');
    expect(errors).toEqual([]);
  } finally {
    await end();
  }
});

test('Tars started again while both its ports are held: a start asked meanwhile goes on once both are given back', async () => {
  test.setTimeout(240_000);
  // The tries are far apart, so the window is up and the start asked before the third one.
  const { page, received, release, keep, errors, end, proxyState, start, launches, notice } =
    await boot({ port: Number(apiPort(31704)), held: true, apiHeld: true, approved: true, retryMs: '30000' });
  try {
    // 9. Asked while neither port is Tars's: it waits, and nothing is launched.
    const asked = start();
    const held = await proxyState();
    keep({ held });
    expect(held.phase).toBe('retrying');
    expect(held.attempts).toBeLessThan(3);
    await page.waitForTimeout(1_000);
    expect(launches()).toBe(0);
    await expect(notice).toHaveCount(0);

    // Both given back together: the API listens first, and the start waits for the proxy too.
    await release();
    const answer = await asked;
    const after = await proxyState();
    keep({ answer, after, holderReceived: received });
    expect(answer).toBe('started');
    expect(after.phase).toBe('listening');
    await expect.poll(launches, { timeout: 30_000 }).toBe(1);
    expect(received).toEqual([]);
    await stepShot(page, 'started-after-both-ports-came-back');
    expect(errors).toEqual([]);
  } finally {
    await end();
  }
});

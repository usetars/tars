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
 * Another process holds the endpoint proxy's port (API_PORT + 2). The window warns while the proxy retries, no endpoint
 * agent starts until the proxy listens (so its token never goes to whatever holds the port), and once the port frees
 * the notice clears and the agent's message reaches its endpoint through the proxy.
 *
 * How it can fail, written before the code:
 *  1. While API_PORT + 2 is held, the window shows no warning, or one without the port.
 *  2. An endpoint agent starts while the proxy is not listening, or its token reaches the holder.
 *  3. After the holder releases the port, the proxy does not listen or the warning stays.
 *  4. Qwen Code's message does not reach the stand-in endpoint, or the holder sees an authorized request.
 *  5. An uncaught error in the page.
 * The artefact: values.json (the states, the notice, the refusal, the model statuses, what the endpoint and the holder
 * received), endpoint-requests.jsonl, screenshots. Red on the build before BAC-922: E1 (no endpointProxy state or
 * notice), E2 (the agent starts while the port is held).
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
  endpoints: { setKey(id: string, key: string): Promise<{ ok: boolean; error?: string }> };
  agent: {
    start(o: { id: string; prompt: string }): Promise<unknown>;
    sendInput(o: { id: string; input: string }): Promise<unknown>;
  };
} };
type Entry = Record<string, unknown> & {
  method?: string; url?: string; headers?: Record<string, string>; agent?: string;
  launch?: boolean; hook?: string; model?: boolean; status?: number;
};

test('the endpoint proxy port held: the window warns, no endpoint agent starts, and the message reaches its endpoint once the port frees', async () => {
  test.setTimeout(240_000);
  const port = Number(apiPort(31680));
  const proxyPort = port + 2;
  const received: Array<{ url?: string; authorization: boolean }> = [];
  const holder = http.createServer((req, res) => { received.push({ url: req.url, authorization: !!req.headers.authorization }); res.end('not tars'); });
  await new Promise<void>((resolve) => holder.listen(proxyPort, '127.0.0.1', resolve));
  let holderOpen = true;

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
  const Q = 'eeee5555-0000-4000-8000-0000000000b2';
  const EP = 'ep-bac922';
  fs.writeFileSync(path.join(dir, 'agents.json'), JSON.stringify([{
    id: Q, name: 'Q', character: 'robot', status: 'idle', permissionMode: 'bypass', projectPath: project, skills: [],
    provider: 'qwen-code', model: MODEL_ID, endpointId: EP, traces: true, cliPath: fakes['qwen-code'],
    createdAt: '2026-12-20T08:00:00.000Z', lastActivity: '2026-12-20T08:00:00.000Z',
  }], null, 2));
  fs.writeFileSync(path.join(dir, 'projects.json'), JSON.stringify([project]));
  fs.writeFileSync(path.join(dir, 'hermes-connection.json'), JSON.stringify({ mode: 'local', localPort: 9, authMode: 'token' }));
  fs.writeFileSync(path.join(dir, 'app-settings.json'), JSON.stringify({
    autoStartAgentsOnLaunch: false, ollamaBaseUrl: 'http://127.0.0.1:9', cliPaths: { qwencode: fakes['qwen-code'] },
    inferenceEndpoints: [{ id: EP, name: 'Remote host', baseUrl: standin.baseUrl, models: [MODEL_ID], approved: true, approvedBaseUrl: standin.baseUrl, holdMaxSeconds: 30, extraHeaders: {}, approvedExtraHeaders: {} }],
    traces: { record: true, projects: [project], capBytes: 1024 ** 3, retentionDays: 30, pairs: [{ harness: 'qwen-code', models: '*' }] },
  }, null, 2));

  const values: Record<string, unknown> = { apiPort: port, proxyPort };
  const keep = (more: Record<string, unknown>) => { Object.assign(values, more); recordValues(values); };
  const lines = (file: string) => (fs.existsSync(file) ? fs.readFileSync(file, 'utf8').trim().split('\n').filter(Boolean).map(l => JSON.parse(l)) : []) as Entry[];
  const errors: string[] = [];

  const app = await launchSandboxed(electron, home, {
    env: { NODE_ENV: 'development', DOROTHY_DEV_URL: DEV_URL, DOROTHY_API_PORT: String(port), DOROTHY_E2E: '1', DOROTHY_API_RETRY_MS: '5000' },
  });
  try {
    const page = await app.firstWindow();
    listenForErrors(page, errors);
    await markWhatsNewSeen(page, WHATS_NEW_STORAGE_KEY, String(LATEST_RELEASE.id));
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.goto(`${DEV_URL}/agents`, { waitUntil: 'domcontentloaded' });

    const proxyState = () => page.evaluate(() => (window as unknown as Api).electronAPI.endpointProxy.state());

    // 1. While the port is held, the window shows the proxy retrying with the port.
    await expect.poll(async () => (await proxyState()).phase, { timeout: 60_000 }).toBe('retrying');
    const notice = page.getByRole('status', { name: 'Endpoint proxy' });
    await expect(notice).toBeVisible({ timeout: 20_000 });
    await expect(notice).toContainText(String(proxyPort));
    const heldState = await proxyState();
    const noticeText = (await notice.textContent()) ?? '';
    keep({ heldState, noticeText });
    expect(heldState.port).toBe(proxyPort);
    expect(heldState.lastError).toMatch(/EADDRINUSE|in use/i);
    await stepShot(page, 'endpoint-proxy-port-held');

    // 2. An endpoint agent does not start while the proxy is not listening: no launch, no request to the holder.
    const refused = await page.evaluate(async (id) => {
      try { return { ok: true, result: await (window as unknown as Api).electronAPI.agent.start({ id, prompt: '' }) }; }
      catch (err) { return { ok: false, error: String((err as Error)?.message ?? err) }; }
    }, Q);
    keep({ refused });
    expect(refused.ok).toBe(false);
    expect(refused.error).toContain(String(proxyPort));
    await page.waitForTimeout(1_500);
    expect(lines(fakeLog).filter(e => e.launch && e.agent === Q)).toEqual([]);
    expect(received).toEqual([]);

    // 3. The holder releases the port: the proxy listens and the notice clears.
    await new Promise<void>((resolve) => holder.close(() => resolve()));
    holderOpen = false;
    await expect.poll(async () => (await proxyState()).phase, { timeout: 30_000 }).toBe('listening');
    const listening = await proxyState();
    keep({ listening });
    expect(listening.port).toBe(proxyPort);
    await expect(notice).toHaveCount(0, { timeout: 10_000 });
    await stepShot(page, 'endpoint-proxy-listening');

    // 4. The agent starts, and its message reaches the endpoint through the proxy with the endpoint's own key.
    expect((await page.evaluate(({ id, key }) => (window as unknown as Api).electronAPI.endpoints.setKey(id, key), { id: EP, key })).ok).toBe(true);
    await page.evaluate((id) => (window as unknown as Api).electronAPI.agent.start({ id, prompt: '' }), Q);
    await expect.poll(() => lines(fakeLog).filter(e => e.launch && e.agent === Q).length, { timeout: 30_000 }).toBeGreaterThan(0);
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
    await app.close().catch(() => {});
    if (holderOpen) await new Promise<void>((resolve) => holder.close(() => resolve()));
    await standin.close();
    await removeHome(home);
  }
});

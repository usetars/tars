import { test, expect, _electron as electron, type ElectronApplication, type Page } from '@playwright/test';
import * as fs from 'fs';
import * as http from 'http';
import * as os from 'os';
import * as path from 'path';
import { launchSandboxed, listenForErrors, recordValues, removeHome, stepShot } from './fixture.mjs';
import { DEV_URL, apiPort } from './ports.mjs';

/**
 * Traces, Upload says #934's notice `masking_too_old` (BAC-877) in the owner's words, as a wait, in the real app: the
 * back-office needs a newer masking of secrets than this Tars's, nothing is sent, and the sessions stay on this
 * computer. Frame: `Traces · upload · a Tars that masks in an older way`, and its light copy. Since the owner's series 2
 * of 18 December the line is Share recordings', in Settings, General, Session recording (frames c5 5.16 and 5.17).
 *
 * A sandbox with one traced agent, its project and endpoint opted in, sharing on, and a back-office stand-in on
 * loopback that takes the install and refuses every batch with `masking_version_too_old`.
 *
 * Written before the code. How it can fail (on the integration's head, the page says « offline: the back-office was
 * not reached (…) »):
 * 1. the upload's line is not the owner's sentence, word for word, or says offline or failed;
 * 2. it is not in the waiting tone;
 * 3. sharing reads off;
 * 4. an uncaught error in the page.
 *
 * The artefact: values.json (the state, the line read, the requests), a screenshot, and one in light.
 */

const WORDS = 'Update Tars to share again: this version masks secrets in an older way. Your sessions stay on this computer.';
const AGENT = 'eeee5555-0000-4000-8000-0000000008f9';

test('upload says a Tars that masks secrets in an older way in the owner\'s words, as a wait', async () => {
  test.setTimeout(240_000);
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'dorothy-e2e-upload-masking-too-old-'));
  const project = path.join(home, 'projects', 'project-a');
  const dataDir = path.join(home, '.tars');
  for (const d of [project, dataDir]) fs.mkdirSync(d, { recursive: true });
  fs.writeFileSync(path.join(dataDir, 'agents.json'), JSON.stringify([{
    id: AGENT, name: 'T', character: 'robot', status: 'idle', permissionMode: 'bypass', projectPath: project, skills: [],
    provider: 'qwen-code', traces: true, createdAt: '2026-12-17T08:00:00.000Z', lastActivity: '2026-12-17T08:00:00.000Z',
  }], null, 2));
  fs.writeFileSync(path.join(dataDir, 'projects.json'), JSON.stringify([project]));

  const requests: Array<{ method?: string; url?: string; status: number }> = [];
  const backOffice = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', c => chunks.push(c));
    req.on('end', () => {
      const url = req.url ?? '';
      const answer = (status: number, body: unknown, headers: Record<string, string> = {}) => {
        requests.push({ method: req.method, url, status });
        res.writeHead(status, { 'content-type': 'application/json', ...headers });
        res.end(JSON.stringify(body));
      };
      if (req.method === 'POST' && url === '/v1/installs') return answer(201, { installId: '00000000-0000-4000-8000-0000000008f7', token: 'tbi_e2e' });
      if (req.method === 'DELETE' && url === '/v1/installs/me') return answer(503, { error: 'deleting' }, { 'Retry-After': '5' });
      if (req.method === 'POST' && url === '/v1/blobs/missing') return answer(200, { missing: [] });
      if (req.method === 'PUT' && url.startsWith('/v1/blobs/')) return answer(201, {});
      if (req.method === 'PUT' && url.startsWith('/v1/batches/')) return answer(409, { error: 'masking_version_too_old', message: 'this back-office needs a newer masking' });
      return answer(404, { error: 'not_found' });
    });
  });
  await new Promise<void>(resolve => backOffice.listen(0, '127.0.0.1', resolve));
  const uploadUrl = `http://127.0.0.1:${(backOffice.address() as { port: number }).port}`;
  fs.writeFileSync(path.join(dataDir, 'app-settings.json'), JSON.stringify({
    autoStartAgentsOnLaunch: false,
    inferenceEndpoints: [{ id: 'ep-000001', name: 'E', baseUrl: 'http://127.0.0.1:9/v1', allowTraces: true, approved: true, approvedBaseUrl: 'http://127.0.0.1:9/v1', models: ['open-coder-1'] }],
    traces: { record: true, projects: [project], capBytes: 1024 ** 3, retentionDays: 30, pairs: [{ harness: 'qwen-code', models: '*' }], uploadUrl },
  }, null, 2));

  const values: Record<string, unknown> = { uploadUrl };
  const errors: string[] = [];
  const runtime = `${path.resolve('electron', 'dist')}/services/traces-runtime.js`;
  const record = (a: ElectronApplication, traceId: string, startedAt: number) => a.evaluate((_e, o) => {
    const store = process.mainModule!.require(o.runtime).traceStore();
    store.openTrace({ traceId: o.traceId, projectPath: o.project, agentId: o.agent, agentName: 'T', harness: 'qwen-code', endpointId: 'ep-000001', endpointName: 'E', model: 'open-coder-1', startedAt: o.startedAt });
    const body = (v: unknown) => Buffer.from(JSON.stringify(v));
    store.ingest({ traceId: o.traceId, agentId: o.agent, surface: 'openai_chat', startedAt: o.startedAt, endedAt: o.startedAt + 100, status: 200, contentType: 'application/json',
      requestBody: body({ model: 'open-coder-1', messages: [{ role: 'user', content: `the task of ${o.traceId}` }] }),
      responseBody: body({ choices: [{ message: { role: 'assistant', content: 'done' }, finish_reason: 'stop' }], usage: { prompt_tokens: 5, completion_tokens: 1 } }),
      attempts: 1, heldMs: 0 });
    store.endTrace(o.traceId, o.startedAt + 500);
  }, { runtime, traceId, startedAt, project, agent: AGENT });
  const pass = (a: ElectronApplication) => a.evaluate((_e, r) => process.mainModule!.require(r).traceUploader().runOnce(), runtime) as Promise<Record<string, unknown>>;

  const app = await launchSandboxed(electron, home, {
    env: { NODE_ENV: 'development', DOROTHY_DEV_URL: DEV_URL, DOROTHY_API_PORT: apiPort(31393), DOROTHY_E2E: '1' },
  });
  try {
    const page: Page = await app.firstWindow();
    listenForErrors(page, errors);
    await page.setViewportSize({ width: 1440, height: 900 });
    // Series 2 of 18 December (#956, #966): no Upload view; Settings, General, Session recording says it, under Share
    // recordings, on its line (`on · <the uploader's state>`).
    await page.goto(`${DEV_URL}/settings?section=session-recording`, { waitUntil: 'domcontentloaded' });
    await expect(page.getByRole('switch', { name: 'Record sessions', exact: true }), 'the block has read its settings').toBeEnabled({ timeout: 60_000 });
    const call = <T>(name: string, arg?: unknown) => page.evaluate(([n, x]) => (window as unknown as { electronAPI: { traces: Record<string, (v?: unknown) => Promise<unknown>> } }).electronAPI.traces[n as string](x), [name, arg] as const) as Promise<T>;
    expect(await call<{ ok: boolean }>('giveUploadConsent'), 'the consent to upload').toMatchObject({ ok: true });
    const now = Date.now();
    await record(app, 'kept-a', now - 5 * 60_000);
    values.pass = await pass(app);
    values.state = await call('uploadState');
    expect((values.state as { notice?: string }).notice, "main's notice").toBe('masking_too_old');

    // 1 to 3: the owner's sentence, as a wait; sharing still on.
    const line = page.locator('[data-share-value]');
    await expect(line).toHaveText(`on · ${WORDS}`, { timeout: 30_000 });
    values.line = (await line.innerText()).trim();
    await expect(line).toHaveClass(/text-status-waiting/);
    await expect(page.getByRole('switch', { name: 'Share recordings', exact: true })).toHaveAttribute('aria-checked', 'true');
    await stepShot(page, '01-masking-too-old');

    // Light, as its copy of the frame draws it.
    await page.evaluate(() => localStorage.setItem('tars-theme', 'light'));
    await page.reload({ waitUntil: 'domcontentloaded' });
    await expect(page.locator('[data-share-value]')).toHaveText(`on · ${WORDS}`, { timeout: 60_000 });
    await stepShot(page, '02-light');

    values.requests = requests;
    recordValues({ ...values, pageErrors: errors });
    expect(errors, errors.join('\n')).toEqual([]);
  } finally {
    await app.close().catch(() => { /* gone */ });
    await new Promise<void>(resolve => { backOffice.closeAllConnections(); backOffice.close(() => resolve()); });
    await removeHome(home);
  }
});

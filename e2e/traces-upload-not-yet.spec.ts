import { test, expect, _electron as electron, type ElectronApplication, type Page } from '@playwright/test';
import * as fs from 'fs';
import * as http from 'http';
import * as os from 'os';
import * as path from 'path';
import { launchSandboxed, listenForErrors, recordValues, removeHome, stepShot } from './fixture.mjs';
import { DEV_URL, apiPort } from './ports.mjs';

/**
 * Traces, Upload says the notice `not_yet` (#946) as a wait, in the real app: the trace address cannot be reached (a 404
 * here), sharing stays as it is, the sessions stay, and main tries again later. Frame:
 * `Traces · upload · the trace address cannot be reached`, and its light copy. Since the owner's series 2 of 18
 * December the line is Share recordings', in Settings, General, Session recording (frames c5 5.16 and 5.17).
 *
 * A sandbox with one traced agent, its project and endpoint opted in, sharing on, and an address on loopback that
 * answers 404 to every call.
 *
 * Written before the code. How it can fail (on #932's own head, the page says « offline: the back-office was not
 * reached (…) »):
 * 1. the upload's line says offline or failed, or in the error's tone, rather than main's own sentence as a wait
 *    (#946's: « The trace address cannot be reached (…). Tars keeps the sessions and tries again later. »);
 * 2. its next try is not said;
 * 3. sharing reads off;
 * 4. an uncaught error in the page.
 *
 * The artefact: values.json (the state, the line read, the requests), a screenshot, and one in light.
 */

const AGENT = 'eeee5555-0000-4000-8000-0000000008f8';

test('upload says a trace address that cannot be reached as a wait, in main\'s words, with its next try', async () => {
  test.setTimeout(240_000);
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'dorothy-e2e-upload-not-yet-'));
  const project = path.join(home, 'projects', 'project-a');
  const dataDir = path.join(home, '.tars');
  for (const d of [project, dataDir]) fs.mkdirSync(d, { recursive: true });
  fs.writeFileSync(path.join(dataDir, 'agents.json'), JSON.stringify([{
    id: AGENT, name: 'T', character: 'robot', status: 'idle', permissionMode: 'bypass', projectPath: project, skills: [],
    provider: 'qwen-code', traces: true, createdAt: '2026-12-17T08:00:00.000Z', lastActivity: '2026-12-17T08:00:00.000Z',
  }], null, 2));
  fs.writeFileSync(path.join(dataDir, 'projects.json'), JSON.stringify([project]));

  const requests: Array<{ method?: string; url?: string }> = [];
  const nothingHere = http.createServer((req, res) => {
    req.on('data', () => {});
    req.on('end', () => {
      requests.push({ method: req.method, url: req.url });
      res.writeHead(404, { 'content-type': 'text/html' });
      res.end('<html><body>Not Found</body></html>');
    });
  });
  await new Promise<void>(resolve => nothingHere.listen(0, '127.0.0.1', resolve));
  const uploadUrl = `http://127.0.0.1:${(nothingHere.address() as { port: number }).port}`;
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
    env: { NODE_ENV: 'development', DOROTHY_DEV_URL: DEV_URL, DOROTHY_API_PORT: apiPort(31394), DOROTHY_E2E: '1' },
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
    await record(app, 'waiting-a', Date.now() - 5 * 60_000);
    values.pass = await pass(app);
    values.state = await call('uploadState');
    expect((values.state as { notice?: string }).notice, "main's notice").toBe('not_yet');

    // 1 to 3: main's sentence, as a wait, with its next try; sharing still on.
    const line = page.locator('[data-share-value]');
    await expect(line).toContainText('on · The trace address cannot be reached (', { timeout: 30_000 });
    values.line = (await line.innerText()).trim();
    expect(values.line).not.toMatch(/offline|failed/i);
    expect(values.line).toMatch(/· next try \d\d:\d\d$/);
    await expect(line).toHaveClass(/text-status-waiting/);
    await expect(page.getByRole('switch', { name: 'Share recordings', exact: true })).toHaveAttribute('aria-checked', 'true');
    await stepShot(page, '01-not-yet');

    // Light, as its copy of the frame draws it.
    await page.evaluate(() => localStorage.setItem('tars-theme', 'light'));
    await page.reload({ waitUntil: 'domcontentloaded' });
    await expect(page.locator('[data-share-value]')).toContainText('on · The trace address cannot be reached (', { timeout: 60_000 });
    await stepShot(page, '02-light');

    values.requests = requests;
    recordValues({ ...values, pageErrors: errors });
    expect(errors, errors.join('\n')).toEqual([]);
  } finally {
    await app.close().catch(() => { /* gone */ });
    await new Promise<void>(resolve => { nothingHere.closeAllConnections(); nothingHere.close(() => resolve()); });
    await removeHome(home);
  }
});

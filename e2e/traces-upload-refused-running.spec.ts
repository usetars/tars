import { test, expect, _electron as electron, type ElectronApplication, type Page } from '@playwright/test';
import * as fs from 'fs';
import * as http from 'http';
import * as os from 'os';
import * as path from 'path';
import * as zlib from 'zlib';
import { launchSandboxed, listenForErrors, recordValues, removeHome, stepShot } from './fixture.mjs';
import { DEV_URL, apiPort } from './ports.mjs';

/**
 * Traces, Upload says what BAC-876's main knows (#937's contract), in the real app: a session the back-office refused
 * is named with its answer, and « delete everything sent » that the back-office is still doing is running, not failed.
 * Frame: `Traces · upload · a session refused, and a deletion running`, and its light copy.
 *
 * A sandbox with one traced agent (T, qwen-code), its project and endpoint opted in, and a back-office stand-in on
 * loopback that refuses one session's batch (`422 invalid_batch`, with `details`), takes the other, and answers the
 * install's deletion `503 deleting` with `Retry-After: 5`, every time.
 *
 * Since the owner's series 2 of 18 December (Q5 and Q6: session recording all or nothing, no Advanced) no view of the
 * window lists the refused sessions: 1 is held in main's upload state, which the window used to read it from, and the
 * deletion is Settings, General, Session recording's « Delete everything sent » (frames c5 5.16 and 5.17).
 *
 * Written before the code. How it can fail (on #937's own head, the page reads none of it):
 * 1. the refused session is not named: its agent, CLI, start, status and code, and the field the back-office did not
 *    take; or the note asks the user to do something;
 * 2. « delete everything sent » answered 503 is said failed (« not deleted »), or offers « Delete again » or the
 *    first button while it runs, or hides « Give up this deletion » (the Audit's M1); or its next try is not said;
 * 3. an uncaught error in the page.
 *
 * The artefact: values.json (the state, the words read, the back-office's requests), a screenshot per step, the last
 * in light.
 */

const AGENT = 'eeee5555-0000-4000-8000-0000000008f7';

test('upload names a refused session with its answer, and says a deletion still running is running', async () => {
  test.setTimeout(240_000);
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'dorothy-e2e-upload-refused-running-'));
  const project = path.join(home, 'projects', 'project-a');
  const dataDir = path.join(home, '.tars');
  for (const d of [project, dataDir]) fs.mkdirSync(d, { recursive: true });
  fs.writeFileSync(path.join(dataDir, 'agents.json'), JSON.stringify([{
    id: AGENT, name: 'T', character: 'robot', status: 'idle', permissionMode: 'bypass', projectPath: project, skills: [],
    provider: 'qwen-code', traces: true, createdAt: '2026-12-17T08:00:00.000Z', lastActivity: '2026-12-17T08:00:00.000Z',
  }], null, 2));
  fs.writeFileSync(path.join(dataDir, 'projects.json'), JSON.stringify([project]));

  const requests: Array<{ method?: string; url?: string; status: number }> = [];
  const unpack = (req: http.IncomingMessage, raw: Buffer): Buffer => {
    const enc = String(req.headers['content-encoding'] ?? '');
    if (enc === 'zstd') return (zlib as unknown as { zstdDecompressSync: (b: Buffer) => Buffer }).zstdDecompressSync(raw);
    return enc === 'gzip' ? zlib.gunzipSync(raw) : raw;
  };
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
      if (req.method === 'PUT' && url.startsWith('/v1/batches/')) {
        const batch = JSON.parse(unpack(req, Buffer.concat(chunks)).toString('utf8')) as { sessions?: Array<Record<string, unknown>> };
        const details: string[] = [];
        (batch.sessions ?? []).forEach((s, i) => { if (s.sessionId === 'refused-b') details.push(`sessions[${i}].finalStatus: must be a known status`); });
        if (details.length) return answer(422, { error: 'invalid_batch', message: 'the batch does not match the protocol', details });
        return answer(200, { replayed: false, missingBlobs: [] });
      }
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
    env: { NODE_ENV: 'development', DOROTHY_DEV_URL: DEV_URL, DOROTHY_API_PORT: apiPort(31395), DOROTHY_E2E: '1' },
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
    await record(app, 'sent-a', now - 5 * 60_000);
    await record(app, 'refused-b', now - 4 * 60_000);
    values.pass = await pass(app);

    // 1. The refused session, named with its answer, in main's upload state (no view lists it since series 2).
    type Refused = { harness: string; agentName?: string; status: number; code: string; details?: string[] };
    const held = await call<{ refused?: Refused[] }>('uploadState');
    values.refused = held.refused;
    expect(held.refused, 'one session refused').toHaveLength(1);
    expect(held.refused![0]).toMatchObject({ agentName: 'T', harness: 'qwen-code', status: 422, code: 'invalid_batch' });
    expect(held.refused![0].details ?? []).toContain('sessions[0].finalStatus: must be a known status');
    await stepShot(page, '01-session-recording');

    // 2. Delete everything sent, answered 503: running, never failed, nothing to press but Give up this deletion.
    const deleteRow = page.locator('[data-settings-row]').filter({ has: page.locator('[data-settings-label]', { hasText: /^Delete everything sent$/ }) });
    await deleteRow.getByRole('button', { name: 'Delete', exact: true }).click();
    await page.getByRole('dialog').filter({ hasText: 'Delete everything this Tars sent?' }).getByRole('button', { name: 'Delete everything', exact: true }).click({ timeout: 15_000 });
    const said = deleteRow.locator('[data-delete-value]');
    await expect(said).toContainText('the deletion is running · Tars asks the back-office again ', { timeout: 30_000 });
    values.deletionLine = (await said.innerText()).trim();
    expect(values.deletionLine).not.toMatch(/not deleted|failed/i);
    await expect(said).toHaveClass(/text-status-waiting/);
    // Nothing to delete again while it runs, since Tars asks again by itself (upload-words.ts, deletionLine); Give up
    // this deletion stays, for a back-office that is gone (the Audit's M1 on PR 942).
    values.deleteOfferedWhileRunning = await deleteRow.getByRole('button', { name: 'Delete', exact: true }).isEnabled();
    await expect(deleteRow.getByRole('button', { name: 'Delete', exact: true })).toBeDisabled();
    await expect(deleteRow.getByRole('button', { name: 'Give up this deletion', exact: true })).toBeVisible();
    values.state = await call('uploadState');
    await stepShot(page, '02-deletion-running');

    // Light, as its copy of the frame draws it: the deletion still owed, Give up this deletion offered.
    await page.evaluate(() => localStorage.setItem('tars-theme', 'light'));
    await page.reload({ waitUntil: 'domcontentloaded' });
    await expect(deleteRow.getByRole('button', { name: 'Give up this deletion', exact: true })).toBeVisible({ timeout: 60_000 });
    await stepShot(page, '03-light');

    values.requests = requests;
    recordValues({ ...values, pageErrors: errors });
    expect(errors, errors.join('\n')).toEqual([]);
  } finally {
    await app.close().catch(() => { /* gone */ });
    await new Promise<void>(resolve => { backOffice.closeAllConnections(); backOffice.close(() => resolve()); });
    await removeHome(home);
  }
});

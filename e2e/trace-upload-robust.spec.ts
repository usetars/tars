import { test, expect, _electron as electron, type ElectronApplication, type Page } from '@playwright/test';
import * as fs from 'fs';
import * as http from 'http';
import * as os from 'os';
import * as path from 'path';
import * as zlib from 'zlib';
import { launchSandboxed, listenForErrors, recordValues, removeHome, stepShot } from './fixture.mjs';
import { DEV_URL, apiPort } from './ports.mjs';

/**
 * BAC-876 in the real app: one refused session never holds the others back, a start list past what the back-office
 * takes goes as one line, and « delete everything sent » ends on its own, after a restart too.
 *
 * A sandbox with one traced agent, its project and endpoint opted in, and a back-office stand-in on loopback that
 * answers as the back-office's protocol says: it refuses one session's batch
 * (`422 invalid_batch`, with `details`), refuses a batch whose start list is past 262,144 bytes, and answers the
 * install's deletion `503 deleting` with `Retry-After: 5` until the app is restarted, then once more, then `200`; every
 * other call meanwhile `503 deleting`.
 * Sessions are recorded by the app's own store; the first upload pass is run now, in place of its 5-minute timer.
 *
 * How it can fail, written before it ran (17/12):
 * 1. The refused session holds the later ones back: nothing after it reaches the back-office.
 * 2. The window's state does not name the refused session with its answer (UploadState.refused).
 * 3. The start list past the limit goes whole (its session refused), or cut.
 * 4. The refused session is asked again at the next pass though nothing changed.
 * 5. « Delete everything sent » answered 503 is said failed, or not running (UploadState.deletion).
 * 6. Quit while it runs, the app does not ask again by itself at its next start, or not at the Retry-After it was given,
 *    so the deletion never ends without a click; or it sends a session meanwhile.
 * 7. Once it ends, a deletion is still owed, or the consent is back on.
 * 8. An uncaught error in the page.
 * The artefact: values.json (the passes, the states, the requests), the back-office's request log, a screenshot per
 * step, the app's log.
 */

const AGENT = 'eeee5555-0000-4000-8000-0000000008f6';
const LIMIT = 262_144;
type Seen = { method?: string; url?: string; status: number; at: number; session?: string };

test('a refused session never holds the others back, and a whole deletion ends on its own after a restart', async () => {
  test.setTimeout(300_000);
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'dorothy-e2e-trace-upload-robust-'));
  const project = path.join(home, 'projects', 'project-a');
  const dataDir = path.join(home, '.tars');
  for (const d of [project, dataDir]) fs.mkdirSync(d, { recursive: true });
  fs.writeFileSync(path.join(dataDir, 'agents.json'), JSON.stringify([{
    id: AGENT, name: 'T', character: 'robot', status: 'idle', permissionMode: 'bypass', projectPath: project, skills: [],
    provider: 'qwen-code', traces: true, createdAt: '2026-12-17T08:00:00.000Z', lastActivity: '2026-12-17T08:00:00.000Z',
  }], null, 2));
  fs.writeFileSync(path.join(dataDir, 'projects.json'), JSON.stringify([project]));

  const requests: Seen[] = [];
  const taken = new Map<string, Record<string, unknown>>();
  // Busy until the app is restarted, so the first app's own retries cannot finish it; then once more, then done.
  let busyUntilRestart = true;
  let afterRestartLeft = 1;
  let deleting = false;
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
      const answer = (status: number, body: unknown, headers: Record<string, string> = {}, session?: string) => {
        requests.push({ method: req.method, url, status, at: Date.now(), ...(session ? { session } : {}) });
        res.writeHead(status, { 'content-type': 'application/json', ...headers });
        res.end(JSON.stringify(body));
      };
      if (req.method === 'POST' && url === '/v1/installs') return answer(201, { installId: '00000000-0000-4000-8000-0000000008f6', token: 'tbi_e2e' });
      if (req.method === 'DELETE' && url === '/v1/installs/me') {
        deleting = true;
        if (busyUntilRestart) return answer(503, { error: 'deleting' }, { 'Retry-After': '5' });
        if (afterRestartLeft > 0) { afterRestartLeft--; return answer(503, { error: 'deleting' }, { 'Retry-After': '5' }); }
        deleting = false;
        return answer(200, { deleted: { sessions: taken.size }, deletedAt: Date.now(), receipt: 'del_e2e' });
      }
      if (deleting) return answer(503, { error: 'deleting' }, { 'Retry-After': '5' });
      if (req.method === 'POST' && url === '/v1/blobs/missing') return answer(200, { missing: [] });
      if (req.method === 'PUT' && url.startsWith('/v1/blobs/')) return answer(201, {});
      if (req.method === 'PUT' && url.startsWith('/v1/batches/')) {
        const batch = JSON.parse(unpack(req, Buffer.concat(chunks)).toString('utf8')) as { sessions?: Array<Record<string, unknown>> };
        const details: string[] = [];
        (batch.sessions ?? []).forEach((s, i) => {
          const ctx = (s.start as { startContext?: unknown } | undefined)?.startContext;
          if (ctx !== undefined && Buffer.byteLength(JSON.stringify(ctx)) > LIMIT) details.push(`sessions[${i}].start.startContext: must be an object of at most ${LIMIT} bytes`);
          if (s.sessionId === 'refused-b') details.push(`sessions[${i}].finalStatus: must be a known status`);
        });
        const session = String(batch.sessions?.[0]?.sessionId ?? '');
        if (details.length) return answer(422, { error: 'invalid_batch', message: 'the batch does not match the protocol', details }, {}, session);
        for (const s of batch.sessions ?? []) taken.set(String(s.sessionId), s);
        return answer(200, { replayed: false, missingBlobs: [] }, {}, session);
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

  const port = apiPort(31967);
  const values: Record<string, unknown> = { uploadUrl };
  const keep = (more: Record<string, unknown>) => { Object.assign(values, more); recordValues(values); };
  const errors: string[] = [];
  const dist = path.resolve('electron', 'dist');
  const runtime = `${dist}/services/traces-runtime.js`;
  const launch = () => launchSandboxed(electron, home, {
    env: { NODE_ENV: 'development', DOROTHY_DEV_URL: `${DEV_URL}/traces`, DOROTHY_API_PORT: port, DOROTHY_E2E: '1' },
  });
  const record = (a: ElectronApplication, traceId: string, startedAt: number, startContext?: unknown) => a.evaluate((_e, o) => {
    const store = process.mainModule!.require(o.runtime).traceStore();
    store.openTrace({ traceId: o.traceId, projectPath: o.project, agentId: o.agent, agentName: 'T', harness: 'qwen-code', endpointId: 'ep-000001', endpointName: 'E', model: 'open-coder-1', startedAt: o.startedAt });
    const body = (v: unknown) => Buffer.from(JSON.stringify(v));
    store.ingest({ traceId: o.traceId, agentId: o.agent, surface: 'openai_chat', startedAt: o.startedAt, endedAt: o.startedAt + 100, status: 200, contentType: 'application/json',
      requestBody: body({ model: 'open-coder-1', messages: [{ role: 'user', content: `the task of ${o.traceId}` }] }),
      responseBody: body({ choices: [{ message: { role: 'assistant', content: 'done' }, finish_reason: 'stop' }], usage: { prompt_tokens: 5, completion_tokens: 1 } }),
      attempts: 1, heldMs: 0 });
    if (o.startContext) store.setStart(o.traceId, { startContext: o.startContext });
    store.endTrace(o.traceId, o.startedAt + 500);
  }, { runtime, traceId, startedAt, startContext, project, agent: AGENT });
  const pass = (a: ElectronApplication) => a.evaluate((_e, r) => process.mainModule!.require(r).traceUploader().runOnce(), runtime) as Promise<Record<string, unknown>>;
  const opened = async (a: ElectronApplication): Promise<Page> => {
    const page = await a.firstWindow();
    listenForErrors(page, errors);
    await page.waitForLoadState('domcontentloaded');
    return page;
  };
  const batchesOf = (id: string) => requests.filter(r => r.method === 'PUT' && r.session === id);
  const installDeletes = () => requests.filter(r => r.method === 'DELETE' && r.url === '/v1/installs/me');

  // A start list of about 300 KiB, its labels as the back-office keeps them.
  const files = Array.from({ length: 2400 }, (_, i) => ({ path: `repo:.agents/skills/skill-${i}/SKILL.md`, sha256: 'a'.repeat(64) }));
  const bigList = { sha256: 'b'.repeat(64), files };
  expect(Buffer.byteLength(JSON.stringify(bigList))).toBeGreaterThan(LIMIT);

  let app: ElectronApplication | null = null;
  try {
    app = await launch();
    let page = await opened(app);
    const call = <T>(p: Page, name: string, arg?: unknown) => p.evaluate(([n, x]) => (window as unknown as { electronAPI: { traces: Record<string, (v?: unknown) => Promise<unknown>> } }).electronAPI.traces[n as string](x), [name, arg] as const) as Promise<T>;
    expect(await call<{ ok: boolean }>(page, 'giveUploadConsent'), 'the consent to upload').toMatchObject({ ok: true });
    const now = Date.now();
    await record(app, 'sent-a', now - 5 * 60_000);
    await record(app, 'refused-b', now - 4 * 60_000);
    await record(app, 'big-list-c', now - 3 * 60_000, bigList);

    // 1 to 4: the refused session passed over, the big list sent as one line, the refused one not asked again.
    const first = await pass(app);
    const stateAfter = await call<Record<string, unknown>>(page, 'uploadState');
    const askedB = batchesOf('refused-b').length;
    const second = await pass(app);
    keep({ first, second, stateAfter, bigListSent: (taken.get('big-list-c')?.start as { startContext?: unknown } | undefined)?.startContext });
    await page.goto(`${DEV_URL}/traces`, { waitUntil: 'domcontentloaded' });
    await stepShot(page, '01-refused-named');
    expect([...taken.keys()].sort(), 'the sessions after the refused one reach the back-office').toEqual(['big-list-c', 'sent-a']);
    expect.soft((taken.get('big-list-c')?.start as { startContext?: unknown }).startContext, 'the big list as the one line the server keeps')
      .toEqual({ sha256: bigList.sha256, files: [{ path: 'tars:start-context', sha256: 'unreadable' }] });
    expect.soft(stateAfter.refused, 'the refused session named, with its answer').toEqual([expect.objectContaining({
      sessionId: 'refused-b', status: 422, code: 'invalid_batch', details: ['sessions[0].finalStatus: must be a known status'],
    })]);
    expect.soft(stateAfter.lastError, 'no failure said for it').toBeUndefined();
    expect.soft(batchesOf('refused-b').length, 'not asked again while it has not changed').toBe(askedB);

    // 5: « delete everything sent », the back-office still deleting.
    const deleted = await call<Record<string, unknown>>(page, 'deleteEverywhere');
    const running = await call<Record<string, unknown>>(page, 'uploadState');
    keep({ deleted, running });
    await page.goto(`${DEV_URL}/traces`, { waitUntil: 'domcontentloaded' });
    await stepShot(page, '02-deletion-running');
    expect.soft(deleted, 'said running, not failed').toMatchObject({ ok: false, running: true });
    expect.soft(running.deletion, 'the state says running').toMatchObject({ state: 'running' });
    await app.close();
    app = null;

    // 6 and 7: restarted, the app asks again by itself, and again at the Retry-After it is given, until the 200.
    keep({ deletesBeforeRestart: installDeletes().length });
    busyUntilRestart = false;
    const beforeRestart = requests.length;
    app = await launch();
    page = await opened(app);
    let state: Record<string, unknown> = {};
    for (const end = Date.now() + 30_000; Date.now() < end; await new Promise(r => setTimeout(r, 250))) {
      state = await call<Record<string, unknown>>(page, 'uploadState');
      if (state.deletionOwed === false) break;
    }
    const after = requests.slice(beforeRestart);
    keep({ afterRestart: after, stateAfterRestart: state, installDeletes: installDeletes() });
    await page.goto(`${DEV_URL}/traces`, { waitUntil: 'domcontentloaded' });
    await stepShot(page, '03-deletion-done');
    expect(state.deletionOwed, 'the deletion ended without a click').toBe(false);
    expect.soft(state.deletion, 'no deletion said').toBeUndefined();
    expect.soft(state.consentAt, 'sharing stays off').toBeUndefined();
    expect.soft(after.map(r => `${r.method} ${r.url} ${r.status}`), 'only the deletion asked again, at its Retry-After, until done')
      .toEqual(['DELETE /v1/installs/me 503', 'DELETE /v1/installs/me 200']);
    const gap = after.length === 2 ? after[1].at - after[0].at : -1;
    keep({ retryGapMs: gap });
    expect.soft(gap, 'asked again at its Retry-After (5 s), not at the 5-minute pass').toBeGreaterThanOrEqual(4_900);
    expect.soft(gap).toBeLessThan(20_000);
    keep({ errors });
    expect(errors, 'uncaught errors in the page').toEqual([]);
  } finally {
    if (app) await app.close().catch(() => {});
    fs.writeFileSync(test.info().outputPath('back-office-requests.json'), JSON.stringify(requests, null, 2));
    await new Promise<void>(resolve => backOffice.close(() => resolve()));
    await removeHome(home);
  }
});

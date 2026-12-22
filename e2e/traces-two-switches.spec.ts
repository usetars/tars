import { test, expect, _electron as electron, type ElectronApplication, type Page } from '@playwright/test';
import * as fs from 'fs';
import * as http from 'http';
import * as path from 'path';
import { randomBytes } from 'crypto';
import { execFileSync } from 'child_process';
import { launchSandboxed, listenForErrors, recordValues, removeHome, stepShot } from './fixture.mjs';
import { writeFakeClis } from './fake-clis.mjs';
import { startStandIn, MODEL_ID } from './stand-in-openai-endpoint.mjs';
import { DEV_URL, apiPort } from './ports.mjs';

/**
 * Traces in two switches (the owner's order of 18/12, B4: "pourquoi ça me propose les traces à cet endroit?? Ça n'a
 * aucun sens"): (1) record my agents' sessions on this computer, (2) share them with Tars. On 2.1.0 a session was
 * recorded only when five settings in five places all said yes (the endpoint approved, the project opted in, the agent
 * opted in, the model not closed, the harness and model pair on a list that shipped empty), and on the owner's Mac
 * nothing ever was.
 *
 * The real app, two stand-in Qwen Code agents on one approved endpoint (e2e/stand-in-openai-endpoint.mjs on loopback,
 * a dummy key), neither with a trace switch of its own, no project opted in, no pair named, and a back-office address
 * on loopback that records every request it gets (and answers 404). Asserted:
 * 1. (1) off, as a new install has it: A's task reaches the endpoint, and no session is recorded.
 * 2. (1) turned on through the window's own call, and nothing else: B's task, started after, is recorded, one session,
 *    B's, with its request.
 * 2b. (The Audit's I2 on #959, added before its code.) (1) turned off while B's session runs: B's next task is not
 *    recorded, and what was recorded of B's session stays, its requests as they were (deleting is Delete, apart).
 *    Red at cd07b91f94, where the session is removed at its next request. (1) is turned on again for what follows.
 * 3. (2) off: a pass of the uploader sends nothing, and no request reaches the back-office address.
 * 4. The witness of 3: (2) turned on, the same pass reaches the back-office address.
 * Written before the code; red on 17e73c6ebc, where step 2 records nothing (no pair, no project, no agent switch).
 * The artefact: values.json (the settings read, the sessions, the passes, the back-office's requests), a screenshot of
 * the Traces page, the stand-in's request log, the fakes' log, the app's log.
 */

const A = 'eeee5555-0000-4000-8000-0000000002a1';
const B = 'eeee5555-0000-4000-8000-0000000002b2';
const EP = 'ep-0e2e2f';
type Api = { electronAPI: Record<string, Record<string, (...a: unknown[]) => Promise<unknown>>> };
type Entry = Record<string, unknown>;

test('recording follows one switch of the owner\'s, sharing another, and nothing else decides', async () => {
  test.setTimeout(4 * 60_000);
  const home = fs.mkdtempSync('/tmp/dorothy-e2e-traces-two-switches-');
  const project = path.join(home, 'projects', 'project-a');
  const dir = path.join(home, '.tars');
  for (const d of [project, dir]) fs.mkdirSync(d, { recursive: true });
  execFileSync('git', ['init', '-q', project]);
  const fakes = writeFakeClis(home, ['qwen-code']);
  const fakeLog = path.join(home, 'fake-cli.jsonl');
  const endpointLog = test.info().outputPath('endpoint-requests.jsonl');
  const key = `e2e-endpoint-key-${randomBytes(6).toString('hex')}`;
  const standin = await startStandIn({ key, log: endpointLog });

  // The back-office address: every request it gets, kept; a 404 to each, so nothing is ever taken as sent.
  const office: Array<{ method?: string; url?: string }> = [];
  const backOffice = http.createServer((req, res) => {
    req.on('data', () => {});
    req.on('end', () => { office.push({ method: req.method, url: req.url }); res.writeHead(404, { 'content-type': 'text/plain' }); res.end('not here'); });
  });
  await new Promise<void>(resolve => backOffice.listen(0, '127.0.0.1', resolve));
  const uploadUrl = `http://127.0.0.1:${(backOffice.address() as { port: number }).port}`;

  fs.writeFileSync(path.join(dir, 'agents.json'), JSON.stringify([A, B].map((id, i) => ({
    id, name: i === 0 ? 'A' : 'B', character: 'robot', status: 'idle', permissionMode: 'bypass', projectPath: project, skills: [],
    provider: 'qwen-code', model: MODEL_ID, endpointId: EP, cliPath: fakes['qwen-code'],
    createdAt: '2026-12-18T08:00:00.000Z', lastActivity: '2026-12-18T08:00:00.000Z',
  })), null, 2));
  fs.writeFileSync(path.join(dir, 'projects.json'), JSON.stringify([project]));
  fs.writeFileSync(path.join(dir, 'hermes-connection.json'), JSON.stringify({ mode: 'local', localPort: 9, authMode: 'token' }));
  // Seeded as approved: the fixture writes the approval where Tars keeps the owner's (ownerApprovedSeed). Nothing
  // about recording: no project, no pair, no switch.
  fs.writeFileSync(path.join(dir, 'app-settings.json'), JSON.stringify({
    autoStartAgentsOnLaunch: false, ollamaBaseUrl: 'http://127.0.0.1:9', cliPaths: { qwencode: fakes['qwen-code'] },
    inferenceEndpoints: [{ id: EP, name: 'Local models', baseUrl: standin.baseUrl, models: [MODEL_ID], approved: true, approvedBaseUrl: standin.baseUrl, holdMaxSeconds: 30, extraHeaders: {}, approvedExtraHeaders: {} }],
    traces: { uploadUrl },
  }, null, 2));

  const port = apiPort(31996);
  const runtime = `${path.resolve('electron', 'dist')}/services/traces-runtime.js`;
  const values: Record<string, unknown> = { uploadUrl };
  const keep = (more: Record<string, unknown>) => { Object.assign(values, more); recordValues(values); };
  const lines = (file: string) => (fs.existsSync(file) ? fs.readFileSync(file, 'utf8').trim().split('\n').filter(Boolean).map(l => JSON.parse(l)) : []) as Entry[];
  const errors: string[] = [];
  let app: ElectronApplication | undefined;
  try {
    app = await launchSandboxed(electron, home, { env: { NODE_ENV: 'development', DOROTHY_DEV_URL: DEV_URL, DOROTHY_API_PORT: port, DOROTHY_E2E: '1' } });
    const appLog = test.info().outputPath('app.log');
    app.process().stdout?.on('data', (d) => fs.appendFileSync(appLog, d));
    app.process().stderr?.on('data', (d) => fs.appendFileSync(appLog, d));
    const page: Page = await app.firstWindow();
    listenForErrors(page, errors);
    const api = <T>(group: string, name: string, ...args: unknown[]) =>
      page.evaluate(({ group, name, args }) => ((window as unknown as Api).electronAPI[group][name] as (...a: unknown[]) => Promise<unknown>)(...args), { group, name, args }) as Promise<T>;
    const sessions = async () => (await api<{ sessions: Array<{ agentId: string; requestCount: number }> }>('traces', 'list', {})).sessions;
    const pass = () => app!.evaluate((_e, r) => process.mainModule!.require(r).traceUploader().runOnce(), runtime) as Promise<Record<string, unknown>>;
    const pending = () => app!.evaluate(async (_e, r) => (await process.mainModule!.require(r).traceUploader().state()).pendingSessions, runtime) as Promise<number>;
    /** One task typed to the agent, answered by the stand-in through the proxy. */
    const task = async (id: string) => {
      await api('agent', 'start', { id, prompt: '' });
      await expect.poll(() => lines(fakeLog).some(e => e.hook === 'SessionStart' && e.agent === id), { timeout: 60_000, message: `${id} ready` }).toBe(true);
      await api('agent', 'sendInput', { id, input: 'Run the probe and report what it printed.' });
      await new Promise(r => setTimeout(r, 300));
      await api('agent', 'sendInput', { id, input: '\r' });
      await expect.poll(() => lines(fakeLog).some(e => e.model && e.agent === id && e.status === 200), { timeout: 60_000, message: `${id}'s model call` }).toBe(true);
    };

    expect((await api<{ ok: boolean; error?: string }>('endpoints', 'setKey', EP, key)).ok, 'the key set').toBe(true);

    // 1. (1) off, as it ships: A's session reaches the endpoint, and nothing is recorded.
    const before = await api<Record<string, unknown>>('traces', 'settings');
    await task(A);
    await new Promise(r => setTimeout(r, 1500));
    const afterA = await sessions();
    keep({ settingsAsShipped: before, sessionsWithRecordingOff: afterA });
    expect.soft(before.record, 'recording, as a new install has it').toBe(false);
    expect(afterA, 'nothing recorded while (1) is off').toEqual([]);

    // 2. (1) on, and nothing else: B's session is recorded.
    const turnedOn = await api<{ ok: boolean; settings?: Record<string, unknown>; error?: string }>('traces', 'setSettings', { record: true });
    keep({ turnedOn });
    expect(turnedOn.ok, 'recording turned on').toBe(true);
    expect.soft(turnedOn.settings, 'the settings main answers with').toMatchObject({ record: true, projects: [], pairs: [] });
    await task(B);
    await expect.poll(async () => (await sessions()).map(s => [s.agentId, s.requestCount > 0]), { timeout: 30_000, message: 'B\'s session recorded' }).toEqual([[B, true]]);
    keep({ sessionsWithRecordingOn: await sessions() });

    // 2b. (1) off while B's session runs: its next task is not recorded, and what was recorded stays.
    const kept = (await sessions())[0];
    const answered = () => lines(fakeLog).filter(e => e.model && e.agent === B && e.status === 200).length;
    const answeredBefore = answered();
    expect(await api<{ ok: boolean }>('traces', 'setSettings', { record: false }), 'recording turned off').toMatchObject({ ok: true });
    await api('agent', 'sendInput', { id: B, input: 'Run the probe once more.' });
    await new Promise(r => setTimeout(r, 300));
    await api('agent', 'sendInput', { id: B, input: '\r' });
    await expect.poll(answered, { timeout: 60_000, message: 'B\'s next model call' }).toBeGreaterThan(answeredBefore);
    await new Promise(r => setTimeout(r, 1500));
    const afterOff = await sessions();
    keep({ sessionKeptBeforeOff: kept, sessionsAfterRecordingOff: afterOff });
    expect(afterOff.map(s => [s.agentId, s.requestCount]), 'B\'s session kept as it was').toEqual([[B, kept.requestCount]]);
    expect(await api<{ ok: boolean }>('traces', 'setSettings', { record: true }), 'recording on again').toMatchObject({ ok: true });

    // 3. (2) off: nothing is sent. (What would go once it is on is still counted: that is what the window shows.)
    const fromOff = office.length;
    const passOff = await pass();
    const pendingOff = await pending();
    keep({ passWithSharingOff: passOff, pendingWithSharingOff: pendingOff, officeWithSharingOff: office.slice(fromOff) });
    expect(passOff, 'a pass while (2) is off').toMatchObject({ sent: 0, skipped: 'off' });
    expect(office.slice(fromOff), 'requests to the back-office while (2) is off').toEqual([]);

    // 4. The witness: (2) on, the same pass reaches the back-office address.
    expect(await api<{ ok: boolean }>('traces', 'giveUploadConsent'), 'sharing turned on').toMatchObject({ ok: true });
    const fromOn = office.length;
    const passOn = await pass();
    keep({ passWithSharingOn: passOn, officeWithSharingOn: office.slice(fromOn) });
    expect(office.length - fromOn, 'requests to the back-office once (2) is on').toBeGreaterThan(0);

    await page.goto(`${DEV_URL}/traces`, { waitUntil: 'domcontentloaded' });
    await stepShot(page, '01-traces-recorded');
    keep({ pageErrors: errors, endpointPosts: lines(endpointLog).filter(e => e.method === 'POST').length });
    expect(errors, errors.join('\n')).toEqual([]);
  } finally {
    await app?.close().catch(() => {});
    await standin.close();
    await new Promise<void>(resolve => { backOffice.closeAllConnections(); backOffice.close(() => resolve()); });
    await removeHome(home);
  }
});

import { test, expect, _electron as electron, type ElectronApplication, type Page } from '@playwright/test';
import * as fs from 'fs';
import * as path from 'path';
import { randomBytes } from 'crypto';
import { execFileSync } from 'child_process';
import { launchSandboxed, listenForErrors, recordValues, removeHome, stepShot } from './fixture.mjs';
import { writeFakeClis } from './fake-clis.mjs';
import { startFakeRelay } from '../__tests__/fixtures/fake-tars-relay';
import { startStandIn, MODEL_ID } from './stand-in-openai-endpoint.mjs';
import { DEV_URL, apiPort } from './ports.mjs';

/**
 * Tars stops recording sessions under 5 GiB free, says it at once, and is back by itself at 6 GiB (BAC-1118), in the
 * real app with made-up data: one agent on an approved endpoint (a stand-in on loopback), recording on. The free space
 * is read from a file the test writes (DOROTHY_E2E_FREE_BYTES_FILE, a test build only). The window's own channel is
 * read, the system's notifications as the app shows them, and the line on the Traces page and in Settings, General, in
 * both interfaces: the first start is in the classic one, the second in the new one.
 *
 * How it fails, written before the code:
 * 1. With room, the agent's request is not recorded: nothing below would prove anything.
 * 2. Under 5 GiB the window hears nothing, or without the time, the free space and the space it resumes at; the system
 *    shows no notification, or two; the agent's next request is recorded, or the agent gets no answer.
 * 3. A restart at 5.5 GiB records again, loses the time of the stop, or notifies again.
 * 4. At 6 GiB the window or the system is not told, or twice, or the next request is not kept.
 * 5. An uncaught error in the page.
 * 6. The user's phone (a stand-in of Hermes on loopback, its connection saved) hears nothing of the stop, hears it
 *    twice, or hears the return too.
 * 7. The Traces page, open at the stop, goes on saying « recording on », or Settings says nothing under « Record
 *    sessions »; opened during the stop, after the restart, one of them does not say it; or it stays once recording is back.
 *    Or the space it says is free is not the disk's: 4 GB, then 5.5 GB while it is still stopped.
 * The artefact: values.json (what the window heard, the notifications, the counts, what the phone got), the lines on the pages), screenshots, the logs.
 * To run it again: npx playwright test e2e/traces-recording-stops.spec.ts
 */

const A = 'eeee5555-0000-4000-8000-000000001118';
const EP = 'ep-0e1118';
const GIB = 1024 ** 3;
const stoppedAt = (free: string) => `Recording stopped: ${free} is free on this disk. It is back by itself at 6 GB.`;
type State = { paused: boolean; since?: number; freeBytes: number | null; floorBytes: number; resumeBytes: number };
type Entry = Record<string, unknown>;
type Traces = Record<string, (...a: unknown[]) => Promise<unknown>>;
type Win = { electronAPI: Record<string, Traces>; heard?: State[] };

test('recording stops under 5 GiB, says it once, holds over a restart, and is back at 6 GiB', async () => {
  test.setTimeout(8 * 60_000);
  const home = fs.mkdtempSync('/tmp/dorothy-e2e-recording-stops-');
  const project = path.join(home, 'projects', 'project-a');
  const dir = path.join(home, '.tars');
  for (const d of [project, dir]) fs.mkdirSync(d, { recursive: true });
  execFileSync('git', ['init', '-q', project]);
  const fakes = writeFakeClis(home, ['qwen-code']);
  const fakeLog = path.join(home, 'fake-cli.jsonl');
  const freeFile = path.join(home, 'free-bytes.txt');
  const free = (gib: number) => fs.writeFileSync(freeFile, String(gib * GIB));
  free(10);
  const key = `e2e-endpoint-key-${randomBytes(6).toString('hex')}`;
  const standin = await startStandIn({ key, log: test.info().outputPath('endpoint-requests.jsonl') });
  fs.writeFileSync(path.join(dir, 'agents.json'), JSON.stringify([{
    id: A, name: 'A', character: 'robot', status: 'idle', permissionMode: 'bypass', projectPath: project, skills: [],
    provider: 'qwen-code', model: MODEL_ID, endpointId: EP, cliPath: fakes['qwen-code'],
    createdAt: '2026-12-18T08:00:00.000Z', lastActivity: '2026-12-18T08:00:00.000Z',
  }], null, 2));
  fs.writeFileSync(path.join(dir, 'projects.json'), JSON.stringify([project]));
  fs.writeFileSync(path.join(dir, 'app-settings.json'), JSON.stringify({
    autoStartAgentsOnLaunch: false, notificationsEnabled: true, ollamaBaseUrl: 'http://127.0.0.1:9', cliPaths: { qwencode: fakes['qwen-code'] },
    inferenceEndpoints: [{ id: EP, name: 'Local models', baseUrl: standin.baseUrl, models: [MODEL_ID], approved: true, approvedBaseUrl: standin.baseUrl, holdMaxSeconds: 30, extraHeaders: {}, approvedExtraHeaders: {} }],
    traces: { record: true },
  }, null, 2));

  const hermes = await startFakeRelay('e2e-hermes-token');
  const phone = () => hermes.sends.filter(s => s.text.includes('Session recording')).map(s => s.text);
  const port = apiPort(32082);
  const values: Record<string, unknown> = {};
  const keep = (more: Record<string, unknown>) => { Object.assign(values, more); recordValues(values); };
  const lines = (file: string) => (fs.existsSync(file) ? fs.readFileSync(file, 'utf8').trim().split('\n').filter(Boolean).map(l => JSON.parse(l)) : []) as Entry[];
  const errors: string[] = [];
  let app: ElectronApplication | undefined;
  let page: Page;
  const start = async (n: number) => {
    app = await launchSandboxed(electron, home, {
      env: { NODE_ENV: 'development', DOROTHY_DEV_URL: DEV_URL, DOROTHY_API_PORT: port, DOROTHY_E2E: '1', DOROTHY_E2E_FREE_BYTES_FILE: freeFile },
    });
    const log = test.info().outputPath(`app-${n}.log`);
    app.process().stdout?.on('data', (d) => fs.appendFileSync(log, d));
    app.process().stderr?.on('data', (d) => fs.appendFileSync(log, d));
    // Every notification the app shows from now on, by its title and body.
    await app.evaluate(({ Notification }) => {
      const shown: string[][] = [];
      (globalThis as unknown as { shown: string[][] }).shown = shown;
      const show = Notification.prototype.show;
      Notification.prototype.show = function (this: { title: string; body: string }) { shown.push([this.title, this.body]); show.call(this as never); };
    });
    page = await app.firstWindow();
    listenForErrors(page, errors);
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.waitForLoadState('domcontentloaded');
    await page.goto(`${DEV_URL}/traces`, { waitUntil: 'domcontentloaded' });
    await page.waitForFunction(() => !!(window as unknown as Partial<Win>).electronAPI);
    await page.evaluate(() => {
      const w = window as unknown as Win;
      w.heard = [];
      (w.electronAPI.traces.onRecordingState as unknown as (cb: (s: State) => void) => void)(s => { w.heard!.push(s); });
    });
  };
  const api = <T>(group: string, name: string, ...args: unknown[]) =>
    page.evaluate(({ group, name, args }) => (window as unknown as Win).electronAPI[group][name](...args), { group, name, args }) as Promise<T>;
  const state = () => api<State>('traces', 'recordingState');
  const heard = () => page.evaluate(() => (window as unknown as Win).heard!);
  const shown = async () => (await app!.evaluate(() => (globalThis as unknown as { shown: string[][] }).shown)).filter(([title]) => title.startsWith('Session recording'));
  /** What the Traces page, open, says of recording. */
  const line = () => page.locator('[data-traces-recording]');
  /** What stands under « Record sessions », Settings opened: the page's listener goes, so it is the last look of a start. */
  const inSettings = async () => {
    await page.goto(`${DEV_URL}/settings?section=session-recording`, { waitUntil: 'domcontentloaded' });
    await expect(page.getByRole('switch', { name: 'Record sessions' }), 'the switch stays on').toBeChecked({ timeout: 30_000 });
    return page.locator('[data-record-value]');
  };
  const requests = async () => (await api<{ requests: number }>('traces', 'stats')).requests;
  const answered = () => lines(fakeLog).filter(e => e.model && e.agent === A && e.status === 200).length;
  const open = async () => {
    const before = lines(fakeLog).filter(e => e.hook === 'SessionStart' && e.agent === A).length;
    await api('agent', 'start', { id: A, prompt: '' });
    await expect.poll(() => lines(fakeLog).filter(e => e.hook === 'SessionStart' && e.agent === A).length, { timeout: 60_000, message: 'the agent is ready' }).toBeGreaterThan(before);
  };
  const task = async (prompt: string) => {
    const before = answered();
    await api('agent', 'sendInput', { id: A, input: prompt });
    await new Promise(r => setTimeout(r, 300));
    await api('agent', 'sendInput', { id: A, input: '\r' });
    await expect.poll(answered, { timeout: 60_000, message: 'the agent gets its answer' }).toBeGreaterThan(before);
    // What would be written is written by now.
    await new Promise(r => setTimeout(r, 1500));
  };

  try {
    // 1. With room, a request is recorded. The user's Hermes is connected, as its own page saves it.
    await start(1);
    await app!.evaluate((_e, { dist, port, token }) => {
      process.mainModule!.require(`${dist}/services/hermes-config.js`).writeHermesConnection({ mode: 'local', localPort: port, authMode: 'token', token });
    }, { dist: path.resolve('electron', 'dist'), port: hermes.port, token: hermes.token });
    await expect.poll(async () => (await api<{ state: string }>('hermes', 'relayStatus')).state, { timeout: 30_000, message: 'Hermes is connected' }).toBe('ready');
    expect((await api<{ ok: boolean }>('endpoints', 'setKey', EP, key)).ok, 'the key set').toBe(true);
    await open();
    await task('Run the probe and report what it printed.');
    await expect.poll(requests, { timeout: 30_000, message: 'recorded with room' }).toBeGreaterThan(0);
    const recorded = await requests();
    expect(await heard(), 'nothing said with room').toEqual([]);
    await expect(line(), 'the page says it records').toHaveText('recording on · not shared', { timeout: 30_000 });

    // 2. Under 5 GiB: said by itself, once, and nothing more recorded.
    const at = Date.now();
    free(4);
    await expect.poll(async () => (await heard()).length, { timeout: 45_000, message: 'the window is told by itself' }).toBe(1);
    await task('Run the probe once more.');
    await expect.poll(phone, { timeout: 30_000, message: 'the phone hears the stop' }).toHaveLength(1);
    const stopped = { heard: await heard(), shown: await shown(), requests: await requests(), phone: phone() };
    keep({ recorded, stopped, line: await line().innerText() });
    expect(stopped.heard).toHaveLength(1);
    expect(stopped.heard[0]).toMatchObject({ paused: true, freeBytes: 4 * GIB, floorBytes: 5 * GIB, resumeBytes: 6 * GIB });
    const since = stopped.heard[0].since!;
    expect(since, 'the time of the stop').toBeGreaterThanOrEqual(at);
    expect(stopped.shown, 'one notification').toEqual([['Session recording stopped', 'Only 4.0 GB is free on this disk. Your agents keep working, but their sessions are not recorded until 6.0 GB is free.']]);
    expect(stopped.phone[0]).toContain('Session recording stopped. Only 4.0 GB is free on this disk.');
    expect(stopped.requests, 'nothing recorded while stopped').toBe(recorded);
    await expect(line(), 'the page, open since before the stop').toHaveText(stoppedAt('4.0 GB'), { timeout: 15_000 });
    await stepShot(page!, '01-stopped');
    await expect(await inSettings(), 'Settings').toHaveText(stoppedAt('4.0 GB'), { timeout: 15_000 });
    await stepShot(page!, '01-stopped-settings');
    await app!.close();

    // 3. A restart at 5.5 GiB, in the new interface: still stopped, since the same time, nothing is said again, and the
    // page says it as it opens.
    free(5.5);
    const settingsFile = path.join(dir, 'app-settings.json');
    fs.writeFileSync(settingsFile, JSON.stringify({ ...JSON.parse(fs.readFileSync(settingsFile, 'utf8')), newInterface: true }, null, 2));
    await start(2);
    await expect(line(), 'the page opened during the stop').toHaveText(stoppedAt('5.5 GB'), { timeout: 30_000 });
    await stepShot(page!, '02-restarted-new-interface');
    await open();
    await task('Run the probe a third time.');
    const restarted = { state: await state(), heard: await heard(), shown: await shown(), requests: await requests() };
    keep({ restarted });
    expect(restarted.state, 'the stop holds').toMatchObject({ paused: true, since, freeBytes: 5.5 * GIB });
    expect(restarted.heard).toEqual([]);
    expect(restarted.shown).toEqual([]);
    expect(restarted.requests, 'nothing recorded after the restart').toBe(recorded);

    // 4. At 6 GiB: back by itself, said once, and the next request is kept.
    free(6);
    await expect.poll(async () => (await heard()).length, { timeout: 45_000, message: 'the window is told of the return' }).toBe(1);
    await task('Run the probe a last time.');
    await expect.poll(requests, { timeout: 30_000, message: 'the next request is kept' }).toBeGreaterThan(recorded);
    const back = { heard: await heard(), shown: await shown(), requests: await requests(), phone: phone() };
    keep({ back, pageErrors: errors });
    expect(back.heard).toHaveLength(1);
    expect(back.heard[0]).toMatchObject({ paused: false, freeBytes: 6 * GIB });
    expect(back.shown.map(([title]) => title), 'one notification of the return').toEqual(['Session recording is back']);
    expect(back.phone, 'the phone heard the stop, once, and nothing since').toEqual(stopped.phone);
    await expect(line(), 'the page, once recording is back').toHaveText('recording on · not shared', { timeout: 15_000 });
    await stepShot(page!, '03-back');
    await expect(await inSettings(), 'Settings, once recording is back').toHaveCount(0);
    await stepShot(page!, '03-back-settings');
    expect(errors, errors.join('\n')).toEqual([]);
  } finally {
    await app?.close().catch(() => { /* gone */ });
    await standin.close();
    await hermes.close();
    await removeHome(home);
  }
});

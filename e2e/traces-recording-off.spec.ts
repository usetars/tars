import { test, expect, _electron as electron, type ElectronApplication, type Page } from '@playwright/test';
import * as fs from 'fs';
import * as path from 'path';
import { randomBytes } from 'crypto';
import { execFileSync } from 'child_process';
import { launchSandboxed, listenForErrors, recordValues, removeHome, stepShot } from './fixture.mjs';
import { writeFakeClis } from './fake-clis.mjs';
import { startStandIn, MODEL_ID } from './stand-in-openai-endpoint.mjs';
import { DEV_URL, apiPort } from './ports.mjs';

/**
 * Recording turned off holds at once for the session already open, in the real app with made-up data: one agent on an
 * approved endpoint (a stand-in on loopback) in a git checkout, recording on. The switch is turned through the
 * window's own channel; what is kept is read from the store's file.
 *
 * How it fails, written before the code:
 * 1. With recording on, the agent's request or its checkout is not recorded: nothing below would prove anything.
 * 2. Off, one row more is written while the agent works: its request, its messages, the content of a file it changed;
 *    or the agent gets no answer; or its session stays open.
 * 3. On again, the same conversation is recorded, its past with it; or the window is not told it is not, and why.
 * 4. A new conversation is not recorded.
 * 5. An uncaught error in the page.
 * The artefact: values.json (the counts at each step, what the window is told), a screenshot per step, the logs.
 * To run it again: npx playwright test e2e/traces-recording-off.spec.ts
 */

const A = 'eeee5555-0000-4000-8000-000000002512';
const EP = 'ep-0e2512';
type Entry = Record<string, unknown>;
type Win = { electronAPI: Record<string, Record<string, (...a: unknown[]) => Promise<unknown>>> };
type Told = Array<{ agentId: string; recorded: boolean; code: string; since?: number }>;

test('recording turned off writes nothing more, and the conversation of meanwhile stays out until a new one', async () => {
  test.setTimeout(6 * 60_000);
  const home = fs.mkdtempSync('/tmp/dorothy-e2e-recording-off-');
  const project = path.join(home, 'projects', 'project-a');
  const dir = path.join(home, '.tars');
  for (const d of [project, dir]) fs.mkdirSync(d, { recursive: true });
  const git = (...args: string[]) => execFileSync('git', ['-c', 'user.name=Test', '-c', 'user.email=test@example.com', ...args], { cwd: project });
  git('init', '-q');
  fs.writeFileSync(path.join(project, 'notes.txt'), 'first\n');
  git('add', 'notes.txt');
  git('commit', '-q', '-m', 'first');
  const fakes = writeFakeClis(home, ['qwen-code']);
  const fakeLog = path.join(home, 'fake-cli.jsonl');
  const key = `e2e-endpoint-key-${randomBytes(6).toString('hex')}`;
  const standin = await startStandIn({ key, log: test.info().outputPath('endpoint-requests.jsonl') });
  fs.writeFileSync(path.join(dir, 'agents.json'), JSON.stringify([{
    id: A, name: 'A', character: 'robot', status: 'idle', permissionMode: 'bypass', projectPath: project, skills: [],
    provider: 'qwen-code', model: MODEL_ID, endpointId: EP, cliPath: fakes['qwen-code'],
    createdAt: '2026-12-18T08:00:00.000Z', lastActivity: '2026-12-18T08:00:00.000Z',
  }], null, 2));
  fs.writeFileSync(path.join(dir, 'projects.json'), JSON.stringify([project]));
  fs.writeFileSync(path.join(dir, 'hermes-connection.json'), JSON.stringify({ mode: 'local', localPort: 9, authMode: 'token' }));
  fs.writeFileSync(path.join(dir, 'app-settings.json'), JSON.stringify({
    autoStartAgentsOnLaunch: false, ollamaBaseUrl: 'http://127.0.0.1:9', cliPaths: { qwencode: fakes['qwen-code'] },
    inferenceEndpoints: [{ id: EP, name: 'Local models', baseUrl: standin.baseUrl, models: [MODEL_ID], approved: true, approvedBaseUrl: standin.baseUrl, holdMaxSeconds: 30, extraHeaders: {}, approvedExtraHeaders: {} }],
    traces: { record: true },
  }, null, 2));

  const values: Record<string, unknown> = {};
  const keep = (more: Record<string, unknown>) => { Object.assign(values, more); recordValues(values); };
  const lines = () => (fs.existsSync(fakeLog) ? fs.readFileSync(fakeLog, 'utf8').trim().split('\n').filter(Boolean).map(l => JSON.parse(l)) : []) as Entry[];
  const errors: string[] = [];
  const dist = path.resolve('electron', 'dist');
  let app: ElectronApplication | undefined;
  let page: Page;
  const api = <T>(group: string, name: string, ...args: unknown[]) =>
    page.evaluate(({ group, name, args }) => (window as unknown as Win).electronAPI[group][name](...args), { group, name, args }) as Promise<T>;
  /** The rows of each table that holds something of a session, and the sessions still open. */
  const held = () => app!.evaluate((_e, dist) => {
    const req = process.mainModule!.require;
    const { TRACES_DB_FILE } = req(`${dist}/services/traces-runtime.js`);
    const db = new (req(`${dist}/../../node_modules/better-sqlite3`))(TRACES_DB_FILE, { readonly: true }) as { prepare(sql: string): { get(): { n: number } }; close(): void };
    const n = (from: string) => db.prepare(`SELECT COUNT(*) AS n FROM ${from}`).get().n;
    const out: Record<string, number> = { open: n('traces WHERE ended_at IS NULL') };
    for (const table of ['traces', 'turns', 'requests', 'request_messages', 'blobs', 'typed_inputs', 'tool_calls', 'workspace_points', 'workspace_turns', 'workspace_versions']) out[table] = n(table);
    db.close();
    return out;
  }, dist);
  const told = async () => (await api<Told>('traces', 'agentsRecording')).find(a => a.agentId === A);
  const answered = () => lines().filter(e => e.model && e.agent === A && e.status === 200).length;
  const open = async () => {
    const before = lines().filter(e => e.hook === 'SessionStart' && e.agent === A).length;
    await api('agent', 'start', { id: A, prompt: '' });
    await expect.poll(() => lines().filter(e => e.hook === 'SessionStart' && e.agent === A).length, { timeout: 60_000, message: 'the agent is ready' }).toBeGreaterThan(before);
  };
  const task = async (prompt: string) => {
    const before = answered();
    await api('agent', 'sendInput', { id: A, input: prompt });
    await new Promise(r => setTimeout(r, 300));
    await api('agent', 'sendInput', { id: A, input: '\r' });
    await expect.poll(answered, { timeout: 60_000, message: 'the agent gets its answer' }).toBeGreaterThan(before);
    // What would be written is written by now.
    await new Promise(r => setTimeout(r, 2500));
  };
  const record = async (on: boolean) => expect(await api<{ ok: boolean }>('traces', 'setSettings', { record: on })).toMatchObject({ ok: true });

  try {
    app = await launchSandboxed(electron, home, { env: { NODE_ENV: 'development', DOROTHY_DEV_URL: DEV_URL, DOROTHY_API_PORT: apiPort(32130), DOROTHY_E2E: '1' } });
    const log = test.info().outputPath('app.log');
    app.process().stdout?.on('data', (d) => fs.appendFileSync(log, d));
    app.process().stderr?.on('data', (d) => fs.appendFileSync(log, d));
    page = await app.firstWindow();
    listenForErrors(page, errors);
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.waitForLoadState('domcontentloaded');
    expect((await api<{ ok: boolean }>('endpoints', 'setKey', EP, key)).ok, 'the key set').toBe(true);

    // 1. On: the request and the checkout are recorded, a changed file's content with it at the next turn.
    await open();
    await task('Run the probe and report what it printed.');
    fs.writeFileSync(path.join(project, 'notes.txt'), 'second\n');
    await task('Run the probe once more.');
    const on = await held();
    keep({ on, toldOn: await told() });
    expect(on.requests, 'recorded while on').toBeGreaterThan(0);
    expect(on.workspace_versions, 'the changed file is kept while on').toBeGreaterThan(0);
    expect(values.toldOn).toMatchObject({ recorded: true, code: 'recorded' });
    await stepShot(page, '01-on');

    // 2. Off: the agent goes on working, and not one row more is kept.
    const at = Date.now();
    await record(false);
    await expect.poll(async () => (await held()).open, { timeout: 15_000, message: 'the session ends where recording stopped' }).toBe(0);
    const off = await held();
    fs.writeFileSync(path.join(project, 'notes.txt'), 'said while off\n');
    await task('Run the probe a third time.');
    fs.writeFileSync(path.join(project, 'notes.txt'), 'changed again\n');
    await task('Run the probe a fourth time.');
    const offLater = await held();
    keep({ off, offLater, toldOff: await told() });
    expect(offLater, 'not one row more').toEqual(off);
    expect({ ...off, open: 0 }, 'what was recorded stays').toEqual({ ...on, open: 0 });
    expect(values.toldOff).toMatchObject({ recorded: false, code: 'recording-off' });
    expect((values.toldOff as { since: number }).since).toBeGreaterThanOrEqual(at);
    await stepShot(page, '02-off');

    // 3. On again: the same conversation stays out, and the window is told.
    await record(true);
    await task('Run the probe a fifth time.');
    const again = await held();
    keep({ again, toldAgain: await told() });
    expect(again).toEqual(off);
    expect(values.toldAgain).toMatchObject({ recorded: false, code: 'lived-while-off', since: (values.toldOff as { since: number }).since });

    // 4. A new conversation is recorded from its first request.
    await api('agent', 'stop', A);
    await expect.poll(told, { timeout: 30_000, message: 'its terminal is closed' }).toBeUndefined();
    await open();
    await task('Run the probe in a new conversation.');
    const fresh = await held();
    keep({ fresh, toldFresh: await told(), pageErrors: errors });
    expect(fresh.traces, 'a session of its own').toBe(off.traces + 1);
    expect(fresh.requests).toBeGreaterThan(off.requests);
    expect(values.toldFresh).toMatchObject({ recorded: true, code: 'recorded' });
    await stepShot(page, '03-new-conversation');
    expect(errors, errors.join('\n')).toEqual([]);
  } finally {
    await app?.close().catch(() => { /* gone */ });
    await standin.close();
    await removeHome(home);
  }
});

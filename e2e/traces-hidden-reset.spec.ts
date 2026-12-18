import { test, expect, _electron as electron, type ElectronApplication, type Page } from '@playwright/test';
import * as fs from 'fs';
import * as path from 'path';
import { launchSandboxed, listenForErrors, recordValues, removeHome } from './fixture.mjs';
import { DEV_URL, apiPort } from './ports.mjs';

/**
 * The trace settings the window no longer shows go back to their defaults once, at the first start of the build that
 * hides them (the owner's decision, series 2: no advanced trace setting on screen; the Audit's B1 on #956). Otherwise
 * an install that changed them keeps them in force unseen: a reader token reads every session, closed models are
 * recorded and shared, sessions go to an address of the owner's own, over plain http.
 *
 * The real app, three starts on one sandbox home:
 * 1. A start as an earlier build left it (the reset already marked, so nothing runs): the window's own calls change
 *    every hidden setting (closed models in, an address of the owner's own over plain http, a pair), make a reader
 *    token, which reads the sessions, and one session is recorded. Recording is on.
 * 2. The mark removed, the next start: closed models out, Tars's address, no plain http, no pair, the reader token
 *    refused (401) and gone; the Windows shell chosen in a row that went (terminalShell) cleared from the settings
 *    file; the session, recording, the cap and the retention as they were; the mark written.
 * 3. Closed models let in again through the window's call, then a third start: still in (it ran once).
 * Written before the code; red on #964's e739d30dec, where step 2 finds every hidden setting as step 1 left it.
 * The artefact: values.json (each start's settings, the reader's answers, the sessions), the app's logs.
 */

type Api = { electronAPI: Record<string, Record<string, (...a: unknown[]) => Promise<unknown>>> };
const OWN = 'http://203.0.113.9:8080';

test('the hidden trace settings go back to their defaults once, at the first start, and nothing else moves', async () => {
  test.setTimeout(4 * 60_000);
  const home = fs.mkdtempSync('/tmp/dorothy-e2e-traces-hidden-reset-');
  const project = path.join(home, 'projects', 'project-a');
  const dir = path.join(home, '.tars');
  const privateDir = path.join(home, '.tars-private');
  for (const d of [project, dir, privateDir]) fs.mkdirSync(d, { recursive: true, mode: 0o700 });
  fs.writeFileSync(path.join(dir, 'projects.json'), JSON.stringify([project]));
  fs.writeFileSync(path.join(dir, 'agents.json'), '[]');
  fs.writeFileSync(path.join(dir, 'hermes-connection.json'), JSON.stringify({ mode: 'local', localPort: 9, authMode: 'token' }));
  fs.writeFileSync(path.join(dir, 'app-settings.json'), JSON.stringify({
    autoStartAgentsOnLaunch: false, ollamaBaseUrl: 'http://127.0.0.1:9', terminalShell: 'C:\\Program Files\\Git\\bin\\bash.exe',
    traces: { record: true, capBytes: 2 * 1024 ** 3, retentionDays: 9 },
  }, null, 2));
  // As an earlier build left it: the reset marked done, so the first start runs nothing.
  const mark = path.join(privateDir, 'hidden-settings-reset.json');
  fs.writeFileSync(mark, `${JSON.stringify({ at: '2026-12-18T00:00:00.000Z' })}\n`, { mode: 0o600 });

  const port = apiPort(31998);
  const runtime = `${path.resolve('electron', 'dist')}/services/traces-runtime.js`;
  const values: Record<string, unknown> = {};
  const keep = (more: Record<string, unknown>) => { Object.assign(values, more); recordValues(values); };
  const errors: string[] = [];
  let app: ElectronApplication | undefined;
  const start = async (n: number) => {
    // The reset left to run: the fixture marks it done in every other sandbox.
    const a = await launchSandboxed(electron, home, { hiddenSettingsReset: true, env: { NODE_ENV: 'development', DOROTHY_DEV_URL: DEV_URL, DOROTHY_API_PORT: port, DOROTHY_E2E: '1' } });
    const log = test.info().outputPath(`app-${n}.log`);
    a.process().stdout?.on('data', (d) => fs.appendFileSync(log, d));
    a.process().stderr?.on('data', (d) => fs.appendFileSync(log, d));
    const page: Page = await a.firstWindow();
    listenForErrors(page, errors);
    return { a, page };
  };
  const apiOf = (page: Page) => <T>(group: string, name: string, ...args: unknown[]) =>
    page.evaluate(({ group, name, args }) => ((window as unknown as Api).electronAPI[group][name] as (...a: unknown[]) => Promise<unknown>)(...args), { group, name, args }) as Promise<T>;
  const read = (token: string) => fetch(`http://127.0.0.1:${port}/api/traces/sessions`, { headers: { Authorization: `Bearer ${token}` } }).then(r => r.status);
  try {
    // 1. Every hidden setting changed through the window's own calls, a reader token made, a session recorded.
    let s = await start(1);
    app = s.a;
    let api = apiOf(s.page);
    expect(await api('traces', 'setSettings', { excludeClosedModels: false, uploadUrl: OWN, uploadAllowPlainHttp: true }), 'the hidden settings changed').toMatchObject({ ok: true });
    expect(await api('traces', 'addPair', { harness: 'codex', models: '*' }), 'a pair').toMatchObject({ ok: true });
    const { token } = await api<{ token: string }>('traces', 'rotateReaderToken');
    await app.evaluate((_e, o) => {
      const store = process.mainModule!.require(o.runtime).traceStore();
      const at = Date.now();
      store.openTrace({ traceId: 'kept-1', projectPath: o.project, agentId: 'a1', agentName: 'A', harness: 'codex', endpointId: 'ep-000001', endpointName: 'E', model: 'open-coder-1', startedAt: at });
      store.endTrace('kept-1', at + 500);
    }, { runtime, project });
    const before = { settings: await api<Record<string, unknown>>('traces', 'settings'), readerStatus: await read(token) };
    keep({ before });
    expect(before.readerStatus, 'the reader token reads').toBe(200);
    await app.close();
    app = undefined;

    // 2. The mark removed: the next start puts them back, and only them.
    fs.rmSync(mark);
    s = await start(2);
    app = s.a;
    api = apiOf(s.page);
    const after = {
      settings: await api<Record<string, unknown>>('traces', 'settings'),
      readerStatus: await read(token),
      readerToken: await api<{ exists: boolean }>('traces', 'readerToken'),
      sessions: (await api<{ sessions: Array<{ traceId: string }> }>('traces', 'list', {})).sessions.map(x => x.traceId),
      marked: fs.existsSync(mark),
      terminalShell: JSON.parse(fs.readFileSync(path.join(dir, 'app-settings.json'), 'utf8')).terminalShell ?? null,
    };
    keep({ after });
    expect.soft(after.settings, 'the hidden settings').toMatchObject({ excludeClosedModels: true, uploadUrl: 'https://traces.tars.cloud', pairs: [] });
    expect.soft(after.settings.uploadAllowPlainHttp ?? false, 'plain http').toBe(false);
    expect.soft(after.readerStatus, 'the old reader token').toBe(401);
    expect.soft(after.readerToken.exists, 'a reader token').toBe(false);
    expect.soft(after.settings, 'what stays').toMatchObject({ record: true, capBytes: 2 * 1024 ** 3, retentionDays: 9 });
    expect.soft(after.sessions, 'the sessions recorded').toEqual(['kept-1']);
    expect.soft(after.terminalShell, 'the hidden Windows shell').toBeNull();
    expect(after.marked, 'the reset marked done').toBe(true);

    // 3. Changed again by the owner's call, kept at the next start.
    expect(await api('traces', 'setSettings', { excludeClosedModels: false }), 'closed models in again').toMatchObject({ ok: true });
    await app.close();
    app = undefined;
    s = await start(3);
    app = s.a;
    api = apiOf(s.page);
    const third = await api<Record<string, unknown>>('traces', 'settings');
    keep({ third, pageErrors: errors });
    expect(third.excludeClosedModels, 'kept: the reset ran once').toBe(false);
    expect(errors, errors.join('\n')).toEqual([]);
  } finally {
    await app?.close().catch(() => {});
    await removeHome(home);
  }
});

import { test, expect, _electron as electron } from '@playwright/test';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { launchSandboxed, recordValues, removeHome, stepShot, writeNodeCli } from './fixture.mjs';
import { DEV_URL, apiPort } from './ports.mjs';

/**
 * An agent whose tools stay cut after Tars was away says so where its other reasons show, with a button, and the line
 * goes once its tools are back.
 *
 * The main process's half (which agent is cut, the command typed into its CLI) has its own tests and real CLIs. Here it
 * is a double: the three calls of the window (`agent:toolsStates`, `agent:toolsRetry`, `agent:toolsRestart`) and the event
 * `agent:tools`, through the real preload, so that each state is on the screen for as long as it is read.
 *
 * - The Agents page, opened after the cut: Build Worker reads `Tools cut off`, Docs Worker, on codex, `Tools not
 *   answering yet`. Retry on the first: `Tools coming back`, no button, then no line. Research Worker, on gemini, whose
 *   restart would begin a new conversation, reads the line with no button.
 * - The Dashboard's panel: Retry on the second becomes Restart, which restarts it; the line goes with its new session.
 * - The Chat's row, Build Worker's session open: a cut that comes while the page is open, its button once the row is
 *   open, then no line. Its CLI is a stand-in named `claude` that registers its session through Tars's own hook.
 * - An agent in error keeps its own reason. It fails once Tars is up: a start of Tars puts every agent that was in error at rest.
 *
 * The artefact: the lines read at each step and the calls the double had in values.json, a screenshot of each, the trace.
 */
type State = 'waiting' | 'cut' | 'unknown';
type Double = { states: Record<string, State>; calls: string[] };
type G = typeof globalThis & { toolsDouble: Double };
type Api = { electronAPI: { agent: {
  start(p: { id: string; prompt: string }): Promise<unknown>;
  get(id: string): Promise<{ cliRunning?: boolean; currentSessionId?: string }>;
} } };

const STAND_IN = String.raw`
const path = require('path'), crypto = require('crypto');
const { spawnSync } = require('child_process');
const sid = crypto.randomUUID();
const [command, args] = process.platform === 'win32'
  ? [process.execPath, [path.join(HOOKS, 'tars-hook.mjs'), 'session-start']]
  : ['/bin/bash', [path.join(HOOKS, 'session-start.sh')]];
process.stdin.setRawMode(true);
spawnSync(command, args, { input: JSON.stringify({ session_id: sid, cwd: process.cwd(), hook_event_name: 'SessionStart', source: 'startup' }), env: process.env, timeout: 20000 });
process.stdout.write('session ' + sid + '\r\n> ');
process.stdin.resume();
`;

test('an agent whose tools are cut says so on its card, its panel and its chat, and its button brings them back', async () => {
  test.setTimeout(240_000);
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'dorothy-e2e-tools-cut-'));
  const project = path.join(fs.realpathSync(home), 'projects', 'demo');
  const dir = path.join(home, '.tars');
  const bin = path.join(home, 'bin');
  for (const d of [project, dir, bin]) fs.mkdirSync(d, { recursive: true });
  const cli = writeNodeCli(path.join(bin, process.platform === 'win32' ? 'claude.cjs' : 'claude'), `const HOOKS = ${JSON.stringify(path.resolve('hooks'))};\n${STAND_IN}`);
  const agent = (id: string, name: string, over = {}) => ({
    id, name, character: 'robot', provider: 'claude', status: 'idle', role: 'worker', permissionMode: 'normal',
    projectPath: project, skills: [], createdAt: '2026-12-26T08:00:00.000Z', lastActivity: '2026-12-26T08:00:00.000Z', ...over,
  });
  fs.writeFileSync(path.join(dir, 'agents.json'), JSON.stringify([
    agent('build', 'Build Worker', { cliPath: cli }), agent('docs', 'Docs Worker', { provider: 'codex' }),
    agent('research', 'Research Worker', { provider: 'gemini' }),
    agent('broken', 'Broken Worker'),
  ], null, 2));
  fs.writeFileSync(path.join(dir, 'projects.json'), JSON.stringify([project]));
  fs.writeFileSync(path.join(dir, 'hermes-connection.json'), JSON.stringify({ mode: 'local', localPort: 9, authMode: 'token' }));
  fs.writeFileSync(path.join(dir, 'app-settings.json'), JSON.stringify({ autoStartAgentsOnLaunch: false, ollamaBaseUrl: 'http://127.0.0.1:9' }));
  const seen: Record<string, unknown> = {};

  const app = await launchSandboxed(electron, home, {
    env: { NODE_ENV: 'development', DOROTHY_DEV_URL: DEV_URL, DOROTHY_API_PORT: apiPort(32164), DOROTHY_E2E: '1' },
  });
  try {
    const page = await app.firstWindow();
    const errors: string[] = [];
    page.on('pageerror', (e) => errors.push(String(e)));
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.waitForFunction(() => !!(window as unknown as { electronAPI?: unknown }).electronAPI);
    await app.evaluate(({ ipcMain, BrowserWindow }) => {
      const double: Double = { states: { build: 'cut', docs: 'unknown', research: 'unknown', broken: 'cut' }, calls: [] };
      (globalThis as G).toolsDouble = double;
      /** The main process's word on the button: none while the tools come back, nor for the agent on gemini. */
      const offers = (agentId: string, state: State) => state !== 'waiting' && agentId !== 'research';
      const say = (agentId: string, state: State) => {
        double.states[agentId] = state;
        for (const w of BrowserWindow.getAllWindows()) w.webContents.send('agent:tools', { agentId, state, button: offers(agentId, state) });
      };
      for (const channel of ['agent:toolsStates', 'agent:toolsRetry', 'agent:toolsRestart']) ipcMain.removeHandler(channel);
      ipcMain.handle('agent:toolsStates', () => ({ success: true, agents: Object.entries(double.states).map(([agentId, state]) => ({ agentId, state, button: offers(agentId, state) })) }));
      ipcMain.handle('agent:toolsRetry', (_e, id: string) => {
        double.calls.push(`retry ${id}`);
        if (id === 'docs') return { success: false, restart: true };
        say(id, 'waiting');
        return { success: true };
      });
      ipcMain.handle('agent:toolsRestart', (_e, id: string) => { double.calls.push(`restart ${id}`); return { success: true }; });
    });
    await app.evaluate((_electron, manager) => {
      Object.assign(process.mainModule!.require(manager).agents.get('broken'), { status: 'error', error: 'Not logged in' });
    }, path.resolve('electron', 'dist', 'core', 'agent-manager.js'));
    /** The event as the main process sends it; null is the tools back. */
    const push = (agentId: string, state: State | null) => app.evaluate(({ BrowserWindow }, told) => {
      const { states } = (globalThis as G).toolsDouble;
      if (told.state) states[told.agentId] = told.state; else delete states[told.agentId];
      for (const w of BrowserWindow.getAllWindows()) w.webContents.send('agent:tools', { ...told, button: told.state === 'cut' || told.state === 'unknown' });
    }, { agentId, state });
    const calls = () => app.evaluate(() => (globalThis as G).toolsDouble.calls);
    const line = (box: string) => page.locator(`${box} [data-tools-line]`);
    const retry = (box: string, name = 'Retry') => page.locator(box).getByRole('button', { name, exact: true });

    // The Agents page, opened after the cut.
    const build = '[data-agent-card="build"]', docs = '[data-agent-card="docs"]', broken = '[data-agent-card="broken"]', research = '[data-agent-card="research"]';
    await page.goto(`${DEV_URL}/agents`, { waitUntil: 'domcontentloaded' });
    await expect(line(build)).toContainText('Tools cut off', { timeout: 60_000 });
    await expect(line(docs)).toContainText('Tools not answering yet');
    await expect(line(research)).toHaveText('Tools not answering yet');
    await expect(line(research).getByRole('button')).toHaveCount(0);
    await expect(page.locator(broken)).toContainText('Not logged in');
    await expect(line(broken)).toHaveCount(0);
    seen.cards = { build: await line(build).innerText(), docs: await line(docs).innerText(), button: (await retry(build).boundingBox())?.height };
    expect((seen.cards as { button?: number }).button).toBe(26);
    await stepShot(page, '01-agents-cut');
    await retry(build).click();
    await expect(line(build)).toHaveText('Tools coming back');
    await expect(retry(build)).toHaveCount(0);
    await stepShot(page, '02-agents-coming-back');
    await push('build', null);
    await expect(line(build)).toHaveCount(0);
    await stepShot(page, '03-agents-back');

    // The Dashboard's panel: a CLI only a restart helps.
    const panel = '[data-agent-panel="docs"]';
    await page.goto(`${DEV_URL}/`, { waitUntil: 'domcontentloaded' });
    await expect(line(panel)).toContainText('Tools not answering yet', { timeout: 60_000 });
    seen.panel = await line(panel).innerText();
    await stepShot(page, '04-panel-unknown');
    await retry(panel).click();
    await expect(retry(panel, 'Restart')).toBeVisible();
    expect(await calls()).toEqual(['retry build', 'retry docs']);
    await retry(panel, 'Restart').click();
    await expect.poll(calls).toEqual(['retry build', 'retry docs', 'restart docs']);
    await expect(retry(panel, 'Restart')).toBeDisabled();
    await stepShot(page, '05-panel-restart');
    await push('docs', null);
    await expect(line(panel)).toHaveCount(0);

    // The Chat's row: a cut that comes while the page is open, on an agent whose session is open.
    await page.evaluate(() => (window as unknown as Api).electronAPI.agent.start({ id: 'build', prompt: '' }));
    await expect.poll(() => page.evaluate(async () => {
      const a = await (window as unknown as Api).electronAPI.agent.get('build');
      return !!a.cliRunning && !!a.currentSessionId;
    }), { timeout: 90_000 }).toBe(true);
    await page.goto(`${DEV_URL}/chat`, { waitUntil: 'domcontentloaded' });
    await page.locator('main').getByText('demo', { exact: true }).first().click({ timeout: 60_000 });
    const row = page.locator('main button[aria-expanded]').filter({ hasText: 'Build Worker' });
    await expect(row).toBeVisible({ timeout: 30_000 });
    await expect(row).not.toContainText('Tools');
    await push('build', 'cut');
    await expect(row).toContainText('Tools cut off');
    seen.row = await row.innerText();
    if ((await row.getAttribute('aria-expanded')) !== 'true') await row.click();
    const again = row.locator('xpath=..').getByRole('button', { name: 'Retry', exact: true });
    await expect(again).toBeVisible();
    await stepShot(page, '06-chat-cut');
    await again.click();
    await expect(row).toContainText('Tools coming back');
    await expect(again).toHaveCount(0);
    await push('build', null);
    await expect(row).not.toContainText('Tools');
    await stepShot(page, '07-chat-back');
    recordValues({ ...seen, calls: await calls(), errors });
    expect(errors).toEqual([]);
  } finally {
    await app.close();
    await removeHome(home);
  }
});

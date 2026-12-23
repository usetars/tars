import { test, expect, _electron as electron, type ElectronApplication, type Page } from '@playwright/test';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { LATEST_RELEASE, WHATS_NEW_STORAGE_KEY } from '@/data/changelog';
import { launchSandboxed, listenForErrors, markWhatsNewSeen, recordValues, seedSandbox, stepShot, removeHome, writeNodeCli } from './fixture.mjs';
import { DEV_URL, apiPort } from './ports.mjs';

/**
 * Two defects on main, seen by #281's e2e on 01/10, in the real app in the
 * seeded sandbox:
 * - an agent window closed while its terminal is still loading logged
 *   "Failed to initialize terminal: Error: Terminal requires a parent
 *   element.": useAgentDialogTerminal imported xterm, then opened the terminal
 *   on an element the window no longer had. Here the xterm chunk is held at the
 *   network until the window has closed, which is that moment made certain.
 *   Since 3.0.0 a chat's page alone opens that window, once ask in terminal has
 *   handed a permission question back to the CLI: the seeded orchestrator runs
 *   the chat Main on a stand-in that asks Tars about a call;
 * - every custom project Claude Code has not run in showed "Invalid Date" on
 *   its card and in its own view: projects.json keeps bare paths, and
 *   fs:list-projects sends no date. The seeded projects are two of those.
 *
 * The artefact: a screenshot per step, and values.json with the chunk held,
 * the errors the window logged, and what the project's card and view say.
 */

/** The seeded orchestrator (e2e/fixture.mjs), and the chat Main it runs. */
const LEAD = 'a1';
const CHAT = 'c0ffee00-0000-4000-8000-0000000000b4';

/** The orchestrator on a stand-in that asks Tars about a call, as the state mod does, and the chat it runs. Nothing starts by itself. */
function seedAskingLead(home: string): void {
  const dir = path.join(home, '.tars');
  const cliPath = writeNodeCli(path.join(home, 'asking-lead.cjs'), [
    "if (process.argv.includes('--version')) { console.log('2.1.312 (Claude Code)'); process.exit(0); }",
    "const session = require('crypto').randomUUID();",
    "const post = (route, body) => fetch(process.env.CLAUDE_MGR_API_URL + route, { method: 'POST',",
    "  headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + process.env.CLAUDE_MGR_API_TOKEN },",
    "  body: JSON.stringify({ agent_id: process.env.CLAUDE_AGENT_ID, session_id: session, ...body }) }).then(r => r.json());",
    '(async () => {',
    "  process.stdout.write('stand-in ready\\r\\n');",
    "  await post('/api/hooks/status', { status: 'idle', source: 'startup' });",
    "  await post('/api/hooks/status', { status: 'running', event: 'UserPromptSubmit' });",
    '  let answer;',
    "  do answer = await post('/api/hooks/permission', { tool: 'Bash', tool_use_id: 'toolu_close', input: { command: 'npm run build' }, via: 'mod' });",
    "  while (answer.decision === 'pending');",
    '})();',
    'process.stdin.resume();',
    '',
  ].join('\n'));
  const agentsFile = path.join(dir, 'agents.json');
  const agents = JSON.parse(fs.readFileSync(agentsFile, 'utf8')) as Array<{ id: string; projectPath: string }>;
  const project = agents.find(a => a.id === LEAD)!.projectPath;
  fs.writeFileSync(agentsFile, JSON.stringify(agents.map(a => (a.id === LEAD ? { ...a, cliPath } : a)), null, 2));
  const settingsFile = path.join(dir, 'app-settings.json');
  fs.writeFileSync(settingsFile, JSON.stringify({ ...JSON.parse(fs.readFileSync(settingsFile, 'utf8')), autoStartAgentsOnLaunch: false }, null, 2));
  const at = '2026-10-01T08:00:00.000Z';
  fs.writeFileSync(path.join(dir, 'chats.json'), JSON.stringify({ version: 1, numbers: { [project]: 1 }, chats: [{
    id: CHAT, projectPath: project, number: 1, title: 'Main', titleSource: 'user', runnerId: LEAD,
    sessionIds: [], pinned: false, snoozedUntil: null, settledAt: null, inbox: true, createdAt: at, updatedAt: at, lastActivityAt: at,
  }] }, null, 2));
}

let app: ElectronApplication;
let page: Page;
let home: string;
const errors: string[] = [];

test.beforeAll(async () => {
  home = fs.mkdtempSync(path.join(os.tmpdir(), 'dorothy-e2e-window-close-'));
  seedSandbox(home);
  seedAskingLead(home);
  app = await launchSandboxed(electron, home, {
    env: { NODE_ENV: 'development', DOROTHY_DEV_URL: DEV_URL, DOROTHY_API_PORT: apiPort(31483), DOROTHY_E2E: '1' },
  });
  page = await app.firstWindow();
  listenForErrors(page, errors);
  await markWhatsNewSeen(page, WHATS_NEW_STORAGE_KEY, String(LATEST_RELEASE.id));
  await page.setViewportSize({ width: 1440, height: 900 });
});

test.afterAll(async ({}, testInfo) => {
  // Under next dev the app's process can linger a minute after it quits.
  testInfo.setTimeout(180_000);
  await app?.close().catch(() => { /* gone */ });
  if (home) await removeHome(home);
});

test('an agent window closed while its terminal loads logs nothing', async () => {
  test.setTimeout(180_000);
  const from = errors.length;
  await page.goto(`${DEV_URL}/chats/?chat=${CHAT}`, { waitUntil: 'domcontentloaded' });
  await page.waitForFunction(() => !!window.electronAPI);
  await page.evaluate(id => window.electronAPI!.agent!.start({ id, prompt: '' } as never), LEAD);
  const ask = page.getByRole('main').locator(`[data-permission-ask="${LEAD}"]`).first();
  await expect(ask).toBeVisible({ timeout: 60_000 });

  // From here on, xterm's chunk waits at the network until the window has closed.
  const held: string[] = [];
  let release!: () => void;
  const released = new Promise<void>(resolve => { release = resolve; });
  await page.route(/xterm_lib_xterm/, async route => {
    held.push(route.request().url());
    await released;
    await route.continue();
  });

  await ask.getByRole('button', { name: 'ask in terminal' }).click();
  const win = page.getByRole('dialog');
  await expect(win).toBeVisible();
  // The window's terminal is loading: its import of xterm is the request held.
  await expect.poll(() => held.length, { timeout: 15_000 }).toBeGreaterThan(0);
  await stepShot(page, '01-window-while-its-terminal-loads');
  await win.getByRole('button', { name: 'close', exact: true }).click();
  await expect(page.getByRole('dialog')).toHaveCount(0);

  const loaded = page.waitForResponse(/xterm_lib_xterm/);
  release();
  await loaded;
  // The import resolves, and the hook runs to its end, within a few ticks.
  await page.evaluate(() => new Promise(resolve => setTimeout(resolve, 1000)));
  await page.unroute(/xterm_lib_xterm/);
  await stepShot(page, '02-window-closed');

  const logged = errors.slice(from);
  recordValues({ held, windowErrors: logged });
  expect(logged, logged.join('\n')).toEqual([]);
});

test('a custom project Claude Code has not run in shows no Invalid Date', async () => {
  test.setTimeout(120_000);
  const from = errors.length;
  await page.goto(`${DEV_URL}/projects`, { waitUntil: 'domcontentloaded' });
  const title = page.getByRole('heading', { name: 'tars', exact: true });
  await expect(title).toBeVisible({ timeout: 60_000 });
  const card = page.locator('div')
    .filter({ has: title })
    .filter({ has: page.getByRole('button', { name: 'open', exact: true }) })
    .last();
  await expect(card.getByText('0 sessions', { exact: true })).toBeVisible();
  await expect(card.getByText('custom', { exact: true })).toBeVisible();
  await expect(page.getByText('Invalid Date')).toHaveCount(0);
  const cardText = await card.innerText();
  await stepShot(page, '03-projects');

  // Its own view says the last activity is not known.
  await card.getByRole('button', { name: 'open', exact: true }).click();
  const tile = page.locator('div').filter({ has: page.getByText('Last active', { exact: true }) }).last();
  await expect(tile.getByText('unknown', { exact: true })).toBeVisible({ timeout: 30_000 });
  await expect(page.getByText('Invalid Date')).toHaveCount(0);
  await stepShot(page, '04-project-view');

  const logged = errors.slice(from);
  recordValues({ cardText, lastActive: await tile.innerText(), projectErrors: logged });
  expect(logged, logged.join('\n')).toEqual([]);
});

import { test, expect, _electron as electron, type ElectronApplication, type Locator, type Page } from '@playwright/test';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { LATEST_RELEASE, WHATS_NEW_STORAGE_KEY } from '@/data/changelog';
import { launchSandboxed, markWhatsNewSeen, recordValues, removeHome, splashGone, stepShot, writeNodeCli } from './fixture.mjs';
import { DEV_URL, apiPort } from './ports.mjs';

/**
 * Every hand-made menu drawn by FloatingPanel works from the keyboard alone, though it is drawn at the end of the body,
 * far from its button for Tab (the QA's gate of #989). For each of the nine, opened with Enter on its button:
 * 1. the focus goes in the menu;
 * 2. Down goes to its second stop, End to its last (the plugin categories may hold one row, what GitHub answers);
 * 3. Tab past its last stop closes it, and the focus is neither in it nor lost to the page;
 * 4. Shift+Tab on its first stop closes it, back on its button;
 * 5. Escape closes it, back on its button.
 * Then: Snooze, opened from the chat's actions, has the focus; a project chosen with Enter filters the list, back on the
 * button; and with the task queue open, an Escape typed elsewhere is not the queue's.
 *
 * Main is real but for what a gateway or a worker would have to be there for: the models Hermes lists, and a queue kept
 * paused, answered by stand-ins of three channels.
 * Artefact: values.json, one line per menu, and one screenshot per open menu.
 * Reproduce: npx playwright test e2e/hand-made-menus-keyboard.spec.ts
 */

type Seen = { menu: string; stops: number; opensIn: boolean; arrows: boolean; tabLeaves: boolean; shiftTabReturns: boolean; escapeReturns: boolean };

let app: ElectronApplication;
let page: Page;
let home: string;
const seen: Seen[] = [];
const more: Record<string, unknown> = {};
const pageErrors: string[] = [];

const at = '2026-12-18T10:00:00.000Z';
/** The one menu open: only a placed FloatingPanel carries data-side. */
const menu = () => page.locator('[data-side]');
const becomes = (read: () => Promise<boolean>) => expect.poll(read, { timeout: 3_000 }).toBe(true).then(() => true, () => false);
const focused = (el: Locator) => el.evaluate(n => n === document.activeElement);
const closed = async () => (await menu().count()) === 0;
/** Which stop of the open menu has the focus: -1 for none. */
const stop = () => menu().evaluate(n => Array.from(n.querySelectorAll('button:not(:disabled), input:not(:disabled)')).indexOf(document.activeElement as Element));

async function open(trigger: Locator) {
  if (!(await closed())) await trigger.click({ force: true });
  await expect(menu()).toHaveCount(0);
  await trigger.focus();
  await page.keyboard.press('Enter');
  await expect(menu()).toBeVisible({ timeout: 5_000 });
}

async function drive(name: string, trigger: Locator) {
  await expect(trigger).toBeVisible({ timeout: 60_000 });
  await open(trigger);
  const stops = await menu().locator('button:not(:disabled), input:not(:disabled)').count();
  const opensIn = await becomes(async () => (await stop()) >= 0);
  await stepShot(page, `keys-${name}`);
  await page.keyboard.press('Home');
  await page.keyboard.press('ArrowDown');
  const second = await stop();
  await page.keyboard.press('End');
  const arrows = second === Math.min(1, stops - 1) && (await stop()) === stops - 1;
  await page.keyboard.press('Tab');
  const tabLeaves = await becomes(closed) && await page.evaluate(() => document.activeElement !== document.body);
  await open(trigger);
  await page.keyboard.press('Home');
  await page.keyboard.press('Shift+Tab');
  const shiftTabReturns = await becomes(async () => await closed() && await focused(trigger));
  await open(trigger);
  await page.keyboard.press('Escape');
  const escapeReturns = await becomes(async () => await closed() && await focused(trigger));
  if (!(await closed())) await trigger.click({ force: true });
  seen.push({ menu: name, stops, opensIn, arrows, tabLeaves, shiftTabReturns, escapeReturns });
  recordValues({ menus: seen, more, pageErrors });
}

const visit = async (route: string) => {
  await page.goto(`${DEV_URL}${route}`, { waitUntil: 'domcontentloaded' });
  await splashGone(page);
};

test.beforeAll(async () => {
  home = fs.mkdtempSync(path.join(os.tmpdir(), 'dorothy-e2e-menu-keys-'));
  const project = path.join(fs.realpathSync(home), 'projects', 'menus-demo');
  const dir = path.join(home, '.tars');
  for (const d of [project, dir, path.join(home, 'bin')]) fs.mkdirSync(d, { recursive: true });
  const cli = writeNodeCli(path.join(home, 'bin', 'fake-cli.cjs'), 'process.stdin.resume();\n');
  const agent = (id: string, name: string, role: string) => ({
    id, name, character: 'robot', provider: 'claude', status: 'idle', role, projectPath: project, skills: [], cliPath: cli, createdAt: at, lastActivity: at,
  });
  const write = (file: string, value: unknown) => fs.writeFileSync(path.join(dir, file), JSON.stringify(value));
  write('agents.json', [agent('lead', 'Lead', 'orchestrator'), agent('w1', 'Worker 1', 'worker')]);
  write('projects.json', [project]);
  write('hermes-connection.json', { mode: 'local', localPort: 9, authMode: 'token' });
  write('app-settings.json', { autoStartAgentsOnLaunch: false, ollamaBaseUrl: 'http://127.0.0.1:9', newInterface: true });
  write('chats.json', { version: 1, numbers: { [project]: 1 }, chats: [{
    id: 'chat-01', projectPath: project, number: 1, title: 'Chat 01', titleSource: 'user', runnerId: null, sessionIds: [], pinned: false,
    snoozedUntil: null, settledAt: null, inbox: false, createdAt: at, updatedAt: at, lastActivityAt: at,
  }] });
  app = await launchSandboxed(electron, home, {
    env: { NODE_ENV: 'development', DOROTHY_DEV_URL: DEV_URL, DOROTHY_API_PORT: apiPort(31696), DOROTHY_E2E: '1' },
  });
  page = await app.firstWindow();
  page.on('pageerror', e => pageErrors.push(String(e)));
  await page.setViewportSize({ width: 1200, height: 800 });
  await markWhatsNewSeen(page, WHATS_NEW_STORAGE_KEY, String(LATEST_RELEASE.id));
});

test.afterAll(async () => {
  recordValues({ menus: seen, more, pageErrors });
  await app?.close();
  await removeHome(home);
});

test('every hand-made menu opens, moves and closes from the keyboard, back on its button', async () => {
  test.setTimeout(300_000);
  await visit('/chats');
  // Main has registered its handlers by now: the page has read its chats.
  const sidebar = page.getByRole('complementary', { name: 'Sidebar' });
  const actions = sidebar.getByRole('button', { name: 'Actions for Chat 01', exact: true });
  await expect(actions).toBeAttached({ timeout: 60_000 });
  await app.evaluate(({ ipcMain }, { queuedAt }) => {
    const answer = (channel: string, value: (arg: unknown) => unknown) => {
      ipcMain.removeHandler(channel);
      ipcMain.handle(channel, (_e, arg) => value(arg));
    };
    const item = (n: number) => ({ ref: `t-${n}`, position: n, requesterId: 'lead', from: 'Lead', how: 'task', title: `Task ${n}`, queuedAt });
    answer('agentQueue:get', id => ({ agentId: id, items: id === 'w1' ? [item(1), item(2)] : [], ...(id === 'w1' ? { paused: { since: queuedAt, why: 'you' } } : {}) }));
    answer('overseer:modelOptions', () => ({ success: true, provider: 'one', model: 'model-1', providers: [
      { slug: 'one', name: 'One', models: ['model-1', 'model-2'] }, { slug: 'two', name: 'Two', models: ['model-3'] },
    ] }));
    answer('overseer:effort', () => ({ success: true, effort: 'medium', options: ['low', 'medium', 'high'] }));
  }, { queuedAt: at });

  await drive('chat-actions', actions);
  await open(actions);
  await menu().getByRole('menuitem', { name: 'Snooze', exact: true }).focus();
  await page.keyboard.press('Enter');
  const snooze = page.getByRole('menu', { name: 'Snooze until', exact: true });
  await expect(snooze).toBeVisible();
  more.snoozeFocused = await becomes(() => focused(snooze.getByRole('menuitem').first()));
  await page.keyboard.press('Escape');
  more.snoozeEscapeReturns = await becomes(async () => await closed() && await focused(actions));

  const filter = sidebar.getByRole('button', { name: 'Project filter', exact: true });
  await drive('project-filter', filter);
  await open(filter);
  await page.keyboard.press('End');
  await page.keyboard.press('Enter');
  more.filterChosen = await becomes(async () => await closed() && await focused(filter) && /menus-demo/.test(await filter.innerText()));

  await drive('more', sidebar.getByRole('button', { name: 'More', exact: true }));

  await visit('/');
  const panel = page.locator('[data-agent-panel="w1"]');
  await drive('panel-actions', panel.getByRole('button', { name: 'Panel actions', exact: true }));
  const waiting = panel.getByRole('button', { name: /^2 waiting/ });
  await drive('task-queue', waiting);
  await open(waiting);
  await panel.getByRole('button', { name: 'Panel actions', exact: true }).focus();
  await page.keyboard.press('Escape');
  await page.waitForTimeout(300);
  more.escapeElsewhereLeavesTheQueue = !(await closed());

  await visit('/skills');
  await page.getByText('Plugins', { exact: true }).first().click();
  for (const [name, label] of [['plugin-category', 'All Categories'], ['plugin-source', 'All Sources'], ['plugin-author', 'All Authors']]) {
    // The first of that name is the filter's own button: the menu's row of the same name is at the end of the body.
    await drive(name, page.getByRole('button', { name: label, exact: true }).first());
  }

  await visit('/chat');
  await drive('model', page.getByRole('button', { name: 'Overseer model and reasoning effort', exact: true }));

  recordValues({ menus: seen, more, pageErrors });
  expect(seen.map(s => s.menu)).toEqual(['chat-actions', 'project-filter', 'more', 'panel-actions', 'task-queue', 'plugin-category', 'plugin-source', 'plugin-author', 'model']);
  const failing = seen.flatMap(s => (['opensIn', 'arrows', 'tabLeaves', 'shiftTabReturns', 'escapeReturns'] as const).filter(k => !s[k]).map(k => `${s.menu}: ${k}`));
  expect(failing, 'what the keyboard does not do').toEqual([]);
  expect(more).toEqual({ snoozeFocused: true, snoozeEscapeReturns: true, filterChosen: true, escapeElsewhereLeavesTheQueue: true });
  expect(pageErrors, pageErrors.join('\n')).toEqual([]);
});

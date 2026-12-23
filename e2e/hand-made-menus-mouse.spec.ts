import { test, expect, _electron as electron, type ElectronApplication, type Locator, type Page } from '@playwright/test';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { LATEST_RELEASE, WHATS_NEW_STORAGE_KEY } from '@/data/changelog';
import { launchSandboxed, markWhatsNewSeen, recordValues, removeHome, splashGone, stepShot, writeNodeCli } from './fixture.mjs';
import { DEV_URL, apiPort } from './ports.mjs';

/**
 * A menu opened with the mouse leaves the keyboard where the click left it (the audit of #989). What can fail:
 * 1. the task queue of a terminal, opened with a click, takes the focus on its first button: the sentence typed next
 *    never reaches the agent, and each of its spaces pauses the queue or resumes it;
 * 2. the queue closes while one types, though it is meant to stay open, or closing it takes the terminal's focus;
 * 3. the terminal's "Panel actions" does the same, and its first button stops the agent;
 * 4. in the menus that hang from no terminal, the focus leaves the button, or Escape, Down and Tab no longer work from it.
 * What the keyboard opens is hand-made-menus-keyboard.spec.ts's.
 *
 * The real app and a real terminal: the agent's CLI is a stand-in that writes down each byte it reads. The task in hand
 * and the two that wait are main's answers, stood in for, and so are the queue's own actions, which are counted.
 * Artefact: values.json (what the terminal received, the queue's actions, one line per menu) and the screenshots.
 * Reproduce: npx playwright test e2e/hand-made-menus-mouse.spec.ts
 */

type Api = { electronAPI: { agent: {
  start(p: { id: string; prompt: string }): Promise<unknown>;
  get(id: string): Promise<{ cliRunning?: boolean } | null>;
} } };

let app: ElectronApplication;
let page: Page;
let home: string;
let typedFile: string;
const pageErrors: string[] = [];

const at = '2026-12-22T10:00:00.000Z';
/** The one menu open: only a placed FloatingPanel carries data-side. */
const menu = () => page.locator('[data-side]');
const becomes = (read: () => Promise<boolean>) => expect.poll(read, { timeout: 3_000 }).toBe(true).then(() => true, () => false);
const focused = (el: Locator) => el.evaluate(n => n === document.activeElement);
const closed = async () => (await menu().count()) === 0;
/** Which stop of the open menu has the focus: -1 for none. */
const stop = () => menu().evaluate(n => Array.from(n.querySelectorAll('button:not(:disabled), input:not(:disabled)')).indexOf(document.activeElement as Element));
const received = () => (fs.existsSync(typedFile) ? fs.readFileSync(typedFile, 'utf8') : '');

const visit = async (route: string) => {
  await page.goto(`${DEV_URL}${route}`, { waitUntil: 'domcontentloaded' });
  await splashGone(page);
};

test.beforeAll(async () => {
  home = fs.mkdtempSync(path.join(os.tmpdir(), 'dorothy-e2e-menu-mouse-'));
  typedFile = path.join(home, 'typed.txt');
  const project = path.join(fs.realpathSync(home), 'projects', 'menus-demo');
  const dir = path.join(home, '.tars');
  for (const d of [project, dir, path.join(home, 'bin')]) fs.mkdirSync(d, { recursive: true });
  const cli = writeNodeCli(path.join(home, 'bin', 'fake-cli.cjs'), [
    "const fs = require('fs');",
    `const file = ${JSON.stringify(typedFile)};`,
    'process.stdin.setRawMode(true);',
    "process.stdin.on('data', d => fs.appendFileSync(file, d));",
    "fs.writeFileSync(file, '');",
    "process.stdout.write('stand-in ready\\r\\n');",
  ].join('\n'));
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
    env: { NODE_ENV: 'development', DOROTHY_DEV_URL: DEV_URL, DOROTHY_API_PORT: apiPort(31697), DOROTHY_E2E: '1' },
  });
  page = await app.firstWindow();
  page.on('pageerror', e => pageErrors.push(String(e)));
  await page.setViewportSize({ width: 1200, height: 800 });
  await markWhatsNewSeen(page, WHATS_NEW_STORAGE_KEY, String(LATEST_RELEASE.id));
  await visit('/chats');
  // Main has registered its handlers by now: the page has read its chats.
  await expect(page.getByRole('complementary', { name: 'Sidebar' }).getByRole('button', { name: 'Actions for Chat 01', exact: true })).toBeAttached({ timeout: 60_000 });
  await app.evaluate(({ ipcMain }, { queuedAt, dist }) => {
    const calls: string[] = [];
    (globalThis as unknown as { queueCalls: string[] }).queueCalls = calls;
    const answer = (channel: string, value: (arg: unknown) => unknown) => {
      ipcMain.removeHandler(channel);
      ipcMain.handle(channel, (_e, arg) => value(arg));
    };
    const item = (n: number) => ({ ref: `t-${n}`, position: n, requesterId: 'lead', from: 'Lead', how: 'task', title: `Task ${n}`, queuedAt });
    const view = (id: unknown) => ({ agentId: id, items: id === 'w1' ? [item(2), item(3)] : [] });
    answer('agentQueue:get', view);
    for (const name of ['pause', 'resume', 'move', 'cancel', 'drop']) {
      answer(`agentQueue:${name}`, () => { calls.push(name); return { success: true, view: view('w1') }; });
    }
    process.mainModule!.require(`${dist}/services/task-banner.js`).taskBannerOf = (id: string) => ({
      task: id === 'w1' ? { ref: 't-1', from: 'Lead', startedAt: queuedAt, firstLine: 'Task 1' } : null, waiting: [],
    });
    answer('overseer:modelOptions', () => ({ success: true, provider: 'one', model: 'model-1', providers: [
      { slug: 'one', name: 'One', models: ['model-1', 'model-2'] }, { slug: 'two', name: 'Two', models: ['model-3'] },
    ] }));
    answer('overseer:effort', () => ({ success: true, effort: 'medium', options: ['low', 'medium', 'high'] }));
  }, { queuedAt: at, dist: path.resolve('electron', 'dist') });
});

test.afterAll(async () => {
  await app?.close();
  await removeHome(home);
});

test('a terminal keeps the keyboard when its queue or its actions are opened with the mouse', async () => {
  test.setTimeout(180_000);
  const queueCalls = () => app.evaluate(() => (globalThis as unknown as { queueCalls: string[] }).queueCalls);
  const values: Record<string, unknown> = {};
  const keep = (more: Record<string, unknown>) => { Object.assign(values, more); recordValues(values); };

  await visit('/');
  await page.evaluate(() => (window as unknown as Api).electronAPI.agent.start({ id: 'w1', prompt: '' }));
  await expect.poll(() => fs.existsSync(typedFile), { timeout: 60_000 }).toBe(true);
  const panel = page.locator('[data-agent-panel="w1"]');
  const terminal = panel.locator('textarea.xterm-helper-textarea');
  await expect(terminal).toBeAttached({ timeout: 30_000 });
  /** Types it, then what the terminal received of it: all of it, or what came within 3 s. */
  const type = async (sentence: string) => {
    const before = received().length;
    await page.keyboard.type(sentence, { delay: 20 });
    await becomes(async () => received().slice(before).includes(sentence));
    return received().slice(before);
  };

  // Witness: the terminal hears the keyboard at all.
  await panel.locator('.xterm-screen').click();
  expect(await type('hello there')).toBe('hello there');

  // The queue. It stays open while one types.
  const count = panel.getByRole('button', { name: /^2 waiting/ });
  await count.click();
  await expect(menu()).toBeVisible();
  await page.waitForTimeout(300);
  const first = 'keep the old name and run it again';
  keep({ queueFocusInTerminal: await focused(terminal), queueReceived: await type(first), queueStaysOpen: !(await closed()), queueCalls: await queueCalls() });
  await stepShot(page, 'mouse-task-queue');
  if (!(await closed())) await count.click();
  await expect(menu()).toHaveCount(0);
  const second = 'then tell me what changed';
  keep({ queueClosedReceived: await type(second) });

  // The panel's actions, whose first one stops the agent.
  const actions = panel.getByRole('button', { name: 'Panel actions', exact: true });
  await actions.click();
  await expect(menu()).toBeVisible();
  await page.waitForTimeout(300);
  const third = 'and leave the tests as they are';
  keep({ actionsFirst: await menu().getByRole('button').first().innerText(), actionsFocusInTerminal: await focused(terminal), actionsReceived: await type(third) });
  await stepShot(page, 'mouse-panel-actions');
  await page.waitForTimeout(500);
  const running = await page.evaluate(async () => (await (window as unknown as Api).electronAPI.agent.get('w1'))?.cliRunning ?? false);
  // A press outside still closes it.
  if (!(await closed())) await panel.locator('.xterm-screen').click();
  keep({ actionsAgentRuns: running, actionsOutsideCloses: await becomes(closed), queueCallsAtEnd: await queueCalls(), pageErrors });

  expect(values).toEqual({
    queueFocusInTerminal: true, queueReceived: first, queueStaysOpen: true, queueCalls: [], queueClosedReceived: second,
    actionsFirst: values.actionsFirst, actionsFocusInTerminal: true, actionsReceived: third, actionsAgentRuns: true, actionsOutsideCloses: true,
    queueCallsAtEnd: [], pageErrors: [],
  });
});

test('every other hand-made menu opened with the mouse leaves the focus on its button, which drives it', async () => {
  test.setTimeout(240_000);
  type Seen = { menu: string; onButton: boolean; escapeReturns: boolean; downGoesIn: boolean; tabGoesIn: boolean };
  const seen: Seen[] = [];
  const drive = async (name: string, trigger: Locator) => {
    await expect(trigger).toBeVisible({ timeout: 60_000 });
    const open = async () => { await trigger.click(); await expect(menu()).toBeVisible({ timeout: 5_000 }); };
    const escape = async () => { await page.keyboard.press('Escape'); return becomes(async () => await closed() && await focused(trigger)); };
    await open();
    await page.waitForTimeout(300);
    const onButton = await focused(trigger);
    await stepShot(page, `mouse-${name}`);
    const escapeReturns = await escape();
    await open();
    await page.keyboard.press('ArrowDown');
    const downGoesIn = (await stop()) === 0;
    await escape();
    await open();
    await page.keyboard.press('Tab');
    const tabGoesIn = (await stop()) === 0;
    await escape();
    seen.push({ menu: name, onButton, escapeReturns, downGoesIn, tabGoesIn });
    recordValues({ menus: seen, pageErrors });
  };

  await visit('/chats');
  const sidebar = page.getByRole('complementary', { name: 'Sidebar' });
  await drive('chat-actions', sidebar.getByRole('button', { name: 'Actions for Chat 01', exact: true }));
  await drive('project-filter', sidebar.getByRole('button', { name: 'Project filter', exact: true }));
  await drive('more', sidebar.getByRole('button', { name: 'More', exact: true }));
  await visit('/skills');
  await page.getByText('Plugins', { exact: true }).first().click();
  for (const [name, label] of [['plugin-category', 'All Categories'], ['plugin-source', 'All Sources'], ['plugin-author', 'All Authors']]) {
    // The first of that name is the filter's own button: the menu's row of the same name is at the end of the body.
    await drive(name, page.getByRole('button', { name: label, exact: true }).first());
  }
  await visit('/chat');
  await drive('model', page.getByRole('button', { name: 'Overseer model and reasoning effort', exact: true }));

  expect(seen).toEqual(['chat-actions', 'project-filter', 'more', 'plugin-category', 'plugin-source', 'plugin-author', 'model']
    .map(name => ({ menu: name, onButton: true, escapeReturns: true, downGoesIn: true, tabGoesIn: true })));
  expect(pageErrors, pageErrors.join('\n')).toEqual([]);
});

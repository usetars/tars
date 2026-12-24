import { test, expect, _electron as electron, type ElectronApplication, type Locator, type Page } from '@playwright/test';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { LATEST_RELEASE, WHATS_NEW_STORAGE_KEY } from '@/data/changelog';
import { launchSandboxed, markWhatsNewSeen, recordValues, removeHome, splashGone, stepShot, writeNodeCli } from './fixture.mjs';
import { DEV_URL, apiPort } from './ports.mjs';

/**
 * The hand-made menus of the chat list, the sidebar and a terminal panel open over the page, never inside the box
 * behind them. On main, the chat actions menu grows the scrolling chat list and the panel actions menu is clipped by
 * the panel. With FloatingPanel, no box from the trigger up to <html> changes size, and the menu is wholly inside the
 * window and on top at its four corners and its middle. Each is as wide as its frame draws it (WIDTHS): the QA's gate of
 * #989 found the project filter at 103 px and the panel actions at 118, the panel's inline min-width over their class.
 *
 * Artefact: values.json with every menu's boxes and hit tests, and one screenshot per open menu.
 * Reproduce: npx playwright test e2e/hand-made-menus-open-over.spec.ts
 */

const SLACK = 1;
/** The width each menu is drawn at: at least that for the two sized by their rows, exactly for the others. */
const WIDTHS: Record<string, { least: number; most?: number }> = {
  'chat-actions': { least: 196, most: 196 }, 'chat-snooze': { least: 180, most: 180 }, 'project-filter': { least: 160 },
  more: { least: 224, most: 224 }, 'panel-actions': { least: 190 },
};
type Box = { name: string; scrolls: boolean; h: number; w: number; sh: number; sw: number };
type Seen = {
  menu: string;
  moved: string[];
  box: { x: number; y: number; w: number; h: number } | null;
  outside: boolean;
  covered: string[];
};

let app: ElectronApplication;
let page: Page;
let sandboxHome: string;
const seen: Seen[] = [];
const pageErrors: string[] = [];

const iso = (minutes: number) => new Date(Date.UTC(2026, 11, 18, 10, minutes)).toISOString();

/** Every box from the trigger's parent up to <html>, with scrolling boxes' scroll sizes too. */
function boxesOf(trigger: Locator): Promise<Box[]> {
  return trigger.evaluate((el) => {
    const out: Box[] = [];
    for (let n = el.parentElement; n; n = n.parentElement) {
      const marks = ['data-chat-row', 'data-agent-panel', 'role', 'aria-label']
        .map(a => n.getAttribute(a) !== null ? `[${a}${n.getAttribute(a) ? `=${n.getAttribute(a)}` : ''}]` : '').join('');
      const cs = getComputedStyle(n);
      const scrolls = n === document.documentElement || /auto|scroll/.test(cs.overflowY) || /auto|scroll/.test(cs.overflowX);
      out.push({ name: `${n.tagName.toLowerCase()}${marks}`, scrolls, h: n.offsetHeight, w: n.offsetWidth, sh: n.scrollHeight, sw: n.scrollWidth });
    }
    return out;
  });
}

/** The open menu's box, whether it leaves the window, and which points another element covers. */
function listOf(panel: Locator) {
  return panel.evaluate((el) => {
    const r = el.getBoundingClientRect();
    const vw = window.innerWidth;
    const vh = window.innerHeight;
    const outside = r.left < -1 || r.top < -1 || r.right > vw + 1 || r.bottom > vh + 1;
    const points: Array<[string, number, number]> = [
      ['top left', r.left + 3, r.top + 3], ['top right', r.right - 3, r.top + 3],
      ['bottom left', r.left + 3, r.bottom - 3], ['bottom right', r.right - 3, r.bottom - 3],
      ['middle', r.left + r.width / 2, r.top + r.height / 2],
    ];
    const covered = points.filter(([, x, y]) => {
      const hit = document.elementFromPoint(x, y);
      return !hit || !el.contains(hit);
    }).map(([where]) => where);
    return { box: { x: Math.round(r.x), y: Math.round(r.y), w: Math.round(r.width), h: Math.round(r.height) }, outside, covered };
  });
}

async function inspect(menu: string, trigger: Locator, panel: Locator, baseline?: Box[]) {
  const before = baseline ?? await boxesOf(trigger);
  await expect(panel, `${menu} is open`).toBeVisible({ timeout: 5_000 });
  await page.waitForTimeout(120);
  const after = await boxesOf(trigger);
  const moved = before.flatMap((b, k) => {
    const a = after[k];
    if (!a) return [];
    const keys = b.scrolls ? ['h', 'w', 'sh', 'sw'] as const : ['h', 'w'] as const;
    const changes = keys.filter(key => Math.abs(a[key] - b[key]) > SLACK).map(key => `${key} ${b[key]} -> ${a[key]}`);
    return changes.length ? [`${b.name}: ${changes.join(', ')}`] : [];
  });
  const where = await listOf(panel);
  seen.push({ menu, moved, ...where });
  await stepShot(page, `menu-${menu.replace(/[^a-z0-9-]+/gi, '-').toLowerCase()}`);
}

test.beforeAll(async () => {
  sandboxHome = fs.mkdtempSync(path.join(os.tmpdir(), 'dorothy-e2e-hand-menus-'));
  const real = fs.realpathSync(sandboxHome);
  const project = path.join(real, 'projects', 'menus-demo');
  const dir = path.join(sandboxHome, '.tars');
  fs.mkdirSync(project, { recursive: true });
  fs.mkdirSync(dir, { recursive: true });
  fs.mkdirSync(path.join(sandboxHome, 'bin'), { recursive: true });
  const cli = writeNodeCli(path.join(sandboxHome, 'bin', 'fake-cli.cjs'), 'process.stdin.resume();\n');
  const agent = (id: string, name: string, role: string) => ({
    id, name, character: 'robot', provider: 'claude', status: 'idle', role, projectPath: project, skills: [], cliPath: cli,
    createdAt: iso(0), lastActivity: iso(0),
  });
  fs.writeFileSync(path.join(dir, 'agents.json'), JSON.stringify([
    agent('lead', 'Lead', 'orchestrator'),
    agent('w1', 'Worker 1', 'worker'),
    agent('w2', 'Worker 2', 'worker'),
    agent('w3', 'Worker 3', 'worker'),
    agent('w4', 'Worker 4', 'worker'),
    agent('w5', 'Worker 5', 'worker'),
  ], null, 2));
  fs.writeFileSync(path.join(dir, 'projects.json'), JSON.stringify([project]));
  fs.writeFileSync(path.join(dir, 'hermes-connection.json'), JSON.stringify({ mode: 'local', localPort: 9, authMode: 'token' }));
  fs.writeFileSync(path.join(dir, 'app-settings.json'), JSON.stringify({ autoStartAgentsOnLaunch: false, ollamaBaseUrl: 'http://127.0.0.1:9', newInterface: true }));
  const chats = Array.from({ length: 12 }, (_, i) => {
    const n = i + 1;
    const at = iso(n);
    return {
      id: `chat-${String(n).padStart(2, '0')}`, projectPath: project, number: n, title: `Chat ${String(n).padStart(2, '0')}`,
      titleSource: 'user', runnerId: n === 1 ? 'lead' : null, sessionIds: [], pinned: false, snoozedUntil: null,
      settledAt: null, inbox: n === 1, createdAt: iso(0), updatedAt: at, lastActivityAt: at,
    };
  });
  fs.writeFileSync(path.join(dir, 'chats.json'), JSON.stringify({ version: 1, numbers: { [project]: 12 }, chats }, null, 2));
  app = await launchSandboxed(electron, sandboxHome, {
    env: { NODE_ENV: 'development', DOROTHY_DEV_URL: DEV_URL, DOROTHY_API_PORT: apiPort(31695), DOROTHY_E2E: '1' },
  });
  page = await app.firstWindow();
  page.on('pageerror', e => pageErrors.push(String(e)));
  await page.setViewportSize({ width: 1200, height: 800 });
  await markWhatsNewSeen(page, WHATS_NEW_STORAGE_KEY, String(LATEST_RELEASE.id));
});

test.afterAll(async () => {
  recordValues({ menus: seen, pageErrors });
  await app?.close();
  await removeHome(sandboxHome);
});

test('the hand-made menus open over the page and change no box behind them', async () => {
  test.setTimeout(180_000);
  await page.goto(`${DEV_URL}/chats`, { waitUntil: 'domcontentloaded' });
  await splashGone(page);
  const sidebar = page.getByRole('complementary', { name: 'Sidebar' });
  await expect(sidebar).toBeVisible({ timeout: 60_000 });

  // The last chat row at the bottom of the scrolling list: its actions menu is the one that grew that list on main.
  const row = sidebar.locator('[data-chat-row]', { hasText: 'Chat 01' });
  await expect(row).toBeVisible({ timeout: 30_000 });
  await row.scrollIntoViewIfNeeded();
  await row.hover();
  const actionsTrigger = row.getByRole('button', { name: 'Actions for Chat 01', exact: true });
  const chatBaseline = await boxesOf(actionsTrigger);
  await actionsTrigger.click();
  const actionsMenu = page.getByRole('menu', { name: 'Actions for Chat 01', exact: true });
  await inspect('chat-actions', actionsTrigger, actionsMenu, chatBaseline);
  await actionsMenu.getByRole('menuitem', { name: 'Snooze', exact: true }).click();
  const snoozeMenu = page.getByRole('menu', { name: 'Snooze until', exact: true });
  await inspect('chat-snooze', actionsTrigger, snoozeMenu, chatBaseline);
  await actionsTrigger.click();
  await expect(snoozeMenu).toHaveCount(0);

  const filterButton = sidebar.getByRole('button', { name: 'Project filter', exact: true });
  const filterBaseline = await boxesOf(filterButton);
  await filterButton.click();
  const filterMenu = page.getByRole('menu', { name: 'Project filter', exact: true });
  await inspect('project-filter', filterButton, filterMenu, filterBaseline);
  await filterButton.click();
  await expect(filterMenu).toHaveCount(0);

  const moreButton = sidebar.getByRole('button', { name: 'More', exact: true });
  const moreBaseline = await boxesOf(moreButton);
  await moreButton.click();
  const moreMenu = page.getByRole('menu', { name: 'More', exact: true });
  await inspect('more', moreButton, moreMenu, moreBaseline);
  await moreButton.click();
  await expect(moreMenu).toHaveCount(0);

  // A short window leaves a worker's card shorter than its actions menu: on main, the panel's overflow-hidden clips it.
  await page.setViewportSize({ width: 1200, height: 360 });
  await page.goto(`${DEV_URL}/`, { waitUntil: 'domcontentloaded' });
  await splashGone(page);
  const panel = page.locator('[data-agent-panel="w1"]');
  await expect(panel).toBeVisible({ timeout: 60_000 });
  const panelTrigger = panel.getByRole('button', { name: 'Panel actions', exact: true });
  const panelBaseline = await boxesOf(panelTrigger);
  await panelTrigger.click();
  const clear = page.getByRole('button', { name: 'clear', exact: true });
  await expect(clear).toBeVisible({ timeout: 5_000 });
  const panelMenu = clear.locator('..');
  await inspect('panel-actions', panelTrigger, panelMenu, panelBaseline);
  await panelTrigger.click();
  await expect(clear).toHaveCount(0);

  recordValues({ menus: seen, pageErrors });
  expect(seen.map(s => s.menu)).toEqual(['chat-actions', 'chat-snooze', 'project-filter', 'more', 'panel-actions']);
  expect(seen.filter(s => s.moved.length).map(s => `${s.menu}: ${s.moved.join('; ')}`), 'boxes behind a menu that changed size').toEqual([]);
  expect(seen.filter(s => s.outside).map(s => `${s.menu}: ${JSON.stringify(s.box)}`), 'menus outside the window').toEqual([]);
  expect(seen.filter(s => s.covered.length).map(s => `${s.menu}: ${s.covered.join(', ')}`), 'menus not on top').toEqual([]);
  const wrongWidth = seen.filter(({ menu, box }) => !box || box.w < WIDTHS[menu].least || box.w > (WIDTHS[menu].most ?? Infinity));
  expect(wrongWidth.map(s => `${s.menu}: ${s.box?.w} px`), 'menus not at their width').toEqual([]);
  expect(pageErrors, pageErrors.join('\n')).toEqual([]);
});

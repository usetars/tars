import { test, expect, _electron as electron, type Page } from '@playwright/test';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { launchSandboxed, listenForErrors, recordValues, removeHome, stepShot, writeNodeCli } from './fixture.mjs';
import { DEV_URL, apiPort } from './ports.mjs';

/**
 * The sidebar folded from the keyboard, in the real app: Cmd+B on macOS, Ctrl+Shift+S elsewhere (4.54, 4.92 of
 * design/b/shell-home.pen). How it can fail:
 * 1. the keys do nothing from a page, a text field or a terminal, or the terminal's program gets them too;
 * 2. folded, it is not 72 wide, the page does not take the width it leaves, or something scrolls sideways;
 * 3. a chat, an agent or a page is missing from it, has no name, or its name covers the next one;
 * 4. a row or a page opens elsewhere than unfolded, or More and Settings do not open;
 * 5. the search has no way in, and there is no way back without the keys;
 * 6. an update that waits is hidden;
 * 7. a reload unfolds it, or it does not fold at all where the window's storage is refused;
 * 8. under 900 wide the drawer is folded too, or the keys or the search fold what is not on screen;
 * 9. the keys act behind a question that waits for its answer;
 * 10. the board's own Ctrl+Shift+B, its broadcast, folds it.
 * Red on the build before (feat/v3-drawer): the keys leave it 264 wide.
 * The artefact: values.json (the widths, the rows, what each opened, what the terminal received) and a screenshot per step.
 * Reproduce: npx playwright test e2e/sidebar-fold.spec.ts --retries=0
 */

const SPLASH = 'div.fixed.inset-0.z-\\[200\\]';
const KEYS = process.platform === 'darwin' ? 'Meta+b' : 'Control+Shift+S';
const LONG = 'with-a-name-far-longer-than-any-tip-could-ever-hold-on-one-line-whatever-the-window';
const at = (page: Page) => new URL(page.url()).pathname.replace(/\/+$/, '') || '/';

test('the sidebar folds and unfolds by its keys: dots and icons that keep their names, the width to the page, and nothing lost', async () => {
  test.setTimeout(300_000);
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'dorothy-e2e-fold-'));
  const real = fs.realpathSync(home);
  const [atlas, pier] = ['atlas-demo', 'pier-demo'].map(name => path.join(real, 'projects', name));
  for (const p of [atlas, pier]) fs.mkdirSync(p, { recursive: true });
  const dir = path.join(home, '.tars');
  fs.mkdirSync(dir, { recursive: true });
  // What the terminal's program receives, byte by byte.
  const received = path.join(home, 'received.txt');
  const cli = writeNodeCli(path.join(home, 'cli.cjs'), [
    "const fs = require('fs');",
    "if (process.argv.includes('--version')) { console.log('2.1.312 (Claude Code)'); process.exit(0); }",
    'if (process.stdin.isTTY) process.stdin.setRawMode(true);',
    `process.stdin.on('data', d => fs.appendFileSync(${JSON.stringify(received)}, d.toString('hex') + ' '));`,
    "process.stdout.write('stand-in ready\\r\\n');",
    'process.stdin.resume();',
    '',
  ].join('\n'));
  const T0 = '2026-12-10T08:00:00.000Z';
  const agent = (o: Record<string, unknown>) => ({ character: 'robot', provider: 'claude', status: 'idle', skills: [], createdAt: T0, lastActivity: T0, role: 'worker', projectPath: atlas, ...o });
  fs.writeFileSync(path.join(dir, 'agents.json'), JSON.stringify([
    agent({ id: 'orion', name: 'Orion', role: 'orchestrator' }),
    agent({ id: 'fe', name: 'Frontend', cliPath: cli }),
    agent({ id: 'long', name: `Backend ${LONG}` }),
    agent({ id: 'docs', name: 'Docs', projectPath: pier }),
  ]));
  fs.writeFileSync(path.join(dir, 'projects.json'), JSON.stringify([atlas, pier]));
  fs.writeFileSync(path.join(dir, 'hermes-connection.json'), JSON.stringify({ mode: 'local', localPort: 9, authMode: 'token' }));
  fs.writeFileSync(path.join(dir, 'app-settings.json'), JSON.stringify({ autoStartAgentsOnLaunch: false, ollamaBaseUrl: 'http://127.0.0.1:9' }));

  const app = await launchSandboxed(electron, home, {
    env: { NODE_ENV: 'development', DOROTHY_DEV_URL: DEV_URL, DOROTHY_API_PORT: apiPort(31739), DOROTHY_E2E: '1' },
  });
  const pageErrors: string[] = [];
  const seen: Record<string, unknown> = {};
  try {
    const page = await app.firstWindow();
    listenForErrors(page, pageErrors);
    await page.setViewportSize({ width: 1200, height: 800 });
    const go = async (route: string) => {
      await page.goto(`${DEV_URL}${route}`, { waitUntil: 'domcontentloaded' });
      await expect(page.locator(SPLASH)).toHaveCount(0, { timeout: 30_000 });
    };
    const sidebar = page.getByRole('complementary', { name: 'Sidebar' });
    const foot = sidebar.getByRole('navigation', { name: 'Main menu' });
    const rows = sidebar.locator('[data-chat-row]');
    const tip = page.getByRole('tooltip');
    const width = async () => (await sidebar.boundingBox())?.width ?? 0;
    const pageLeft = () => page.locator('main').evaluate(el => Math.round(el.getBoundingClientRect().left));
    const overflow = () => page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);

    // 1, 2. From a page: 72 wide, and the page takes the rest.
    await go('/kanban');
    await expect(rows).toHaveCount(4, { timeout: 90_000 });
    expect([await width(), await pageLeft()]).toEqual([264, 264]);
    await stepShot(page, '01-unfolded');
    await page.keyboard.press(KEYS);
    await expect.poll(width, { timeout: 10_000 }).toBe(72);
    expect(await pageLeft()).toBe(72);
    expect(await overflow()).toBeLessThanOrEqual(0);
    await stepShot(page, '02-folded');

    // 3. Every row and every page, by its name, each whole in the bar; a name shows beside it, not over the next.
    await expect(rows).toHaveCount(4);
    const nameOf = (l: ReturnType<typeof sidebar.locator>) => l.evaluateAll(els => els.map(el => el.getAttribute('aria-label') ?? ''));
    seen.rows = await nameOf(rows.getByRole('link'));
    expect((seen.rows as string[]).map(n => n.split(/[ ,]/)[0])).toEqual(['Orion', 'Frontend', 'Backend', 'Docs']);
    seen.controls = await nameOf(sidebar.locator('a, button'));
    for (const name of ['Add a project', 'New chat', 'Search', 'Tars, all projects', 'Home', 'Workspace', 'Kanban', 'Schedules', 'More', 'Settings']) expect(seen.controls).toContain(name);
    expect((seen.controls as string[]).filter(name => !name), 'a control with no name').toEqual([]);
    seen.outside = await sidebar.locator('a, button').evaluateAll(els => els.filter(el => { const r = el.getBoundingClientRect(); return r.left < 0 || r.right > 72 || r.bottom > window.innerHeight; }).map(el => el.getAttribute('aria-label')));
    expect(seen.outside, 'a control out of the bar').toEqual([]);
    await expect(foot.getByRole('link', { name: 'Kanban', exact: true })).toHaveAttribute('aria-current', 'page');
    const backend = rows.getByRole('link', { name: /^Backend/ });
    await backend.hover();
    await expect(tip).toContainText('Backend');
    const [box, panel] = [(await backend.boundingBox())!, (await tip.boundingBox())!];
    expect(panel.x, 'the name is beside its dot').toBeGreaterThanOrEqual(box.x + box.width);
    expect(await tip.evaluate(el => el.scrollWidth - el.clientWidth), 'a long name stays in its tip').toBeLessThanOrEqual(0);
    await stepShot(page, '03-a-name');
    await page.mouse.move(700, 400);

    // 4. More, Settings, a page and an agent, as unfolded.
    await foot.getByRole('button', { name: 'More', exact: true }).click();
    const menu = page.getByRole('menu', { name: 'More' });
    await expect(menu.getByRole('menuitem', { name: 'Usage', exact: true })).toBeVisible();
    expect((await menu.boundingBox())!.x, 'the menu leaves the bar in view').toBeGreaterThanOrEqual(72);
    await stepShot(page, '04-more');
    await page.keyboard.press('Escape');
    await foot.getByRole('button', { name: 'Settings', exact: true }).click();
    await expect(page.getByRole('dialog', { name: 'Settings', exact: true })).toBeVisible({ timeout: 30_000 });
    await page.keyboard.press('Escape');
    await foot.getByRole('link', { name: 'Schedules', exact: true }).click();
    await expect.poll(() => at(page), { timeout: 30_000 }).toBe('/crons');
    expect(await width()).toBe(72);

    // 5. The search window from its icon, and the way back without the keys.
    await sidebar.getByRole('button', { name: 'Search', exact: true }).click();
    const search = page.getByRole('dialog', { name: 'Search', exact: true });
    await search.getByRole('combobox').fill('sidebar');
    await search.getByRole('option', { name: /Unfold the sidebar/ }).click();
    await expect(search).toHaveCount(0);
    await expect.poll(width).toBe(264);

    // 1. From a text field, which keeps what was typed.
    const field = sidebar.getByRole('searchbox', { name: 'Search chats' });
    await field.fill('front');
    await page.keyboard.press(KEYS);
    await expect.poll(width).toBe(72);
    await page.keyboard.press(KEYS);
    await expect.poll(width).toBe(264);
    await expect(field).toHaveValue('front');
    await field.fill('');
    await page.keyboard.press(KEYS);
    await expect.poll(width).toBe(72);

    // 6. An update shows on the bar, and leads to its line.
    await app.evaluate(({ BrowserWindow }) => {
      for (const w of BrowserWindow.getAllWindows()) w.webContents.send('app:update-available', { currentVersion: '3.0.0', latestVersion: '9.9.9', releaseNotes: 'Notes.', hasUpdate: true });
    });
    const update = sidebar.getByRole('button', { name: 'Update to 9.9.9', exact: true });
    await expect(update).toBeVisible({ timeout: 15_000 });
    await stepShot(page, '05-an-update');
    await update.click();
    await expect.poll(width).toBe(264);
    await expect(sidebar.getByRole('region', { name: 'Update', exact: true })).toContainText('Update to 9.9.9');

    // 9. Behind a question that waits, the keys do nothing.
    const orion = rows.filter({ hasText: 'Orion' });
    await orion.hover();
    await orion.getByRole('button', { name: 'Actions for Orion', exact: true }).click();
    await page.getByRole('menuitem', { name: 'Delete', exact: true }).click();
    const ask = page.getByRole('dialog', { name: /^Delete atlas-demo/ });
    await expect(ask).toBeVisible();
    await page.keyboard.press(KEYS);
    await page.waitForTimeout(400);
    expect(await width()).toBe(264);
    await page.keyboard.press('Escape');
    await expect(ask).toHaveCount(0);

    // 7. It is still folded after a reload.
    await page.keyboard.press(KEYS);
    await expect.poll(width).toBe(72);
    await go('/kanban');
    await expect.poll(width, { timeout: 30_000 }).toBe(72);
    await expect(rows).toHaveCount(4, { timeout: 60_000 });

    // 8. Zoomed in, the drawer is whole, and the keys open it and put it away.
    await page.setViewportSize({ width: 600, height: 400 });
    await expect(sidebar).toBeHidden();
    await page.keyboard.press(KEYS);
    await expect(sidebar).toBeVisible();
    expect(await width()).toBe(264);
    await expect(rows.filter({ hasText: 'Frontend' })).toHaveCount(1);
    await stepShot(page, '06-drawer');
    await page.keyboard.press(KEYS);
    await expect(sidebar).toBeHidden();
    await expect(page.getByRole('button', { name: 'Open the sidebar' })).toBeFocused();
    await page.keyboard.press(process.platform === 'darwin' ? 'Meta+k' : 'Control+k');
    await page.getByRole('dialog', { name: 'Search', exact: true }).getByRole('combobox').fill('fold the sidebar');
    await page.keyboard.press('Enter');
    await expect(sidebar).toBeVisible();
    await page.keyboard.press('Escape');
    await expect(sidebar).toBeHidden();
    await page.setViewportSize({ width: 1200, height: 800 });
    await expect.poll(width).toBe(72);

    // 7. Its storage refused, it still folds.
    await page.evaluate(() => {
      const keep = Storage.prototype.setItem;
      Storage.prototype.setItem = function (key: string, value: string) {
        if (key === 'tars-sidebar-folded') throw new DOMException('refused', 'QuotaExceededError');
        keep.call(this, key, value);
      };
    });
    await page.keyboard.press(KEYS);
    await expect.poll(width).toBe(264);
    await page.keyboard.press(KEYS);
    await expect.poll(width).toBe(72);

    // 1, 10. On the Workspace, from a terminal: its program receives none of it, and the broadcast keeps its own keys.
    await page.evaluate(() => window.electronAPI!.agent!.start({ id: 'fe', prompt: '' } as never));
    await rows.getByRole('link', { name: /^Frontend/ }).click();
    await expect.poll(() => at(page), { timeout: 30_000 }).toBe('/');
    const terminal = page.locator('[data-agent-panel="fe"]');
    await expect(terminal.locator('.xterm')).toContainText('stand-in ready', { timeout: 90_000 });
    await terminal.locator('.xterm-screen').click();
    await expect(terminal.locator('textarea.xterm-helper-textarea')).toBeFocused();
    await page.keyboard.type('x');
    const bytes = () => (fs.existsSync(received) ? fs.readFileSync(received, 'utf8').trim() : '');
    await expect.poll(bytes, { timeout: 15_000 }).toMatch(/78$/);
    const before = bytes();
    await page.keyboard.press(KEYS);
    await expect.poll(width).toBe(264);
    await stepShot(page, '07-workspace');
    await page.waitForTimeout(500);
    seen.terminal = { before, after: bytes() };
    expect(bytes(), 'the keys are not the program\'s').toBe(before);
    await page.locator('main h1').first().click();
    const banner = page.getByText('Broadcast Mode Active');
    await page.keyboard.press('Control+Shift+B');
    await expect(banner.first()).toBeVisible({ timeout: 15_000 });
    expect(await width()).toBe(264);
    await page.keyboard.press('Control+Shift+B');

    recordValues(seen);
    expect(pageErrors, 'no uncaught page error').toEqual([]);
  } finally {
    await app.close().catch(() => {});
    await removeHome(home);
  }
});

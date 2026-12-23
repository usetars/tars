import { test, expect, _electron as electron } from '@playwright/test';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { launchSandboxed, recordValues, stepShot } from './fixture.mjs';
import { DEV_URL, apiPort } from './ports.mjs';

/**
 * The new shell, the only one since 3.0.0 (plan 2.0.0, then the owner's
 * decision of 26/11). Frames: `Shell · chats · empty`, `Shell · chats · More
 * open` in tars-redesign.pen, 15.159 in b/settings.pen, and `Chat ·
 * chats · Tars, all projects` in chat-redesign-a.pen.
 *
 * The real app, a sandbox whose app-settings.json says nothing of the shell.
 * The person opens the chats page: the sidebar has its main menu (Workspace,
 * Kanban, Schedules), New chat disabled, "Tars, all projects" first, and the
 * one agent under its project, no chat made up; the pages of More are not in
 * it. More opens its eleven pages, Projects first, Resources between Usage and Brain since 2.0.5 (#539) and
 * Traces between Usage and Resources since 2.0.7 (#599, frame
 * `Shell · chats · More open`). Settings, from its own icon, is a page in the main column, never a card (the
 * owner, 23/12), its icon current, at General, whose Window colors row offers
 * Dark and Light, and no New interface switch is left. Usage opens as a card
 * above the chats page, which does not move, and its cross closes it. From
 * Traces, a card open above Settings, General puts the card away. "Tars, all
 * projects" opens today's room, /chat, and is the current row. In light, the
 * chats page as its light frame draws it.
 *
 * The artefact: a screenshot per state and values.json with what each read.
 */

/** The launch splash, over the page on every document load until its checks answer (4 s at most). */
const SPLASH = 'div.fixed.inset-0.z-\\[200\\]';
const MAIN = ['Home', 'Workspace', 'Kanban', 'Schedules', 'Settings'];
// No Load window: 2.1.0 has no such page (the owner's decision of 01/12; e2e/load-window-no-way-in.spec.ts).
const MORE = ['Projects', 'Agents', 'Review', 'Logs', 'Vault', 'Extensions', 'Usage', 'Traces', 'Resources', 'Brain', "What's New"];

test('the shell of the frames: the main menu, Tars first, no made-up chats, More and its pages as cards, Settings a page at General with its Window colors row', async () => {
  test.setTimeout(300_000);
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'dorothy-e2e-new-shell-'));
  const dir = path.join(home, '.tars');
  fs.mkdirSync(dir, { recursive: true });
  // One agent and no chat: since 2.0.7 a fleet with no agent at all opens the chats page on the first run (#580,
  // frame `First run (2.0.7)`), and this shell's empty chats page is the one of a user who has agents but no chat.
  const project = path.join(home, 'projects', 'harbor');
  fs.mkdirSync(project, { recursive: true });
  fs.writeFileSync(path.join(dir, 'agents.json'), JSON.stringify([{
    id: 'w1', name: 'Harbor Worker', character: 'robot', provider: 'claude', status: 'idle', role: 'worker', projectPath: project,
    skills: [], createdAt: '2026-11-10T08:00:00.000Z', lastActivity: '2026-11-10T08:00:00.000Z',
  }]));
  fs.writeFileSync(path.join(dir, 'projects.json'), '[]');
  fs.writeFileSync(path.join(dir, 'hermes-connection.json'), JSON.stringify({ mode: 'local', localPort: 9, authMode: 'token' }));
  fs.writeFileSync(path.join(dir, 'app-settings.json'), JSON.stringify({ autoStartAgentsOnLaunch: false, ollamaBaseUrl: 'http://127.0.0.1:9' }));

  const app = await launchSandboxed(electron, home, {
    env: { NODE_ENV: 'development', DOROTHY_DEV_URL: DEV_URL, DOROTHY_API_PORT: apiPort(31455), DOROTHY_E2E: '1' },
  });
  const pageErrors: string[] = [];
  const seen: Record<string, unknown> = {};
  try {
    const page = await app.firstWindow();
    page.on('pageerror', e => pageErrors.push(String(e)));
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.goto(`${DEV_URL}/chats`, { waitUntil: 'domcontentloaded' });
    await expect(page.locator(SPLASH)).toHaveCount(0, { timeout: 30_000 });

    // The sidebar of the frames, with nothing made up where the chats go.
    const sidebar = page.getByRole('complementary', { name: 'Sidebar' });
    const menu = sidebar.getByRole('navigation', { name: 'Main menu' });
    await expect(menu).toBeVisible({ timeout: 90_000 });
    seen.menu = await menu.getByRole('link').evaluateAll(links => links.map(l => l.getAttribute('aria-label')));
    expect(seen.menu).toEqual(MAIN);
    await expect(menu.locator('[aria-current]'), 'the chats page has its rows, not an icon').toHaveCount(0);
    const tars = sidebar.getByRole('link', { name: 'Tars, all projects', exact: true });
    await expect(tars).toBeVisible();
    await expect(sidebar.getByRole('button', { name: 'New chat' })).toBeDisabled();
    // The one row is the agent's: no chat is made up.
    await expect(sidebar.locator('[data-chat-row]')).toHaveCount(1);
    await expect(sidebar.getByRole('region', { name: 'harbor', exact: true }).locator('[data-chat-row]')).toContainText('Harbor Worker');
    for (const name of ['Projects', 'Agents', 'Usage']) {
      await expect(sidebar.getByRole('link', { name, exact: true }), `${name} is in More, not in the sidebar`).toHaveCount(0);
    }
    const main = page.getByRole('main');
    await expect(main.getByRole('heading', { name: 'No chats yet' })).toBeVisible();
    await expect(main.getByRole('link', { name: 'Open Tars, all projects' })).toBeVisible();
    seen.chatsEmpty = (await main.innerText()).replace(/\s+/g, ' ').trim();
    await stepShot(page, '01-chats-empty');

    // More and its pages.
    const moreButton = sidebar.getByRole('button', { name: 'More' });
    await moreButton.click();
    const more = page.getByRole('menu', { name: 'More' });
    await expect(more).toBeVisible();
    seen.more = (await more.getByRole('menuitem').allInnerTexts()).map(s => s.trim());
    expect(seen.more).toEqual(MORE);
    await stepShot(page, '02-more-open');

    // Settings, a page of its own: no card, and its icon is the current one.
    await page.keyboard.press('Escape');
    await expect(more).toHaveCount(0);
    const gear = menu.getByRole('link', { name: 'Settings', exact: true });
    await gear.click();
    await expect(page).toHaveURL(/\/settings\/?$/);
    const settings = page.locator('[data-settings-page-body="general"]');
    await expect(settings).toBeVisible({ timeout: 60_000 });
    await expect(page.locator('[data-page-card]')).toHaveCount(0);
    await expect(main.getByRole('heading', { name: 'Settings', exact: true })).toBeVisible();
    await expect(gear).toHaveAttribute('aria-current', 'page');
    // At General: the theme's row, Window colors, Dark and Light, and no New interface switch any more.
    const windowColors = settings.locator('[data-settings-row]', { hasText: 'Window colors' });
    await expect(windowColors.getByRole('radiogroup', { name: 'Window colors' }).getByRole('radio')).toHaveText(['Dark', 'Light']);
    await expect(settings.locator('[data-settings-row]', { hasText: 'New interface' })).toHaveCount(0);
    seen.windowColors = (await windowColors.innerText()).replace(/\s+/g, ' ').trim();
    await stepShot(page, '03-settings-page');

    // Traces above it, whose General goes to a block of the page already under the card: the card goes away.
    await moreButton.click();
    await more.getByRole('menuitem', { name: 'Traces', exact: true }).click();
    const traces = page.getByRole('dialog', { name: 'Traces' });
    await traces.getByRole('button', { name: 'General', exact: true }).click({ timeout: 60_000 });
    await expect(traces).toHaveCount(0);
    await expect(page.locator('#settings-block-session-recording')).toBeInViewport({ timeout: 15_000 });
    await page.goBack();
    await page.goBack();
    await expect(page).toHaveURL(/\/chats\/?$/);
    await expect(main.getByRole('heading', { name: 'No chats yet' })).toBeVisible();

    // Usage, the same way, closed with its cross.
    await moreButton.click();
    await page.getByRole('menu', { name: 'More' }).getByRole('menuitem', { name: 'Usage' }).click();
    const usage = page.getByRole('dialog', { name: 'Usage' });
    await expect(usage).toBeVisible();
    await expect(page).toHaveURL(/\/chats\/?$/);
    await expect(usage.getByText('Opening the page')).toHaveCount(0, { timeout: 60_000 });
    await stepShot(page, '04-usage-card');
    await usage.getByRole('button', { name: 'Close' }).click();
    await expect(usage).toHaveCount(0);

    // Tars, all projects: today's room, unchanged, and the current entry.
    await tars.click();
    await expect(page).toHaveURL(/\/chat\/?$/);
    await expect(tars).toHaveAttribute('aria-current', 'page');
    expect(await tars.evaluate(el => el.className.includes('bg-accent-dim')), 'the current row is in the tint').toBe(true);
    await expect(menu.locator('[aria-current]')).toHaveCount(0);
    await expect(page.getByRole('heading', { name: 'Chat', exact: true })).toBeVisible();
    await stepShot(page, '05-tars-all-projects');

    // In light, as the light frame draws the chats page.
    await page.evaluate(() => localStorage.setItem('tars-theme', 'light'));
    await page.goto(`${DEV_URL}/chats`, { waitUntil: 'domcontentloaded' });
    await expect(page.locator(SPLASH)).toHaveCount(0, { timeout: 30_000 });
    await expect(page.getByRole('main').getByRole('heading', { name: 'No chats yet' })).toBeVisible({ timeout: 60_000 });
    await stepShot(page, '06-chats-empty-light');
    await page.evaluate(() => localStorage.setItem('tars-theme', 'dark'));

    recordValues(seen);
    expect(pageErrors, 'no uncaught page error').toEqual([]);
  } finally {
    await app.close().catch(() => {});
    fs.rmSync(home, { recursive: true, force: true });
  }
});

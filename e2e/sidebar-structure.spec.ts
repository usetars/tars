import { test, expect, _electron as electron, type Locator, type Page } from '@playwright/test';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { launchSandboxed, listenForErrors, recordValues, removeHome, stepShot } from './fixture.mjs';
import { DEV_URL, apiPort } from './ports.mjs';
import { PAGES } from './surfaces.mjs';

/**
 * The 3.0.0 sidebar in the real app: frames 4.01 to 4.08 of design/b/shell-home.pen. How it can fail:
 * 1. a page of the inventory (surfaces.mjs) has no way in from the sidebar or More, so retiring the old interface lost it;
 * 2. a new page joins the inventory and nobody says how it is reached;
 * 3. an agent is not under its project, or the orchestrator and its chat Main are two rows;
 * 4. a click on an agent does not open the Workspace on it, from another page or from the Workspace itself, on an agent
 *    hidden from its board too;
 * 5. a page's icon has no name: nothing for a screen reader, or no tip on hover and on keyboard focus,
 *    or one that stays over the page after a press;
 * 6. the search misses, does not come back with Escape, or takes a "/" typed in a field;
 * 7. what is drawn but does not exist yet shows as a dead entry (NOT_YET);
 * 8. Delete deletes without asking, or Escape on the question deletes;
 * 9. a very long name, project or branch pushes a row's button, its state or a dialog's buttons out of their box, in the
 *    narrowest window (1200 wide): the words are cut, never a button;
 * 10. the page of releases, Changelog, has another name in its card or at its own address than in More.
 * Red on the build before (cea384f070): no Workspace, no agent row, Projects not in More.
 * The artefact: values.json (every page and how it opened, the rows, More) and a screenshot per step.
 * Reproduce: npx playwright test e2e/sidebar-structure.spec.ts --retries=0
 */

const SPLASH = 'div.fixed.inset-0.z-\\[200\\]';

/** More as 4.08 draws it, and Traces, which has a page. What waits for its function keeps its place here. */
const DRAWN = ['Projects', 'Inbox', 'Agents', 'Review', 'Logs', 'Vault', 'Extensions', 'Usage', 'Traces', 'Resources', 'Brain', 'Lessons', 'Changelog', 'Customize the sidebar'];
const NOT_YET = ['Inbox', 'Lessons', 'Customize the sidebar'];
/** The pages of More that are pages of their own, reached at their address; the others open as a card. */
const OWN_PAGES = ['Projects', 'Agents'];
/** The row at the foot. */
const FOOT = ['Home', 'Workspace', 'Kanban', 'Schedules', 'Settings'];

type Way = { foot: string } | { more: string } | { row: string } | { project: string };
const WAYS: Record<string, Way> = {
  '/home': { foot: 'Home' }, '/': { foot: 'Workspace' }, '/kanban': { foot: 'Kanban' }, '/crons': { foot: 'Schedules' }, '/settings': { foot: 'Settings' },
  '/chat': { row: 'Tars, all projects' }, '/chats': { row: 'Orion' }, '/project': { project: 'atlas-demo' },
  '/projects': { more: 'Projects' }, '/agents': { more: 'Agents' }, '/review': { more: 'Review' }, '/logs': { more: 'Logs' },
  '/vault': { more: 'Vault' }, '/skills': { more: 'Extensions' }, '/usage': { more: 'Usage' }, '/traces': { more: 'Traces' },
  '/resources': { more: 'Resources' }, '/memory': { more: 'Brain' }, '/whats-new': { more: 'Changelog' },
};
/** Not pages of the window: the menu bar's own popover, and the pieces' page, which no shipped app has. */
const ELSEWHERE = ['/tray-panel', '/gallery'];

const at = (page: Page) => new URL(page.url()).pathname.replace(/\/+$/, '') || '/';

test('the sidebar: every page is reached, agents and chats by project, a click on an agent, the names on hover, the search, the delete question', async () => {
  test.setTimeout(420_000);
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'dorothy-e2e-sidebar-'));
  const real = fs.realpathSync(home);
  const atlas = path.join(real, 'projects', 'atlas-demo');
  const pier = path.join(real, 'projects', 'pier-demo');
  // Names as long as a person may give them.
  const LONG = 'with a name far longer than any row of the sidebar could ever hold on one line, whatever the window';
  const quay = path.join(real, 'projects', `quay-demo-${LONG.replace(/[ ,]+/g, '-')}`);
  for (const p of [atlas, pier, quay]) fs.mkdirSync(p, { recursive: true });
  const dir = path.join(home, '.tars');
  fs.mkdirSync(dir, { recursive: true });
  const T0 = '2026-12-10T08:00:00.000Z';
  const agent = (o: Record<string, unknown>) => ({ character: 'robot', provider: 'claude', status: 'idle', skills: [], createdAt: T0, lastActivity: T0, role: 'worker', projectPath: atlas, ...o });
  fs.writeFileSync(path.join(dir, 'agents.json'), JSON.stringify([
    agent({ id: 'fe', name: 'Frontend', model: 'claude-sonnet-5' }), agent({ id: 'be', name: 'Backend', provider: 'codex', model: 'gpt-5.3' }),
    agent({ id: 'orion', name: 'Orion', role: 'orchestrator', model: 'claude-opus-5-5' }),
    agent({ id: 'vega', name: `Vega ${LONG}`, role: 'orchestrator', projectPath: quay }),
    agent({ id: 'lyra', name: `Lyra ${LONG}`, provider: 'codex', model: 'gpt-5.3', branchName: `feat/${LONG.replace(/[ ,]+/g, '-')}`, projectPath: quay }),
  ]));
  fs.writeFileSync(path.join(dir, 'projects.json'), JSON.stringify([atlas, pier, quay]));
  fs.writeFileSync(path.join(dir, 'hermes-connection.json'), JSON.stringify({ mode: 'local', localPort: 9, authMode: 'token' }));
  fs.writeFileSync(path.join(dir, 'app-settings.json'), JSON.stringify({ autoStartAgentsOnLaunch: false, ollamaBaseUrl: 'http://127.0.0.1:9' }));

  const app = await launchSandboxed(electron, home, {
    env: { NODE_ENV: 'development', DOROTHY_DEV_URL: DEV_URL, DOROTHY_API_PORT: apiPort(31720), DOROTHY_E2E: '1' },
  });
  const pageErrors: string[] = [];
  const seen: Record<string, unknown> = {};
  try {
    const page = await app.firstWindow();
    listenForErrors(page, pageErrors);
    await page.setViewportSize({ width: 1440, height: 900 });
    const go = async (route: string) => {
      await page.goto(`${DEV_URL}${route}`, { waitUntil: 'domcontentloaded' });
      await expect(page.locator(SPLASH)).toHaveCount(0, { timeout: 30_000 });
    };
    await go('/kanban');
    const sidebar = page.getByRole('complementary', { name: 'Sidebar' });
    const foot = sidebar.getByRole('navigation', { name: 'Main menu' });
    const group = (name: string) => sidebar.getByRole('region', { name, exact: true });
    const rowsOf = async (name: string) => (await group(name).locator('[data-chat-row]').allInnerTexts()).map(t => t.replace(/\s+/g, ' ').trim());
    await expect(group('atlas-demo').locator('[data-chat-row]')).toHaveCount(3, { timeout: 90_000 });

    // 3. One row for the orchestrator and its chat, then the agents in the fleet's order, whatever their state.
    seen.atlas = await rowsOf('atlas-demo');
    expect((seen.atlas as string[]).map(t => t.split(' ')[0])).toEqual(['Orion', 'Frontend', 'Backend']);
    expect((seen.atlas as string[])[1]).toContain('claude · Sonnet 5');
    await expect(group('pier-demo')).toContainText('No chats yet.');
    await stepShot(page, '01-sidebar');

    // 1, 2. Every page of the inventory, by the way this file says.
    const routes = [...new Set(PAGES.map((p: { route: string }) => p.route))].filter(route => !ELSEWHERE.includes(route)) as string[];
    expect(routes.filter(route => !WAYS[route]), 'a page of the inventory with no way in').toEqual([]);
    const opened: Record<string, string> = {};
    for (const route of routes) {
      const way = WAYS[route];
      await go(route === '/kanban' ? '/crons' : '/kanban');
      await expect(foot).toBeVisible({ timeout: 90_000 });
      if ('foot' in way) await foot.getByRole('link', { name: way.foot, exact: true }).click();
      if ('row' in way) await sidebar.getByRole('link', { name: new RegExp(`^${way.row}`) }).first().click();
      if ('project' in way) await group(way.project).getByRole('link', { name: way.project, exact: true }).click();
      if ('more' in way) {
        await foot.getByRole('button', { name: 'More', exact: true }).click();
        await page.getByRole('menu', { name: 'More' }).getByRole('menuitem', { name: way.more, exact: true }).click();
      }
      const card = 'more' in way && !OWN_PAGES.includes(way.more) ? way.more : null;
      if (card) await expect(page.getByRole('dialog', { name: card, exact: true }), route).toBeVisible({ timeout: 30_000 });
      else await expect.poll(() => at(page), { timeout: 30_000, message: route }).toBe(route);
      // Agents has no icon of its own at the foot: More's is lit there.
      if (route === '/agents') await expect(foot.getByRole('button', { name: 'More', exact: true })).toHaveAttribute('aria-current', 'true');
      opened[route] = card ? `card ${card}` : `page ${at(page)}`;
    }
    seen.opened = opened;

    // 7. What is drawn and does not exist yet is not shown.
    await go('/kanban');
    await foot.getByRole('button', { name: 'More', exact: true }).click();
    seen.more = (await page.getByRole('menu', { name: 'More' }).getByRole('menuitem').allInnerTexts()).map(t => t.trim());
    expect(seen.more).toEqual(DRAWN.filter(name => !NOT_YET.includes(name)));
    await stepShot(page, '02-more');
    await page.keyboard.press('Escape');
    expect(await foot.getByRole('link').evaluateAll(links => links.map(l => l.getAttribute('aria-label')))).toEqual(FOOT);
    await expect(foot.getByRole('link', { name: 'Kanban', exact: true })).toHaveAttribute('aria-current', 'page');

    // 10. One name for the page of releases: the card's alone in the card, the page's at its address.
    await foot.getByRole('button', { name: 'More', exact: true }).click();
    await page.getByRole('menu', { name: 'More' }).getByRole('menuitem', { name: /^(Changelog|What's New)$/ }).click();
    const releases = page.locator('[data-page-card]');
    await expect(releases.getByText('Release history and recent improvements to Tars')).toBeVisible({ timeout: 30_000 });
    seen.releasesCard = await releases.locator('h1, h2').allInnerTexts();
    expect.soft(seen.releasesCard).toEqual(['Changelog']);
    await stepShot(page, '02-changelog');
    await go('/whats-new');
    const title = page.getByRole('main').getByRole('heading', { level: 1 });
    await expect(title).toBeVisible({ timeout: 30_000 });
    seen.releasesPage = await title.innerText();
    expect.soft(seen.releasesPage).toBe('Changelog');
    await go('/kanban');

    // 5. The name of a page's icon, on hover then on keyboard focus.
    const tip = page.getByRole('tooltip');
    await foot.getByRole('link', { name: 'Schedules', exact: true }).hover();
    await expect(tip).toContainText('Schedules');
    await stepShot(page, '03-tip');
    await page.mouse.move(700, 300);
    await expect(tip).toHaveCount(0);
    await foot.getByRole('link', { name: 'Kanban', exact: true }).focus();
    await page.keyboard.press('Tab');
    await expect(tip).toContainText('Schedules');
    await page.keyboard.press('Shift+Tab');
    await foot.getByRole('link', { name: 'Schedules', exact: true }).hover();
    await expect(tip).toContainText('Schedules');
    await foot.getByRole('link', { name: 'Schedules', exact: true }).click();
    await expect.poll(() => at(page), { timeout: 30_000 }).toBe('/crons');
    await expect(tip, 'the press put the tip away').toHaveCount(0);

    // 4. An agent's row opens the Workspace on it: from another page, from the Workspace, and one hidden from its board.
    const agentRow = (name: string) => group('atlas-demo').locator('[data-chat-row]', { hasText: name }).getByRole('link');
    const focused = () => page.locator('[data-agent-panel][data-focused="true"]').getAttribute('data-agent-panel');
    await agentRow('Backend').click();
    await expect.poll(() => at(page), { timeout: 30_000 }).toBe('/');
    await expect.poll(focused, { timeout: 60_000 }).toBe('be');
    await agentRow('Frontend').click();
    await expect.poll(focused, { timeout: 30_000 }).toBe('fe');
    await page.evaluate(p => localStorage.setItem('terminals-hidden-agents', JSON.stringify({ [p]: ['be'] })), atlas);
    await go('/kanban');
    await agentRow('Backend').click();
    await expect.poll(focused, { timeout: 60_000 }).toBe('be');
    await stepShot(page, '04-workspace-on-an-agent');

    // 6. The search, from "/" outside a field.
    await go('/kanban');
    const search = sidebar.getByRole('searchbox', { name: 'Search chats' });
    await expect(group('atlas-demo').locator('[data-chat-row]')).toHaveCount(3, { timeout: 60_000 });
    await page.locator('body').click({ position: { x: 900, y: 12 } });
    await page.keyboard.press('/');
    await expect(search).toBeFocused();
    await expect(search).toHaveValue('');
    await search.fill('sonnet');
    await expect(sidebar.locator('[data-chat-row]')).toHaveCount(1);
    await page.keyboard.press('/');
    await expect(search).toHaveValue('sonnet/');
    await expect(sidebar.getByText('No chat matches.')).toBeVisible();
    await stepShot(page, '05-search');
    await page.keyboard.press('Escape');
    await expect(search).toHaveValue('');
    await expect(sidebar.locator('[data-chat-row]')).toHaveCount(5);

    // 8. Delete asks in a dialog; Escape leaves the chat.
    const orion = group('atlas-demo').locator('[data-chat-row]', { hasText: 'Orion' });
    await orion.hover();
    await orion.getByRole('button', { name: 'Actions for Orion', exact: true }).click();
    await page.getByRole('menu', { name: 'Actions for Orion' }).getByRole('menuitem', { name: 'Delete', exact: true }).click();
    const ask = page.getByRole('dialog', { name: 'Delete atlas-demo #1, Orion?' });
    await expect(ask).toBeVisible();
    await expect(ask.getByRole('button', { name: 'Cancel', exact: true })).toBeFocused();
    await stepShot(page, '06-delete-asks');
    await page.keyboard.press('Escape');
    await expect(ask).toHaveCount(0);
    await expect(orion).toHaveCount(1);
    expect(JSON.parse(fs.readFileSync(path.join(dir, 'chats.json'), 'utf8')).chats).toHaveLength(2);

    // 9. At the window's narrowest, no button and no state leaves its box, whatever the names.
    await page.setViewportSize({ width: 1200, height: 800 });
    const bar = (await sidebar.boundingBox())!;
    const inside = async (what: Locator, box: { x: number; y: number; width: number; height: number }) => {
      const out: string[] = [];
      for (const el of await what.all()) {
        const b = await el.boundingBox();
        if (b && (b.x < box.x - 1 || b.x + b.width > box.x + box.width + 1)) out.push(`${await el.getAttribute('aria-label') ?? await el.innerText()}: ${Math.round(b.x)} to ${Math.round(b.x + b.width)}`);
      }
      return out;
    };
    const vega = sidebar.locator('[data-chat-row]', { hasText: 'Vega' });
    await vega.scrollIntoViewIfNeeded();
    await vega.hover();
    seen.outOfTheSidebar = await inside(sidebar.locator('button, a, [data-chat-row] span'), bar);
    expect(seen.outOfTheSidebar).toEqual([]);
    expect(await sidebar.evaluate(el => [el, ...el.querySelectorAll('div')].filter(d => d.scrollWidth > d.clientWidth + 1).length), 'nothing scrolls sideways').toBe(0);
    await stepShot(page, '07-long-names');
    await vega.getByRole('button', { name: /^Actions for Vega/ }).click();
    await page.getByRole('menu', { name: /^Actions for Vega/ }).getByRole('menuitem', { name: 'Delete', exact: true }).click();
    const long = page.getByRole('dialog', { name: /^Delete quay-demo/ });
    const box = (await long.boundingBox())!;
    expect(box.x >= 0 && box.x + box.width <= 1200 && box.y >= 0 && box.y + box.height <= 800, `the question is in the window: ${JSON.stringify(box)}`).toBe(true);
    seen.outOfTheQuestion = await inside(long.locator('button, h1, h2, h3'), box);
    expect(seen.outOfTheQuestion).toEqual([]);
    expect(await long.evaluate(el => [el, ...el.querySelectorAll('*')].filter(d => d.scrollWidth > d.clientWidth + 1 && getComputedStyle(d).display !== 'inline').map(d => d.tagName)), 'its words stay in it').toEqual([]);
    await stepShot(page, '08-long-name-delete-asks');
    await page.keyboard.press('Escape');

    recordValues(seen);
    expect(pageErrors, 'no uncaught page error').toEqual([]);
  } finally {
    await app.close().catch(() => {});
    await removeHome(home);
  }
});

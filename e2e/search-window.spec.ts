import { test, expect, _electron as electron, type Page } from '@playwright/test';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { launchSandboxed, listenForErrors, recordValues, removeHome, stepShot } from './fixture.mjs';
import { DEV_URL, apiPort } from './ports.mjs';

/**
 * The search window in the real app, Cmd+K on macOS and Ctrl+K elsewhere (4.43 to 4.45 of design/b/shell-home.pen).
 * How it can fail:
 * 1. the keys do not open it, from a page, a text field or over a page's card, or open two; the keys again, esc, or a
 *    press outside leave it open; esc also closes the card under it; the focus does not go back where it was;
 *    a press on its icon, a heading, its count, its foot or a tab, or a page behind that takes the focus, leaves the
 *    letters, the arrows and esc to the page;
 * 2. it opens over a dialog that is being filled in;
 * 3. an agent, an orchestrator's chat, a page, a page of More or an action opens elsewhere than its own way in;
 * 4. the arrows, Enter or a click open another result than the one marked, or the marked one is out of sight;
 * 5. Files misses a file, does not name its project and its folder, or stays on "searching";
 * 6. a very long name or query widens the window past the narrowest (1200), or covers the project;
 * 7. nothing found says nothing, or New agent opens under a card.
 *    a file whose path holds a space gives the field an id no reader follows;
 * 8. (8.29 of design/b/projects.pen) Sessions misses a session older than 30 days, says another agent, count or project
 *    than its own, or opens it elsewhere than on its project's page, to be read;
 * 9. (4.75) a word said in a chat is not found under Messages, is not marked, or opens another chat; what the app cannot
 *    read reads "Nothing matches".
 * Red on the build before (feat/v3-home): the keys open nothing. The keys kept: red on f1e5b10301.
 * The artefact: values.json (what each search found, where each result went) and a screenshot per step.
 * Reproduce: npx playwright test e2e/search-window.spec.ts --retries=0
 */

const SPLASH = 'div.fixed.inset-0.z-\\[200\\]';
const LONG = 'with a name far longer than any row could ever hold on one line, whatever the window and whatever the project';
const KEYS = process.platform === 'darwin' ? 'Meta+k' : 'Control+k';
const at = (page: Page) => { const url = new URL(page.url()); return (url.pathname.replace(/\/+$/, '') || '/') + url.search; };

test('the search window: opened by its keys, it finds chats, agents, pages, actions and files, and opens each where it is', async () => {
  test.setTimeout(300_000);
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'dorothy-e2e-search-'));
  const real = fs.realpathSync(home);
  const [atlas, pier] = ['atlas-demo', 'pier-demo'].map(name => path.join(real, 'projects', name));
  fs.mkdirSync(path.join(atlas, 'src', 'inbox'), { recursive: true });
  fs.mkdirSync(pier, { recursive: true });
  fs.writeFileSync(path.join(atlas, 'src', 'inbox', 'InboxPanel.tsx'), 'export {};\n');
  fs.writeFileSync(path.join(pier, 'inbox-notes.md'), '# notes\n');
  fs.mkdirSync(path.join(pier, 'my papers'));
  fs.writeFileSync(path.join(pier, 'my papers', 'ledger 2026.md'), '# ledger\n');
  // 8. A session of October, which Claude Code keeps and no agent holds any more.
  const old = '00000000-0000-4000-8000-000000000008';
  const kept = path.join(home, '.claude', 'projects', pier.replace(/[^a-zA-Z0-9]/g, '-'));
  fs.mkdirSync(kept, { recursive: true });
  fs.writeFileSync(path.join(kept, `${old}.jsonl`), [
    { type: 'user', uuid: `${old.slice(0, -1)}1`, message: { role: 'user', content: 'Plan the harvest of the ledger.' } },
    { type: 'assistant', uuid: `${old.slice(0, -1)}2`, message: { role: 'assistant', model: 'claude-opus-5-5', content: [{ type: 'text', text: 'Three steps, the ledger first.' }] } },
  ].map((line, i) => JSON.stringify({ parentUuid: null, sessionId: old, cwd: pier, timestamp: `2026-10-02T09:0${i}:00.000Z`, ...line })).join('\n') + '\n');
  const dir = path.join(home, '.tars');
  fs.mkdirSync(dir, { recursive: true });
  const T0 = '2026-12-10T08:00:00.000Z';
  const agent = (o: Record<string, unknown>) => ({ character: 'robot', provider: 'claude', status: 'idle', skills: [], createdAt: T0, lastActivity: T0, role: 'worker', projectPath: atlas, ...o });
  fs.writeFileSync(path.join(dir, 'agents.json'), JSON.stringify([
    agent({ id: 'orion', name: 'Orion', role: 'orchestrator' }),
    agent({ id: 'fe', name: 'Frontend' }),
    agent({ id: 'long', name: `Backend ${LONG}` }),
    agent({ id: 'docs', name: 'Docs', projectPath: pier }),
  ]));
  fs.writeFileSync(path.join(dir, 'projects.json'), JSON.stringify([atlas, pier]));
  fs.writeFileSync(path.join(dir, 'hermes-connection.json'), JSON.stringify({ mode: 'local', localPort: 9, authMode: 'token' }));
  fs.writeFileSync(path.join(dir, 'app-settings.json'), JSON.stringify({ autoStartAgentsOnLaunch: false, ollamaBaseUrl: 'http://127.0.0.1:9' }));

  const app = await launchSandboxed(electron, home, {
    env: { NODE_ENV: 'development', DOROTHY_DEV_URL: DEV_URL, DOROTHY_API_PORT: apiPort(31736), DOROTHY_E2E: '1' },
  });
  const pageErrors: string[] = [];
  const seen: Record<string, unknown> = {};
  try {
    const page = await app.firstWindow();
    listenForErrors(page, pageErrors);
    await page.setViewportSize({ width: 1200, height: 800 });
    await page.goto(`${DEV_URL}/kanban`, { waitUntil: 'domcontentloaded' });
    await expect(page.locator(SPLASH)).toHaveCount(0, { timeout: 30_000 });
    const sidebar = page.getByRole('complementary', { name: 'Sidebar' });
    await expect(sidebar.getByRole('region', { name: 'atlas-demo', exact: true }).locator('[data-chat-row]')).toHaveCount(3, { timeout: 90_000 });

    const search = page.getByRole('dialog', { name: 'Search', exact: true });
    const field = search.getByRole('combobox');
    const options = search.getByRole('option');
    const marked = search.locator('[role="option"][aria-selected="true"]');
    const words = async () => (await options.allInnerTexts()).map(t => t.replace(/\s+/g, ' ').trim());
    const open = async () => { await page.keyboard.press(KEYS); await expect(search).toBeVisible(); await expect(field).toBeFocused(); };

    // 1. From a text field, and back to it.
    const box = sidebar.getByRole('searchbox', { name: 'Search chats' });
    await box.focus();
    await open();
    await expect(search.getByRole('group', { name: 'Pages' })).toContainText('Home');
    await expect(search.getByRole('group', { name: 'Actions' })).toContainText('New chat');
    seen.empty = await words();
    await stepShot(page, '01-nothing-typed');
    await page.keyboard.press('Escape');
    await expect(search).toHaveCount(0);
    await expect(box).toBeFocused();
    await open();
    await page.keyboard.press(KEYS);
    await expect(search, 'the keys again close it').toHaveCount(0);
    await open();
    await page.mouse.click(30, 700);
    await expect(search, 'a press outside closes it').toHaveCount(0);

    // 3, 4. An agent by its name, a chat, a page, one of More, each opened by Enter.
    const enter = async (typed: string, name: string) => {
      await open();
      await field.fill(typed);
      await expect(marked).toContainText(name);
      await page.keyboard.press('Enter');
      await expect(search).toHaveCount(0);
    };
    await enter('frontend', 'Frontend');
    await expect.poll(() => at(page), { timeout: 30_000 }).toBe('/?agent=fe');
    await enter('orion', 'Orion');
    await expect.poll(() => at(page), { timeout: 30_000 }).toMatch(/^\/chats\?chat=/);
    await enter('schedules', 'Schedules');
    await expect.poll(() => at(page), { timeout: 30_000 }).toBe('/crons');
    await enter('resources', 'Resources');
    const card = page.getByRole('dialog', { name: 'Resources', exact: true });
    await expect(card).toBeVisible({ timeout: 30_000 });

    // 1. Over that card: esc closes the search alone, and another card takes its place.
    await open();
    await page.keyboard.press('Escape');
    await expect(search).toHaveCount(0);
    await expect(card).toBeVisible();

    // 1. Pressed anywhere in it, it keeps the keys: the letters go in the field, and esc closes the search alone.
    const foot = async () => { const b = (await search.boundingBox())!; return page.mouse.click(b.x + b.width / 2, b.y + b.height - 20); };
    const presses: Array<[string, () => Promise<unknown>]> = [
      ['its icon', () => search.locator('svg').first().click()],
      ['a heading', () => search.getByText('Pages', { exact: true }).last().click()],
      ['its foot', foot],
      ['a tab', () => search.getByRole('radio', { name: 'Pages' }).click()],
      ['the page behind, that takes the focus', () => card.evaluate(el => (el as HTMLElement).focus())],
    ];
    const kept: Record<string, { typed: string; search: number; card: number }> = {};
    for (const [where, press] of presses) {
      await open();
      await press();
      await page.keyboard.type('kan');
      const typed = await field.inputValue();
      await page.keyboard.press('Escape');
      await page.waitForTimeout(300);
      kept[where] = { typed, search: await search.count(), card: await card.count() };
      expect.soft(kept[where], where).toEqual({ typed: 'kan', search: 0, card: 1 });
      // Left open, or the card closed under it: put back, so that each press is judged on its own.
      if (await search.count()) await page.keyboard.press(KEYS);
      await expect(search).toHaveCount(0);
      if (!(await card.count())) await enter('resources', 'Resources');
      await expect(card).toBeVisible();
    }
    seen.kept = kept;
    // The same from a tab reached by the keyboard.
    await open();
    await page.keyboard.press('Tab');
    await page.keyboard.press('Tab');
    await page.keyboard.press('Escape');
    await expect(search).toHaveCount(0);
    await expect(card).toBeVisible();
    await enter('usage', 'Usage');
    await expect(page.getByRole('dialog', { name: 'Usage', exact: true })).toBeVisible({ timeout: 30_000 });
    await expect(card).toHaveCount(0);

    // 7, 2. New agent opens over the page, the card gone; the keys leave that dialog alone.
    await enter('new agent', 'New agent');
    await expect(page.getByRole('dialog', { name: 'Usage', exact: true })).toHaveCount(0);
    const making = page.getByRole('dialog');
    await expect(making).toHaveCount(1, { timeout: 30_000 });
    await stepShot(page, '02-new-agent');
    await page.keyboard.press(KEYS);
    await page.waitForTimeout(500);
    await expect(search).toHaveCount(0);
    await page.keyboard.press('Escape');
    await expect(making).toHaveCount(0);

    // 4. The arrows go round and keep the marked one in sight; a click opens the one under it.
    await open();
    await field.fill('demo');
    const found = await options.count();
    expect(found).toBeGreaterThan(3);
    seen.demo = await words();
    await page.keyboard.press('ArrowUp');
    await expect(options.last()).toHaveAttribute('aria-selected', 'true');
    await expect(options.last()).toBeInViewport();
    await page.keyboard.press('ArrowDown');
    await expect(options.first()).toHaveAttribute('aria-selected', 'true');

    // 6. The long name is cut, its project is not, and the window stays inside 1200.
    await field.fill('backend');
    const row = options.filter({ hasText: 'Backend' });
    await expect(row).toContainText('atlas-demo · claude');
    const [outer, inner] = [(await search.boundingBox())!, (await row.locator('span').last().boundingBox())!];
    expect(inner.x + inner.width).toBeLessThanOrEqual(outer.x + outer.width);
    expect(outer.x + outer.width).toBeLessThanOrEqual(1200);
    await stepShot(page, '03-long-name');
    await field.fill(LONG.repeat(3));
    await expect(search).toContainText('Nothing matches');
    await expect(search.getByRole('status')).toHaveText('0 results');
    expect((await search.boundingBox())!.width).toBeLessThanOrEqual(720);
    await stepShot(page, '04-nothing');

    // 5. The files of both projects.
    await field.fill('inbox');
    await search.getByRole('radio', { name: 'Files' }).click();
    await expect(options).toHaveCount(2, { timeout: 30_000 });
    seen.files = await words();
    expect((seen.files as string[]).sort()).toEqual(['InboxPanel.tsx atlas-demo · src/inbox', 'inbox-notes.md pier-demo']);
    await expect(search.getByRole('status')).toHaveText('2 results');
    await stepShot(page, '05-files');
    await field.fill('ledger');
    await expect(options).toHaveCount(1, { timeout: 30_000 });
    const pointed = await field.getAttribute('aria-activedescendant');
    expect(pointed).toBe(await options.first().getAttribute('id'));
    expect(pointed).not.toMatch(/\s/);
    await search.getByRole('radio', { name: 'Chats' }).click();
    await field.fill('docs');
    await options.filter({ hasText: 'Docs' }).click();
    await expect.poll(() => at(page), { timeout: 30_000 }).toBe('/?agent=docs');

    // 8. An old session, by a word of its title, in its project, opened to be read.
    await open();
    await search.getByRole('radio', { name: 'Sessions' }).click();
    await field.fill('harvest');
    await expect(options).toHaveCount(1, { timeout: 30_000 });
    await expect(search.getByRole('group', { name: 'pier-demo' })).toBeVisible();
    await expect(search.getByRole('status')).toHaveText('1 session');
    seen.sessions = await words();
    expect(seen.sessions).toEqual([expect.stringMatching(/^Plan the harvest of the ledger\.? claude · 2 messages · 2 Oct( 2026)?$/)]);
    await stepShot(page, '06-sessions');
    await page.keyboard.press('Enter');
    await expect(search).toHaveCount(0);
    await expect.poll(() => new URL(page.url()).searchParams.get('path'), { timeout: 30_000 }).toBe(pier);
    await expect(page.locator('[data-session]')).toContainText('Three steps, the ledger first.', { timeout: 30_000 });

    // 9. The app's own answer to each question, as the main process gives it: a message found, then an index it cannot read.
    const answers = (answer: unknown) => app.evaluate(({ ipcMain }, given) => {
      ipcMain.removeHandler('search:messages');
      ipcMain.handle('search:messages', () => given);
    }, answer);
    const main = await page.evaluate(async () => (await window.electronAPI!.chat.list()).chats[0].id);
    await answers({ available: true, filling: false, hits: [{ chatId: main, chatTitle: 'Main', itemId: 'i1', at: '2026-10-02T09:00:00.000Z', speaker: 'Orion', excerpt: 'Backend sends Retry-After on every refusal.', marks: [{ start: 14, end: 25 }] }] });
    await open();
    await search.getByRole('radio', { name: 'Messages' }).click();
    await field.fill('retry-after');
    await expect(options).toHaveCount(1, { timeout: 30_000 });
    await expect(options.first().locator('mark')).toHaveText('Retry-After');
    await expect(options.first()).toContainText('atlas-demo');
    await expect(options.first()).toContainText('Orion');
    await expect(search.getByRole('status')).toHaveText('1 message in 1 chat');
    seen.messages = await words();
    await stepShot(page, '07-messages');
    await page.keyboard.press('Enter');
    await expect.poll(() => at(page), { timeout: 30_000 }).toBe(`/chats?chat=${encodeURIComponent(main)}`);
    await answers({ available: false, filling: false, hits: [] });
    await open();
    await search.getByRole('radio', { name: 'Messages' }).click();
    await field.fill('retry');
    await expect(search).toContainText('Not read: the messages.', { timeout: 30_000 });
    await expect(search).not.toContainText('Nothing matches');
    await page.keyboard.press('Escape');

    seen.errors = pageErrors;
    expect(pageErrors).toEqual([]);
  } finally {
    recordValues(seen);
    await app.close().catch(() => undefined);
    await removeHome(home);
  }
});

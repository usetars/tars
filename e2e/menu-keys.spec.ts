import { test, expect, _electron as electron, type Locator } from '@playwright/test';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { LATEST_RELEASE, WHATS_NEW_STORAGE_KEY } from '@/data/changelog';
import { launchSandboxed, listenForErrors, markWhatsNewSeen, recordValues, removeHome, splashGone, stepShot } from './fixture.mjs';
import { DEV_URL, apiPort } from './ports.mjs';

/**
 * The sidebar's menus answer their keys, in the real app (3.0.0, L5; row 22 of design/b/components.pen). How it can fail:
 * 1. a key drawn beside a row does nothing: R renames, S opens the snooze, Backspace asks before it deletes;
 * 2. the letter that opened the rename is typed in its field;
 * 3. the start of a word goes nowhere: "u" to Usage in More, "m" to Make it the inbox;
 * 4. opened with the mouse, a menu does not hear its keys;
 * 5. a letter typed with a modifier is taken for a row's key;
 * 6. Delete is not last, or not in the error colour;
 * 7. a press outside does not close it;
 * 8. an uncaught error in the page;
 * 9. Snooze's choices take the menu's place instead of opening beside it, cover its words, or leave the window at its
 *    right edge (4.04 of design/b/shell-home.pen);
 * 10. the right arrow does not open them from the keyboard, or the left one does not come back to Snooze;
 * 11. going to another row leaves them open;
 * 12. a press on a choice is taken for a press outside: the menu closes and nothing is snoozed.
 * Arrows, Home, End, Tab and Escape are hand-made-menus-keyboard.spec.ts's.
 * Red on the build before (153ff41b9e): 1, 3 and 4; 9 to 11 on the build before the choices opened beside.
 * The artefact: values.json and a screenshot of each menu.
 * Reproduce: npx playwright test e2e/menu-keys.spec.ts --retries=0
 */

const at = '2026-12-18T10:00:00.000Z';

test('a menu of the sidebar answers the keys it shows, and the start of a word', async () => {
  test.setTimeout(180_000);
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'dorothy-e2e-menu-letters-'));
  const project = path.join(fs.realpathSync(home), 'projects', 'menus-demo');
  const dir = path.join(home, '.tars');
  for (const d of [project, dir]) fs.mkdirSync(d, { recursive: true });
  const write = (file: string, value: unknown) => fs.writeFileSync(path.join(dir, file), JSON.stringify(value));
  write('agents.json', [{
    id: 'lead', name: 'Lead', character: 'robot', provider: 'claude', status: 'idle', role: 'orchestrator', projectPath: project, skills: [], createdAt: at, lastActivity: at,
  }]);
  write('projects.json', [project]);
  write('app-settings.json', { autoStartAgentsOnLaunch: false, ollamaBaseUrl: 'http://127.0.0.1:9' });
  // Chat 02 is the project's inbox: the only chat of a project always is, and one that is has no "Make it the inbox".
  const chat = (number: number, inbox: boolean) => ({
    id: `chat-0${number}`, projectPath: project, number, title: `Chat 0${number}`, titleSource: 'user', runnerId: null, sessionIds: [], pinned: false,
    snoozedUntil: null, settledAt: null, inbox, createdAt: at, updatedAt: at, lastActivityAt: at,
  });
  write('chats.json', { version: 1, numbers: { [project]: 2 }, chats: [chat(1, false), chat(2, true)] });
  const seen: Record<string, unknown> = {};
  const errors: string[] = [];
  const app = await launchSandboxed(electron, home, {
    env: { NODE_ENV: 'development', DOROTHY_DEV_URL: DEV_URL, DOROTHY_API_PORT: apiPort(31718), DOROTHY_E2E: '1' },
  });
  try {
    const page = await app.firstWindow();
    listenForErrors(page, errors);
    await page.setViewportSize({ width: 1200, height: 800 });
    await markWhatsNewSeen(page, WHATS_NEW_STORAGE_KEY, String(LATEST_RELEASE.id));
    await page.goto(`${DEV_URL}/chats`, { waitUntil: 'domcontentloaded' });
    await splashGone(page);
    const sidebar = page.getByRole('complementary', { name: 'Sidebar' });
    const dots = sidebar.getByRole('button', { name: 'Actions for Chat 01', exact: true });
    await expect(dots).toBeAttached({ timeout: 60_000 });
    const actions = page.getByRole('menu', { name: 'Actions for Chat 01', exact: true });
    const openByKey = async (trigger: Locator, menu: Locator) => { await trigger.focus(); await page.keyboard.press('Enter'); await expect(menu).toBeVisible(); };
    const focusedRow = () => page.evaluate(() => (document.activeElement?.getAttribute('role') ?? '').startsWith('menuitem') ? (document.activeElement as HTMLElement).innerText.trim() : null);
    const keep = (more: Record<string, unknown>) => { Object.assign(seen, more); recordValues(seen); };

    // 6, and 5: Control and R leaves the menu as it is.
    await openByKey(dots, actions);
    const rows = await actions.getByRole('menuitem').evaluateAll(els => els.map(el => ({ text: (el as HTMLElement).innerText.replace(/\s+/g, ' ').trim(), ink: getComputedStyle(el).color })));
    const error = await page.evaluate(() => { const el = document.createElement('span'); el.className = 'text-danger'; document.body.append(el); const c = getComputedStyle(el).color; el.remove(); return c; });
    await stepShot(page, 'chat-actions');
    await page.keyboard.press('Control+r');
    keep({ rows, error, openAfterControlR: await actions.count() });
    // 3.
    await page.keyboard.press('m');
    keep({ m: await focusedRow() });
    await page.waitForTimeout(700);
    // 1 and 2.
    await page.keyboard.press('r');
    const field = sidebar.getByRole('textbox', { name: 'Title of Chat 01', exact: true });
    keep({ renames: await field.waitFor({ timeout: 3_000 }).then(() => field.inputValue(), () => null) });
    await page.keyboard.press('Escape');

    await openByKey(dots, actions);
    await page.keyboard.press('s');
    const snooze = page.getByRole('menu', { name: 'Snooze until', exact: true });
    keep({ snoozes: await snooze.waitFor({ timeout: 3_000 }).then(() => focusedRow().then(row => row?.split('\n')[0]), () => null) });
    // 9 and 10.
    const snoozeRow = actions.getByRole('menuitem', { name: 'Snooze', exact: true });
    const boxes = async () => {
      const [menu, choices, word] = await Promise.all([actions.boundingBox(), snooze.boundingBox(), snoozeRow.locator('span').first().boundingBox()]);
      return menu && choices && word && {
        beside: choices.x > word.x + 60 && choices.x + choices.width > menu.x + menu.width,
        inTheWindow: choices.x >= 0 && choices.x + choices.width <= 1200 && choices.y >= 0 && choices.y + choices.height <= 800,
      };
    };
    keep({ choices: await boxes(), time: /^For an hour\s+\d{1,2}:\d{2}$/.test(await snooze.getByRole('menuitem').first().innerText().catch(() => '')) });
    await stepShot(page, 'snooze');
    await page.keyboard.press('ArrowLeft');
    await page.waitForTimeout(200);
    keep({ left: { choices: await snooze.count(), row: (await focusedRow())?.split('\n')[0] } });
    await page.keyboard.press('ArrowRight');
    keep({ right: await snooze.waitFor({ timeout: 3_000 }).then(() => focusedRow().then(row => row?.split('\n')[0]), () => null) });
    // 11.
    await page.keyboard.press('Escape');
    await snoozeRow.click();
    await expect.soft(snooze).toBeVisible();
    await actions.getByRole('menuitem', { name: 'Rename', exact: true }).hover();
    await page.waitForTimeout(600);
    keep({ elsewhere: { choices: await snooze.count(), actions: await actions.count() } });
    // 12.
    await snoozeRow.click();
    await snooze.getByRole('menuitem', { name: 'For an hour', exact: true }).click();
    const snoozedUntil = () => JSON.parse(fs.readFileSync(path.join(dir, 'chats.json'), 'utf8')).chats[0].snoozedUntil as string | null;
    keep({ pressed: await expect.poll(snoozedUntil, { timeout: 5_000 }).not.toBeNull().then(() => true, () => false), menusLeft: await actions.count() + await snooze.count() });
    const folded = sidebar.getByRole('button', { name: /^Snoozed/ });
    if (await folded.getAttribute('aria-expanded') !== 'true') await folded.click();

    // 4: opened with the mouse.
    await dots.click({ force: true });
    await expect(actions).toBeVisible();
    await page.keyboard.press('Backspace');
    const ask = page.getByRole('dialog', { name: /^Delete menus-demo #1, Chat 01\?$/ });
    keep({ asksFirst: await ask.waitFor({ timeout: 3_000 }).then(() => true, () => false), chatsLeft: JSON.parse(fs.readFileSync(path.join(dir, 'chats.json'), 'utf8')).chats.length });
    if (await ask.count()) await ask.getByRole('button', { name: 'Cancel', exact: true }).click();

    const more = page.getByRole('menu', { name: 'More', exact: true });
    await openByKey(sidebar.getByRole('button', { name: 'More', exact: true }), more);
    await page.keyboard.press('u');
    keep({ u: await focusedRow() });
    await stepShot(page, 'more');
    // 7.
    await page.mouse.click(900, 60);
    keep({ openAfterPressOutside: await more.count() });

    expect.soft(rows.at(-1)).toEqual({ text: 'Delete ⌫', ink: error });
    expect.soft(rows.filter(r => r.ink === error)).toHaveLength(1);
    expect(seen).toMatchObject({
      openAfterControlR: 1, m: 'Make it the inbox', renames: 'Chat 01', snoozes: 'For an hour',
      choices: { beside: true, inTheWindow: true }, time: true, left: { choices: 0, row: 'Snooze' }, right: 'For an hour',
      elsewhere: { choices: 0, actions: 1 }, pressed: true, menusLeft: 0, asksFirst: true, chatsLeft: 2, u: 'Usage', openAfterPressOutside: 0,
    });
    // 8.
    expect(errors).toEqual([]);
  } finally {
    Object.assign(seen, { errors });
    recordValues(seen);
    await app.close().catch(() => {});
    await removeHome(home);
  }
});

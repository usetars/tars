import { test, expect, _electron as electron, type Locator, type Page } from '@playwright/test';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { launchSandboxed, listenForErrors, recordValues, removeHome, stepShot } from './fixture.mjs';
import { DEV_URL, apiPort } from './ports.mjs';

/**
 * A greyed control says why, in the real app and in both themes (3.0.0, L2; row 21 of design/b/components.pen), on the
 * sidebar's New chat, greyed while no project has an orchestrator, and on the gallery's Start. How it can fail:
 * 1. hovered, its reason never comes, comes at once, or stays once the pointer left;
 * 2. Tab skips the control, or reaches it and says nothing;
 * 3. Enter or a click on it acts;
 * 4. the reason is off the window, over the control, or not on the raised surface in the strong line;
 * 5. the browser's own bubble comes too (a title on the control);
 * 6. an uncaught error in the page.
 * Red on the build before (632418aa9): 1 and 2, New chat being disabled natively.
 * The artefact: values.json (each reason read, its place, its colours) and a screenshot per theme and state.
 * Reproduce: npx playwright test e2e/disabled-reason.spec.ts --retries=0
 */

const SPLASH = 'div.fixed.inset-0.z-\\[200\\]';
const NO_CHAT = 'A chat is with the orchestrator of a project, and no project has one yet.';
const THEMES = {
  dark: { fill: 'rgb(31, 30, 28)' },
  light: { fill: 'rgb(234, 230, 222)' },
} as const;

/** Presses Tab until the control has the focus: how many presses, or null when a whole round never reached it. */
const tabTo = async (page: Page, control: Locator) => {
  for (let i = 1; i <= 120; i++) {
    await page.keyboard.press('Tab');
    if (await control.evaluate(el => el === document.activeElement)) return i;
  }
  return null;
};

const readTip = async (page: Page, control: Locator) => {
  const tip = page.getByRole('tooltip');
  await expect(tip).toHaveCount(1, { timeout: 5_000 });
  await page.waitForTimeout(250);
  const [box, at] = [await tip.boundingBox(), await control.boundingBox()];
  const size = page.viewportSize()!;
  return {
    text: (await tip.innerText()).trim(),
    fill: await tip.evaluate(el => getComputedStyle(el).backgroundColor),
    opacity: await tip.evaluate(el => getComputedStyle(el).opacity),
    inside: !!box && box.x >= 0 && box.y >= 0 && box.x + box.width <= size.width && box.y + box.height <= size.height,
    clear: !!box && !!at && (box.y + box.height <= at.y || box.y >= at.y + at.height),
  };
};

test('a greyed control shows its reason on hover and on Tab, in both themes', async () => {
  test.setTimeout(240_000);
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'dorothy-e2e-reason-'));
  const dir = path.join(home, '.tars');
  fs.mkdirSync(dir, { recursive: true });
  const project = path.join(home, 'projects', 'demo');
  fs.mkdirSync(project, { recursive: true });
  fs.writeFileSync(path.join(dir, 'projects.json'), JSON.stringify([project]));
  fs.writeFileSync(path.join(dir, 'agents.json'), JSON.stringify([{
    id: 'writer', name: 'Docs Writer', character: 'robot', provider: 'claude', status: 'idle', role: 'worker', projectPath: project, skills: [],
    createdAt: '2026-12-22T08:00:00.000Z', lastActivity: '2026-12-22T08:00:00.000Z',
  }]));
  fs.writeFileSync(path.join(dir, 'app-settings.json'), JSON.stringify({ autoStartAgentsOnLaunch: false, ollamaBaseUrl: 'http://127.0.0.1:9' }));
  const seen: Record<string, unknown> = {};
  const errors: string[] = [];
  const app = await launchSandboxed(electron, home, {
    env: { NODE_ENV: 'development', DOROTHY_DEV_URL: DEV_URL, DOROTHY_API_PORT: apiPort(31709), DOROTHY_E2E: '1' },
  });
  try {
    const page = await app.firstWindow();
    listenForErrors(page, errors);
    await page.setViewportSize({ width: 1440, height: 900 });
    for (const [theme, want] of Object.entries(THEMES)) {
      await page.goto(`${DEV_URL}/settings`, { waitUntil: 'domcontentloaded' });
      await expect(page.locator(SPLASH)).toHaveCount(0, { timeout: 90_000 });
      await page.getByRole('radiogroup', { name: 'Window colors' }).getByRole('radio', { name: theme, exact: false }).click({ timeout: 60_000 });
      await expect.poll(() => page.evaluate(() => document.documentElement.classList.contains('dark'))).toBe(theme === 'dark');
      await page.goto(`${DEV_URL}/gallery`, { waitUntil: 'domcontentloaded' });
      await expect(page.locator(SPLASH)).toHaveCount(0, { timeout: 90_000 });

      const controls: Array<[string, Locator, string]> = [
        ['new-chat', page.getByRole('button', { name: 'New chat', exact: true }), NO_CHAT],
        ['start', page.locator('[data-gallery-row="1"] [data-gallery-state="disabled"] button'), 'Add a project first.'],
      ];
      for (const [name, control, why] of controls) {
        await expect(control).toBeVisible({ timeout: 60_000 });
        await expect(control).toBeDisabled();
        const url = page.url();
        // 1.
        await page.mouse.move(2, 2);
        await control.hover({ force: true });
        const early = await page.getByRole('tooltip').count();
        const hovered = await readTip(page, control);
        await stepShot(page, `${theme}-${name}-hover`);
        await page.mouse.move(2, 2);
        await expect(page.getByRole('tooltip')).toHaveCount(0);
        // 2.
        await page.evaluate(() => (document.activeElement as HTMLElement | null)?.blur());
        const tabs = await tabTo(page, control);
        const focused = tabs === null ? null : await readTip(page, control);
        await stepShot(page, `${theme}-${name}-tab`);
        // 3.
        await page.keyboard.press('Enter');
        await control.click({ force: true });
        await page.waitForTimeout(300);
        const after = page.url();
        const title = await control.getAttribute('title');
        seen[`${theme} ${name}`] = { early, hovered, tabs, focused, moved: after !== url, title };
        recordValues(seen);
        const good = { text: why, fill: want.fill, opacity: '1', inside: true, clear: true };
        expect.soft(early, `${name} waits before it says why, ${theme}`).toBe(0);
        expect.soft(hovered, `${name} hovered, ${theme}`).toEqual(good);
        expect.soft(tabs, `Tab reaches ${name}, ${theme}`).not.toBeNull();
        expect.soft(focused, `${name} focused, ${theme}`).toEqual(good);
        expect.soft(after, `a press on ${name} does nothing, ${theme}`).toBe(url);
        expect.soft(title, `${name} has no bubble of the browser's, ${theme}`).toBeNull();
        await page.keyboard.press('Escape');
        await page.evaluate(() => (document.activeElement as HTMLElement | null)?.blur());
      }
    }
    // 6.
    expect(errors).toEqual([]);
  } finally {
    Object.assign(seen, { errors });
    recordValues(seen);
    await app.close().catch(() => {});
    await removeHome(home);
  }
});

import { test, expect, _electron as electron } from '@playwright/test';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { launchSandboxed, listenForErrors, recordValues, removeHome, stepShot } from './fixture.mjs';
import { DEV_URL, apiPort } from './ports.mjs';

/**
 * A button at work keeps its place, in the real app (3.0.0, L4; the loading cells of rows 1 and 2 of
 * design/b/components.pen), on Settings' "Find installed apps", whose answer the test holds back. How it can fail:
 * 1. its width or its place changes with the word;
 * 2. it loses the keyboard focus, or is greyed;
 * 3. it does not say it works: no aria-busy, or still named "Find installed apps";
 * 4. a second press, by the mouse or by Enter, asks again;
 * 5. once the answer is in, it does not come back as it was;
 * 6. an uncaught error in the page.
 * Red on the build before (e4bafa2dc4): 1, 2 and 3.
 * The artefact: values.json (the button at rest, at work and after) and a screenshot of each.
 * Reproduce: npx playwright test e2e/button-busy.spec.ts --retries=0
 */

const SPLASH = 'div.fixed.inset-0.z-\\[200\\]';
type Held = typeof globalThis & { asked: number; answer: (() => void) | null };

test('a button at work keeps its width, its focus and its place, and is pressed once', async () => {
  test.setTimeout(180_000);
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'dorothy-e2e-busy-'));
  const dir = path.join(home, '.tars');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'app-settings.json'), JSON.stringify({ autoStartAgentsOnLaunch: false, ollamaBaseUrl: 'http://127.0.0.1:9' }));
  const seen: Record<string, unknown> = {};
  const errors: string[] = [];
  const app = await launchSandboxed(electron, home, {
    env: { NODE_ENV: 'development', DOROTHY_DEV_URL: DEV_URL, DOROTHY_API_PORT: apiPort(31716), DOROTHY_E2E: '1' },
  });
  try {
    const page = await app.firstWindow();
    listenForErrors(page, errors);
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.goto(`${DEV_URL}/settings?section=ai-providers`, { waitUntil: 'domcontentloaded' });
    await expect(page.locator(SPLASH)).toHaveCount(0, { timeout: 90_000 });
    const rest = page.getByRole('button', { name: 'Find installed apps', exact: true });
    await expect(rest).toBeEnabled({ timeout: 60_000 });
    // The element itself, whatever it is called later.
    const button = await rest.elementHandle();
    const read = () => button!.evaluate((el: HTMLElement | SVGElement) => {
      const box = el.getBoundingClientRect();
      return {
        x: box.x, width: box.width, height: box.height, text: (el as HTMLElement).innerText.trim(), busy: el.getAttribute('aria-busy'),
        focused: el === document.activeElement, opacity: getComputedStyle(el).opacity,
      };
    });
    await app.evaluate(({ ipcMain }) => {
      const held = globalThis as Held;
      held.asked = 0;
      ipcMain.removeHandler('cliPaths:detect');
      ipcMain.handle('cliPaths:detect', () => new Promise(resolve => { held.asked += 1; held.answer = () => resolve({ additionalPaths: [] }); }));
    });
    const asked = () => app.evaluate(() => (globalThis as Held).asked);

    await button!.focus();
    // The card is still coming in: its place is read once it stays where it is.
    let last = Number.NaN;
    await expect.poll(async () => { const { x } = await read(); const still = x === last; last = x; return still; }, { intervals: [250] }).toBe(true);
    const before = await read();
    await stepShot(page, 'rest');
    await page.keyboard.press('Enter');
    await expect.poll(asked).toBe(1);
    const named = await page.getByRole('button', { name: 'Looking', exact: true }).count();
    const during = await read();
    await stepShot(page, 'working');
    await page.keyboard.press('Enter');
    await button!.click({ force: true });
    await page.waitForTimeout(300);
    const presses = await asked();
    await app.evaluate(() => (globalThis as Held).answer?.());
    await expect(rest).toBeEnabled();
    const after = await read();
    await stepShot(page, 'after');
    Object.assign(seen, { before, during, named, presses, after });
    recordValues(seen);

    // 1.
    expect.soft({ x: during.x, width: during.width, height: during.height }).toEqual({ x: before.x, width: before.width, height: before.height });
    // 2.
    expect.soft({ focused: during.focused, opacity: during.opacity }).toEqual({ focused: true, opacity: '1' });
    // 3.
    expect.soft({ text: during.text, busy: during.busy, named }).toEqual({ text: 'Looking', busy: 'true', named: 1 });
    // 4.
    expect.soft(presses).toBe(1);
    // 5.
    expect.soft(after).toEqual({ ...before, focused: true });
    // 6.
    expect(errors).toEqual([]);
  } finally {
    Object.assign(seen, { errors });
    recordValues(seen);
    await app.close().catch(() => {});
    await removeHome(home);
  }
});

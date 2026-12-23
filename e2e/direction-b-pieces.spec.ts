import { test, expect, _electron as electron, type Page } from '@playwright/test';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { launchSandboxed, listenForErrors, recordValues, removeHome, stepShot } from './fixture.mjs';
import { DEV_URL, apiPort } from './ports.mjs';

/**
 * Direction B's foundations in the real app (3.0.0): its fonts, its chosen state and its fields, as the window computes
 * them. Reference: design/b/components.pen, rows 5, 7, 8, 11 and 13. How it can fail:
 * 1. the window draws in the system's font: a face of public/fonts is missing or not served, or the variable names
 *    another family; or it asks the network for a font;
 * 2. the chosen segment (Settings, General, Window colors) or the chosen filter (the Agents page) is not the tint with
 *    its ink, in one of the two themes;
 * 3. a dropdown's line is not the field token, or is under 3:1 against what is under it, in one of the two themes;
 * 4. an uncaught error in the page;
 * 5. (L3) a dropdown is still a box, its line is not the accent at 2px while its list is open, its words move when it
 *    opens, or the current value's row is not the tint with its ink and one check.
 * Red on the build before L1 (407451a897): 2 (the raised surface) and 3 (the strong line, 1.7:1); on L1's own: 5.
 * The artefact: values.json (each colour read, the faces loaded, the font requests), a screenshot per theme and page.
 * Reproduce: npx playwright test e2e/direction-b-pieces.spec.ts --retries=0
 */

const SPLASH = 'div.fixed.inset-0.z-\\[200\\]';
const THEMES = {
  dark: { tint: 'rgb(42, 28, 15)', ink: 'rgb(255, 176, 102)', field: 'rgb(115, 111, 104)', accent: 'rgb(255, 158, 66)' },
  light: { tint: 'rgb(248, 235, 220)', ink: 'rgb(143, 76, 6)', field: 'rgb(134, 130, 122)', accent: 'rgb(199, 106, 14)' },
} as const;

/** The computed fill, ink and line of the first element a selector finds, once its transition is over. */
const drawn = async (page: Page, selector: string) => {
  const el = page.locator(selector).first();
  await expect(el).toBeVisible({ timeout: 60_000 });
  await page.mouse.move(2, 2);
  await page.waitForTimeout(400);
  return el.evaluate((node) => {
    const own = getComputedStyle(node);
    let under = node.parentElement;
    while (under && /^(transparent|rgba\(0, 0, 0, 0\))$/.test(getComputedStyle(under).backgroundColor)) under = under.parentElement;
    return { fill: own.backgroundColor, ink: own.color, line: own.borderBottomColor, box: own.borderTopWidth, width: own.borderBottomWidth, under: getComputedStyle(under ?? document.body).backgroundColor, font: own.fontFamily };
  });
};

const luminance = (rgb: string) => (rgb.match(/\d+/g) ?? []).slice(0, 3).map(Number)
  .map(v => v / 255).map(v => (v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4))
  .reduce((sum, v, i) => sum + v * [0.2126, 0.7152, 0.0722][i], 0);
const contrast = (a: string, b: string) => {
  const [hi, lo] = [luminance(a), luminance(b)].sort((x, y) => y - x);
  return Number(((hi + 0.05) / (lo + 0.05)).toFixed(2));
};

test('the fonts, the chosen state and the fields of direction B, in both themes', async () => {
  test.setTimeout(240_000);
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'dorothy-e2e-b-pieces-'));
  const dir = path.join(home, '.tars');
  fs.mkdirSync(dir, { recursive: true });
  const project = path.join(home, 'projects', 'demo');
  fs.mkdirSync(project, { recursive: true });
  fs.writeFileSync(path.join(dir, 'projects.json'), JSON.stringify([project]));
  fs.writeFileSync(path.join(dir, 'agents.json'), JSON.stringify([{
    id: 'writer', name: 'Docs Writer', character: 'robot', provider: 'claude', status: 'idle', projectPath: project, skills: [],
    createdAt: '2026-12-22T08:00:00.000Z', lastActivity: '2026-12-22T08:00:00.000Z',
  }]));
  fs.writeFileSync(path.join(dir, 'app-settings.json'), JSON.stringify({ autoStartAgentsOnLaunch: false, ollamaBaseUrl: 'http://127.0.0.1:9' }));
  const seen: Record<string, unknown> = {};
  const errors: string[] = [];
  const fontRequests: string[] = [];
  const app = await launchSandboxed(electron, home, {
    env: { NODE_ENV: 'development', DOROTHY_DEV_URL: DEV_URL, DOROTHY_API_PORT: apiPort(31707), DOROTHY_E2E: '1' },
  });
  try {
    const page = await app.firstWindow();
    listenForErrors(page, errors);
    page.on('request', (r) => { if (r.resourceType() === 'font' || /fonts\.(googleapis|gstatic)\.com/.test(r.url())) fontRequests.push(r.url()); });
    await page.setViewportSize({ width: 1440, height: 900 });
    for (const [theme, want] of Object.entries(THEMES)) {
      await page.goto(`${DEV_URL}/settings`, { waitUntil: 'domcontentloaded' });
      await expect(page.locator(SPLASH)).toHaveCount(0, { timeout: 90_000 });
      const colors = page.getByRole('radiogroup', { name: 'Window colors' });
      await colors.getByRole('radio', { name: theme, exact: false }).click({ timeout: 60_000 });
      await expect.poll(() => page.evaluate(() => document.documentElement.classList.contains('dark'))).toBe(theme === 'dark');

      // 2, 3.
      const segment = await drawn(page, '[role="radiogroup"][aria-label="Window colors"] [role="radio"][aria-checked="true"]');
      await stepShot(page, `${theme}-1-settings-general`);
      // The text size is on the Chats tab since 3.0.0.
      await page.getByTestId('settings-nav').locator('[data-settings-page="chats"]').click();
      const dropdown = await drawn(page, 'button[aria-haspopup="listbox"][aria-label="Text size in sessions"]');
      // 5.
      const trigger = page.locator('button[aria-haspopup="listbox"][aria-label="Text size in sessions"]');
      const wordAt = () => trigger.locator('span').first().evaluate(n => n.getBoundingClientRect().top);
      const before = await wordAt();
      await trigger.click();
      const row = await drawn(page, '[role="listbox"] [role="option"][aria-selected="true"]');
      const opened = await drawn(page, 'button[aria-haspopup="listbox"][aria-label="Text size in sessions"]');
      const moved = (await wordAt()) - before;
      const checks = await page.locator('[role="listbox"] [role="option"] .lucide-check').count();
      await stepShot(page, `${theme}-1b-dropdown-open`);
      await page.keyboard.press('Escape');
      await page.goto(`${DEV_URL}/agents`, { waitUntil: 'domcontentloaded' });
      await expect(page.locator(SPLASH)).toHaveCount(0, { timeout: 90_000 });
      const filter = await drawn(page, 'main button[aria-pressed="true"]');
      await stepShot(page, `${theme}-2-agents`);
      const lineContrast = contrast(dropdown.line, dropdown.under);
      seen[theme] = { segment, dropdown, opened, row, moved, checks, filter, lineContrast };
      recordValues(seen);
      expect.soft({ fill: segment.fill, ink: segment.ink }, `the chosen segment, ${theme}`).toEqual({ fill: want.tint, ink: want.ink });
      expect.soft({ fill: filter.fill, ink: filter.ink }, `the chosen filter, ${theme}`).toEqual({ fill: want.tint, ink: want.ink });
      expect.soft(dropdown.line, `a dropdown's line, ${theme}`).toBe(want.field);
      expect.soft(lineContrast, `a dropdown's line against what is under it, ${theme}`).toBeGreaterThanOrEqual(3);
      expect.soft({ box: dropdown.box, width: dropdown.width }, `a dropdown is underlined, ${theme}`).toEqual({ box: '0px', width: '1px' });
      expect.soft({ line: opened.line, width: opened.width, moved }, `a dropdown while its list is open, ${theme}`).toEqual({ line: want.accent, width: '2px', moved: 0 });
      expect.soft({ fill: row.fill, ink: row.ink, checks }, `the current value's row, ${theme}`).toEqual({ fill: want.tint, ink: want.ink, checks: 1 });
      expect.soft(segment.font, 'the interface font').toMatch(/^"?Geist"?,/);
    }

    // 1.
    const loaded = await page.evaluate(async () => {
      for (const family of ['Geist', 'Geist Mono', 'Instrument Serif']) await document.fonts.load(`16px "${family}"`);
      return [...new Set([...document.fonts].filter(f => f.status === 'loaded').map(f => f.family.replace(/["']/g, '')))].filter(f => !f.endsWith(' Fallback')).sort();
    });
    Object.assign(seen, { loaded, fontRequests, errors });
    expect.soft(loaded).toEqual(['Geist', 'Geist Mono', 'Instrument Serif']);
    expect.soft(fontRequests.filter(u => new URL(u).origin !== new URL(DEV_URL).origin || !new URL(u).pathname.startsWith('/fonts/')), 'a font asked for anywhere but in the repository').toEqual([]);
    // 4.
    expect(errors).toEqual([]);
  } finally {
    recordValues(seen);
    await app.close().catch(() => {});
    await removeHome(home);
  }
});

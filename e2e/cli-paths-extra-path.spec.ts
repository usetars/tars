import { test, expect, _electron as electron } from '@playwright/test';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { launchSandboxed, seedSandbox, recordValues, stepShot } from './fixture.mjs';
import { DEV_URL, apiPort } from './ports.mjs';

/**
 * Settings > AI providers keeps each folder of "More folders to look in" whole, through its Clear and a reload.
 *
 * The extra PATH list was one string, split and joined on `:`, which is inside every Windows drive: `C:\tools` was
 * saved as `C` and `\tools`, and read back joined with `:` again, so the field looked right after a reload while the
 * agents got two folders that do not exist. On darwin/linux the separator is `:`, as it was.
 *
 * Since the settings' series 2 (#961, frame 2.24, the Audit's B1 on it) the list is no field any more: a folder saved
 * before has a row of its own under "Previous settings", its value and a Clear that takes that folder out alone, and
 * nothing is shown when none is saved (QA's port of 18/12). What this keeps proving is the same: each folder stays
 * whole (a drive, a space, parentheses), one row each, and the list saved is what the agents get, after a Clear and a
 * reload. A Clear that took out another folder, or the whole list, or a row per piece of a split folder, turns it red.
 */

const onWindows = process.platform === 'win32';
const FOLDERS = onWindows ? ['C:\\tools', 'D:\\a b (x)'] : ['/opt/tools', '/usr/a b (x)'];

async function openProviders(page: import('@playwright/test').Page) {
  await page.goto(`${DEV_URL}/settings?section=ai-providers`, { waitUntil: 'domcontentloaded' });
  await expect(page.locator('[data-provider-page="list"]')).toBeVisible({ timeout: 30_000 });
  return page.locator('[data-previous-path^="folder-"]');
}

test('each saved extra PATH folder keeps its own row, whole, and Clear takes that one out alone', async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'dorothy-cli-paths-'));
  seedSandbox(home);
  const settingsFile = path.join(home, '.tars', 'app-settings.json');
  // Saved before series 2, when the list could still be typed.
  const seeded = JSON.parse(fs.readFileSync(settingsFile, 'utf-8'));
  fs.writeFileSync(settingsFile, JSON.stringify({ ...seeded, cliPaths: { ...(seeded.cliPaths ?? {}), additionalPaths: FOLDERS } }, null, 2));

  const app = await launchSandboxed(electron, home, {
    env: { NODE_ENV: 'development', DOROTHY_DEV_URL: DEV_URL, DOROTHY_API_PORT: apiPort(31486), DOROTHY_E2E: '1' },
  });
  try {
    const page = await app.firstWindow();
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.waitForLoadState('domcontentloaded');

    const rows = await openProviders(page);
    await expect(rows, 'one row per saved folder').toHaveCount(FOLDERS.length, { timeout: 30_000 });
    const shown = await rows.evaluateAll(els => els.map(e => (e.querySelector('span')?.textContent ?? '').trim()));
    await stepShot(page, 'previous-folders');

    await rows.first().getByRole('button', { name: 'Clear', exact: true }).click();
    await expect.poll(() => JSON.parse(fs.readFileSync(settingsFile, 'utf-8')).cliPaths?.additionalPaths, { timeout: 15_000 })
      .toEqual(FOLDERS.slice(1));
    const saved = JSON.parse(fs.readFileSync(settingsFile, 'utf-8')).cliPaths?.additionalPaths;

    await page.reload({ waitUntil: 'domcontentloaded' });
    const after = await openProviders(page);
    await expect(after).toHaveCount(1, { timeout: 30_000 });
    const reloaded = await after.evaluateAll(els => els.map(e => (e.querySelector('span')?.textContent ?? '').trim()));
    await stepShot(page, 'after-clear-reloaded');

    recordValues({ platform: process.platform, folders: FOLDERS, shown, saved, reloaded, command: 'E2E_PORT_OFFSET=20 npx playwright test e2e/cli-paths-extra-path.spec.ts' });

    expect(shown, 'each folder is shown whole').toEqual(FOLDERS);
    expect(saved, 'Clear took out that folder alone').toEqual(FOLDERS.slice(1));
    expect(reloaded).toEqual(FOLDERS.slice(1));
  } finally {
    await app.close();
    fs.rmSync(home, { recursive: true, force: true });
  }
});

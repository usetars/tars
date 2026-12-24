import { test, expect, _electron as electron, type Locator } from '@playwright/test';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { launchSandboxed, recordValues, removeHome, stepShot } from './fixture.mjs';
import { DEV_URL, apiPort } from './ports.mjs';

/**
 * An update of Tars is one line in the sidebar, in the real app: frames 4.10 to 4.14 and 4.59 of design/b/shell-home.pen.
 * What main sends is sent as main sends it. The first download is the real updater's, which refuses in a build that is
 * not packaged; the next ones are answered by a stand-in of its two calls, since no test installs a release. How it can fail:
 * 1. an update opens a window over the page, or a click on the line opens one instead of starting the download;
 * 2. a download that fails stays on "Downloading" for good (2.1.1, 2.1.2 and the build before: nothing read the refusal,
 *    which the first test here shows red on that build, through its window);
 * 3. the percentage or the bar does not follow, or the half-hourly check puts the line back to "Update to x";
 * 4. the reason is Electron's own words;
 * 5. Settings and the sidebar say two different things of one update;
 * 6. a restart that never happens stays on "Restarting" for good, or has no Retry;
 * 7. a button leaves the sidebar in the narrowest window (1200 wide): the words are cut, never a button;
 * 8. a release with no in-app download starts one instead of opening its page;
 * 9. Settings names the release's page otherwise than Changelog, or its button opens another page.
 * Red on the build before (feat/v3-sidebar): the click opens the window "Update Available".
 * The artefact: values.json (the line's words at each step, the page opened) and a screenshot per step.
 * Reproduce: npx playwright test e2e/update-line.spec.ts --retries=0
 */

const SPLASH = 'div.fixed.inset-0.z-\\[200\\]';

type Held = { resolve: (value?: unknown) => void; reject: (error: Error) => void };
type Main = typeof globalThis & { held?: Held; opened?: string[] };

/** The app on an empty fleet, its page on the Kanban, and main's word that a version is out. */
async function openTars(port: number) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'dorothy-e2e-update-'));
  const dir = path.join(home, '.tars');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'agents.json'), '[]');
  fs.writeFileSync(path.join(dir, 'hermes-connection.json'), JSON.stringify({ mode: 'local', localPort: 9, authMode: 'token' }));
  fs.writeFileSync(path.join(dir, 'app-settings.json'), JSON.stringify({ autoStartAgentsOnLaunch: false, ollamaBaseUrl: 'http://127.0.0.1:9' }));

  const app = await launchSandboxed(electron, home, {
    env: { NODE_ENV: 'development', DOROTHY_DEV_URL: DEV_URL, DOROTHY_API_PORT: apiPort(port), DOROTHY_E2E: '1' },
  });
  const page = await app.firstWindow();
  await page.setViewportSize({ width: 1200, height: 800 });
  await page.goto(`${DEV_URL}/kanban`, { waitUntil: 'domcontentloaded' });
  await expect(page.locator(SPLASH)).toHaveCount(0, { timeout: 30_000 });
  const sidebar = page.getByRole('complementary', { name: 'Sidebar' });
  await expect(sidebar.getByRole('navigation', { name: 'Main menu' })).toBeVisible({ timeout: 90_000 });
  const send = (channel: string, payload?: unknown) => app.evaluate(({ BrowserWindow }, [name, value]) => {
    for (const w of BrowserWindow.getAllWindows()) w.webContents.send(name as string, value);
  }, [channel, payload] as const);
  const offer = (version: string, more: Record<string, unknown> = {}) =>
    send('app:update-available', { currentVersion: '3.0.0', latestVersion: version, releaseNotes: 'Notes.', hasUpdate: true, ...more });
  const end = async () => { await app.close().catch(() => {}); await removeHome(home); };
  return { app, page, sidebar, send, offer, end };
}

test('a download that fails is no longer downloading, and says why', async () => {
  test.setTimeout(180_000);
  const { page, sidebar, offer, end } = await openTars(31724);
  const said: Record<string, unknown> = {};
  try {
    await offer('9.9.9');
    await sidebar.getByRole('button', { name: 'Update to 9.9.9', exact: true }).click({ timeout: 15_000 });
    // The build before opened a window here, whose button starts the download: followed too, so that this test reads the
    // download's end on that build, and not that the window is gone.
    const inWindow = page.getByRole('button', { name: 'Download Update', exact: true });
    if (await inWindow.waitFor({ timeout: 3_000 }).then(() => true, () => false)) await inWindow.click();
    await page.waitForTimeout(6_000);
    said.stillDownloading = await page.getByText(/^Downloading/).filter({ visible: true }).count();
    said.reason = await page.getByText('Please check update first').filter({ visible: true }).count();
    recordValues(said);
    await stepShot(page, 'download-failed');
    expect(said).toEqual({ stillDownloading: 0, reason: 1 });
  } finally {
    await end();
  }
});

test('an update is one line of the sidebar: it starts, stops with its reason, resumes, restarts, and says why it could not', async () => {
  test.setTimeout(240_000);
  const { app, page, sidebar, send, offer, end } = await openTars(31722);
  const pageErrors: string[] = [];
  const said: Record<string, unknown> = {};
  try {
    page.on('pageerror', e => pageErrors.push(String(e)));
    const line = sidebar.getByRole('region', { name: 'Update', exact: true });
    const settle = (how: 'resolve' | 'reject', message = '') => app.evaluate((_electron, [name, text]) => {
      const { held } = globalThis as Main;
      if (name === 'reject') held?.reject(new Error(text)); else held?.resolve();
    }, [how, message] as const);
    const buttonsInside = async (where: Locator) => {
      const box = (await where.boundingBox())!;
      const out: string[] = [];
      for (const b of await where.getByRole('button').all()) {
        const r = (await b.boundingBox())!;
        if (r.x < box.x - 1 || r.x + r.width > box.x + box.width + 1 || r.y + r.height > box.y + box.height + 1) out.push(await b.innerText());
      }
      return out;
    };
    const step = async (name: string) => {
      said[name] = (await line.innerText()).replace(/\s+/g, ' ').trim();
      expect(await buttonsInside(line), `${name}: a button out of the line`).toEqual([]);
      expect(await page.getByRole('dialog').or(page.getByText('Update Available')).count(), `${name}: no window`).toBe(0);
      await stepShot(page, name);
    };

    // 1. Offered: one line, no window.
    await expect(line).toHaveCount(0);
    await offer('9.9.9');
    await expect(line.getByRole('button', { name: 'Update to 9.9.9', exact: true })).toBeVisible({ timeout: 15_000 });
    await step('01-available');

    // 2. The real updater's refusal is read, and says so.
    await line.getByRole('button', { name: 'Update to 9.9.9', exact: true }).click();
    await expect(line).toContainText('Stopped at 0 %', { timeout: 15_000 });
    await expect(line).not.toContainText('remote method');
    await step('02-stopped-by-the-updater');

    // From here a stand-in answers the updater's calls: a download waits for this test to end it.
    await app.evaluate(({ ipcMain }) => {
      const g = globalThis as Main;
      g.opened = [];
      for (const name of ['app:downloadUpdate', 'app:quitAndInstall', 'app:openExternal']) ipcMain.removeHandler(name);
      ipcMain.handle('app:downloadUpdate', () => new Promise((resolve, reject) => { g.held = { resolve, reject }; }));
      ipcMain.handle('app:quitAndInstall', () => new Promise(() => {}));
      ipcMain.handle('app:openExternal', (_event, url: string) => { g.opened!.push(url); return { success: true }; });
    });

    // 3. The percentage and the bar follow, and the half-hourly check changes nothing.
    await line.getByRole('button', { name: 'Retry', exact: true }).click();
    await expect(line).toContainText('Downloading 9.9.9');
    await send('app:update-progress', { percent: 42.4, bytesPerSecond: 1, transferred: 42, total: 100 });
    await expect(line).toContainText('42 %');
    await expect(line.getByRole('progressbar')).toHaveAttribute('aria-valuenow', '42');
    await offer('9.9.9');
    await page.waitForTimeout(500);
    await expect(line).toContainText('Downloading 9.9.9');
    await step('03-downloading');

    // 4. The network goes.
    await settle('reject', 'net::ERR_INTERNET_DISCONNECTED');
    await expect(line).toContainText('Stopped at 42 %');
    await expect(line).toContainText('github.com did not answer');
    await step('04-stopped');

    // 5. Settings says the same, and what it starts is the same download.
    await page.goto(`${DEV_URL}/settings`, { waitUntil: 'domcontentloaded' });
    await expect(page.locator(SPLASH)).toHaveCount(0, { timeout: 30_000 });
    await offer('9.9.9');
    const row = page.getByRole('main').locator('div', { has: page.getByText(/^Tars \d/) }).last();
    // 9. Beside the update, the page of that release.
    const settings = page.getByRole('main');
    await expect(settings.getByRole('button', { name: 'Update to 9.9.9', exact: true })).toBeVisible({ timeout: 60_000 });
    await expect(settings.getByRole('button', { name: 'Changelog', exact: true })).toBeVisible();
    await expect(settings.getByText(/what.?s new/i)).toHaveCount(0);
    await stepShot(page, '05-settings-changelog');
    await settings.getByRole('button', { name: 'Changelog', exact: true }).click();
    const takeOpened = () => app.evaluate(() => { const g = globalThis as Main; return g.opened!.splice(0); });
    await expect.poll(async () => { said.releasePage = [...((said.releasePage as string[]) ?? []), ...await takeOpened()]; return said.releasePage; }).toEqual(['https://github.com/usetars/tars/releases/tag/v9.9.9']);
    await settings.getByRole('button', { name: 'Update to 9.9.9', exact: true }).click();
    await expect(line).toContainText('Downloading 9.9.9');
    await send('app:update-progress', { percent: 77, bytesPerSecond: 1, transferred: 77, total: 100 });
    await expect(line).toContainText('77 %');
    await expect(page.locator('[data-update-line="downloading"]')).toHaveText('77%');
    await settle('reject', 'net::ERR_CONNECTION_RESET');
    await expect(line).toContainText('Stopped at 77 %');
    await expect(page.locator('[data-update-line="stopped"]')).toHaveText('github.com did not answer');
    said.settings = (await row.innerText()).replace(/\s+/g, ' ').trim();
    await stepShot(page, '05-settings-says-the-same');
    await line.getByRole('button', { name: 'Retry', exact: true }).click();
    await expect(page.locator('[data-update-line="downloading"]')).toBeVisible();

    // Ready.
    await send('app:update-downloaded');
    await settle('resolve');
    await expect(line).toContainText('9.9.9 is ready');
    await expect(page.getByRole('main').getByRole('button', { name: 'Restart to update', exact: true })).toBeVisible();
    await step('06-ready');

    // 6. A restart that never comes, then one that is refused at once.
    await line.getByRole('button', { name: 'Restart', exact: true }).click();
    await expect(line).toContainText('Restarting into 9.9.9');
    await step('07-restarting');
    await expect(line).toContainText('Restart into 9.9.9 failed', { timeout: 20_000 });
    await expect(line).toContainText('Tars could not replace itself');
    await step('08-restart-failed');
    await app.evaluate(({ ipcMain }) => {
      ipcMain.removeHandler('app:quitAndInstall');
      ipcMain.handle('app:quitAndInstall', () => ({ started: false, error: 'refused' }));
    });
    await line.getByRole('button', { name: 'Retry', exact: true }).click();
    await expect(line).toContainText('Restart into 9.9.9 failed', { timeout: 5_000 });

    // 8. A release with no in-app download: its page opens, and the line stays.
    await offer('9.9.10', { downloadUrl: 'https://github.com/usetars/tars/releases/download/v9.9.10/Tars.dmg' });
    await line.getByRole('button', { name: 'Update to 9.9.10', exact: true }).click();
    await expect.poll(() => app.evaluate(() => (globalThis as Main).opened)).toEqual(['https://github.com/usetars/tars/releases/download/v9.9.10/Tars.dmg']);
    await expect(line.getByRole('button', { name: 'Update to 9.9.10', exact: true })).toBeVisible();
    said.opened = await app.evaluate(() => (globalThis as Main).opened);

    recordValues(said);
    expect(pageErrors, 'no uncaught page error').toEqual([]);
  } finally {
    await end();
  }
});

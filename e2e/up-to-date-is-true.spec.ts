import { test, expect, _electron as electron } from '@playwright/test';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { launchSandboxed, seedSandbox, markWhatsNewSeen, listenForErrors, recordValues, stepShot, removeHome, waitForIpcHandler } from './fixture.mjs';
import { openSettingsBlock } from './settings-pages.mjs';
import { splitPageErrors } from './surfaces.mjs';
import { DEV_URL, apiPort } from './ports.mjs';
import { LATEST_RELEASE, WHATS_NEW_STORAGE_KEY } from '@/data/changelog';

/**
 * Settings › General › Updates says "Up to date" only when it is. The whole chain runs in the real app: Check now, the
 * main process's own check, its fallback to GitHub, and the row. Two stand-ins, in the main process: electron-updater,
 * which refuses to look in an app that is not packaged, throws as it does on a release without its feed file; and
 * GitHub's answer, given per step.
 *
 * How it can fail:
 *  1. a newer release holds no file for the system the app runs on, and the row says "Up to date";
 *  2. GitHub does not answer, and the row stays on a dead button, or says "Up to date";
 *  3. the installed version is the latest, and the row does not say "Up to date";
 *  4. an automatic check fails later, and the row keeps the "Up to date" of the check before it;
 *  5. the download of an update fails, and the row stays on its percentage, or Retry checks instead of downloading;
 *  6. electron-updater finds an update with files for other systems only, or with none, and it is offered; on a Mac,
 *     with its .dmg and no .zip for it, the one file that installs there;
 *  7. the first automatic check fails, before Settings is opened or while its row says nothing yet, and it stays silent;
 *  8. the download fails in the panel the sidebar opens, which goes back to its offer without a word, or cannot retry.
 *
 * Reproduce: npx tsc -p electron/tsconfig.json && npx playwright test e2e/up-to-date-is-true.spec.ts
 */
const SYSTEM = process.platform === 'win32' ? 'Windows' : process.platform === 'linux' ? 'Linux' : process.arch === 'x64' ? 'Intel Mac' : 'Mac';
/** The file this system installs, as a release names it. */
const OWN = process.platform === 'win32' ? 'Tars-Setup-99.0.0.exe'
  : process.platform === 'linux' ? `Tars-99.0.0-${process.arch === 'arm64' ? 'arm64' : 'x86_64'}.AppImage`
    : `Tars-99.0.0${process.arch === 'arm64' ? '-arm64' : ''}-mac.zip`;
/** A release's files this system cannot update from: the other systems', and on a Mac its own .dmg without the .zip. */
const OTHERS = process.platform === 'darwin' ? ['Tars-Setup-99.0.0.exe', 'latest.yml', OWN.replace('-mac.zip', '.dmg')] : ['Tars-99.0.0-arm64.dmg', 'Tars-99.0.0-arm64-mac.zip', 'latest-mac.yml'];
/** The app's own copy, by its path: from Playwright's evaluate, a package's name is found nowhere. */
const UPDATER = path.resolve('node_modules', 'electron-updater');

test('the update row says "Up to date" only when it is', async () => {
  test.setTimeout(240_000);
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'dorothy-e2e-up-to-date-'));
  seedSandbox(home);
  const app = await launchSandboxed(electron, home, {
    env: { NODE_ENV: 'development', DOROTHY_DEV_URL: DEV_URL, DOROTHY_API_PORT: apiPort(31377), DOROTHY_E2E: '1' },
  });
  const errors: string[] = [];
  try {
    await waitForIpcHandler(app, 'app:checkForUpdates');
    const version = await app.evaluate(({ app: tars }, updater) => {
      const { autoUpdater } = process.mainModule!.require(updater);
      autoUpdater.checkForUpdates = async () => { throw new Error('Cannot find the feed file in the latest release artifacts'); };
      const g = globalThis as unknown as { fetch: typeof fetch; release: unknown };
      const real = g.fetch;
      g.fetch = (async (url: unknown, init?: RequestInit) => {
        if (!String(url).includes('/repos/usetars/tars/releases/')) return real(url as string, init);
        if (!g.release || !String(url).endsWith('/releases/latest')) throw new Error('offline');
        return new Response(JSON.stringify(g.release), { status: 200 });
      }) as typeof fetch;
      return tars.getVersion();
    }, UPDATER);
    const release = (tag: string) => app.evaluate((_electron, value) => {
      (globalThis as unknown as { release: unknown }).release = value;
    }, { tag_name: tag, html_url: 'https://example.com/', body: '', assets: OTHERS.map(name => ({ name, state: 'uploaded', browser_download_url: `https://example.com/${name}` })) });

    const offline = () => app.evaluate(() => { (globalThis as unknown as { release: unknown }).release = null; });

    const page = await app.firstWindow();
    listenForErrors(page, errors);
    await markWhatsNewSeen(page, WHATS_NEW_STORAGE_KEY, String(LATEST_RELEASE.id));
    await page.setViewportSize({ width: 1440, height: 900 });
    // The automatic check, as main.ts runs it: nobody clicked.
    const dist = path.resolve('electron', 'dist');
    const automatic = () => app.evaluate(async (_electron, folder) =>
      process.mainModule!.require(`${folder}/services/update-checker.js`).checkForUpdates(), dist);

    // 7. The first one fails before Settings is opened.
    expect(await automatic()).toEqual({ error: true });
    await page.goto(`${DEV_URL}/settings`, { waitUntil: 'domcontentloaded' });
    const updates = await openSettingsBlock(page, 'general', { timeout: 90_000 });
    const line = updates.locator('[data-update-line]');
    const check = updates.getByRole('button', { name: 'Check now', exact: true });

    const retry = updates.getByRole('button', { name: 'Retry', exact: true });
    await expect(line).toHaveText('the check failed', { timeout: 15_000 });
    await stepShot(page, 'failed-before-settings');

    // 7. And while the row says nothing yet: a check went through, then the page was opened again.
    await release(`v${version}`);
    await retry.click();
    await expect(line).toHaveText('Up to date', { timeout: 15_000 });
    await page.reload({ waitUntil: 'domcontentloaded' });
    await openSettingsBlock(page, 'general', { timeout: 90_000 });
    await expect(check).toBeVisible();
    await expect(line).toHaveCount(0);
    await offline();
    expect(await automatic()).toEqual({ error: true });
    await expect(line).toHaveText('the check failed', { timeout: 15_000 });

    // 2. GitHub does not answer what the person asks.
    await release(`v${version}`);
    await retry.click();
    await expect(line).toHaveText('Up to date', { timeout: 15_000 });
    await offline();
    await check.click();
    await expect(line).toHaveText('the check failed', { timeout: 15_000 });
    await stepShot(page, 'offline');

    // 1. A newer release, with the other systems' files only. Retry is a new check.
    await release('v99.0.0');
    await retry.click();
    await expect(line).toHaveText(`99.0.0 is out, with no ${SYSTEM} file`, { timeout: 15_000 });
    const box = await line.evaluate(el => ({ shown: el.clientWidth, needed: el.scrollWidth }));
    const noFile = await line.textContent();
    await stepShot(page, 'no-file');

    // 3. The installed version is the latest.
    await release(`v${version}`);
    await check.click();
    await expect(line).toHaveText('Up to date', { timeout: 15_000 });
    await stepShot(page, 'up-to-date');

    // 4. The automatic check, once GitHub no longer answers.
    await offline();
    expect(await automatic()).toEqual({ error: true });
    await expect(line).toHaveText('the check failed', { timeout: 15_000 });
    await stepShot(page, 'automatic-check-failed');

    // 6. electron-updater finds an update, and nothing in it is for this system.
    const found = (...names: string[]) => app.evaluate((_electron, { updater, files }) => {
      process.mainModule!.require(updater).autoUpdater.emit('update-available', { version: '99.0.0', files });
    }, { updater: UPDATER, files: names.map(url => ({ url })) });
    const offer = updates.getByRole('button', { name: 'Update to 99.0.0', exact: true });
    for (const names of [OTHERS, []]) {
      await release(`v${version}`);
      await updates.getByRole('button', { name: /^(Retry|Check now)$/ }).click();
      await expect(line).toHaveText('Up to date', { timeout: 15_000 });
      await found(...names);
      await expect(line).toHaveText(`99.0.0 is out, with no ${SYSTEM} file`, { timeout: 15_000 });
      await expect(offer).toHaveCount(0);
    }

    // 5. electron-updater finds an update this system can install, and its download fails, twice.
    await app.evaluate((_electron, updater) => {
      const { autoUpdater } = process.mainModule!.require(updater);
      const g = globalThis as unknown as { downloads: number };
      g.downloads = 0;
      autoUpdater.downloadUpdate = async () => { g.downloads += 1; throw new Error('net::ERR_CONNECTION_RESET'); };
    }, UPDATER);
    await found(OWN);
    const downloads = () => app.evaluate(() => (globalThis as unknown as { downloads: number }).downloads);
    await offer.click();
    await expect(line).toHaveText('the download failed', { timeout: 15_000 });
    expect(await downloads()).toBe(1);
    await stepShot(page, 'download-failed');
    await retry.click();
    await expect.poll(downloads, { timeout: 15_000 }).toBe(2);
    await expect(line).toHaveText('the download failed', { timeout: 15_000 });

    // 8. The same in the panel the sidebar opens, on a page that has not seen a download yet.
    await page.reload({ waitUntil: 'domcontentloaded' });
    await openSettingsBlock(page, 'general', { timeout: 90_000 });
    await found(OWN);
    await page.getByTitle('Update to 99.0.0', { exact: true }).click();
    const panel = page.locator('[data-update-panel]');
    await panel.getByRole('button', { name: 'Download Update', exact: true }).click();
    await expect(panel.locator('[data-update-line]')).toHaveText('the download failed', { timeout: 15_000 });
    expect(await downloads()).toBe(3);
    await stepShot(page, 'download-failed-in-the-panel');
    await panel.getByRole('button', { name: 'Retry', exact: true }).click();
    await expect.poll(downloads, { timeout: 15_000 }).toBe(4);
    await expect(panel.locator('[data-update-line]')).toHaveText('the download failed', { timeout: 15_000 });

    const { fatal } = splitPageErrors(errors);
    recordValues({ system: SYSTEM, version, noFile, box, errors });
    expect(box.needed, 'the sentence is cut').toBeLessThanOrEqual(box.shown);
    expect(fatal, 'page errors').toEqual([]);
  } finally {
    await app.close();
    await removeHome(home);
  }
});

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
 *  3. the installed version is the latest, and the row does not say "Up to date".
 *
 * Reproduce: npx tsc -p electron/tsconfig.json && npx playwright test e2e/up-to-date-is-true.spec.ts
 */
const SYSTEM = process.platform === 'win32' ? 'Windows' : process.platform === 'linux' ? 'Linux' : process.arch === 'x64' ? 'Intel Mac' : 'Mac';
/** A release's files for the systems other than this one. */
const OTHERS = process.platform === 'darwin' ? ['Tars-Setup-99.0.0.exe', 'latest.yml'] : ['Tars-99.0.0-arm64.dmg', 'Tars-99.0.0-arm64-mac.zip', 'latest-mac.yml'];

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
    const version = await app.evaluate(({ app: tars }) => {
      const { autoUpdater } = process.mainModule!.require('electron-updater');
      autoUpdater.checkForUpdates = async () => { throw new Error('Cannot find the feed file in the latest release artifacts'); };
      const g = globalThis as unknown as { fetch: typeof fetch; release: unknown };
      const real = g.fetch;
      g.fetch = (async (url: unknown, init?: RequestInit) => {
        if (!String(url).endsWith('/releases/latest')) return real(url as string, init);
        if (!g.release) throw new Error('offline');
        return new Response(JSON.stringify(g.release), { status: 200 });
      }) as typeof fetch;
      return tars.getVersion();
    });
    const release = (tag: string) => app.evaluate((_electron, value) => {
      (globalThis as unknown as { release: unknown }).release = value;
    }, { tag_name: tag, html_url: 'https://example.com/', body: '', assets: OTHERS.map(name => ({ name, state: 'uploaded', browser_download_url: `https://example.com/${name}` })) });

    const page = await app.firstWindow();
    listenForErrors(page, errors);
    await markWhatsNewSeen(page, WHATS_NEW_STORAGE_KEY, String(LATEST_RELEASE.id));
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.goto(`${DEV_URL}/settings`, { waitUntil: 'domcontentloaded' });
    const updates = await openSettingsBlock(page, 'general', { timeout: 90_000 });
    const line = updates.locator('[data-update-line]');
    const check = updates.getByRole('button', { name: 'Check now', exact: true });

    // 2. GitHub does not answer.
    await check.click();
    await expect(line).toHaveText('the check failed', { timeout: 15_000 });
    await stepShot(page, 'offline');

    // 1. A newer release, with the other systems' files only. Retry is a new check.
    await release('v99.0.0');
    await updates.getByRole('button', { name: 'Retry', exact: true }).click();
    await expect(line).toHaveText(`99.0.0 is out, with no ${SYSTEM} file yet`, { timeout: 15_000 });
    const box = await line.evaluate(el => ({ shown: el.clientWidth, needed: el.scrollWidth }));
    const noFile = await line.textContent();
    await stepShot(page, 'no-file');

    // 3. The installed version is the latest.
    await release(`v${version}`);
    await check.click();
    await expect(line).toHaveText('Up to date', { timeout: 15_000 });
    await stepShot(page, 'up-to-date');

    const { fatal } = splitPageErrors(errors);
    recordValues({ system: SYSTEM, version, noFile, box, errors });
    expect(box.needed, 'the sentence is cut').toBeLessThanOrEqual(box.shown);
    expect(fatal, 'page errors').toEqual([]);
  } finally {
    await app.close();
    await removeHome(home);
  }
});

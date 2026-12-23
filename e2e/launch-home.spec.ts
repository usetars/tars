import { test, expect, _electron as electron } from '@playwright/test';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { launchSandboxed, listenForErrors, recordValues, removeHome, stepShot } from './fixture.mjs';
import { DEV_URL, apiPort } from './ports.mjs';

/**
 * The window opens on Home (3.0.0): `/home` is the first address the main process loads, in a packaged build and in
 * development. Workspace stays at `/`, one click away in the sidebar, and a reload stays where the user is (no
 * redirect from `/` back to `/home`).
 *
 * How it can fail, written before the code:
 * 1. the window opens on `/`, the Workspace, instead of Home (red on 7a349f118f: a bare DOROTHY_DEV_URL is loaded as
 *    the root);
 * 2. opened on Home, Home is not the current page;
 * 3. the Workspace icon does not reach `/`, or is not current there;
 * 4. a reload of `/` does not stay on `/` (a redirect would lose the page the user is on);
 * 5. a page error on the way.
 *
 * The artefact: values.json (the launch address, each address reached, the current links) and a screenshot of Home
 * at launch and of the Workspace after the click and the reload.
 * Reproduce: npx playwright test e2e/launch-home.spec.ts --retries=0
 */

/** The launch splash, over the page on every document load until its checks answer (4 s at most). */
const SPLASH = 'div.fixed.inset-0.z-\\[200\\]';

test('the window opens on Home, Workspace is one click away, and a reload stays where the user is', async () => {
  test.setTimeout(180_000);
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'dorothy-e2e-launch-home-'));
  const dir = path.join(home, '.tars');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'agents.json'), '[]');
  fs.writeFileSync(path.join(dir, 'projects.json'), '[]');
  fs.writeFileSync(path.join(dir, 'hermes-connection.json'), JSON.stringify({ mode: 'local', localPort: 9, authMode: 'token' }));
  fs.writeFileSync(path.join(dir, 'app-settings.json'), JSON.stringify({ autoStartAgentsOnLaunch: false, ollamaBaseUrl: 'http://127.0.0.1:9' }));
  // DEV_URL is the dev server's bare origin: it names no path, so the window starts on Home.
  const app = await launchSandboxed(electron, home, {
    env: { NODE_ENV: 'development', DOROTHY_DEV_URL: DEV_URL, DOROTHY_API_PORT: apiPort(31586), DOROTHY_E2E: '1' },
  });
  const pageErrors: string[] = [];
  const seen: Record<string, unknown> = {};
  try {
    const page = await app.firstWindow();
    listenForErrors(page, pageErrors);
    await page.setViewportSize({ width: 1440, height: 900 });
    const at = () => new URL(page.url()).pathname.replace(/\/+$/, '') || '/';
    await expect(page.locator(SPLASH)).toHaveCount(0, { timeout: 60_000 });
    const menu = page.getByRole('complementary', { name: 'Sidebar' }).getByRole('navigation', { name: 'Main menu' });
    const homeLink = menu.getByRole('link', { name: 'Home', exact: true });
    const workspaceLink = menu.getByRole('link', { name: 'Workspace', exact: true });

    // 1-2. Home at launch, its icon the current page, and its page loaded.
    await expect.poll(at, { timeout: 60_000 }).toBe('/home');
    await expect(homeLink).toHaveAttribute('aria-current', 'page', { timeout: 60_000 });
    await expect(workspaceLink).not.toHaveAttribute('aria-current', 'page');
    await expect(page.getByRole('main').getByRole('heading', { level: 1 })).toBeVisible({ timeout: 90_000 });
    seen.atLaunch = at();
    await stepShot(page, '01-home-at-launch');

    // 3. Workspace, one click away, at its own address `/`.
    await workspaceLink.click();
    await expect.poll(at, { timeout: 30_000 }).toBe('/');
    await expect(workspaceLink).toHaveAttribute('aria-current', 'page');
    await expect(homeLink).not.toHaveAttribute('aria-current', 'page');
    seen.afterClick = at();
    await stepShot(page, '02-workspace-after-click');

    // 4. A reload stays on the page the user is on: no redirect back to Home.
    await page.reload({ waitUntil: 'domcontentloaded' });
    await expect(page.locator(SPLASH)).toHaveCount(0, { timeout: 60_000 });
    await expect.poll(at, { timeout: 30_000 }).toBe('/');
    await expect(workspaceLink).toHaveAttribute('aria-current', 'page');
    await expect(homeLink).not.toHaveAttribute('aria-current', 'page');
    seen.afterReload = at();
    await stepShot(page, '03-workspace-after-reload');

    recordValues(seen);
    // 5.
    expect(pageErrors, 'no uncaught page error').toEqual([]);
  } finally {
    await app.close().catch(() => undefined);
    await removeHome(home);
  }
});

import { test, expect, _electron as electron } from '@playwright/test';
import * as fs from 'fs';
import * as http from 'http';
import type { AddressInfo } from 'net';
import * as os from 'os';
import * as path from 'path';
import { launchSandboxed, recordValues, removeHome, stepShot } from './fixture.mjs';
import { apiPort } from './ports.mjs';

/**
 * When the window's page does not load, Tars says what failed in one line, with Reload (the owner's decision of 11/12,
 * "Une ligne et Reload", frame 68-72 of the chapter 1 board; core/load-failure.ts). On main the window stayed blank.
 *
 * A test build is not packaged, so it loads its page from the dev server's address, not from app://. A bare
 * DOROTHY_DEV_URL is the dev server's origin: the window opens on Home, `/home`. That address is made to fail the way
 * app:// fails in a shipped build: nothing answers on it (did-fail-load, as for a missing or unreadable archive), and
 * Reload fails again; then it serves the app's page, which Reload must bring back in the same window. A second page is
 * then opened on another loopback address that answers nothing: Reload must retry that same address, never the app's
 * start page. app://'s own error statuses (404, 403) are the unit's (__tests__/electron/core/load-failure.test.ts): a
 * test build never serves app://, and the dev server's error pages are left to it.
 *
 * How it can fail, written before the code:
 * W1. A window whose page does not load stays blank.
 * W2. The page does not say the address and Chromium's error.
 * W3. Reload is not a 32 px control, or asks anything but the address that failed (the start page, another page).
 * W4. Reload while nothing answers yet does not load again, or leaves the window blank this time.
 * W5. Once the app's address answers, Reload does not bring the app's page back in the same window.
 * W6. The failure page runs a script, or a page error is thrown.
 * Red on main: W1 (the window stays blank, nothing says why). Red on 7a349f118f: the window opens on `/`, not on
 * `/home`, and Reload points at the start page rather than the address that failed. The artefact: values.json (each
 * step's address, line and Reload's box, the requests each address received) and the screenshots.
 */

async function freePort(): Promise<number> {
  const probe = http.createServer();
  await new Promise<void>((resolve) => probe.listen(0, '127.0.0.1', resolve));
  const { port } = probe.address() as AddressInfo;
  await new Promise<void>((resolve) => probe.close(() => resolve()));
  return port;
}

test("a window whose page does not load says what failed, and Reload brings the app's page back", async () => {
  test.setTimeout(180_000);
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'dorothy-e2e-load-failure-'));
  fs.mkdirSync(path.join(home, '.tars'), { recursive: true });
  fs.writeFileSync(path.join(home, '.tars', 'app-settings.json'), JSON.stringify({ autoStartAgentsOnLaunch: false, ollamaBaseUrl: 'http://127.0.0.1:9' }));

  const port = await freePort();
  const origin = `http://127.0.0.1:${port}`;
  const appUrl = `${origin}/home`;
  // The main window's page is Home off a bare dev origin; the tray panel's (/tray-panel) and a favicon are kept apart.
  const asked: string[] = [];
  const others: string[] = [];
  const server = http.createServer((req, res) => {
    if (req.url !== '/home') { others.push(`${req.method} ${req.url}`); res.writeHead(404); res.end(); return; }
    asked.push(`${req.method} ${req.url}`);
    res.writeHead(200, { 'Content-Type': 'text/html' });
    res.end('<!doctype html><title>Tars</title><h1 id="the-app">The app\'s page</h1>');
  });

  const app = await launchSandboxed(electron, home, {
    env: { NODE_ENV: 'development', DOROTHY_DEV_URL: origin, DOROTHY_API_PORT: apiPort(31671), DOROTHY_E2E: '1' },
  });
  const errors: string[] = [];
  let otherServer: http.Server | null = null;
  try {
    const page = await app.firstWindow();
    page.on('pageerror', (error) => errors.push(String(error)));
    const failure = async () => ({
      address: page.url().slice(0, 30),
      line: (await page.locator('p').first().textContent())?.trim() ?? null,
      reload: await page.getByText('Reload', { exact: true }).evaluate((el) => {
        const box = el.closest('a')!.getBoundingClientRect();
        return { href: el.closest('a')!.getAttribute('href'), height: box.height };
      }),
      scripts: await page.evaluate(() => document.scripts.length),
    });

    // 1. Nothing answers on the app's address: the window says so.
    await expect(page.getByText('Tars could not open its window.')).toBeVisible({ timeout: 60_000 });
    const refused = await failure();
    await stepShot(page, '1-refused');
    recordValues({ appUrl, refused });
    expect(refused.address).toMatch(/^data:text\/html/);
    expect(refused.line).toBe(`${appUrl} · ERR_CONNECTION_REFUSED`);
    expect(refused.reload).toEqual({ href: appUrl, height: 32 });
    expect(refused.scripts).toBe(0);

    // 2. Still nothing answers: Reload loads again (a new document) and the window says so again.
    await page.evaluate(() => { (window as unknown as { __before?: boolean }).__before = true; });
    await page.getByText('Reload', { exact: true }).click();
    await expect.poll(() => page.evaluate(() => (window as unknown as { __before?: boolean }).__before === true).catch(() => true), { timeout: 30_000 }).toBe(false);
    await expect(page.getByText('Tars could not open its window.')).toBeVisible({ timeout: 30_000 });
    const again = await failure();
    await stepShot(page, '2-refused-again');
    recordValues({ again });
    expect(again.line).toBe(`${appUrl} · ERR_CONNECTION_REFUSED`);

    // 3. The address serves the app's page: Reload asks it, and brings it, in the same window.
    await new Promise<void>((resolve) => server.listen(port, '127.0.0.1', resolve));
    await page.getByText('Reload', { exact: true }).click();
    await expect(page.locator('#the-app')).toBeVisible({ timeout: 30_000 });
    await stepShot(page, '3-reloaded');
    const back = { url: page.url(), windows: app.windows().length };
    recordValues({ back, asked: [...asked], others: [...others], errors });
    expect(back.url).toBe(appUrl);
    expect(asked).toEqual(['GET /home']);

    // 4. A second address that answers nothing: Reload must retry that same address, never the app's start page.
    const deadPort = await freePort();
    const otherUrl = `http://127.0.0.1:${deadPort}/usage`;
    await page.goto(otherUrl).catch(() => undefined);
    await expect(page.getByText('Tars could not open its window.')).toBeVisible({ timeout: 30_000 });
    const otherFailure = await failure();
    await stepShot(page, '4-other-address-refused');
    recordValues({ otherFailure });
    expect(otherFailure.line).toBe(`${otherUrl} · ERR_CONNECTION_REFUSED`);
    expect(otherFailure.reload).toEqual({ href: otherUrl, height: 32 });
    expect(otherFailure.scripts).toBe(0);

    const otherAsked: string[] = [];
    const second = http.createServer((req, res) => {
      if (req.url !== '/usage') { res.writeHead(404); res.end(); return; }
      otherAsked.push(`${req.method} ${req.url}`);
      res.writeHead(200, { 'Content-Type': 'text/html' });
      res.end('<!doctype html><title>Tars</title><h1 id="the-other">The other page</h1>');
    });
    otherServer = second;
    await new Promise<void>((resolve) => second.listen(deadPort, '127.0.0.1', resolve));
    await page.getByText('Reload', { exact: true }).click();
    await expect(page.locator('#the-other')).toBeVisible({ timeout: 30_000 });
    await stepShot(page, '5-other-address-reloaded');
    const otherBack = { url: page.url(), windows: app.windows().length };
    recordValues({ otherBack, otherAsked, errors });
    expect(otherBack.url).toBe(otherUrl);
    expect(otherAsked).toEqual(['GET /usage']);
    expect(errors).toEqual([]);
  } finally {
    await app.close();
    if (otherServer) await new Promise<void>((resolve) => otherServer!.close(() => resolve()));
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await removeHome(home);
  }
});

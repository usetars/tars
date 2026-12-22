import { test, expect, _electron as electron, type Locator } from '@playwright/test';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { launchSandboxed, listenForErrors, recordValues, removeHome, stepShot } from './fixture.mjs';
import { DEV_URL, apiPort } from './ports.mjs';

/**
 * The machine's alerts in the window, in the real app: frames 4.76 to 4.82 of design/b/shell-home.pen. The rules that
 * raise an alert are held on main's side (__tests__/electron/services/machine-alerts.test.ts). The first test gives
 * main's answer (`machineAlerts:status`) and its word that it changed (`machineAlerts:changed`) itself, to show each
 * state; the second lets main raise one from the figures of a file, and end it. How it can fail, written before the code:
 * 1. nothing says the disk is filling, or the band is on one page only, or it stays once the alert ended;
 * 2. the band pushes the page's foot out of the window: the field one writes in is under the fold;
 * 3. with very long names, in the narrowest window (1200 wide), "Open Resources" or "Today" leaves the band: the words
 *    are cut, never a button;
 * 4. Today does not list the day, the latest first, with whom each alert reached and why not, or does not close with
 *    Escape or a press elsewhere;
 * 5. Open Resources does not open Resources;
 * 6. with nothing said, the window shows an empty band;
 * 7. what main itself says never reaches the window: an alert raised, a window opened after it, or its end.
 * Red on the build before (62299ce824): no band.
 * The artefact: values.json (the band and the list at each step) and a screenshot per step.
 * Reproduce: npx playwright test e2e/machine-alerts-window.spec.ts --retries=0
 */

const SPLASH = 'div.fixed.inset-0.z-\\[200\\]';
const LONG = 'with a name far longer than any band could ever hold on one line, whatever the width of the window';

type Main = typeof globalThis & { alerts?: unknown };

test('the disk, the memory and the swap are said above every page, with the day of alerts and Resources one press away', async () => {
  test.setTimeout(240_000);
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'dorothy-e2e-alerts-window-'));
  const dir = path.join(home, '.tars');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'agents.json'), '[]');
  fs.writeFileSync(path.join(dir, 'hermes-connection.json'), JSON.stringify({ mode: 'local', localPort: 9, authMode: 'token' }));
  fs.writeFileSync(path.join(dir, 'app-settings.json'), JSON.stringify({ autoStartAgentsOnLaunch: false, ollamaBaseUrl: 'http://127.0.0.1:9' }));

  const app = await launchSandboxed(electron, home, {
    env: { NODE_ENV: 'development', DOROTHY_DEV_URL: DEV_URL, DOROTHY_API_PORT: apiPort(31726), DOROTHY_E2E: '1', DOROTHY_E2E_MACHINE_FILE: path.join(home, 'no-figures.json') },
  });
  const pageErrors: string[] = [];
  const said: Record<string, unknown> = {};
  try {
    const page = await app.firstWindow();
    page.on('pageerror', e => pageErrors.push(String(e)));
    await page.setViewportSize({ width: 1200, height: 800 });
    const go = async (route: string) => {
      await page.goto(`${DEV_URL}${route}`, { waitUntil: 'domcontentloaded' });
      await expect(page.locator(SPLASH)).toHaveCount(0, { timeout: 30_000 });
      await expect(page.getByRole('navigation', { name: 'Main menu' })).toBeVisible({ timeout: 90_000 });
    };
    const band = page.getByRole('region', { name: 'Machine', exact: true });

    await app.evaluate(({ ipcMain }) => {
      ipcMain.removeHandler('machineAlerts:status');
      ipcMain.handle('machineAlerts:status', () => (globalThis as Main).alerts ?? null);
    });

    // 6. Main has nothing to say: no band.
    await go('/kanban');
    await page.waitForTimeout(1_500);
    expect(await band.count()).toBe(0);
    said.footWithout = await page.locator('main').evaluate(m => m.scrollHeight);

    const say = (view: unknown) => app.evaluate(({ BrowserWindow }, next) => {
      (globalThis as Main).alerts = next;
      for (const w of BrowserWindow.getAllWindows()) w.webContents.send('machineAlerts:changed', next);
    }, view);
    const today = (clock: string) => { const d = new Date(); const [h, m] = clock.split(':').map(Number); d.setHours(h, m, 0, 0); return d.toISOString(); };
    const orion = (clock: string) => ({ project: '/w/atlas-demo', agentName: 'Orion', at: today(clock) });
    const view = (now: Record<string, unknown>, alerts: unknown[]) => ({ said: { diskGb: null, memoryPct: null, swap: false, ...now }, startFloorGb: 2, alerts });
    const disk10 = { at: today('00:02'), signal: 'disk', level: 10, value: 9.4, told: [orion('00:02')] };
    const inside = async (where: Locator) => {
      const box = (await where.boundingBox())!;
      const out: string[] = [];
      for (const b of await where.getByRole('button').all()) {
        const r = (await b.boundingBox())!;
        if (r.x < box.x - 1 || r.x + r.width > box.x + box.width + 1 || r.y < box.y - 1 || r.y + r.height > box.y + box.height + 1) out.push(await b.innerText());
      }
      expect(box.x + box.width, 'the band in the window').toBeLessThanOrEqual(1200);
      return out;
    };

    // 1. Said, on this page and on another one, and the page's foot stays in the window (2).
    await say(view({ diskGb: 10 }, [disk10]));
    await expect(band).toContainText('The disk is filling: 9.4 GB free, under 10 GB · told Orion at 00:02', { timeout: 15_000 });
    said.first = (await band.innerText()).replace(/\s+/g, ' ').trim();
    said.footWith = await page.locator('main').evaluate(m => m.scrollHeight);
    expect(said.footWith, 'the page keeps its foot in the window').toBe(said.footWithout);
    await stepShot(page, '01-disk-10');
    for (const route of ['/', '/chat', '/crons']) {
      await go(route);
      await expect(band, route).toContainText('The disk is filling', { timeout: 15_000 });
      expect(await page.evaluate(() => document.documentElement.scrollHeight - window.innerHeight), `${route}: nothing under the fold`).toBeLessThanOrEqual(0);
    }

    // 3. Two deep levels and names as long as a person may give them: the words are cut, never a button.
    const memory5 = { at: today('00:04'), signal: 'memory', level: 5, value: 4, told: [{ ...orion('00:04'), agentName: `Vega ${LONG}` }] };
    await say(view({ memoryPct: 5 }, [memory5]));
    await expect(band).toContainText('Memory is full: 4 % free, under 5 %');
    expect(await inside(band)).toEqual([]);
    await stepShot(page, '02-long-name');
    const disk3 = {
      at: today('00:06'), signal: 'disk', level: 3, value: 2.7,
      told: [orion('00:06'), { project: '/w/lighthouse-demo', agentName: 'Editor', at: today('00:09'), afterTurn: true }, { project: `/w/quay ${LONG}`, agentName: null, why: 'no-orchestrator' }],
    };
    await say(view({ diskGb: 3, memoryPct: 5 }, [disk10, memory5, disk3]));
    await expect(band).toContainText('The disk is nearly full: 2.7 GB free, under 3 GB · under 2 GB Tars starts no agent · and memory: 4 % free');
    expect(await inside(band)).toEqual([]);

    // 4. The day, the latest first.
    const open = band.getByRole('button', { name: 'Today', exact: true });
    const list = page.getByRole('list', { name: "Today's alerts" });
    await open.click();
    await expect(list).toBeVisible();
    said.today = (await list.getByRole('listitem').allInnerTexts()).map(t => t.replace(/\s+/g, ' ').trim());
    expect((said.today as string[]).map(t => t.slice(0, 5))).toEqual(['00:06', '00:04', '00:02']);
    expect((said.today as string[])[0]).toContain('Editor (lighthouse-demo) told at 00:09, after its turn');
    expect((said.today as string[])[0]).toContain('not told: no orchestrator');
    expect((said.today as string[])[2]).toContain('replaced by the 3 GB alert at 00:06');
    const box = (await list.boundingBox())!;
    expect(box.x + box.width).toBeLessThanOrEqual(1200);
    await stepShot(page, '03-today');
    await page.keyboard.press('Escape');
    await expect(list).toHaveCount(0);
    await open.click();
    await expect(list).toBeVisible();
    await page.mouse.click(700, 780);
    await expect(list, 'a press elsewhere closes it').toHaveCount(0);

    // 5.
    await band.getByRole('button', { name: 'Open Resources', exact: true }).click();
    await expect(page.getByRole('dialog', { name: 'Resources', exact: true })).toBeVisible({ timeout: 30_000 });
    await stepShot(page, '04-resources');
    await page.keyboard.press('Escape');

    // 1. Ended: the band goes.
    await say(view({}, [{ ...disk10, endedAt: today('00:30') }]));
    await expect(band).toHaveCount(0);
    said.pageErrors = pageErrors;
    recordValues(said);
    expect(pageErrors).toEqual([]);
  } finally {
    recordValues(said);
    await app.close().catch(() => {});
    await removeHome(home);
  }
});

test('an alert main raises reaches the window, one opened after it too, and goes when it ends', async () => {
  test.setTimeout(180_000);
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'dorothy-e2e-alerts-main-'));
  const dir = path.join(home, '.tars');
  const project = path.join(home, 'projects', 'atlas-demo');
  for (const d of [dir, project]) fs.mkdirSync(d, { recursive: true });
  const at = '2026-12-18T10:00:00.000Z';
  fs.writeFileSync(path.join(dir, 'agents.json'), JSON.stringify([{
    id: 'orion', name: 'Orion', character: 'robot', provider: 'claude', status: 'idle', role: 'orchestrator', projectPath: project, skills: [], createdAt: at, lastActivity: at,
  }]));
  fs.writeFileSync(path.join(dir, 'projects.json'), JSON.stringify([project]));
  fs.writeFileSync(path.join(dir, 'app-settings.json'), JSON.stringify({ autoStartAgentsOnLaunch: false, ollamaBaseUrl: 'http://127.0.0.1:9' }));
  const figures = path.join(home, 'figures.json');
  const free = (diskFreeGb: number) => fs.writeFileSync(figures, JSON.stringify({ diskFreeGb, memFreePct: 60, swapUsedMb: 0 }));
  free(80);

  const app = await launchSandboxed(electron, home, {
    env: {
      NODE_ENV: 'development', DOROTHY_DEV_URL: DEV_URL, DOROTHY_API_PORT: apiPort(31727), DOROTHY_E2E: '1',
      DOROTHY_E2E_MACHINE_FILE: figures, DOROTHY_MACHINE_ALERTS_EVERY_MS: '300',
    },
  });
  const errors: string[] = [];
  const seen: Record<string, unknown> = {};
  try {
    const page = await app.firstWindow();
    listenForErrors(page, errors);
    await page.setViewportSize({ width: 1200, height: 800 });
    const open = async (route: string) => {
      await page.goto(`${DEV_URL}${route}`, { waitUntil: 'domcontentloaded' });
      await expect(page.locator(SPLASH)).toHaveCount(0, { timeout: 30_000 });
      await expect(page.getByRole('navigation', { name: 'Main menu' })).toBeVisible({ timeout: 90_000 });
    };
    const band = page.getByRole('region', { name: 'Machine', exact: true });
    await open('/kanban');
    await expect(band).toHaveCount(0);

    // 7. Raised while the window is open.
    free(5.8);
    await expect(band).toContainText('The disk is filling: 5.8 GB free, under 6 GB', { timeout: 15_000 });
    // A window opened after it.
    await open('/crons');
    await expect(band).toContainText('The disk is filling: 5.8 GB free, under 6 GB', { timeout: 15_000 });
    await band.getByRole('button', { name: 'Today', exact: true }).click();
    // Orion has no session open: the note is not typed into it, and the list says so.
    const list = page.getByRole('list', { name: "Today's alerts" });
    await expect(list).toContainText('Orion not told: not running', { timeout: 15_000 });
    seen.today = (await list.innerText()).replace(/\s+/g, ' ').trim();
    await stepShot(page, '05-raised-by-main');
    await page.keyboard.press('Escape');

    // Its end.
    free(80);
    await expect(band).toHaveCount(0, { timeout: 15_000 });
    recordValues({ main: seen });
    expect(errors).toEqual([]);
  } finally {
    recordValues({ main: { ...seen, errors } });
    await app.close().catch(() => {});
    await removeHome(home);
  }
});

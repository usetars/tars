import { test, expect, _electron as electron, type ElectronApplication } from '@playwright/test';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { LATEST_RELEASE, WHATS_NEW_STORAGE_KEY } from '@/data/changelog';
import { launchSandboxed, markWhatsNewSeen, recordValues, removeHome, writeNodeCli } from './fixture.mjs';
import { DEV_URL, apiPort } from './ports.mjs';

/**
 * When the process that draws the window stops (a crash, no memory left), Tars says so in the window, with Reload, and
 * the agents go on (2.1.3, core/load-failure.ts). Until then the window stayed blank, with nothing to press: the
 * published macOS menu had no Reload, and Show Tars on Windows brought the same blank window back.
 *
 * The process is really stopped, by webContents.forcefullyCrashRenderer(). Playwright loses the page with it, so from
 * there on the window is read, clicked and photographed from the main process. The agent is a stand-in CLI in a real
 * terminal, which writes its pid and a count to a file every 200 ms. The build takes the published rule for its menu.
 *
 * How it can fail, written before the code:
 * W1. The window stays blank after the stop.
 * W2. The page says the window could not open, which is not what happened, or not why it stopped.
 * W3. Reload does not bring the app back in the same window, or asks for another address than the app's own.
 * W4. The agent stopped, or was started again, with the window; or the window that came back does not see it running.
 * W5. The page stops in its turn, and Tars loads it again and again.
 * W6. After W5, showing the window (Show Tars, a second launch) shows it blank.
 * W7. The macOS menu of a published build has no Reload, or it leaves the page the window was on, or does not bring the
 *     app back from the page that says the window stopped.
 * W8. Quitting Tars is taken for a stop.
 * W9. The menu bar's panel, whose own process stopped, is blank each time it is opened, until Tars starts again.
 * Red before the change: W1. The artefact: values.json and a picture of the window at each step.
 */

type Beat = { pid: number; count: number };

const dist = path.resolve('electron', 'dist');

/** Runs `code` in the main window's page and gives its value, or null while there is no page to answer. */
async function inWindow<T>(app: ElectronApplication, code: string): Promise<T | null> {
  return app.evaluate(async (_electron, { dist, code }) => {
    const win = process.mainModule!.require(`${dist}/core/window-manager.js`).getMainWindow();
    if (!win || win.webContents.isCrashed() || win.webContents.isLoading()) return null;
    return Promise.race([
      win.webContents.executeJavaScript(code).catch(() => null),
      new Promise((resolve) => setTimeout(() => resolve(null), 5_000)),
    ]);
  }, { dist, code }) as Promise<T | null>;
}

async function picture(app: ElectronApplication, name: string): Promise<void> {
  const png = await app.evaluate(async (_electron, { dist }) => {
    const win = process.mainModule!.require(`${dist}/core/window-manager.js`).getMainWindow();
    return (await win.webContents.capturePage()).toPNG().toString('base64') as string;
  }, { dist });
  fs.writeFileSync(test.info().outputPath(`${name}.png`), Buffer.from(png, 'base64'));
}

/** Stops the process that draws the window, and waits until it is gone. */
async function stopWindow(app: ElectronApplication): Promise<void> {
  await app.evaluate(async (_electron, { dist }) => {
    const { webContents } = process.mainModule!.require(`${dist}/core/window-manager.js`).getMainWindow();
    const gone = new Promise<void>((resolve) => webContents.once('render-process-gone', () => resolve()));
    webContents.forcefullyCrashRenderer();
    await gone;
  }, { dist });
}

/** The title, the line and Reload of the page Tars puts in the window, or null when it shows something else. */
const STOPPED_PAGE = `(() => {
  const h1 = document.querySelector('h1'), link = document.querySelector('a');
  if (!location.href.startsWith('data:') || !h1 || !link) return null;
  const box = link.getBoundingClientRect();
  return { title: h1.textContent, line: document.querySelector('p').textContent, reload: link.textContent, href: link.href,
    x: Math.round(box.x + box.width / 2), y: Math.round(box.y + box.height / 2), scripts: document.scripts.length };
})()`;
type StoppedPage = { title: string; line: string; reload: string; href: string; x: number; y: number; scripts: number };

/** The app is in the window: its own address, its sidebar drawn, and the bridge answering with the agent. */
const THE_APP = `(async () => {
  if (location.href.startsWith('data:') || !window.electronAPI || !/Dashboard/i.test(document.body.innerText)) return null;
  const agent = (await window.electronAPI.agent.list()).find((a) => a.id === 'w1');
  return { path: location.pathname.replace(/\\/$/, ''), cliRunning: agent && agent.cliRunning === true };
})()`;
type TheApp = { path: string; cliRunning: boolean };

async function until<T>(app: ElectronApplication, code: string, what: string): Promise<T> {
  let seen: T | null = null;
  await expect.poll(async () => { seen = await inWindow<T>(app, code); return seen !== null; }, { timeout: 60_000, message: what }).toBe(true);
  return seen!;
}

test('a window whose process stopped says so, Reload brings the app back, and the agents never stopped', async () => {
  test.setTimeout(420_000);
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'dorothy-e2e-window-stopped-'));
  const project = path.join(home, 'projects', 'demo');
  const beatFile = path.join(home, 'beat.json');
  fs.mkdirSync(project, { recursive: true });
  fs.mkdirSync(path.join(home, '.tars'), { recursive: true });
  // Written beside, then renamed: a read never meets half a file.
  const cli = writeNodeCli(path.join(home, 'stand-in-cli.cjs'), [
    "const fs = require('fs');",
    `const file = ${JSON.stringify(beatFile)};`,
    'let count = 0;',
    'setInterval(() => {',
    '  count += 1;',
    "  try { fs.writeFileSync(file + '.new', JSON.stringify({ pid: process.pid, count })); fs.renameSync(file + '.new', file); } catch { /* read at that instant on Windows: the next beat writes it */ }",
    "  process.stdout.write('beat ' + count + '\\n');",
    '}, 200);',
    'process.stdin.resume();',
    '',
  ].join('\n'));
  fs.writeFileSync(path.join(home, '.tars', 'agents.json'), JSON.stringify([{
    id: 'w1', name: 'Frontend Engineer', character: 'robot', provider: 'claude', model: 'opus-5', status: 'idle', role: 'worker',
    projectPath: project, skills: [], cliPath: cli, createdAt: '2026-10-01T08:00:00.000Z', lastActivity: '2026-10-01T08:00:00.000Z',
  }], null, 2));
  fs.writeFileSync(path.join(home, '.tars', 'projects.json'), JSON.stringify([project]));
  fs.writeFileSync(path.join(home, '.tars', 'app-settings.json'), JSON.stringify({ autoStartAgentsOnLaunch: false, ollamaBaseUrl: 'http://127.0.0.1:9' }));

  const beat = (): Beat | null => { try { return JSON.parse(fs.readFileSync(beatFile, 'utf8')) as Beat; } catch { return null; } };
  /** The agent's process is the one that was started, and it still counts: read after the step, not during it. */
  const stillWorking = async (first: Beat, step: string): Promise<Beat> => {
    const from = beat()!;
    await expect.poll(() => beat()!.count, { timeout: 20_000, message: `the agent goes on: ${step}` }).toBeGreaterThan(from.count + 2);
    const now = beat()!;
    expect(now.pid, step).toBe(first.pid);
    return now;
  };

  const app = await launchSandboxed(electron, home, {
    env: { NODE_ENV: 'development', DOROTHY_DEV_URL: DEV_URL, DOROTHY_API_PORT: apiPort(31674), DOROTHY_E2E: '1', DOROTHY_E2E_PACKAGED: '1' },
  });
  let log = '';
  app.process().stdout?.on('data', (chunk) => { log += String(chunk); });
  app.process().stderr?.on('data', (chunk) => { log += String(chunk); });
  const saidStopped = () => log.split('\n').filter((l) => l.includes('[window] its process stopped')).length;
  let closed = false;
  try {
    const page = await app.firstWindow();
    await markWhatsNewSeen(page, WHATS_NEW_STORAGE_KEY, String(LATEST_RELEASE.id));
    await until<TheApp>(app, THE_APP, 'the app is in the window at the start');
    await inWindow(app, "window.electronAPI.agent.start({ id: 'w1', prompt: '' }).then(() => true)");
    await expect.poll(() => beat()?.count ?? 0, { timeout: 60_000 }).toBeGreaterThan(2);
    const first = beat()!;

    // 1. The process stops: the window says so, and why (W1, W2). The agent goes on (W4).
    await stopWindow(app);
    const stopped = await until<StoppedPage>(app, STOPPED_PAGE, 'the window says it stopped');
    await picture(app, '1-stopped');
    const during = await stillWorking(first, 'while the window is stopped');
    recordValues({ first, stopped, during });
    expect(stopped.title).toBe("Tars's window stopped.");
    expect(stopped.line).toMatch(/^[a-z][a-z ]* · exit code -?\d+$/);
    expect(stopped.reload).toBe('Reload');
    // The app's own first address, never another page of it.
    expect(stopped.href).toBe(new URL(DEV_URL).href);
    expect(stopped.scripts).toBe(0);

    // 2. A click on Reload brings the app back, and it sees the agent running (W3, W4).
    await app.evaluate((_electron, { dist, x, y }) => {
      const { webContents } = process.mainModule!.require(`${dist}/core/window-manager.js`).getMainWindow();
      webContents.sendInputEvent({ type: 'mouseMove', x, y });
      webContents.sendInputEvent({ type: 'mouseDown', x, y, button: 'left', clickCount: 1 });
      webContents.sendInputEvent({ type: 'mouseUp', x, y, button: 'left', clickCount: 1 });
    }, { dist, x: stopped.x, y: stopped.y });
    const back = await until<TheApp>(app, THE_APP, 'Reload brings the app back');
    await picture(app, '2-reloaded');
    recordValues({ back, afterReload: await stillWorking(first, 'after Reload') });
    expect(back.cliRunning).toBe(true);

    // 3. It stops again, and so does the page that says it: nothing is loaded in a loop (W5).
    await stopWindow(app);
    await until<StoppedPage>(app, STOPPED_PAGE, 'a second stop is said too');
    const loads = await app.evaluate(async (_electron, { dist }) => {
      const { webContents } = process.mainModule!.require(`${dist}/core/window-manager.js`).getMainWindow();
      let started = 0;
      webContents.on('did-start-navigation', () => { started += 1; });
      const gone = new Promise<void>((resolve) => webContents.once('render-process-gone', () => resolve()));
      webContents.forcefullyCrashRenderer();
      await gone;
      await new Promise((resolve) => setTimeout(resolve, 3_000));
      return { started, crashed: webContents.isCrashed() as boolean };
    }, { dist });
    recordValues({ loads });
    expect(loads).toEqual({ started: 0, crashed: true });

    // 4. Hidden, as closing it does on Windows, then shown again: the app is in it, not a blank window (W6).
    await app.evaluate((_electron, { dist }) => {
      const windows = process.mainModule!.require(`${dist}/core/window-manager.js`);
      windows.getMainWindow().hide();
      windows.revealMainWindow();
    }, { dist });
    const shown = await until<TheApp>(app, THE_APP, 'showing the window brings the app back');
    recordValues({ shown, afterShow: await stillWorking(first, 'after the window is shown again') });
    expect(shown.cliRunning).toBe(true);

    // 5. The menu's Reload loads the page the window is on again, and brings the app back from a stop (W7).
    const clickMenuReload = () => app.evaluate(({ Menu }, { dist }) => {
      const template = process.mainModule!.require(`${dist}/core/devtools-policy.js`).appMenuFor('darwin');
      const item = Menu.buildFromTemplate(template).items.find((i) => i.label === 'View')!.submenu!.items.find((i) => i.label === 'Reload');
      if (!item) return null;
      item.click();
      return { accelerator: item.accelerator ?? '' };
    }, { dist });
    await inWindow(app, "(window.__before = true, history.replaceState(null, '', '/agents'), true)");
    const menu = await clickMenuReload();
    recordValues({ menu });
    expect(menu).toEqual({ accelerator: '' });
    await expect.poll(() => inWindow(app, "window.__before === true ? 'before' : 'again'"), { timeout: 60_000 }).toBe('again');
    const reloaded = await until<TheApp>(app, THE_APP, 'the menu loads the page again');
    await stopWindow(app);
    await until<StoppedPage>(app, STOPPED_PAGE, 'a third stop is said');
    await clickMenuReload();
    const fromMenu = await until<TheApp>(app, THE_APP, 'the menu brings the app back from a stop');
    await picture(app, '3-from-the-menu');
    recordValues({ reloaded, fromMenu, atTheEnd: await stillWorking(first, 'at the end') });
    expect(reloaded).toEqual({ path: '/agents', cliRunning: true });
    expect(fromMenu.cliRunning).toBe(true);

    // 6. The menu bar's panel: its process stopped too, it draws the agents again once opened (W9). It hides when it loses
    //    the focus, so each opening starts from a hidden panel, and what it draws is read whether it is shown or not.
    const openPanel = () => app.evaluate(async (_electron, { dist }) => {
      const panel = process.mainModule!.require(`${dist}/core/tray-panel-manager.js`);
      panel.hideTrayPanel();
      // Windows takes a click right after the panel lost the focus for the one that closed it.
      await new Promise((resolve) => setTimeout(resolve, 1_000));
      panel.toggleTrayPanel({ x: 600, y: 0, width: 24, height: 24 });
    }, { dist });
    const panelText = () => app.evaluate(async ({ BrowserWindow }) => {
      const win = BrowserWindow.getAllWindows().find((w) => w.webContents.getURL().includes('tray-panel'));
      if (!win || win.webContents.isCrashed() || win.webContents.isLoading()) return '';
      return Promise.race([
        win.webContents.executeJavaScript('document.body.innerText').catch(() => ''),
        new Promise((resolve) => setTimeout(() => resolve(''), 5_000)),
      ]) as Promise<string>;
    });
    await openPanel();
    await expect.poll(panelText, { timeout: 60_000, message: 'the panel lists the agent' }).toMatch(/Frontend Engineer/i);
    const panelStopped = await app.evaluate(async ({ BrowserWindow }) => {
      const { webContents } = BrowserWindow.getAllWindows().find((w) => w.webContents.getURL().includes('tray-panel'))!;
      const gone = new Promise<void>((resolve) => webContents.once('render-process-gone', () => resolve()));
      webContents.forcefullyCrashRenderer();
      await gone;
      return webContents.isCrashed();
    });
    expect(panelStopped).toBe(true);
    await openPanel();
    await expect.poll(panelText, { timeout: 60_000, message: 'opened again, the panel lists the agent' }).toMatch(/Frontend Engineer/i);
    recordValues({ panel: { stopped: panelStopped, again: await panelText() }, afterPanel: await stillWorking(first, 'after the panel stopped') });

    // 7. Quitting is no stop: the log says the four stops made here, and no other (W8).
    await expect.poll(saidStopped, { timeout: 10_000 }).toBe(4);
    await app.close();
    closed = true;
    recordValues({ stopsSaid: saidStopped() });
    expect(saidStopped()).toBe(4);
  } finally {
    if (!closed) await app.close().catch(() => { /* gone */ });
    await removeHome(home);
  }
});

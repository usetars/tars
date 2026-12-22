import { test, expect, _electron as electron, type ElectronApplication, type Page } from '@playwright/test';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { LATEST_RELEASE, WHATS_NEW_STORAGE_KEY } from '@/data/changelog';
import { launchSandboxed, listenForErrors, markWhatsNewSeen, recordValues, stepShot, removeHome } from './fixture.mjs';
import { DEV_URL, apiPort } from './ports.mjs';

/**
 * Tars never writes over a list of agents it could not read (BAC-1089).
 *
 * The real app on a throwaway home whose agents.json was cut short in the middle of a write, with no backup, as a
 * crash or a full disk leaves it:
 * 1. the window says so: what could not be read, that nothing was erased, Try again and Close;
 * 2. creating an agent is refused, with why;
 * 3. agents.json is byte for byte as it was once the window has loaded and after Tars has quit, and a copy is beside it;
 * 4. at the next start, the file is put right, Try again is pressed: both agents are listed, and saved again.
 *
 * Red on the train before the fix (ccdd8517a3): the launch's save writes an empty list over the file, nothing is said.
 *
 * The dialog is stood in for from the main process, or it would wait on the screen for a click. Playwright holds the
 * app's ready until the launch returns: the stand-in is in place long before the window's first load, and the spec
 * fails if it was not.
 *
 * Artefact: values.json and the screenshots in the test's output folder.
 * Reproduce: npx playwright test e2e/agents-file-kept.spec.ts
 */

const DIST = path.resolve('electron', 'dist');
type Asked = { message: string; detail: string; buttons: string[] };

const agent = (id: string, name: string, projectPath: string) => ({
  id, name, status: 'idle', projectPath, skills: [], output: [], provider: 'claude', character: 'robot',
  lastActivity: '2026-08-20T12:00:00.000Z', createdAt: '2026-08-19T12:00:00.000Z',
});

function seed() {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'dorothy-e2e-agents-kept-'));
  const dir = path.join(home, '.tars');
  const project = path.join(home, 'projects', 'acme-capital');
  fs.mkdirSync(dir, { recursive: true });
  fs.mkdirSync(project, { recursive: true });
  fs.writeFileSync(path.join(dir, 'app-settings.json'), JSON.stringify({
    autoStartAgentsOnLaunch: false, ollamaBaseUrl: 'http://127.0.0.1:9',
    slackEnabled: false, discordEnabled: false, socialDataEnabled: false, xPostingEnabled: false,
  }));
  const good = Buffer.from(JSON.stringify({
    version: 4, savedAt: '2026-08-20T12:00:00.000Z',
    agents: [agent('e2e-kept-a', 'Builder', project), agent('e2e-kept-b', 'Reviewer', project)],
  }, null, 2));
  const cut = good.subarray(0, Math.floor(good.length * 0.7)); // The first agent whole, half of the second.
  const agentsFile = path.join(dir, 'agents.json');
  fs.writeFileSync(agentsFile, cut);
  const copies = () => fs.readdirSync(dir).filter(name => name.startsWith('agents.json.unreadable-')).map(name => path.join(dir, name));
  return { home, project, good, cut, agentsFile, copies };
}

/**
 * The dialog stood in for: it keeps what it was asked and answers Close, or, once a file is handed to it, writes that
 * file as the person who puts it right would, and answers Try again.
 */
async function standInForTheDialog(app: ElectronApplication, repair?: { file: string; base64: string }) {
  return app.evaluate(({ dialog }, { dist, repair }) => {
    const g = globalThis as unknown as { __asked: Asked[] };
    g.__asked = [];
    const fs = process.mainModule!.require('fs') as typeof import('fs');
    let left = repair;
    dialog.showMessageBox = (async (...args: unknown[]) => {
      const { message = '', detail = '', buttons = [] } = (args.length > 1 ? args[1] : args[0]) as Partial<Asked>;
      g.__asked.push({ message, detail, buttons: [...buttons] });
      if (!left) return { response: 1, checkboxChecked: false };
      fs.writeFileSync(left.file, Buffer.from(left.base64, 'base64'));
      left = undefined;
      return { response: 0, checkboxChecked: false };
    }) as typeof dialog.showMessageBox;
    const win = process.mainModule!.require(`${dist}/core/window-manager.js`).getMainWindow() as
      { webContents: { getURL(): string; isLoading(): boolean } } | null;
    return { loadedBefore: Boolean(win && win.webContents.getURL() !== '' && !win.webContents.isLoading()) };
  }, { dist: DIST, repair });
}
const asked = (app: ElectronApplication) => app.evaluate(() => (globalThis as unknown as { __asked: Asked[] }).__asked);

const listed = (page: Page) => page.evaluate(() => window.electronAPI!.agent.list().then(list => list.map(a => a.id).sort()))
  .catch((error: Error) => `the page: ${error.message}`); // While it reloads.

async function launch(home: string, base: number, repair?: { file: string; base64: string }) {
  const app = await launchSandboxed(electron, home, {
    env: { NODE_ENV: 'development', DOROTHY_DEV_URL: DEV_URL, DOROTHY_API_PORT: apiPort(base), DOROTHY_E2E: '1' },
  });
  const { loadedBefore } = await standInForTheDialog(app, repair);
  expect(loadedBefore, 'the window had loaded before the dialog was stood in for').toBe(false);
  const page = await app.firstWindow();
  const errors: string[] = [];
  listenForErrors(page, errors);
  await markWhatsNewSeen(page, WHATS_NEW_STORAGE_KEY, String(LATEST_RELEASE.id));
  await page.setViewportSize({ width: 1440, height: 900 });
  return { app, page, errors };
}

test('tars leaves a list of agents it could not read as it was, says so, and reads it once it is put right', async () => {
  test.setTimeout(300_000);
  const s = seed();
  const values: Record<string, unknown> = { cutBytes: s.cut.length, goodBytes: s.good.length };
  const keep = (more: Record<string, unknown>) => { Object.assign(values, more); recordValues(values); };
  const bytes = () => fs.readFileSync(s.agentsFile);
  let app: ElectronApplication | undefined;
  try {
    const first = await launch(s.home, 31500);
    app = first.app;
    // The window up and its list asked for: the launch's save, made before any page answers, has run.
    await expect.poll(() => listed(first.page), { timeout: 90_000 }).toEqual([]);
    await first.page.waitForLoadState('load');
    keep({ afterTheStart: { bytes: bytes().length, asBefore: bytes().equals(s.cut) } });
    expect(bytes().equals(s.cut), 'agents.json after the start').toBe(true);

    await expect.poll(() => asked(first.app), { timeout: 60_000 }).toHaveLength(1);
    const [dialog] = await asked(first.app);
    const copies = s.copies();
    keep({ dialog, copies: copies.map(c => path.basename(c)) });
    expect(copies).toHaveLength(1);
    expect(dialog).toEqual({
      message: 'Tars could not read your agents',
      detail: `The file agents.json is damaged. Nothing was erased, and Tars will not write over it.\n\nA copy is kept here: ${copies[0]}`,
      buttons: ['Try again', 'Close'],
    });
    expect(fs.readFileSync(copies[0]).equals(s.cut)).toBe(true);

    const create = await first.page.evaluate(projectPath => window.electronAPI!.agent.create({ projectPath, skills: [], name: 'Made while unread' })
      .then(() => 'created', (error: Error) => error.message), s.project);
    keep({ create });
    expect(create).toContain('Tars could not read your agents: agents.json is damaged.');
    await stepShot(first.page, '01-started-on-a-damaged-file');

    await first.app.close();
    app = undefined;
    keep({ afterTheQuit: { bytes: bytes().length, asBefore: bytes().equals(s.cut) }, firstErrors: first.errors });
    expect(bytes().equals(s.cut), 'agents.json after the quit').toBe(true);

    const second = await launch(s.home, 31501, { file: s.agentsFile, base64: s.good.toString('base64') });
    app = second.app;
    await expect.poll(() => listed(second.page), { timeout: 90_000 }).toEqual(['e2e-kept-a', 'e2e-kept-b']);
    await expect.poll(() => (JSON.parse(bytes().toString()) as { savedAt: string }).savedAt, { timeout: 30_000 }).not.toBe('2026-08-20T12:00:00.000Z');
    const saved = (JSON.parse(bytes().toString()) as { agents: { id: string }[] }).agents.map(a => a.id).sort();
    await second.page.waitForLoadState('load');
    await stepShot(second.page, '02-read-after-try-again');
    const dialogs = (await asked(second.app)).length;
    keep({ afterTryAgain: { saved, dialogs, copies: s.copies().length }, secondErrors: second.errors });
    expect(saved).toEqual(['e2e-kept-a', 'e2e-kept-b']);
    expect(dialogs, 'said once, and not again once read').toBe(1);
    expect(s.copies(), 'the same bytes are copied once').toEqual(copies);
    expect([...first.errors, ...second.errors]).toEqual([]);
  } finally {
    await app?.close();
    await removeHome(s.home);
  }
});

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
 * 1. the window says so: what could not be read, that Tars will not write over it, Try again, Show the file and Close;
 * 2. creating an agent is refused, with why;
 * 3. agents.json is byte for byte as it was once the window has loaded and after Tars has quit, and a copy is beside it;
 *    so is the file of the tasks that wait for the agents (~/.tars-private/agent-queues.json);
 * 4. at the next start, Show the file opens its folder and the dialog is still there; the file is put right, Try again
 *    is pressed: both agents are listed and saved again, the waiting task is back in its agent's line, and an agent
 *    marked a chat's that no chat names loses the mark, as at any start (services/chat-runners.ts);
 * 5. a start on a damaged file with a good backup lists the backup's agents and says so, once, with the damaged file.
 *
 * Red on the train before the fix (ccdd8517a3): the launch's save writes an empty list over the file, nothing is said.
 * Red with the queues taken back on the empty list (the fix's first head, c64295fcd4): the waiting task is cancelled as
 * its agent gone, and its file written without it.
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
/** What the stand-in answers, and the file the person puts right just before. */
type Answer = { response: number; repair?: { file: string; base64: string } };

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
    agents: [agent('e2e-kept-a', 'Builder', project), { ...agent('e2e-kept-b', 'Reviewer', project), kind: 'chat', chatId: 'no-such-chat' }],
  }, null, 2));
  const cut = good.subarray(0, Math.floor(good.length * 0.7)); // The first agent whole, half of the second.
  const agentsFile = path.join(dir, 'agents.json');
  fs.writeFileSync(agentsFile, cut);
  const copies = () => fs.readdirSync(dir).filter(name => name.startsWith('agents.json.unreadable-')).map(name => path.join(dir, name));
  // A task the first agent had waiting when Tars last quit (services/agent-queues.ts).
  const queuesFile = path.join(home, '.tars-private', 'agent-queues.json');
  const queues = Buffer.from(`${JSON.stringify({
    version: 1,
    items: [{ ref: 't-e2ekept', agentId: 'e2e-kept-a', title: 'Ship the release notes', queuedAt: Date.parse('2026-08-20T11:00:00.000Z'), how: 'task', replay: { kind: 'run-task', task: 'Ship the release notes' } }],
    paused: {},
  }, null, 2)}\n`);
  fs.mkdirSync(path.dirname(queuesFile), { recursive: true, mode: 0o700 });
  fs.writeFileSync(queuesFile, queues, { mode: 0o600 });
  return { home, project, good, cut, agentsFile, copies, queuesFile, queues };
}

/** The dialog and the folder's window stood in for: what each was asked. Its answers in order, then its last button. */
async function standInForTheDialog(app: ElectronApplication, answers: Answer[]) {
  return app.evaluate(({ dialog, shell }, { dist, answers }) => {
    const g = globalThis as unknown as { __asked: Asked[]; __shown: string[] };
    g.__asked = [];
    g.__shown = [];
    shell.showItemInFolder = ((file: string) => { g.__shown.push(file); }) as typeof shell.showItemInFolder;
    const fs = process.mainModule!.require('fs') as typeof import('fs');
    dialog.showMessageBox = (async (...args: unknown[]) => {
      const { message = '', detail = '', buttons = [] } = (args.length > 1 ? args[1] : args[0]) as Partial<Asked>;
      g.__asked.push({ message, detail, buttons: [...buttons] });
      const answer = answers.shift() ?? { response: buttons.length - 1 };
      if (answer.repair) fs.writeFileSync(answer.repair.file, Buffer.from(answer.repair.base64, 'base64'));
      return { response: answer.response, checkboxChecked: false };
    }) as typeof dialog.showMessageBox;
    const win = process.mainModule!.require(`${dist}/core/window-manager.js`).getMainWindow() as
      { webContents: { getURL(): string; isLoading(): boolean } } | null;
    return { loadedBefore: Boolean(win && win.webContents.getURL() !== '' && !win.webContents.isLoading()) };
  }, { dist: DIST, answers });
}
const asked = (app: ElectronApplication) => app.evaluate(() => (globalThis as unknown as { __asked: Asked[] }).__asked);
const shown = (app: ElectronApplication) => app.evaluate(() => (globalThis as unknown as { __shown: string[] }).__shown);
/** The tasks that wait in the live main process: each one's id and agent. */
const inLine = (app: ElectronApplication) => app.evaluate((_e, dist) => {
  const { oneTaskQueue } = process.mainModule!.require(`${dist}/core/one-task.js`) as
    { oneTaskQueue: { snapshot(): { items: { ref: string; agentId: string }[] } } };
  return oneTaskQueue.snapshot().items.map(item => [item.ref, item.agentId]);
}, DIST);

const listed = (page: Page) => page.evaluate(() => window.electronAPI!.agent.list().then(list => list.map(a => a.id).sort()))
  .catch((error: Error) => `the page: ${error.message}`); // While it reloads.

async function launch(home: string, base: number, answers: Answer[] = []) {
  const app = await launchSandboxed(electron, home, {
    env: { NODE_ENV: 'development', DOROTHY_DEV_URL: DEV_URL, DOROTHY_API_PORT: apiPort(base), DOROTHY_E2E: '1' },
  });
  const { loadedBefore } = await standInForTheDialog(app, answers);
  expect(loadedBefore, 'the window had loaded before the dialog was stood in for').toBe(false);
  const page = await app.firstWindow();
  const errors: string[] = [];
  listenForErrors(page, errors);
  await markWhatsNewSeen(page, WHATS_NEW_STORAGE_KEY, String(LATEST_RELEASE.id));
  await page.setViewportSize({ width: 1440, height: 900 });
  return { app, page, errors };
}

test('tars leaves a list of agents it could not read as it was, says so, and reads it once it is put right', async () => {
  test.setTimeout(420_000);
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
      detail: 'The file is damaged. Tars will not write over it.',
      buttons: ['Try again', 'Show the file', 'Close'],
    });
    expect(fs.readFileSync(copies[0]).equals(s.cut)).toBe(true);

    const create = await first.page.evaluate(projectPath => window.electronAPI!.agent.create({ projectPath, skills: [], name: 'Made while unread' })
      .then(() => 'created', (error: Error) => error.message), s.project);
    keep({ create });
    expect(create).toContain('Tars could not read your agents: the file is damaged. No agent can be created until they can be read.');
    await stepShot(first.page, '01-started-on-a-damaged-file');

    await first.app.close();
    app = undefined;
    keep({ afterTheQuit: { bytes: bytes().length, asBefore: bytes().equals(s.cut) }, firstErrors: first.errors });
    expect(bytes().equals(s.cut), 'agents.json after the quit').toBe(true);
    const queues = fs.readFileSync(s.queuesFile);
    keep({ queuesAfterTheQuit: { bytes: queues.length, asBefore: queues.equals(s.queues) } });
    expect(queues.equals(s.queues), 'the waiting tasks after the quit').toBe(true);

    const second = await launch(s.home, 31501, [
      { response: 1 },
      { response: 0, repair: { file: s.agentsFile, base64: s.good.toString('base64') } },
    ]);
    app = second.app;
    await expect.poll(() => listed(second.page), { timeout: 90_000 }).toEqual(['e2e-kept-a', 'e2e-kept-b']);
    await expect.poll(() => (JSON.parse(bytes().toString()) as { savedAt: string }).savedAt, { timeout: 30_000 }).not.toBe('2026-08-20T12:00:00.000Z');
    const onDisk = () => (JSON.parse(bytes().toString()) as { agents: { id: string; kind?: string }[] }).agents;
    await expect.poll(() => onDisk().map(a => a.kind ?? 'none'), { timeout: 30_000 }).toEqual(['none', 'none']);
    const saved = onDisk().map(a => a.id).sort();
    await second.page.waitForLoadState('load');
    await stepShot(second.page, '02-read-after-try-again');
    const dialogs = (await asked(second.app)).length;
    const folders = await shown(second.app);
    const waiting = await inLine(second.app);
    keep({ afterTryAgain: { saved, dialogs, waiting, folders: folders.map(f => path.basename(f)), copies: s.copies().length }, secondErrors: second.errors });
    expect(saved).toEqual(['e2e-kept-a', 'e2e-kept-b']);
    expect(folders, 'the folder opened on the damaged file').toEqual(copies);
    expect(dialogs, 'still there after Show the file, and not once read').toBe(2);
    expect(waiting, 'the waiting task back in its agent\'s line').toEqual([['t-e2ekept', 'e2e-kept-a']]);
    expect(s.copies(), 'the same bytes are copied once').toEqual(copies);
    await second.app.close();
    app = undefined;

    // Damaged again, with the backup the run before made.
    fs.writeFileSync(s.agentsFile, s.cut);
    const third = await launch(s.home, 31502, [{ response: 0 }]);
    app = third.app;
    await expect.poll(() => listed(third.page), { timeout: 90_000 }).toEqual(['e2e-kept-a', 'e2e-kept-b']);
    await expect.poll(() => shown(third.app), { timeout: 60_000 }).toEqual(copies);
    await third.page.reload({ waitUntil: 'load' });
    await expect.poll(() => listed(third.page), { timeout: 60_000 }).toEqual(['e2e-kept-a', 'e2e-kept-b']);
    const said = await asked(third.app);
    keep({ backupUsed: said, thirdErrors: third.errors });
    expect(said, 'once a start').toEqual([{
      message: 'Tars could not read your agents and used its backup. Your latest changes may be missing.',
      detail: '',
      buttons: ['Show the damaged file', 'Close'],
    }]);
    expect([...first.errors, ...second.errors, ...third.errors]).toEqual([]);
  } finally {
    await app?.close();
    await removeHome(s.home);
  }
});

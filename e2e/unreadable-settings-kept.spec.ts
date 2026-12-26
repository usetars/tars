import { test, expect, _electron as electron, type ElectronApplication, type Page } from '@playwright/test';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { LATEST_RELEASE, WHATS_NEW_STORAGE_KEY } from '@/data/changelog';
import { cutInTheMiddle, empty, heldByAnotherProgram, onWindows, refuseToRead } from '../__tests__/setup/unread-files';
import { launchSandboxed, listenForErrors, markWhatsNewSeen, recordValues, stepShot, removeHome } from './fixture.mjs';
import { DEV_URL, apiPort } from './ports.mjs';

/**
 * Settings and keys Tars cannot read are never written over, and come back (utils/kept-file.ts).
 *
 * The real app on a sandbox HOME with settings and invented keys, whose two files cannot be read at the start: their
 * rights refused on macOS and Linux, held open by another process on Windows. The spec fails there if they still read.
 * How it fails, written before the code (2026-12-26):
 * 1. the start, or a setting changed then, writes over either file;
 * 2. the setting changed then is said saved, or its refusal gives no reason;
 * 3. once the files read again, the window goes on showing a new install's settings, or no key;
 * 4. the setting changed meanwhile is lost, or takes the others' place;
 * 5. after a restart, a setting or a key is missing, or a key is in app-settings.json.
 * And one of the two files cut in the middle, or emptied, on the disk before the start, the other whole:
 * 6. Tars does not open;
 * 7. it writes over the file with no copy, or a copy that is not byte for byte what was there, or the copy is gone after
 *    a restart;
 * 8. the other file loses anything, or what is changed or pasted then is not kept.
 * And, with neither file readable at the start:
 * 9. a tool server of the person's (`tasmania`), its option on and its program away for now (a disk not mounted), leaves
 *    a CLI's settings, as if its option was off.
 * Each case first proves its file is what it says (unread-files.ts), and the refused one is read again just before it is
 * judged: a run whose account reads everything (root, an administrator) is red, never green.
 * The artefact: values.json, the screenshots, and with E2E_TRACE=on the app's trace. No key is recorded in values.json.
 * Run it: npx tsc -p electron/tsconfig.json, then npx playwright test e2e/unreadable-settings-kept.spec.ts
 */

const PORT = 31731;
const KEYS = { mimoApiKey: 'sk-e2e-invented-mimo-key', openRouterApiKey: 'sk-e2e-invented-router-key' };
const AWAY = '/tars-e2e-disk-not-mounted';
// The first and tasmaniaEnabled are the other way round in a new install.
const SETTINGS = {
  tasmaniaEnabled: true, tasmaniaServerPath: `${AWAY}/tasmania/dist/index.js`,
  notificationsEnabled: false, autoStartAgentsOnLaunch: false, ollamaBaseUrl: 'http://127.0.0.1:9',
  slackEnabled: false, discordEnabled: false, socialDataEnabled: false, xPostingEnabled: false,
};

/** Whether this account still cannot read `file`. */
const refused = (file: string) => { try { fs.readFileSync(file); return false; } catch { return true; } };

/** The setting read back in the window, and whether each key is set; null while the page reloads. */
const shownIn = (page: Page) => page.evaluate(async () => {
  const s = await window.electronAPI!.appSettings!.get();
  return { notificationsEnabled: s.notificationsEnabled, notifyOnComplete: s.notifyOnComplete, mimo: !!s.secretsSet?.mimoApiKey, openRouter: !!s.secretsSet?.openRouterApiKey };
}).catch(() => null);

/** A sandbox with the settings and the invented keys, and Tars started on it, its page errors in `errors`. */
function sandbox() {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'dorothy-e2e-unreadable-'));
  const settingsFile = path.join(home, '.tars', 'app-settings.json');
  const keysFile = path.join(home, '.tars-private', 'settings-secrets.json');
  fs.mkdirSync(path.dirname(settingsFile), { recursive: true });
  fs.mkdirSync(path.dirname(keysFile), { recursive: true, mode: 0o700 });
  fs.writeFileSync(path.join(home, '.tars', 'agents.json'), '[]');
  fs.writeFileSync(settingsFile, JSON.stringify(SETTINGS), { mode: 0o600 });
  fs.writeFileSync(keysFile, JSON.stringify(KEYS), { mode: 0o600 });
  const errors: string[] = [];
  const launch = async () => {
    const app = await launchSandboxed(electron, home, {
      // The fixture would read app-settings.json itself, for the endpoints a spec seeds: there is none here.
      ownerApprovedSeed: false,
      env: { NODE_ENV: 'development', DOROTHY_DEV_URL: DEV_URL, DOROTHY_API_PORT: apiPort(PORT), DOROTHY_E2E: '1' },
    });
    const page = await app.firstWindow();
    listenForErrors(page, errors);
    await markWhatsNewSeen(page, WHATS_NEW_STORAGE_KEY, String(LATEST_RELEASE.id));
    await page.setViewportSize({ width: 1440, height: 900 });
    return { app, page };
  };
  return { home, settingsFile, keysFile, errors, launch };
}
const json = (file: string) => JSON.parse(fs.readFileSync(file, 'utf8')) as Record<string, unknown>;

async function unreadable(file: string): Promise<() => Promise<void>> {
  if (onWindows) return heldByAnotherProgram(file);
  const giveBack = refuseToRead(file);
  return async () => giveBack();
}

test('settings and keys tars cannot read at the start are left as they are, and come back with the setting changed meanwhile', async () => {
  test.setTimeout(300_000);
  const { home, settingsFile, keysFile, errors, launch } = sandbox();
  const claudeFile = path.join(home, '.claude.json');
  fs.writeFileSync(claudeFile, JSON.stringify({ mcpServers: {
    'dorothy-world': { type: 'stdio', command: 'node', args: [`${AWAY}/mcp-world/dist/bundle.js`], env: {} },
    tasmania: { type: 'stdio', command: 'node', args: [SETTINGS.tasmaniaServerPath], env: {} },
  } }), { mode: 0o600 });
  /** What tells a file written again from one left alone, without reading it. */
  const mark = (file: string) => { const s = fs.statSync(file); return { id: s.ino, size: s.size, at: s.mtimeMs }; };
  const marks = () => ({ settings: mark(settingsFile), keys: mark(keysFile) });
  const values: Record<string, unknown> = {};
  const keep = (more: Record<string, unknown>) => { Object.assign(values, more); recordValues(values); };

  const holds: Array<() => Promise<void>> = [];
  const giveBack = async () => { for (const letGo of holds.splice(0)) await letGo(); };
  let app: ElectronApplication | undefined;
  try {
    const before = marks();
    for (const file of [settingsFile, keysFile]) holds.push(await unreadable(file));

    const first = await launch();
    app = first.app;
    await expect.poll(() => shownIn(first.page), { timeout: 90_000 }).toMatchObject({ notificationsEnabled: true, mimo: false, openRouter: false });
    const newInstall = (await shownIn(first.page))!;
    // 1, 2. A setting changed while neither file can be read: refused, with the reason.
    const changed = !newInstall.notifyOnComplete;
    const answer = await first.page.evaluate(value => window.electronAPI!.appSettings!.save({ notifyOnComplete: value }), changed);
    const stillRefused = { settings: refused(settingsFile), keys: refused(keysFile) };
    keep({ whileUnread: { shown: newInstall, answer, stillRefused, before, after: marks() } });
    expect(stillRefused, 'the files read: what follows proves nothing').toEqual({ settings: true, keys: true });
    expect(answer.success).toBe(false);
    expect(answer.error).toContain('cannot read app-settings.json');
    expect(marks(), 'a file nobody could read was written').toEqual(before);
    await stepShot(first.page, '01-while-unread');
    // 9. Both would go in one write: once dorothy-world is out, the start has looked at tasmania too.
    const servers = () => Object.keys(json(claudeFile).mcpServers as object);
    await expect.poll(servers, { timeout: 60_000 }).not.toContain('dorothy-world');
    keep({ serversLeft: servers() });
    expect(servers(), 'taken out though its option was not known').toContain('tasmania');

    // 3, 4. The files read again: no restart, nothing pressed.
    await giveBack();
    const all = { notificationsEnabled: false, notifyOnComplete: changed, mimo: true, openRouter: true };
    await expect.poll(() => shownIn(first.page), { timeout: 60_000 }).toEqual(all);
    await expect.poll(() => json(settingsFile).notifyOnComplete, { timeout: 15_000 }).toBe(changed);
    await first.page.waitForLoadState('load');
    keep({ onceRead: { shown: await shownIn(first.page), settings: json(settingsFile), keys: Object.keys(json(keysFile)).sort() } });
    expect(json(settingsFile)).toMatchObject({ ...SETTINGS, notifyOnComplete: changed });
    expect(json(keysFile)).toEqual(KEYS);
    await stepShot(first.page, '02-once-read');
    await app.close();
    app = undefined;

    // 5. Tars started again.
    const second = await launch();
    app = second.app;
    await expect.poll(() => shownIn(second.page), { timeout: 90_000 }).toEqual(all);
    const plain = fs.readFileSync(settingsFile, 'utf8');
    keep({ afterARestart: { shown: await shownIn(second.page), settings: JSON.parse(plain) }, pageErrors: errors });
    expect(json(settingsFile)).toMatchObject({ ...SETTINGS, notifyOnComplete: changed });
    expect(json(keysFile)).toEqual(KEYS);
    for (const key of Object.values(KEYS)) expect(plain).not.toContain(key);
    await stepShot(second.page, '03-after-a-restart');
    expect(errors, errors.join('\n')).toEqual([]);
  } finally {
    await giveBack();
    await app?.close().catch(() => { /* gone */ });
    await removeHome(home);
  }
});

for (const [what, damage] of [['cut in the middle', cutInTheMiddle], ['of 0 byte', empty]] as const) {
  for (const which of ['settings', 'keys'] as const) {
    test(`the ${which} ${what}: tars opens, the exact copy is kept, and nothing else is lost`, async () => {
      test.setTimeout(300_000);
      const { home, settingsFile, keysFile, errors, launch } = sandbox();
      const file = which === 'settings' ? settingsFile : keysFile;
      const privateDir = path.dirname(keysFile);
      /** The copies of the damaged file, in the private folder for both. */
      const copies = () => fs.readdirSync(privateDir).filter(n => n.startsWith(`${path.basename(file)}.unreadable-`));
      const values: Record<string, unknown> = {};
      const keep = (more: Record<string, unknown>) => { Object.assign(values, more); recordValues(values); };
      let app: ElectronApplication | undefined;
      try {
        // Real bytes on the disk, proven not to parse: the helper throws otherwise.
        const bytes = damage(file);
        const first = await launch();
        app = first.app;
        // 6. Tars opens, with what the whole file holds.
        const whole = which === 'settings' ? { mimo: true, openRouter: true } : { notificationsEnabled: false, mimo: false, openRouter: false };
        await expect.poll(() => shownIn(first.page), { timeout: 90_000 }).toMatchObject(whole);
        const opened = (await shownIn(first.page))!;
        await stepShot(first.page, '01-opened');

        // 7, 8. A setting changed and a key pasted, one no service is asked about: both saved, once the damaged bytes are
        // in a copy.
        const changed = !opened.notifyOnComplete;
        const setting = await first.page.evaluate(value => window.electronAPI!.appSettings!.save({ notifyOnComplete: value }), changed);
        const pasted = await first.page.evaluate(() => window.electronAPI!.secrets!.set('jiraApiToken', 'e2e-invented-jira-token'));
        const keysThen = { ...(which === 'settings' ? KEYS : {}), jiraApiToken: 'e2e-invented-jira-token' };
        const settingsThen = { ...(which === 'settings' ? {} : SETTINGS), notifyOnComplete: changed };
        const judge = (when: string) => {
          const found = copies();
          const same = found.map(n => fs.readFileSync(path.join(privateDir, n)).equals(bytes));
          keep({ [when]: { damagedBytes: bytes.length, setting, pasted: pasted.success, copies: found, sameBytes: same, settings: json(settingsFile), keys: Object.keys(json(keysFile)).sort() } });
          expect(same, `${when}: one copy, byte for byte`).toEqual([true]);
          expect(json(settingsFile), when).toMatchObject(settingsThen);
          expect(json(keysFile), when).toEqual(keysThen);
        };
        expect(setting).toMatchObject({ success: true });
        expect(pasted).toMatchObject({ success: true });
        judge('onceChanged');
        await app.close();
        app = undefined;

        // 7, 8. The same after a restart, and the window shows it.
        const second = await launch();
        app = second.app;
        await expect.poll(() => shownIn(second.page), { timeout: 90_000 }).toMatchObject({ ...whole, notifyOnComplete: changed });
        judge('afterARestart');
        await stepShot(second.page, '02-after-a-restart');
        keep({ pageErrors: errors });
        expect(errors, errors.join('\n')).toEqual([]);
      } finally {
        await app?.close().catch(() => { /* gone */ });
        await removeHome(home);
      }
    });
  }
}

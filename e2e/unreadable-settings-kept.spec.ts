import { test, expect, _electron as electron, type ElectronApplication, type Page } from '@playwright/test';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { LATEST_RELEASE, WHATS_NEW_STORAGE_KEY } from '@/data/changelog';
import { heldByAnotherProgram, onWindows, refuseToRead } from '../__tests__/setup/unread-files';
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
 * The artefact: values.json, the screenshots, and with E2E_TRACE=on the app's trace. No key is recorded in values.json.
 * Run it: npx tsc -p electron/tsconfig.json, then npx playwright test e2e/unreadable-settings-kept.spec.ts
 */

const PORT = 31731;
const KEYS = { mimoApiKey: 'sk-e2e-invented-mimo-key', openRouterApiKey: 'sk-e2e-invented-router-key' };
// The first is the other way round in a new install.
const SETTINGS = {
  notificationsEnabled: false, autoStartAgentsOnLaunch: false, ollamaBaseUrl: 'http://127.0.0.1:9',
  slackEnabled: false, discordEnabled: false, socialDataEnabled: false, xPostingEnabled: false,
};

async function unreadable(file: string): Promise<() => Promise<void>> {
  if (onWindows) return heldByAnotherProgram(file);
  const giveBack = refuseToRead(file);
  return async () => giveBack();
}

test('settings and keys tars cannot read at the start are left as they are, and come back with the setting changed meanwhile', async () => {
  test.setTimeout(300_000);
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'dorothy-e2e-unreadable-'));
  const settingsFile = path.join(home, '.tars', 'app-settings.json');
  const keysFile = path.join(home, '.tars-private', 'settings-secrets.json');
  fs.mkdirSync(path.dirname(settingsFile), { recursive: true });
  fs.mkdirSync(path.dirname(keysFile), { recursive: true, mode: 0o700 });
  fs.writeFileSync(path.join(home, '.tars', 'agents.json'), '[]');
  fs.writeFileSync(settingsFile, JSON.stringify(SETTINGS), { mode: 0o600 });
  fs.writeFileSync(keysFile, JSON.stringify(KEYS), { mode: 0o600 });

  const json = (file: string) => JSON.parse(fs.readFileSync(file, 'utf8')) as Record<string, unknown>;
  /** What tells a file written again from one left alone, without reading it. */
  const mark = (file: string) => { const s = fs.statSync(file); return { id: s.ino, size: s.size, at: s.mtimeMs }; };
  const marks = () => ({ settings: mark(settingsFile), keys: mark(keysFile) });
  const values: Record<string, unknown> = {};
  const keep = (more: Record<string, unknown>) => { Object.assign(values, more); recordValues(values); };
  const errors: string[] = [];

  const launch = async () => {
    const app = await launchSandboxed(electron, home, {
      env: { NODE_ENV: 'development', DOROTHY_DEV_URL: DEV_URL, DOROTHY_API_PORT: apiPort(PORT), DOROTHY_E2E: '1' },
    });
    const page = await app.firstWindow();
    listenForErrors(page, errors);
    await markWhatsNewSeen(page, WHATS_NEW_STORAGE_KEY, String(LATEST_RELEASE.id));
    await page.setViewportSize({ width: 1440, height: 900 });
    return { app, page };
  };
  /** What the window is given of the settings; null while the page reloads. */
  const shown = (page: Page) => page.evaluate(async () => {
    const s = await window.electronAPI!.appSettings!.get();
    return { notificationsEnabled: s.notificationsEnabled, notifyOnComplete: s.notifyOnComplete, mimo: !!s.secretsSet?.mimoApiKey, openRouter: !!s.secretsSet?.openRouterApiKey };
  }).catch(() => null);

  const holds: Array<() => Promise<void>> = [];
  const giveBack = async () => { for (const letGo of holds.splice(0)) await letGo(); };
  let app: ElectronApplication | undefined;
  try {
    const before = marks();
    for (const file of [settingsFile, keysFile]) holds.push(await unreadable(file));

    const first = await launch();
    app = first.app;
    await expect.poll(() => shown(first.page), { timeout: 90_000 }).toMatchObject({ notificationsEnabled: true, mimo: false, openRouter: false });
    const newInstall = (await shown(first.page))!;
    // 1, 2. A setting changed while neither file can be read: refused, with the reason.
    const changed = !newInstall.notifyOnComplete;
    const answer = await first.page.evaluate(value => window.electronAPI!.appSettings!.save({ notifyOnComplete: value }), changed);
    keep({ whileUnread: { shown: newInstall, answer, before, after: marks() } });
    expect(answer.success).toBe(false);
    expect(answer.error).toContain('cannot read app-settings.json');
    expect(marks(), 'a file nobody could read was written').toEqual(before);
    await stepShot(first.page, '01-while-unread');

    // 3, 4. The files read again: no restart, nothing pressed.
    await giveBack();
    const all = { notificationsEnabled: false, notifyOnComplete: changed, mimo: true, openRouter: true };
    await expect.poll(() => shown(first.page), { timeout: 60_000 }).toEqual(all);
    await expect.poll(() => json(settingsFile).notifyOnComplete, { timeout: 15_000 }).toBe(changed);
    await first.page.waitForLoadState('load');
    keep({ onceRead: { shown: await shown(first.page), settings: json(settingsFile), keys: Object.keys(json(keysFile)).sort() } });
    expect(json(settingsFile)).toMatchObject({ ...SETTINGS, notifyOnComplete: changed });
    expect(json(keysFile)).toEqual(KEYS);
    await stepShot(first.page, '02-once-read');
    await app.close();
    app = undefined;

    // 5. Tars started again.
    const second = await launch();
    app = second.app;
    await expect.poll(() => shown(second.page), { timeout: 90_000 }).toEqual(all);
    const plain = fs.readFileSync(settingsFile, 'utf8');
    keep({ afterARestart: { shown: await shown(second.page), settings: JSON.parse(plain) }, pageErrors: errors });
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

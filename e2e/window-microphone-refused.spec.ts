import { test, expect, _electron as electron, type ElectronApplication } from '@playwright/test';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { launchSandboxed, recordValues, removeHome, stepShot } from './fixture.mjs';
import { DEV_URL, apiPort } from './ports.mjs';

/**
 * Tars's own window gets no microphone (the Audit's M2 on #965). A signed Tars carries the microphone entitlement
 * since 18/12, for the agents' CLIs; Electron grants every permission a session has no handler for, so a page of
 * Tars could have opened the microphone once the owner allowed Tars. hardenWindow now answers the session's
 * requests and checks by an allowlist holding the clipboard's writing alone (electron/core/window-permissions.ts).
 *
 * The real app on a sandbox HOME, its main window. Asserted, from the page itself:
 * 1. navigator.permissions.query({ name: 'microphone' }) and ({ name: 'camera' }) answer "denied";
 * 2. getUserMedia({ audio: true }) is refused, never a stream (NotAllowedError; NotFoundError on a machine with no microphone);
 * 3. navigator.clipboard.writeText still resolves (every Copy button uses it).
 * Red on e104fbad8e (no handler): 1 reads "granted" (Electron's default check) or "prompt".
 * The artefact: values.json (each answer) and the screenshot.
 */

test('the window of Tars is refused the microphone, and keeps the clipboard', async () => {
  test.setTimeout(2 * 60_000);
  const home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'dorothy-e2e-window-mic-')));
  const dir = path.join(home, '.tars');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'app-settings.json'), JSON.stringify({ autoStartAgentsOnLaunch: false, ollamaBaseUrl: 'http://127.0.0.1:9' }));
  const port = apiPort(31692);
  const values: Record<string, unknown> = {};
  let app: ElectronApplication | undefined;
  try {
    app = await launchSandboxed(electron, home, { env: { NODE_ENV: 'development', DOROTHY_DEV_URL: DEV_URL, DOROTHY_API_PORT: port, DOROTHY_E2E: '1' } });
    const page = await app.firstWindow();
    await page.goto(`${DEV_URL}/settings`, { waitUntil: 'domcontentloaded' });
    // writeText needs a focused document.
    await app.evaluate(({ BrowserWindow }) => { const w = BrowserWindow.getAllWindows()[0]; w.show(); w.focus(); w.webContents.focus(); });
    const answers = await page.evaluate(async () => {
      const query = async (name: string) => {
        try { return (await navigator.permissions.query({ name: name as PermissionName })).state; } catch (e) { return `threw ${(e as Error).name}`; }
      };
      let media: string;
      try {
        const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
        stream.getTracks().forEach(t => t.stop());
        media = 'a stream';
      } catch (e) {
        media = (e as Error).name;
      }
      let clipboard: string;
      try { await navigator.clipboard.writeText('tars-e2e-clipboard'); clipboard = 'written'; } catch (e) { clipboard = `threw ${(e as Error).name}`; }
      return { microphone: await query('microphone'), camera: await query('camera'), getUserMedia: media, clipboard };
    });
    Object.assign(values, answers);
    recordValues(values);
    await stepShot(page, 'window-microphone-refused');
    expect.soft(answers.microphone, 'the window may use the microphone').toBe('denied');
    expect.soft(answers.camera, 'the window may use the camera').toBe('denied');
    // NotAllowedError where the machine has a microphone; NotFoundError on one with none (the VM, run b5-mic-1): never a stream.
    expect.soft(answers.getUserMedia, 'getUserMedia gave a stream').not.toBe('a stream');
    expect.soft(answers.clipboard, 'the clipboard can no longer be written').toBe('written');
  } finally {
    await app?.close();
    await removeHome(home);
  }
});

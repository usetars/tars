import { test, expect, _electron as electron, type ElectronApplication, type Page } from '@playwright/test';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import * as http from 'http';
import * as zlib from 'zlib';
import type { AddressInfo } from 'net';
import { launchSandboxed, recordValues, removeHome } from './fixture.mjs';
import { DEV_URL, apiPort } from './ports.mjs';

/**
 * Error reports to Tars Cloud's GlitchTip, on by default, with one switch to cut them off (BAC-1034, part 1).
 *
 * How it fails, written before the code (2026-12-20):
 * 1. A fresh settings file without `errorReportsEnabled` does not report on, or errorReports:get does not say so.
 * 2. An uncaught exception in main reaches the fake GlitchTip with a field outside the whitelist, or with the home
 *    path, the host name, the user name, a planted key or a quoted prompt in it.
 * 3. A non-boolean is accepted by errorReports:set, or turning the switch off is not kept in app-settings.json.
 * 4. With the switch off, another uncaught exception still leaves.
 *
 * The artefact: values.json with the raw envelopes, the parsed events and every answer.
 */

type Exception = { type?: string; value?: string; mechanism?: { type?: string; handled?: boolean } };
type Event = {
  event_id?: string;
  timestamp?: number;
  platform?: string;
  level?: string;
  release?: string;
  exception?: { values?: Exception[] };
  tags?: { process?: string; kind?: string };
  contexts?: { os?: Record<string, unknown>; runtime?: Record<string, unknown>; tars?: Record<string, unknown> };
  user?: { id?: string };
};
type Api = { electronAPI: {
  errorReports: {
    get(): Promise<{ on: boolean }>;
    set(on: boolean): Promise<{ success: boolean; on: boolean; error?: string }>;
    last(): Promise<{ at: string; kind: string; status: number } | null>;
  };
  appSettings: { get(): Promise<unknown> };
} };

const PROMPT = 'please refactor the billing module for Acme Corp';
const KEY = 'sk-ant-api03-AbCdEfGhIjKlMnOpQrStUvWxYz0123456789';

async function startFakeGlitchTip() {
  const events: Event[] = [];
  const raw: string[] = [];
  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (chunk) => chunks.push(chunk));
    req.on('end', () => {
      let body = Buffer.concat(chunks);
      if (req.headers['content-encoding'] === 'gzip') body = zlib.gunzipSync(body);
      const text = body.toString('utf8');
      raw.push(text);
      const lines = text.split('\n').filter(Boolean);
      for (let i = 1; i + 1 < lines.length; i += 2) {
        try {
          if (JSON.parse(lines[i]).type === 'event') events.push(JSON.parse(lines[i + 1]));
        } catch { /* not an event item */ }
      }
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end('{}');
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = (server.address() as AddressInfo).port;
  return {
    dsn: `http://e2epublickey@127.0.0.1:${port}/1`,
    events,
    raw,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}

function seed(home: string) {
  const project = path.join(home, 'projects', 'demo');
  const dir = path.join(home, '.tars');
  for (const folder of [project, dir]) fs.mkdirSync(folder, { recursive: true });
  const agent = {
    id: 'a1', name: 'a1', character: 'robot', provider: 'claude', status: 'idle', role: 'worker', permissionMode: 'normal',
    projectPath: project, skills: [], createdAt: '2026-12-20T08:00:00.000Z', lastActivity: '2026-12-20T08:00:00.000Z',
  };
  fs.writeFileSync(path.join(dir, 'agents.json'), JSON.stringify([agent], null, 2));
  fs.writeFileSync(path.join(dir, 'projects.json'), JSON.stringify([project]));
  fs.writeFileSync(path.join(dir, 'hermes-connection.json'), JSON.stringify({ mode: 'local', localPort: 9, authMode: 'token' }));
  // No errorReportsEnabled key: the default of a fresh installation, which BAC-1034 turns on.
  fs.writeFileSync(path.join(dir, 'app-settings.json'), JSON.stringify({
    autoStartAgentsOnLaunch: false,
    ollamaBaseUrl: 'http://127.0.0.1:9',
  }));
  return { settingsFile: path.join(dir, 'app-settings.json') };
}

async function boot(home: string, dsn: string, port: number): Promise<{ app: ElectronApplication; page: Page }> {
  const app = await launchSandboxed(electron, home, {
    env: { NODE_ENV: 'development', DOROTHY_DEV_URL: DEV_URL, DOROTHY_API_PORT: String(port), DOROTHY_E2E: '1', DOROTHY_ERROR_REPORTS_DSN: dsn },
  });
  const page = await app.firstWindow();
  await page.goto(`${DEV_URL}/settings`, { waitUntil: 'domcontentloaded' });
  await page.waitForFunction(() => !!(window as unknown as Partial<Api>).electronAPI);
  return { app, page };
}

async function recordBoxes(app: ElectronApplication) {
  const ready = await app.evaluate(({ dialog }) => {
    const g = globalThis as unknown as { __e2eBoxes?: string[] };
    g.__e2eBoxes = [];
    const recorder = (title: string, content: string) => { g.__e2eBoxes!.push(`${title}: ${String(content).split('\n')[1] ?? ''}`); };
    dialog.showErrorBox = recorder;
    const viaRequire = (process as unknown as { mainModule: NodeJS.Module }).mainModule.require('electron').dialog;
    viaRequire.showErrorBox = recorder;
    viaRequire.showErrorBox('probe', 'probe\nthe recorder is in place');
    return g.__e2eBoxes.length === 1 && dialog.showErrorBox === recorder;
  });
  expect(ready, 'the box recorder is in place before anything throws in main').toBe(true);
  await app.evaluate(() => { (globalThis as unknown as { __e2eBoxes: string[] }).__e2eBoxes.length = 0; });
}

async function throwInMain(app: ElectronApplication, message: string) {
  await app.evaluate((_electron, text) => { setTimeout(() => { throw new Error(text); }, 0); }, message);
}

test('a report reaches GlitchTip with only its allowed fields, and the switch off stops the next one', async () => {
  test.setTimeout(180_000);
  const glitchtip = await startFakeGlitchTip();
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'dorothy-e2e-glitchtip-'));
  const { settingsFile } = seed(home);
  const values: Record<string, unknown> = {};
  let app: ElectronApplication | undefined;
  try {
    let page: Page;
    ({ app, page } = await boot(home, glitchtip.dsn, Number(apiPort(31517))));
    await recordBoxes(app);
    const api = <T>(fn: (a: Api['electronAPI']) => Promise<T>) => page.evaluate(`(${fn.toString()})(window.electronAPI)`) as Promise<T>;

    values.getDefault = await api((a) => a.errorReports.get());
    expect(values.getDefault).toEqual({ on: true });

    await throwInMain(app, `ENOENT: no such file ${home}/clients/acme/notes.md for "${PROMPT}" with ${KEY}`);
    await expect.poll(() => glitchtip.events.length, { timeout: 30_000, message: 'the uncaught exception reported' }).toBe(1);
    const report = glitchtip.events[0];
    values.report = report;
    values.raw = glitchtip.raw;
    expect(Object.keys(report).sort()).toEqual([
      'contexts', 'event_id', 'exception', 'level', 'platform', 'release', 'tags', 'timestamp', 'user',
    ]);
    expect(report.level).toBe('fatal');
    expect(report.tags).toEqual({ process: 'main' });
    expect(Object.keys(report.contexts ?? {}).sort()).toEqual(['os', 'runtime']);
    expect(Object.keys(report.user ?? {})).toEqual(['id']);
    const exception = report.exception?.values?.at(-1);
    expect(exception?.mechanism).toEqual(expect.objectContaining({ handled: false }));
    expect(exception?.value).toContain('~/clients/acme/notes.md');
    expect(exception?.value).toContain('"[48 characters]"');
    expect(exception?.value).toContain('sk-a[redacted]6789');
    for (const text of glitchtip.raw) {
      for (const absent of [home, os.hostname(), os.userInfo().username, KEY, PROMPT, 'clients/acme/notes.md on']) {
        expect(text, absent).not.toContain(absent);
      }
    }

    values.setInvalid = await page.evaluate(() => (window as unknown as { electronAPI: { errorReports: { set(on: unknown): Promise<unknown> } } }).electronAPI.errorReports.set('yes'));
    expect(values.setInvalid).toEqual({ success: false, on: true, error: 'on or off: true or false' });
    values.setOff = await api((a) => a.errorReports.set(false));
    expect(values.setOff).toEqual({ success: true, on: false });
    values.getOff = await api((a) => a.errorReports.get());
    expect(values.getOff).toEqual({ on: false });
    expect(JSON.parse(fs.readFileSync(settingsFile, 'utf8'))).toMatchObject({ errorReportsEnabled: false });

    const before = glitchtip.events.length;
    await throwInMain(app, 'E2E: an uncaught exception in main after the switch was turned off');
    await page.waitForTimeout(4_000);
    expect(glitchtip.events.length).toBe(before);
    values.afterOff = { raw: glitchtip.raw, events: glitchtip.events };
    recordValues(values);
  } finally {
    await app?.close().catch(() => {});
    await glitchtip.close();
    await removeHome(home);
  }
});

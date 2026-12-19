import { describe, it, expect, vi, beforeEach, afterEach, beforeAll, afterAll } from 'vitest';
import * as fs from 'node:fs';
import * as path from 'node:path';

/**
 * The shared cli-paths.json PATH file follows every cliPaths change (BAC-930).
 *
 * How it fails, written before the fix (2026-12-19):
 * F1. cliPaths:save builds fullPath from additionalPaths and defaults only: a
 *     configured CLI path (claude, gh, gws, gcloud, node, minimax...) never
 *     reaches the PATH file.
 * F2. Clearing a CLI field or removing an additional folder leaves its old
 *     directory in fullPath.
 * F3. A window save through app:saveSettings changes cliPaths in settings but
 *     does not rewrite cli-paths.json, including when a field is cleared.
 * F4. An API save through saveSettingsFromApi changes cliPaths in settings but
 *     does not rewrite cli-paths.json, including when a field is cleared.
 * F5. Windows paths are split with the host's POSIX path module:
 *     C:\tools\claude.exe yields "." instead of C:\tools, and the PATH file
 *     loses or mis-joins drive paths instead of using ";" entries.
 * F6. A missing or malformed additionalPaths crashes cliPaths:save, or drops
 *     configured CLI directories.
 * F7. A settings write that fails rewrites cli-paths.json as if it had
 *     succeeded.
 */

const { tmpHome, ipcHandlers } = vi.hoisted(() => ({
  tmpHome: process.getBuiltinModule('node:path').join(process.getBuiltinModule('node:os').tmpdir(), `tars-cli-paths-sync-${process.pid}-${Date.now()}`),
  ipcHandlers: new Map<string, (...args: unknown[]) => unknown>(),
}));

vi.mock('os', async (importOriginal) => {
  const actual = await importOriginal<typeof import('os')>();
  return { ...actual, homedir: () => tmpHome, default: { ...actual, homedir: () => tmpHome } };
});
vi.mock('node-pty', () => ({ spawn: vi.fn() }));
vi.mock('electron-updater', () => ({
  autoUpdater: {
    autoDownload: false, autoInstallOnAppQuit: true,
    on: vi.fn(), checkForUpdates: vi.fn(), downloadUpdate: vi.fn(), quitAndInstall: vi.fn(),
  },
}));
vi.mock('electron', () => ({
  app: {
    getPath: () => tmpHome, getAppPath: () => process.cwd(), isPackaged: false,
    getVersion: () => '2.1.1', getName: () => 'Tars', on: vi.fn(), whenReady: vi.fn(),
  },
  BrowserWindow: Object.assign(vi.fn(), { getAllWindows: () => [], getFocusedWindow: () => null }),
  Notification: vi.fn(),
  ipcMain: { handle: (channel: string, fn: (...args: unknown[]) => unknown) => { ipcHandlers.set(channel, fn); } },
  protocol: { handle: vi.fn(), registerSchemesAsPrivileged: vi.fn() },
  shell: { openExternal: vi.fn() },
  dialog: { showOpenDialog: vi.fn(), showMessageBox: vi.fn() },
}));

import { pinPlatform } from '../providers/win-fake-disk';
import type { AppSettings, CLIPaths } from '../../../electron/types';
import type { IpcHandlerDependencies } from '../../../electron/handlers/ipc-handlers';

const CONFIG_FILE = path.join(tmpHome, '.tars', 'cli-paths.json');
const savedEnv = new Map<string, string | undefined>();
let unpin: (() => void) | undefined;

function setEnv(values: Record<string, string | undefined>) {
  for (const [key, value] of Object.entries(values)) {
    if (!savedEnv.has(key)) savedEnv.set(key, process.env[key]);
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
}

function restoreEnv() {
  for (const [key, value] of savedEnv) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  savedEnv.clear();
}

function readConfig(): CLIPaths & { fullPath: string; updatedAt: string } {
  return JSON.parse(fs.readFileSync(CONFIG_FILE, 'utf-8'));
}

function call(channel: string, ...args: unknown[]): Promise<unknown> {
  const handler = ipcHandlers.get(channel);
  if (!handler) throw new Error(`No handler for "${channel}"`);
  return Promise.resolve(handler({}, ...args));
}

async function registerCliPaths() {
  let settings: AppSettings = {} as AppSettings;
  const mod = await import('../../../electron/handlers/cli-paths-handlers');
  mod.registerCLIPathsHandlers({
    getAppSettings: () => settings,
    setAppSettings: (next) => { settings = next; },
    saveAppSettings: () => {},
  });
  return { getSettings: () => settings };
}

function windowDeps(getSettings: () => AppSettings, setSettings: (settings: AppSettings) => void, saveAppSettings: (settings: AppSettings) => void): IpcHandlerDependencies {
  const target: Record<string, unknown> = {
    agents: new Map(),
    ptyProcesses: new Map(),
    skillPtyProcesses: new Map(),
    quickPtyProcesses: new Map(),
    pluginPtyProcesses: new Map(),
    getAppSettings: getSettings,
    setAppSettings: setSettings,
    saveAppSettings,
  };
  return new Proxy(target, {
    get(t, key: string) {
      if (key in t) return t[key];
      t[key] = vi.fn();
      return t[key];
    },
  }) as unknown as IpcHandlerDependencies;
}

beforeAll(() => {
  fs.mkdirSync(path.join(tmpHome, '.tars'), { recursive: true });
});

beforeEach(() => {
  vi.resetModules();
  ipcHandlers.clear();
  fs.rmSync(path.join(tmpHome, '.tars'), { recursive: true, force: true });
  fs.rmSync(path.join(tmpHome, '.tars-private'), { recursive: true, force: true });
  fs.rmSync(path.join(tmpHome, '.dorothy'), { recursive: true, force: true });
  fs.mkdirSync(path.join(tmpHome, '.tars'), { recursive: true });
  setEnv({ PATH: '/usr/bin:/bin', USERPROFILE: undefined, APPDATA: undefined, LOCALAPPDATA: undefined });
});

afterEach(() => {
  unpin?.();
  unpin = undefined;
  restoreEnv();
});

afterAll(() => {
  fs.rmSync(tmpHome, { recursive: true, force: true });
});

describe('the MCP PATH file follows cliPaths', () => {
  it('F1, F2. cliPaths:save includes every configured CLI directory and drops cleared ones', async () => {
    unpin = pinPlatform('darwin');
    await registerCliPaths();

    await call('cliPaths:save', { claude: '/opt/tools/claude', gh: '/opt/gh/bin/gh', additionalPaths: ['/custom/bin'] });
    const first = readConfig().fullPath.split(':');
    expect(first).toContain('/opt/tools');
    expect(first).toContain('/opt/gh/bin');
    expect(first).toContain('/custom/bin');

    await call('cliPaths:save', { claude: '', gh: '', additionalPaths: ['/keep/bin'] });
    const second = readConfig().fullPath.split(':');
    expect(second).not.toContain('/opt/tools');
    expect(second).not.toContain('/opt/gh/bin');
    expect(second).not.toContain('/custom/bin');
    expect(second).toContain('/keep/bin');
  });

  it('F6. missing or malformed additionalPaths never crashes or drops configured CLI directories', async () => {
    unpin = pinPlatform('darwin');
    await registerCliPaths();

    const missing = await call('cliPaths:save', { claude: '/opt/tools/claude' }) as { success: boolean };
    expect(missing.success).toBe(true);
    expect(readConfig().fullPath.split(':')).toContain('/opt/tools');

    const malformed = await call('cliPaths:save', { claude: '/opt/tools/claude', additionalPaths: 'not-an-array' }) as { success: boolean };
    expect(malformed.success).toBe(true);
    expect(readConfig().fullPath.split(':')).toContain('/opt/tools');
  });

  it('F3. a window save through app:saveSettings rewrites cli-paths.json, including when a field is cleared', async () => {
    unpin = pinPlatform('darwin');
    let settings = {} as AppSettings;
    const { registerIpcHandlers } = await import('../../../electron/handlers/ipc-handlers');
    registerIpcHandlers(windowDeps(() => settings, (next) => { settings = next; }, () => {}));

    await call('app:saveSettings', { cliPaths: { claude: '/opt/tools/claude', gh: '', additionalPaths: ['/custom/bin'] } });
    const first = readConfig().fullPath.split(':');
    expect(first).toContain('/opt/tools');
    expect(first).toContain('/custom/bin');

    await call('app:saveSettings', { cliPaths: { claude: '', gh: '', additionalPaths: [] } });
    const second = readConfig().fullPath.split(':');
    expect(second).not.toContain('/opt/tools');
    expect(second).not.toContain('/custom/bin');
  });

  it('F4. an API save through saveSettingsFromApi rewrites cli-paths.json, including when a field is cleared', async () => {
    unpin = pinPlatform('darwin');
    let settings = { cliPaths: { claude: '', additionalPaths: [] } } as AppSettings;
    const runtime = await import('../../../electron/services/traces-runtime');
    runtime.configureTraces({
      getSettings: () => settings,
      setSettings: (next) => { settings = next; },
      writeSettings: () => {},
      getAgent: () => undefined,
      emit: () => {},
    });

    runtime.saveSettingsFromApi({ ...settings, cliPaths: { claude: '/opt/tools/claude', additionalPaths: ['/api/bin'] } });
    const first = readConfig().fullPath.split(':');
    expect(first).toContain('/opt/tools');
    expect(first).toContain('/api/bin');

    runtime.saveSettingsFromApi({ ...settings, cliPaths: { claude: '', additionalPaths: [] } });
    const second = readConfig().fullPath.split(':');
    expect(second).not.toContain('/opt/tools');
    expect(second).not.toContain('/api/bin');
  });

  it('F5. Windows configured paths yield their drive folder and fullPath round-trips with ";"', async () => {
    unpin = pinPlatform('win32');
    setEnv({
      PATH: 'C:\\Windows\\System32;C:\\Windows',
      USERPROFILE: 'C:\\Users\\Tars',
      APPDATA: 'C:\\Users\\Tars\\AppData\\Roaming',
      LOCALAPPDATA: 'C:\\Users\\Tars\\AppData\\Local',
    });
    const { cliPathDirs } = await import('../../../electron/utils/cli-path-dirs');
    const { pathEntries } = await import('../../../electron/platform');
    expect(cliPathDirs({ claude: 'C:\\tools\\claude.exe' })).toEqual(['C:\\tools']);

    await registerCliPaths();
    await call('cliPaths:save', { claude: 'C:\\tools\\claude.exe', additionalPaths: ['D:\\a b (x)'] });
    const written = readConfig();
    const entries = pathEntries(written.fullPath, 'win32');
    expect(entries.slice(0, 2)).toEqual(['C:\\tools', 'D:\\a b (x)']);
    expect(entries.every((entry) => /^[A-Z]:\\/i.test(entry)), entries.join(' | ')).toBe(true);

    await call('cliPaths:save', { claude: '', additionalPaths: [] });
    const cleared = pathEntries(readConfig().fullPath, 'win32');
    expect(cleared).not.toContain('C:\\tools');
    expect(cleared).not.toContain('D:\\a b (x)');
  });

  it('F7. a window save that fails does not rewrite cli-paths.json', async () => {
    unpin = pinPlatform('darwin');
    let settings = {} as AppSettings;
    const { registerIpcHandlers } = await import('../../../electron/handlers/ipc-handlers');
    registerIpcHandlers(windowDeps(
      () => settings,
      (next) => { settings = next; },
      () => { throw new Error('ENOSPC'); },
    ));

    const answer = await call('app:saveSettings', { cliPaths: { claude: '/opt/tools/claude', additionalPaths: [] } }) as { success: boolean };
    expect(answer.success).toBe(false);
    expect(fs.existsSync(CONFIG_FILE)).toBe(false);
  });

  it('F7. an API save that fails does not rewrite cli-paths.json', async () => {
    unpin = pinPlatform('darwin');
    let settings = { cliPaths: { claude: '', additionalPaths: [] } } as AppSettings;
    const runtime = await import('../../../electron/services/traces-runtime');
    runtime.configureTraces({
      getSettings: () => settings,
      setSettings: (next) => { settings = next; },
      writeSettings: () => { throw new Error('ENOSPC'); },
      getAgent: () => undefined,
      emit: () => {},
    });

    expect(() => runtime.saveSettingsFromApi({ ...settings, cliPaths: { claude: '/opt/tools/claude', additionalPaths: [] } })).toThrow(/nothing was changed/);
    expect(fs.existsSync(CONFIG_FILE)).toBe(false);
  });
});

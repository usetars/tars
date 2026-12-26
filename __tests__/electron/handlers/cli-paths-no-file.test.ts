import { describe, it, expect, vi, beforeEach, afterEach, beforeAll, afterAll } from 'vitest';
import * as fs from 'node:fs';
import * as path from 'node:path';

/**
 * cliPaths saves write no cli-paths.json (BAC-930).
 *
 * The file was rewritten on every cliPaths change, from the window and the
 * API, but no production code and no MCP server reads it: the only reader was
 * the orchestrator's automations tool, removed with that subsystem, and
 * Tars's six MCP servers spawn no child process. The agent CLIs already get
 * their PATH from the terminal's environment (buildFullPath).
 *
 * How it fails, written before the fix (2026-12-20):
 * F1. cliPaths:save writes ~/.tars/cli-paths.json.
 * F2. a window save through app:saveSettings writes ~/.tars/cli-paths.json.
 * F3. an API save through saveSettingsFromApi writes ~/.tars/cli-paths.json.
 * F4. a stale cli-paths.json left by an older Tars is rewritten by a save.
 */

const { tmpHome, ipcHandlers } = vi.hoisted(() => ({
  tmpHome: process.getBuiltinModule('node:path').join(process.getBuiltinModule('node:os').tmpdir(), `tars-cli-paths-no-file-${process.pid}-${Date.now()}`),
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
    allowNewPrograms: async () => null,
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

describe('cliPaths saves leave no cli-paths.json behind', () => {
  it('F1. cliPaths:save stores the paths in settings and writes no file', async () => {
    unpin = pinPlatform('darwin');
    const registered = await registerCliPaths();
    const paths: CLIPaths = {
      claude: '/opt/tools/claude',
      gh: '/opt/gh/bin/gh',
      additionalPaths: ['/custom/bin'],
    } as CLIPaths;

    const result = await call('cliPaths:save', paths) as { success: boolean };

    expect(result.success).toBe(true);
    expect(registered.getSettings().cliPaths).toEqual(paths);
    expect(fs.existsSync(CONFIG_FILE)).toBe(false);
  });

  it('F2. a window save through app:saveSettings writes no file, including when a field is cleared', async () => {
    unpin = pinPlatform('darwin');
    // Already the user's: the question a new one asks is new-program-channels.test.ts's.
    let settings = { cliPaths: { claude: '/opt/tools/claude', gh: '/opt/gh/bin/gh', additionalPaths: ['/custom/bin'] } } as unknown as AppSettings;
    const { registerIpcHandlers } = await import('../../../electron/handlers/ipc-handlers');
    registerIpcHandlers(windowDeps(() => settings, (next) => { settings = next; }, () => {}));

    await call('app:saveSettings', { cliPaths: { claude: '/opt/tools/claude', gh: '', additionalPaths: ['/custom/bin'] } });
    expect(settings.cliPaths).toEqual({ claude: '/opt/tools/claude', gh: '', additionalPaths: ['/custom/bin'] });
    expect(fs.existsSync(CONFIG_FILE)).toBe(false);

    await call('app:saveSettings', { cliPaths: { claude: '', gh: '', additionalPaths: [] } });
    expect(settings.cliPaths).toEqual({ claude: '', gh: '', additionalPaths: [] });
    expect(fs.existsSync(CONFIG_FILE)).toBe(false);
  });

  it('F3. an API save through saveSettingsFromApi writes no file, including when a field is cleared', async () => {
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
    expect(fs.existsSync(CONFIG_FILE)).toBe(false);

    runtime.saveSettingsFromApi({ ...settings, cliPaths: { claude: '', additionalPaths: [] } });
    expect(fs.existsSync(CONFIG_FILE)).toBe(false);
  });

  it('F4. a stale cli-paths.json from an older Tars is left byte for byte as it was', async () => {
    unpin = pinPlatform('darwin');
    const stale = JSON.stringify({ claude: '/old/claude', fullPath: '/old/bin', updatedAt: '2026-01-01T00:00:00.000Z' }, null, 2);
    fs.writeFileSync(CONFIG_FILE, stale);
    await registerCliPaths();

    await call('cliPaths:save', { claude: '/opt/tools/claude', additionalPaths: [] });

    expect(fs.readFileSync(CONFIG_FILE, 'utf-8')).toBe(stale);
  });
});

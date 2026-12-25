import { describe, it, expect, vi, beforeEach, afterAll } from 'vitest';
import * as fs from 'fs';
import * as path from 'path';

/**
 * Settings: Claude Code's own settings file reaches the window with its env masked (the Audit's P1 on #962, the
 * evening's rule of 18/12: no secret comes back to the window in clear). settings:get answered ~/.claude/settings.json
 * whole, its `env` included, where a user puts an API key or a token for Claude Code. Written before the code. The ways
 * it can fail:
 *  S1. settings:get answers an env value in clear; or masks what is not the env (the other keys come as they are).
 *  S2. The page saves the snapshot it got, masks and all: the file then holds the mask, and Claude Code runs with eight
 *      dots as its key.
 *  S3. An env typed in the window is written: since 2.1.3 settings:save takes includeCoAuthoredBy alone.
 */

// Named before the mocks, which vitest hoists above everything else in this
// file: a path built from a `const` up here would not exist yet when the mock
// factory runs. Nothing touches the disk until beforeEach.
const { tmpHome } = vi.hoisted(() => ({
  tmpHome: process.getBuiltinModule('node:path').join(process.getBuiltinModule('node:os').tmpdir(), `tars-settings-${process.pid}-${Date.now()}`),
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
    getVersion: () => '1.7.0', getName: () => 'Tars', on: vi.fn(), whenReady: vi.fn(),
  },
  BrowserWindow: vi.fn(),
  Notification: vi.fn(),
  ipcMain: { handle: (channel: string, handler: unknown) => { handlers.set(channel, handler as Handler); } },
  protocol: { handle: vi.fn(), registerSchemesAsPrivileged: vi.fn() },
  shell: { openExternal: vi.fn() },
  dialog: { showOpenDialog: vi.fn() },
}));

type Handler = (event: unknown, ...args: unknown[]) => Promise<unknown>;
const handlers = new Map<string, Handler>();

import { registerIpcHandlers, type IpcHandlerDependencies } from '../../../electron/handlers/ipc-handlers';
const SETTINGS_PATH = path.join(tmpHome, '.claude', 'settings.json');
import { SECRET_MASK } from '../../../electron/services/settings-secrets';

function deps(): IpcHandlerDependencies {
  const fn = () => vi.fn() as never;
  return new Proxy({}, {
    get(target: Record<string, unknown>, key: string) {
      if (key in target) return target[key];
      const value = key.endsWith('ptyProcesses') || key === 'agents' ? new Map() : fn();
      target[key] = value;
      return value;
    },
  }) as IpcHandlerDependencies;
}

const KEY = 'sk-ant-e2e-secret';
const onDisk = () => JSON.parse(fs.readFileSync(SETTINGS_PATH, 'utf-8')) as Record<string, unknown>;
const mainFrame = {};
const webContents = { mainFrame };
const win = { isDestroyed: () => false, webContents };
const call = (channel: string, ...args: unknown[]) => handlers.get(channel)!({ sender: webContents, senderFrame: mainFrame }, ...args) as Promise<Record<string, unknown>>;

beforeEach(() => {
  handlers.clear();
  fs.mkdirSync(path.join(tmpHome, '.claude'), { recursive: true });
  fs.writeFileSync(SETTINGS_PATH, JSON.stringify({ model: 'opus', env: { ANTHROPIC_API_KEY: KEY, DEBUG: '' }, permissions: { allow: ['Bash(ls)'], deny: [] } }, null, 2));
  registerIpcHandlers(Object.assign(deps(), { getMainWindow: () => win }) as never);
});

afterAll(() => {
  fs.rmSync(tmpHome, { recursive: true, force: true });
});

describe('Claude Code\'s settings file, as the window gets it and saves it', () => {
  it('S1. settings:get masks each env value and nothing else', async () => {
    const got = await call('settings:get');
    expect(got.env).toEqual({ ANTHROPIC_API_KEY: SECRET_MASK, DEBUG: '' });
    expect(got.model).toBe('opus');
    expect(got.permissions).toEqual({ allow: ['Bash(ls)'], deny: [] });
    expect(JSON.stringify(got)).not.toContain(KEY);
  });

  it('S2, S3. a save that carries an env, masked or typed, is refused and nothing is written', async () => {
    const before = fs.readFileSync(SETTINGS_PATH, 'utf-8');
    for (const sent of [await call('settings:get'), { env: { ANTHROPIC_API_KEY: 'sk-new' } }, { env: { ANTHROPIC_API_KEY: SECRET_MASK } }]) {
      expect((await call('settings:save', sent)).success).toBe(false);
      expect(fs.readFileSync(SETTINGS_PATH, 'utf-8')).toBe(before);
    }
  });
});

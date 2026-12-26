import { describe, it, expect, vi, beforeEach, afterAll } from 'vitest';
import * as fs from 'fs';
import * as realOs from 'os';
import * as path from 'path';

/**
 * Saving the Settings page must not delete what the page never had.
 *
 * `useSettings` fetches `~/.claude/settings.json` once when the page mounts and
 * sends that whole snapshot back on save. The window is created early in
 * startup and Tars writes the CLI hooks later in the same startup, so a page
 * opened in between holds `hooks: {}` for as long as it stays open, and the
 * save it makes minutes later used to write that empty block over the real
 * one. Measured at eight hook types before and none after, with `permissions`,
 * `enabledPlugins` and `includeCoAuthoredBy` going the same way. One file
 * serves the fourteen providers that run the claude binary, so every agent
 * lost its status reporting at once until Tars was next launched. Since 2.1.3 the handler takes includeCoAuthoredBy
 * alone, the one key the page edits, and refuses a save that carries any other.
 *
 * Everything here runs against a temp HOME. The real file is read once, to
 * check the fixture below still has the shape of the thing being protected,
 * and is never written: forty agents are using it.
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

/** Every dependency is a stub: none of them is on the settings path. */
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

/**
 * The eight hook types the real file carries, with the shape Claude Code
 * writes: a matcher and the command Tars points it at. Written out here rather
 * than copied off disk so this runs anywhere, and checked against the real
 * file by the case at the bottom.
 */
const HOOK_TYPES = [
  'PostToolUse', 'Stop', 'SessionStart', 'SessionEnd',
  'Notification', 'PermissionRequest', 'TaskCompleted', 'UserPromptSubmit',
];

function realShapedSettings(): Record<string, unknown> {
  return {
    includeCoAuthoredBy: true,
    permissions: { allow: ['Bash(npm run test:*)'], defaultMode: 'acceptEdits' },
    model: 'opus',
    hooks: Object.fromEntries(HOOK_TYPES.map(type => [
      type,
      [{ matcher: '', hooks: [{ type: 'command', command: `~/.claude/hooks/${type}.sh` }] }],
    ])),
    enabledPlugins: { 'vercel@marketplace': true, 'sentry@marketplace': true, 'paper@marketplace': true },
    extraKnownMarketplaces: { marketplace: { source: { source: 'github', repo: 'x/y' } } },
    tui: { theme: 'dark' },
    skipDangerousModePermissionPrompt: true,
    theme: 'dark',
    statusLine: { type: 'command', command: '~/.claude/statusline.sh' },
  };
}

/**
 * What `settings:get` hands a page that mounted before Tars had written the
 * file, verbatim from the handler's own fallback, which is what that page then
 * sends back on save.
 */
const STALE_SNAPSHOT = {
  enabledPlugins: {},
  env: {},
  hooks: {},
  includeCoAuthoredBy: false,
  permissions: { allow: [], deny: [] },
};

function onDisk(): Record<string, unknown> {
  return JSON.parse(fs.readFileSync(SETTINGS_PATH, 'utf-8'));
}

const mainFrame = {};
const webContents = { mainFrame };
const win = { isDestroyed: () => false, webContents };

async function save(payload: Record<string, unknown>): Promise<unknown> {
  const handler = handlers.get('settings:save');
  if (!handler) throw new Error('settings:save was never registered');
  return handler({ sender: webContents, senderFrame: mainFrame }, payload);
}

beforeEach(() => {
  handlers.clear();
  fs.mkdirSync(path.join(tmpHome, '.claude'), { recursive: true });
  fs.writeFileSync(SETTINGS_PATH, JSON.stringify(realShapedSettings(), null, 2));
  registerIpcHandlers(Object.assign(deps(), { getMainWindow: () => win }) as never);
});

afterAll(() => {
  fs.rmSync(tmpHome, { recursive: true, force: true });
});

describe('a Settings page that opened before Tars had written the file', () => {
  it('cannot write the snapshot it is holding: refused, the file as it was', async () => {
    expect(await save(STALE_SNAPSHOT)).toMatchObject({ success: false });

    expect(onDisk()).toEqual(realShapedSettings());
  });

  it.each(['hooks', 'enabledPlugins', 'permissions', 'env', 'model', 'statusLine'])('cannot write %s, alone or beside the switch', async (key) => {
    await save({ [key]: {} });
    await save({ [key]: { changed: true }, includeCoAuthoredBy: false });

    expect(onDisk()).toEqual(realShapedSettings());
  });
});

describe('a real edit still lands, which is the other half of this', () => {
  it('turns includeCoAuthoredBy off, and leaves every other key as it was', async () => {
    expect(await save({ includeCoAuthoredBy: false })).toMatchObject({ success: true });

    expect(onDisk()).toEqual({ ...realShapedSettings(), includeCoAuthoredBy: false });
  });
});

describe('the file this protects', () => {
  it('still has the shape the fixture claims, read from the real one', () => {
    // Not `os.homedir()`: this file mocks it, so that would read the fixture
    // back and assert nothing. The live path has to come from somewhere the
    // mock does not reach. Skipped where there is no such file, which is a
    // machine that has never run Claude Code.
    const real = path.join(process.env.HOME || '', '.claude', 'settings.json');
    if (!process.env.HOME || !fs.existsSync(real)) return;

    // Read only, never written: this is the live file. If Claude Code changes
    // how it stores hooks, the fixture above stops representing it and this is
    // where that shows.
    const parsed = JSON.parse(fs.readFileSync(real, 'utf-8')) as Record<string, unknown>;
    expect(Object.keys(parsed)).toEqual(expect.arrayContaining(['hooks', 'enabledPlugins', 'permissions']));
    expect(Object.keys(parsed.hooks as object).length).toBeGreaterThanOrEqual(1);
  });
});

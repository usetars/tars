import { describe, it, expect, vi, beforeAll, beforeEach, afterAll } from 'vitest';
import * as fs from 'node:fs';
import * as path from 'node:path';

/**
 * The window's channels that save a program ask first when it is new (2.1.3, services/new-program-question.ts), and
 * Claude Code's settings take one key from the window.
 *
 * How it fails, written before the code (2026-12-25):
 *  C1. A channel saves a new program without the question, or with a Cancel: app:saveSettings, cliPaths:save,
 *      mcp:update, agent:create, agent:update.
 *  C2. NORMAL WORK ASKS: a known program saved again through any of them, an agent renamed, a setting switched.
 *  C3. A Cancel saves the rest of the same save: all of it or none.
 *  C4. settings:save writes another key than includeCoAuthoredBy, or loses what the file holds.
 *  C5. What is written is not what was shown: settings changed by another path while the question was open are lost.
 */

const { tmpHome, handlers, box } = vi.hoisted(() => ({
  tmpHome: process.getBuiltinModule('node:path').join(process.getBuiltinModule('node:os').tmpdir(), `tars-new-program-${process.pid}-${Date.now()}`),
  handlers: new Map<string, (...args: unknown[]) => unknown>(),
  box: { show: vi.fn() },
}));

vi.mock('os', async (importOriginal) => {
  const actual = await importOriginal<typeof import('os')>();
  return { ...actual, homedir: () => tmpHome, default: { ...actual, homedir: () => tmpHome } };
});
vi.mock('node-pty', () => ({ spawn: vi.fn() }));
vi.mock('electron-updater', () => ({
  autoUpdater: { autoDownload: false, autoInstallOnAppQuit: true, on: vi.fn(), checkForUpdates: vi.fn(), downloadUpdate: vi.fn(), quitAndInstall: vi.fn() },
}));
vi.mock('electron', () => ({
  app: { getPath: () => tmpHome, getAppPath: () => process.cwd(), isPackaged: false, getVersion: () => '2.1.3', getName: () => 'Tars', on: vi.fn(), whenReady: vi.fn() },
  BrowserWindow: Object.assign(vi.fn(), { getAllWindows: () => [], getFocusedWindow: () => null }),
  Notification: vi.fn(),
  ipcMain: { handle: (channel: string, fn: (...args: unknown[]) => unknown) => { handlers.set(channel, fn); } },
  protocol: { handle: vi.fn(), registerSchemesAsPrivileged: vi.fn() },
  shell: { openExternal: vi.fn() },
  dialog: { showOpenDialog: vi.fn(), showMessageBox: (...a: unknown[]) => box.show(...a) },
}));
// What Tars finds itself: nothing here, so no login shell is started and no program of this machine is known.
vi.mock('../../../electron/handlers/cli-paths-handlers', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../electron/handlers/cli-paths-handlers')>()),
  detectedPrograms: async () => [],
}));
const update = vi.hoisted(() => vi.fn());
vi.mock('../../../electron/core/agent-update', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../electron/core/agent-update')>()),
  updateAgent: update,
}));

import { registerIpcHandlers, type IpcHandlerDependencies } from '../../../electron/handlers/ipc-handlers';
import { registerCLIPathsHandlers } from '../../../electron/handlers/cli-paths-handlers';
import { newProgramQuestion, resetNewProgramQuestion } from '../../../electron/services/new-program-question';
import type { AgentStatus, AppSettings } from '../../../electron/types';

const mainFrame = {};
const webContents = { mainFrame, send: vi.fn() };
const win = { isDestroyed: () => false, isVisible: () => true, isMinimized: () => false, webContents };
const click = { sender: webContents, senderFrame: mainFrame };
const call = async (channel: string, ...args: unknown[]) => handlers.get(channel)!(click, ...args) as Promise<{ success?: boolean; error?: string }>;

let settings: AppSettings;
const agents = new Map<string, AgentStatus>();
const REFUSED = 'Not saved. You did not allow this program.';
const claudeJson = path.join(tmpHome, '.claude', 'settings.json');
const mcpJson = path.join(tmpHome, '.claude', 'mcp.json');
const servers = () => (fs.existsSync(mcpJson) ? JSON.parse(fs.readFileSync(mcpJson, 'utf8')).mcpServers : {}) as Record<string, unknown>;

beforeAll(() => {
  const target: Record<string, unknown> = {
    agents, ptyProcesses: new Map(), skillPtyProcesses: new Map(), quickPtyProcesses: new Map(), pluginPtyProcesses: new Map(),
    getMainWindow: () => win, getAppSettings: () => settings, setAppSettings: (next: AppSettings) => { settings = next; }, saveAppSettings: vi.fn(),
  };
  registerIpcHandlers(new Proxy(target, { get: (t, key: string) => (t[key] ??= vi.fn()) }) as unknown as IpcHandlerDependencies);
  registerCLIPathsHandlers({
    getAppSettings: () => settings, setAppSettings: next => { settings = next; }, saveAppSettings: vi.fn(),
    allowNewPrograms: newProgramQuestion(() => win as never, async () => []),
  });
});

beforeEach(() => {
  settings = { tasmaniaServerPath: '', notificationsEnabled: false, cliPaths: { claude: '/opt/claude', codex: '', additionalPaths: [] } } as unknown as AppSettings;
  agents.clear();
  agents.set('a1', { id: 'a1', name: 'Dune', provider: 'claude', cliPath: '/opt/agent-claude' } as AgentStatus);
  update.mockReset().mockImplementation(async (params: { id: string }) => ({ success: true, agent: agents.get(params.id), changedAtLaunch: [] }));
  box.show.mockReset().mockResolvedValue({ response: 0 });
  fs.rmSync(path.join(tmpHome, '.tars-private'), { recursive: true, force: true });
  fs.mkdirSync(path.join(tmpHome, '.claude'), { recursive: true });
  fs.rmSync(mcpJson, { force: true });
  resetNewProgramQuestion();
});

afterAll(() => { fs.rmSync(tmpHome, { recursive: true, force: true }); });

describe('C2. normal work through the window\'s channels asks nothing', () => {
  it('settings switched, saved again whole, and a path cleared', async () => {
    expect((await call('app:saveSettings', { notificationsEnabled: true })).success).toBe(true);
    expect((await call('app:saveSettings', { cliPaths: settings.cliPaths })).success).toBe(true);
    expect((await call('cliPaths:save', settings.cliPaths)).success).toBe(true);
    expect((await call('app:saveSettings', { cliPaths: { claude: '', codex: '', additionalPaths: [] } })).success).toBe(true);
    expect(box.show).not.toHaveBeenCalled();
  });

  it('an agent renamed, saved with its own program, given one Settings names, or put back on its default', async () => {
    for (const params of [{ id: 'a1', name: 'Rest' }, { id: 'a1', cliPath: '/opt/agent-claude' }, { id: 'a1', cliPath: '/opt/claude' }, { id: 'a1', cliPath: null }]) {
      expect((await call('agent:update', params)).success, JSON.stringify(params)).toBe(true);
    }
    expect(update).toHaveBeenCalledTimes(4);
    expect(box.show).not.toHaveBeenCalled();
  });

  it('a server saved again, renamed, or with another key', async () => {
    fs.writeFileSync(mcpJson, JSON.stringify({ mcpServers: { docs: { command: 'node', args: ['docs.js'], env: { KEY: 'one' } } } }));
    const docs = { provider: 'claude', name: 'docs', command: 'node', args: ['docs.js'], env: { KEY: 'one' } };
    for (const save of [docs, { ...docs, name: 'docs-2' }, { ...docs, env: { KEY: 'two' } }]) expect((await call('mcp:update', save)).success).toBe(true);
    expect(Object.keys(servers()).sort()).toEqual(['docs', 'docs-2']);
    expect(box.show).not.toHaveBeenCalled();
  });
});

describe('C1, C3. a new program is saved after an Allow, and nothing of its save after a Cancel', () => {
  const next = { claude: '/opt/claude', codex: '/opt/new-codex', additionalPaths: [] };

  it('app:saveSettings', async () => {
    const before = settings;
    expect(await call('app:saveSettings', { notificationsEnabled: true, cliPaths: next })).toEqual({ success: false, error: REFUSED });
    expect(settings).toBe(before);
    resetNewProgramQuestion();
    box.show.mockResolvedValue({ response: 1 });
    expect((await call('app:saveSettings', { notificationsEnabled: true, cliPaths: next })).success).toBe(true);
    expect(settings).toMatchObject({ notificationsEnabled: true, cliPaths: next });
  });

  it('cliPaths:save', async () => {
    const before = settings;
    expect(await call('cliPaths:save', next)).toEqual({ success: false, error: REFUSED });
    expect(settings).toBe(before);
  });

  it('mcp:update', async () => {
    const docs = { provider: 'claude', name: 'docs', command: 'node', args: ['docs.js'], env: {} };
    expect(await call('mcp:update', docs)).toEqual({ success: false, error: REFUSED });
    expect(servers()).toEqual({});
    resetNewProgramQuestion();
    box.show.mockResolvedValue({ response: 1 });
    expect((await call('mcp:update', docs)).success).toBe(true);
    expect(servers()).toEqual({ docs: { command: 'node', args: ['docs.js'] } });
  });

  it('agent:update, agent:create', async () => {
    expect(await call('agent:update', { id: 'a1', name: 'Rest', cliPath: '/opt/other' })).toEqual({ success: false, error: REFUSED });
    expect(update).not.toHaveBeenCalled();
    resetNewProgramQuestion();
    await expect(call('agent:create', { projectPath: tmpHome, skills: [], cliPath: '/opt/other' })).rejects.toThrow(REFUSED);
    expect(agents.size).toBe(1);
  });

  it('C5. a setting changed while the question is open is kept', async () => {
    box.show.mockImplementation(async () => { settings = { ...settings, keepAwake: 'always' } as AppSettings; return { response: 1 }; });
    expect((await call('app:saveSettings', { cliPaths: next })).success).toBe(true);
    expect(settings).toMatchObject({ keepAwake: 'always', cliPaths: next });
  });
});

describe('C4. Claude Code\'s settings take one key from the window', () => {
  const file = { includeCoAuthoredBy: true, model: 'opus', env: { A: '1' }, hooks: { Stop: [] }, permissions: { allow: ['Bash(ls)'], deny: [] } };
  beforeEach(() => { fs.writeFileSync(claudeJson, JSON.stringify(file)); });
  const onDisk = () => JSON.parse(fs.readFileSync(claudeJson, 'utf8'));

  it('includeCoAuthoredBy is written, everything else kept', async () => {
    expect((await call('settings:save', { includeCoAuthoredBy: false })).success).toBe(true);
    expect(onDisk()).toEqual({ ...file, includeCoAuthoredBy: false });
  });

  it.each([
    ['another key', { model: 'sonnet' }], ['another key beside it', { includeCoAuthoredBy: false, env: {} }],
    ['a value that is no switch', { includeCoAuthoredBy: 'no' }], ['nothing', {}], ['no settings', undefined],
  ])('%s is refused whole, and said', async (_name, sent) => {
    const answer = await call('settings:save', sent);
    expect(answer.success).toBe(false);
    expect(answer.error).toMatch(/^Not saved\./);
    expect(onDisk()).toEqual(file);
  });
});

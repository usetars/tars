import { describe, it, expect, vi, beforeAll, afterAll } from 'vitest';
import * as fs from 'fs';
import * as path from 'path';

/**
 * The window asks for the update to be installed, and Tars goes on running: electron-updater can fail without a throw
 * (BaseUpdater.install answers false), and macOS's Squirrel may still be waiting. Found by the Audit on #1020 (M1);
 * written before its fix. How it fails:
 * 1. The run is marked as ended cleanly while it still runs, so the crash that follows is read as a quit: the agents at
 *    work are not resumed, and it does not count towards safe mode. The clean end is the quit's own to mark
 *    (restart-recovery.ts endRestartRecovery, called by before-quit, which an update that goes through emits).
 */

const { tmpHome } = vi.hoisted(() => ({
  tmpHome: process.getBuiltinModule('node:path').join(process.getBuiltinModule('node:os').tmpdir(), `tars-update-stays-${process.pid}-${Date.now()}`),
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
  app: { getPath: () => tmpHome, getAppPath: () => process.cwd(), isPackaged: false, getVersion: () => '2.1.2', getName: () => 'Tars', on: vi.fn(), whenReady: vi.fn() },
  BrowserWindow: vi.fn(), Notification: vi.fn(),
  ipcMain: { handle: (channel: string, handler: unknown) => { handlers.set(channel, handler as Handler); } },
  protocol: { handle: vi.fn(), registerSchemesAsPrivileged: vi.fn() },
  shell: { openExternal: vi.fn() }, dialog: { showOpenDialog: vi.fn() },
}));

type Handler = (event: unknown, ...args: unknown[]) => Promise<unknown>;
const handlers = new Map<string, Handler>();

import { registerIpcHandlers, type IpcHandlerDependencies } from '../../../electron/handlers/ipc-handlers';
import { beginRun, endRun, recordRun, RUN_STATE_FILE } from '../../../electron/services/run-state';

const deps = () => new Proxy({} as Record<string, unknown>, {
  get(target, key: string) {
    if (!(key in target)) target[key] = key.endsWith('ptyProcesses') || key === 'agents' ? new Map() : vi.fn();
    return target[key];
  },
}) as unknown as IpcHandlerDependencies;

beforeAll(() => { registerIpcHandlers(deps()); });
afterAll(() => { fs.rmSync(tmpHome, { recursive: true, force: true }); });

describe('an update that starts and does not quit Tars', () => {
  it('1. leaves the run open: a crash after it is a crash, with who was working; the quit alone marks the end', async () => {
    expect(RUN_STATE_FILE.startsWith(tmpHome), 'the record is in the throwaway home').toBe(true);
    fs.mkdirSync(path.dirname(RUN_STATE_FILE), { recursive: true });
    beginRun({ pid: 4242 });
    expect(await handlers.get('app:quitAndInstall')!({})).toEqual({ started: true });
    recordRun([{ id: 'w', status: 'running' }]);
    expect(JSON.parse(fs.readFileSync(RUN_STATE_FILE, 'utf8')).cleanExit, 'while Tars still runs').toBe(false);
    expect(beginRun({ pid: 4242 }), 'the next launch, after a crash').toMatchObject({ shortCrashes: 1, working: [{ agentId: 'w' }] });
    endRun();
    expect(beginRun({ pid: 4242 }), 'the next launch, after a quit').toBeNull();
  });
});

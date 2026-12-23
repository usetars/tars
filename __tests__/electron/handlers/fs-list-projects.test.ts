/**
 * The folders Tars lists as projects (fs:list-projects): those the user added, those Claude Code worked in, and those the
 * other CLIs worked in, as a page last found them (services/project-sessions.ts foundFolders). Written before the code.
 *
 * How it fails:
 * 1. A folder worked in with another CLI than Claude Code is not listed.
 * 2. One is listed that is gone, that the user took off Tars, that is the home folder or a CLI's own folder, or twice.
 * 3. A folder listed because a CLI worked in it can be read by the window like a project the user added: the list
 *    offers, it gives no right.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

type Handler = (event: unknown, ...args: unknown[]) => Promise<unknown>;
const handlers = new Map<string, Handler>();

vi.mock('node-pty', () => ({ spawn: vi.fn() }));
vi.mock('electron-updater', () => ({
  autoUpdater: { autoDownload: false, autoInstallOnAppQuit: true, on: vi.fn(), checkForUpdates: vi.fn(), downloadUpdate: vi.fn(), quitAndInstall: vi.fn() },
}));
vi.mock('electron', () => ({
  app: { getPath: () => os.homedir(), getAppPath: () => process.cwd(), isPackaged: false, getVersion: () => '3.0.0', getName: () => 'Tars', on: vi.fn(), whenReady: vi.fn() },
  BrowserWindow: Object.assign(vi.fn(), { getAllWindows: () => [] }),
  Notification: vi.fn(),
  ipcMain: { handle: (channel: string, handler: unknown) => { handlers.set(channel, handler as Handler); } },
  shell: { openExternal: vi.fn() },
  dialog: { showOpenDialog: vi.fn() },
}));

import { registerIpcHandlers, type IpcHandlerDependencies } from '../../../electron/handlers/ipc-handlers';
import { DATA_DIR, SESSION_FOLDERS_FILE } from '../../../electron/constants';

// The suite's throwaway home (__tests__/setup/home-isolation.ts).
const home = os.homedir();
const made = (...at: string[]) => { const p = path.join(home, ...at); fs.mkdirSync(p, { recursive: true }); return p; };
const found = (paths: string[]) => {
  fs.mkdirSync(path.dirname(SESSION_FOLDERS_FILE), { recursive: true });
  fs.writeFileSync(SESSION_FOLDERS_FILE, JSON.stringify({ v: 1, folders: paths.map((p, i) => ({ path: p, at: 1_000 - i })) }));
};
const deps = () => new Proxy({ agents: new Map(), getClaudeSkills: async () => [] } as Record<string, unknown>, {
  get(target, key: string) { target[key] ??= key.endsWith('ptyProcesses') ? new Map() : vi.fn(); return target[key]; },
}) as unknown as IpcHandlerDependencies;
const listed = async () => (await handlers.get('fs:list-projects')!({}) as Array<{ path: string; custom?: boolean }>);

beforeEach(() => {
  handlers.clear();
  fs.mkdirSync(DATA_DIR, { recursive: true });
  registerIpcHandlers(deps());
});

describe('fs:list-projects', () => {
  it('1. lists a folder another CLI worked in, after the ones the user added', async () => {
    const added = made('projects', 'added');
    const byCodex = made('projects', 'by-codex');
    fs.writeFileSync(path.join(DATA_DIR, 'projects.json'), JSON.stringify([added]));
    found([byCodex, added]);
    const list = await listed();
    expect(list.map(p => p.path).filter(p => p === added || p === byCodex)).toEqual([added, byCodex]);
    expect(list.find(p => p.path === byCodex)?.custom).toBeUndefined();
  });

  it('2. not one that is gone, the home, or a CLI\'s own', async () => {
    fs.writeFileSync(path.join(DATA_DIR, 'projects.json'), '[]');
    const own = made('.codex', 'worktree');
    found([path.join(home, 'projects', 'gone'), home, path.dirname(home), path.parse(home).root, own, DATA_DIR, 'relative']);
    const list = (await listed()).map(p => p.path);
    for (const p of [path.join(home, 'projects', 'gone'), home, path.dirname(home), path.parse(home).root, own, DATA_DIR, 'relative']) expect(list, p).not.toContain(p);
  });

  it('3. being listed gives no right to read it', async () => {
    fs.writeFileSync(path.join(DATA_DIR, 'projects.json'), '[]');
    const byPi = made('projects', 'by-pi');
    fs.writeFileSync(path.join(byPi, 'CLAUDE.md'), 'its own');
    found([byPi]);
    expect((await listed()).map(p => p.path)).toContain(byPi);
    expect((await handlers.get('fs:read-project-files')!({}, { paths: [byPi], relative: ['CLAUDE.md'] }) as { files: object }).files).toEqual({});
    expect((await handlers.get('fs:read-text-file')!({}, path.join(byPi, 'CLAUDE.md')) as { content: string }).content).toBe('');
  });
});

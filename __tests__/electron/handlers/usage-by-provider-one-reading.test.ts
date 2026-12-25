/**
 * usage:by-provider reads through oneReadingAtATime, as usage:tasks does (BAC-1241), seen through the real handler.
 *
 * How it fails, written before the code:
 * 1. Two asks at once for the same period each read the transcripts of the terminals' tasks.
 * 2. An ask for another period starts its reading while one is under way.
 * 3. An ask with no period is given the answer of another period.
 * The reading is usageWithTerminalTasks, slowed, which counts its calls and how many run at once.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';

const { tmpHome, reading } = vi.hoisted(() => ({
  tmpHome: `${process.env.TMPDIR?.replace(/\/$/, '') || '/tmp'}/tars-usage-by-provider-ipc-${process.pid}-${Date.now()}`,
  reading: { asked: [] as unknown[], running: 0, most: 0 },
}));

vi.mock('node-pty', () => ({ spawn: vi.fn() }));
vi.mock('electron-updater', () => ({ autoUpdater: { on: vi.fn(), checkForUpdates: vi.fn() } }));
vi.mock('electron', () => ({
  app: { getPath: () => tmpHome, getAppPath: () => process.cwd(), isPackaged: false, getVersion: () => '2.1.3', getName: () => 'Tars', on: vi.fn(), whenReady: vi.fn() },
  BrowserWindow: Object.assign(vi.fn(), { getAllWindows: () => [] }),
  Notification: vi.fn(),
  ipcMain: { handle: (channel: string, handler: unknown) => { handlers.set(channel, handler as Handler); } },
  protocol: { handle: vi.fn(), registerSchemesAsPrivileged: vi.fn() },
  shell: { openExternal: vi.fn() },
  dialog: { showOpenDialog: vi.fn() },
}));
vi.mock('../../../electron/services/task-watch', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../electron/services/task-watch')>()),
  usageWithTerminalTasks: async (sinceDays?: number) => {
    reading.asked.push(sinceDays);
    reading.running += 1;
    reading.most = Math.max(reading.most, reading.running);
    await new Promise((resolve) => setTimeout(resolve, 50));
    reading.running -= 1;
    return { providers: [], sinceDays };
  },
}));

type Handler = (event: unknown, ...args: unknown[]) => Promise<unknown>;
const handlers = new Map<string, Handler>();

import { registerIpcHandlers, type IpcHandlerDependencies } from '../../../electron/handlers/ipc-handlers';
import { agents } from '../../../electron/core/agent-manager';
import { ptyProcesses } from '../../../electron/core/pty-manager';
import type { AppSettings } from '../../../electron/types';

function deps(): IpcHandlerDependencies {
  const fixed: Record<string, unknown> = { agents, ptyProcesses, saveAgents: vi.fn(), getAppSettings: () => ({} as AppSettings) };
  return new Proxy(fixed, {
    get(target, key: string) {
      if (key in target) return target[key];
      target[key] = key.endsWith('ptyProcesses') ? new Map() : vi.fn();
      return target[key];
    },
  }) as unknown as IpcHandlerDependencies;
}
registerIpcHandlers(deps());
const ask = (query?: unknown) => handlers.get('usage:by-provider')!({}, query);

beforeEach(() => {
  reading.asked.length = 0;
  reading.most = 0;
});

describe('usage:by-provider, one reading at a time', () => {
  it('1. two asks at once for the same period make one reading, and both get its answer', async () => {
    const [first, second] = await Promise.all([ask({ sinceDays: 7 }), ask({ sinceDays: 7 })]);
    expect(reading.asked).toEqual([7]);
    expect(second).toBe(first);
  });

  it('2. and 3. another period, or none, waits for the reading under way and gets its own answer', async () => {
    const answers = await Promise.all([ask({ sinceDays: 7 }), ask({ sinceDays: 30 }), ask()]);
    expect(reading.most).toBe(1);
    expect(answers.map((a) => (a as { sinceDays?: number }).sinceDays)).toEqual([7, 30, undefined]);
  });
});

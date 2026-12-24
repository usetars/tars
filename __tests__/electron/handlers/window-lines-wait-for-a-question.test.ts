import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

/**
 * A line Tars makes for a gesture in the window (a folder added to an agent, a skill dropped on it) goes into the
 * agent's terminal as a message of Tars's does: once its CLI shows no question, whole, then its Enter. The keys a person
 * types go in at once, a question open or not (agent:input).
 *
 * This drives the real IPC handler, `agent:line`, and the real writer. How it can fail, written before the code:
 * 1. a line made while a question is open reaches the terminal before the question is answered, or its Enter does;
 * 2. once it is answered, the line never goes in, goes in twice, cut, or with its Enter in the same write;
 * 3. a person's key is held back with it;
 * 4. a command is no longer one: something is typed before it (who it is from, or what its CLI is owed), or what the
 *    CLI is owed is spent on it and never reaches its model;
 * 5. the next turn's task reads as Tars's, when a person made the gesture;
 * 6. it is typed into a CLI that is still starting, or into a terminal whose CLI has stopped, or an agent with no
 *    terminal is told it went in.
 */

const { tmpHome } = vi.hoisted(() => ({
  tmpHome: process.getBuiltinModule('node:path').join(process.getBuiltinModule('node:os').tmpdir(), `tars-window-lines-${process.pid}-${Date.now()}`),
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
    getVersion: () => '2.1.2', getName: () => 'Tars', on: vi.fn(), whenReady: vi.fn(),
  },
  BrowserWindow: Object.assign(vi.fn(), { getAllWindows: () => [] }),
  Notification: vi.fn(),
  ipcMain: { handle: (channel: string, handler: unknown) => { handlers.set(channel, handler as Handler); } },
  protocol: { handle: vi.fn(), registerSchemesAsPrivileged: vi.fn() },
  shell: { openExternal: vi.fn() },
  dialog: { showOpenDialog: vi.fn() },
}));
vi.mock('../../../electron/utils/broadcast', () => ({ broadcastToAllWindows: vi.fn() }));

type Handler = (event: unknown, ...args: unknown[]) => Promise<unknown>;
const handlers = new Map<string, Handler>();

import { registerIpcHandlers, type IpcHandlerDependencies } from '../../../electron/handlers/ipc-handlers';
import { agents, wireDialogProbe } from '../../../electron/core/agent-manager';
import { launchAbandoned, launchBegins, resetLaunches } from '../../../electron/core/agent-launch';
import {
  FIELD_PROBE_MS, PROGRAMMATIC_SUBMIT_DELAY_MS, TYPING_PAUSE_MS, oweToFirstMessage, ptyProcesses, resetTerminalInput, setCliProbe, setDialogProbe,
} from '../../../electron/core/pty-manager';
import { setLiveTaskLedger, type HandOff, type TaskLedger } from '../../../electron/services/task-ledger';
import type { AgentStatus, AppSettings } from '../../../electron/types';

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

const paste = (text: string) => `\x1b[200~${text}\x1b[201~`;
const FOLDER = '/add-dir /projects/docs';
const SKILL = 'use this skill: tidy-notes';
let written: string[] = [];
let terminal: { write: (data: string) => void };
let handedOff: HandOff[] = [];
const line = (text: string) => handlers.get('agent:line')!({}, { id: 'worker', line: text });
const key = (input: string) => handlers.get('agent:input')!({}, { id: 'worker', input });
const agent = () => agents.get('worker')!;
const asks = () => { agent().status = 'waiting'; agent().waitingReason = 'permission'; };
const answered = () => { agent().status = 'running'; agent().waitingReason = undefined; };
/** Long enough for a held line to be looked at again, pasted, and its Enter sent. */
const goesIn = () => vi.advanceTimersByTimeAsync(FIELD_PROBE_MS + PROGRAMMATIC_SUBMIT_DELAY_MS + 100);

beforeEach(() => {
  vi.useFakeTimers();
  handlers.clear();
  written = [];
  handedOff = [];
  terminal = { write: (data) => { written.push(data); } };
  agents.clear();
  ptyProcesses.clear();
  resetLaunches();
  registerIpcHandlers(deps());
  wireDialogProbe();
  setLiveTaskLedger({ handedOff: (_id: string, handOff: HandOff) => { handedOff.push(handOff); } } as unknown as TaskLedger);
  ptyProcesses.set('pty-worker', terminal as never);
  agents.set('worker', {
    id: 'worker', name: 'Worker', status: 'idle', provider: 'claude',
    projectPath: tmpHome, skills: [], output: [], ptyId: 'pty-worker', lastActivity: new Date().toISOString(),
  } as unknown as AgentStatus);
});

afterEach(() => {
  resetTerminalInput(terminal as never);
  resetLaunches();
  setLiveTaskLedger(null);
  setDialogProbe(null);
  setCliProbe(null);
  vi.useRealTimers();
});

describe('a line made by a gesture in the window', () => {
  it.each([['a folder added', FOLDER], ['a skill dropped', SKILL]])('1, 2. waits for the question to be answered, then goes in whole and once: %s', async (_what, text) => {
    asks();
    expect(await line(text)).toMatchObject({ success: true, held: true });
    await vi.advanceTimersByTimeAsync(60_000);
    expect(written).toEqual([]);

    answered();
    await goesIn();
    expect(written).toEqual([paste(text), '\r']);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(written).toEqual([paste(text), '\r']);
  });

  it('1. a question opened between the line and its Enter gets no Enter', async () => {
    expect(await line(SKILL)).toEqual({ success: true });
    asks();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(written).toEqual([paste(SKILL)]);
    answered();
    await goesIn();
    expect(written).toEqual([paste(SKILL), '\r']);
  });

  it('2. with no question open, it goes in at once', async () => {
    expect(await line(FOLDER)).toEqual({ success: true });
    await vi.advanceTimersByTimeAsync(PROGRAMMATIC_SUBMIT_DELAY_MS + 100);
    expect(written).toEqual([paste(FOLDER), '\r']);
  });

  it('3. a person answers the question while the line waits', async () => {
    asks();
    await line(FOLDER);
    expect(await key('1')).toEqual({ success: true });
    expect(await key('\r')).toEqual({ success: true });
    expect(written).toEqual(['1', '\r']);
  });

  it('4. a command stays bare, and what the CLI is owed goes with the first message to its model', async () => {
    oweToFirstMessage(terminal as never, 'how Tars works');
    await line(FOLDER);
    await vi.advanceTimersByTimeAsync(PROGRAMMATIC_SUBMIT_DELAY_MS + 100);
    expect(written).toEqual([paste(FOLDER), '\r']);

    written.length = 0;
    await line(SKILL);
    await vi.advanceTimersByTimeAsync(PROGRAMMATIC_SUBMIT_DELAY_MS + 100);
    expect(written.join('')).toBe(paste('how Tars works\n\n') + paste(SKILL) + '\r');
  });

  it('5. it hands no work over in Tars\'s name', async () => {
    await line(FOLDER);
    await vi.advanceTimersByTimeAsync(TYPING_PAUSE_MS);
    await line(SKILL);
    await vi.advanceTimersByTimeAsync(TYPING_PAUSE_MS);
    expect(written).toHaveLength(4);
    expect(handedOff).toEqual([]);
  });

  it('6. a CLI that is starting gets it once it is up', async () => {
    const launch = launchBegins('worker');
    const told = line(FOLDER);
    await vi.advanceTimersByTimeAsync(2_000);
    expect(written).toEqual([]);
    launchAbandoned('worker', launch);
    await goesIn();
    expect(await told).toEqual({ success: true });
    expect(written).toEqual([paste(FOLDER), '\r']);
  });

  it('6. with no terminal left, it says that it did not go in', async () => {
    ptyProcesses.clear();
    expect(await line(FOLDER)).toMatchObject({ success: false });
    agent().ptyId = undefined;
    expect(await line(FOLDER)).toMatchObject({ success: false });
    expect(written).toEqual([]);
  });
});

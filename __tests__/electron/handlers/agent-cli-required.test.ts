import { describe, it, expect, vi, beforeEach, beforeAll, afterAll } from 'vitest';
import * as fs from 'node:fs';
import * as path from 'node:path';
import * as pty from 'node-pty';

/**
 * An agent's CLI is always named, and is one Tars knows (3.0.0: no CLI is the main one). The window's real handlers:
 * agent:create, agent:update and agent:start; only node-pty is replaced.
 *
 * A missing or unknown provider was read as Claude Code by every reader (providers/index.ts getProvider), so an agent
 * could run another CLI than the one asked for, on another account, with nothing said. How it can fail, written before
 * the code:
 * 1. The window makes an agent with no CLI, or on one Tars does not know; or the refusal comes after its worktree or
 *    its terminal was made.
 * 2. An edit moves an agent to a CLI Tars does not know, or to none, and it runs Claude Code from then on.
 * 3. An agent already saved on an unknown CLI (a newer Tars's file) can no longer be renamed, or moved to a CLI Tars
 *    knows, because its own id is refused when the window sends it back.
 * 4. Such an agent starts, as Claude Code; or its start fails without the id and what to do.
 * 5. An agent whose record has no CLI yet (agents.json could not be written at this launch) no longer starts.
 */

const { tmpHome } = vi.hoisted(() => ({
  tmpHome: process.getBuiltinModule('node:path').join(process.getBuiltinModule('node:os').tmpdir(), `tars-agent-cli-${process.pid}-${Date.now()}`),
}));

vi.mock('os', async (importOriginal) => {
  const actual = await importOriginal<typeof import('os')>();
  return { ...actual, homedir: () => tmpHome, default: { ...actual, homedir: () => tmpHome } };
});
vi.mock('node-pty', () => ({
  spawn: vi.fn(() => ({ pid: 5243, process: 'bash', write: vi.fn(), kill: vi.fn(), resize: vi.fn(), onData: vi.fn(), onExit: vi.fn() })),
}));
vi.mock('electron-updater', () => ({
  autoUpdater: {
    autoDownload: false, autoInstallOnAppQuit: true,
    on: vi.fn(), checkForUpdates: vi.fn(), downloadUpdate: vi.fn(), quitAndInstall: vi.fn(),
  },
}));
vi.mock('electron', () => ({
  app: {
    getPath: () => tmpHome, getAppPath: () => process.cwd(), isPackaged: false,
    getVersion: () => '3.0.0', getName: () => 'Tars', on: vi.fn(), whenReady: vi.fn(),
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
import { agents, initAgentPty } from '../../../electron/core/agent-manager';
import { startRefusal } from '../../../electron/core/agent-launch';
import { ptyProcesses } from '../../../electron/core/pty-manager';
import { unnamedCliRefusal } from '../../../electron/providers/not-offered';
import { isSuperAgent } from '../../../electron/utils';
import type { AgentStatus, AppSettings } from '../../../electron/types';

const hostPlatform = Object.getOwnPropertyDescriptor(process, 'platform')!;
beforeAll(() => {
  if (process.platform === 'win32') Object.defineProperty(process, 'platform', { ...hostPlatform, value: 'linux' });
});
afterAll(() => {
  Object.defineProperty(process, 'platform', hostPlatform);
  fs.rmSync(tmpHome, { recursive: true, force: true });
});

const project = path.join(tmpHome, 'maple-creek');

function deps(): IpcHandlerDependencies {
  const fixed: Record<string, unknown> = {
    agents,
    ptyProcesses,
    saveAgents: vi.fn(),
    getAppSettings: () => ({} as AppSettings),
    initAgentPty: (agent: AgentStatus) => initAgentPty(agent, vi.fn(), vi.fn()),
    isSuperAgent,
  };
  return new Proxy(fixed, {
    get(target, key: string) {
      if (key in target) return target[key];
      target[key] = key.endsWith('ptyProcesses') ? new Map() : vi.fn();
      return target[key];
    },
  }) as unknown as IpcHandlerDependencies;
}

function record(id: string, provider: string | undefined): AgentStatus {
  const agent = {
    id, name: id, status: 'idle', projectPath: project, skills: [], output: [], lastActivity: new Date().toISOString(),
    permissionMode: 'normal', role: 'worker', ...(provider === undefined ? {} : { provider }),
  } as unknown as AgentStatus;
  agents.set(id, agent);
  return agent;
}

const invoke = async (channel: string, ...args: unknown[]) => handlers.get(channel)!({}, ...args);
const create = (config: Record<string, unknown>) => invoke('agent:create', { projectPath: project, skills: [], name: 'New', ...config });
const update = (params: Record<string, unknown>) => invoke('agent:update', params) as Promise<{ success: boolean; error?: string }>;

beforeEach(() => {
  fs.rmSync(tmpHome, { recursive: true, force: true });
  fs.mkdirSync(project, { recursive: true });
  agents.clear();
  ptyProcesses.clear();
  handlers.clear();
  vi.mocked(pty.spawn).mockClear();
  registerIpcHandlers(deps());
});

const unknownText = (id: string) => `this Tars does not know the provider "${id}". Update Tars, or give the agent another one`;
const UNKNOWN = unknownText('a-cli-of-tomorrow');
const NONE = 'no CLI is named for it. Choose the one it runs on';

describe('making an agent (1)', () => {
  it.each([
    ['none', {}, NONE],
    ['an empty one', { provider: '' }, NONE],
    ['one Tars does not know', { provider: 'a-cli-of-tomorrow' }, UNKNOWN],
  ])('on %s is refused, before its worktree and its terminal', async (_what, cli, why) => {
    await expect(create({ ...cli, worktree: { enabled: true, branchName: 'feat/x' } })).rejects.toThrow(`Not created: ${why}.`);
    expect(agents.size).toBe(0);
    expect(fs.readdirSync(project)).toEqual([]);
    expect(pty.spawn).not.toHaveBeenCalled();
  });

  it('on a CLI Tars knows writes it as it was asked', async () => {
    const made = await create({ provider: 'opencode' }) as AgentStatus;
    expect(agents.get(made.id)?.provider).toBe('opencode');
  });

  it('a name every object has is no CLI, and what does not show is written out', () => {
    expect(unnamedCliRefusal('constructor')).toBe(unknownText('constructor'));
    expect(unnamedCliRefusal('co\u202Edex')).toBe(unknownText('co[U+202E]dex'));
    expect(unnamedCliRefusal(['claude'])).toBe(NONE);
    expect(unnamedCliRefusal('codex')).toBeNull();
    expect(unnamedCliRefusal('local')).toBeNull();
  });
});

describe('editing an agent (2, 3)', () => {
  it.each([['a-cli-of-tomorrow', UNKNOWN], ['', NONE], [null, NONE]])('to %j is refused, and nothing is saved', async (provider, why) => {
    const agent = record('a', 'codex');
    expect(await update({ id: 'a', provider, name: 'Renamed' })).toMatchObject({ success: false, error: `Not saved: ${why}.` });
    expect(agent).toMatchObject({ provider: 'codex', name: 'a' });
  });

  it('one on an unknown CLI is renamed with its id sent back, and moved to a CLI Tars knows', async () => {
    const agent = record('a', 'a-cli-of-tomorrow');
    expect(await update({ id: 'a', provider: 'a-cli-of-tomorrow', name: 'Renamed' })).toMatchObject({ success: true });
    expect(agent).toMatchObject({ provider: 'a-cli-of-tomorrow', name: 'Renamed' });
    expect(await update({ id: 'a', provider: 'codex' })).toMatchObject({ success: true });
    expect(agent.provider).toBe('codex');
  });
});

describe('starting an agent (4, 5)', () => {
  it('on an unknown CLI is refused with its id and what to do, and opens nothing', async () => {
    record('a', 'a-cli-of-tomorrow');
    await expect(invoke('agent:start', { id: 'a', prompt: 'hello' })).rejects.toThrow(
      `a cannot start: ${UNKNOWN}.`,
    );
    expect(pty.spawn).not.toHaveBeenCalled();
    // The other starts ask the same gate: a task's, a wake's, a bot's (core/agent-launch.ts).
    expect(await startRefusal('a')).toContain(UNKNOWN);
  });

  it('with no CLI written yet, or on one Tars knows, goes through the gate', async () => {
    record('none', undefined);
    record('codex', 'codex');
    expect(await startRefusal('none')).toBeNull();
    expect(await startRefusal('codex')).toBeNull();
  });
});

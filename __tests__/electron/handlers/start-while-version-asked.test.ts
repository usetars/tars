import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { EventEmitter } from 'node:events';

/**
 * A second start of an agent while the script that starts its claude is asked its version (BAC-919, the second
 * reading). The question takes up to 3 s, between the check that no CLI runs in the agent's terminal and the opening
 * of that terminal: starts of the API hold a lock together, a start from the window does not hold it. The real route,
 * handler and initAgentPty run here, on a real script that takes a second to answer, and node-pty is replaced by a
 * terminal that records its command and what is typed into it.
 *
 * How it fails, written before the code (2026-12-24):
 * S1. Started by its orchestrator with a task, then from the window: two programs; or one, without the task; or the
 *     window's launch line typed, into a claude or a terminal that is gone.
 * S2. The other way round: the API's start ends the window's terminal, or opens one beside it.
 * S3. The agent does not read as starting while the script is asked, so its Start button and every sender see an agent
 *     at rest; or it goes on reading so once the start was refused.
 * S4. A CLI that came up in its terminal during the question (one no start of these made) is ended by the API's start,
 *     or typed into by the window's.
 * S5. Stopped, then started again, while the first start still waits: the second is refused with it.
 * S6. An agent on a local model, whose terminal is there already, is stopped during the question and started all the
 *     same; or a CLI that came up in it is ended.
 * S7. A chat's runner read as starting would pass for one that has its slot: it is not marked before its terminal.
 * And after the third reading (2026-12-24):
 * S8. Stopped during a later wait than the question (what a CLI is asked before its line is built, `prepareLaunch`), a
 *     start goes on: over a second start, whose program it ends or beside which it types; or alone, on the task of an
 *     agent that was stopped.
 * S9. Resumed after an abrupt end of Tars while the window starts it: the resume is refused and its note lost, or the
 *     note goes twice, or a second program is started for it.
 * S10. Restarted while a start of it is in hand: its terminal is closed for a launch that is then refused, and it reads
 *     as failed.
 */

const { tmpHome } = vi.hoisted(() => ({
  tmpHome: process.getBuiltinModule('node:path').join(process.getBuiltinModule('node:os').tmpdir(), `tars-start-version-${process.pid}-${Date.now()}`),
}));

type FakePty = { file: string; args: string[]; process: string; write: ReturnType<typeof vi.fn>; kill: ReturnType<typeof vi.fn> };
const spawned = vi.hoisted(() => [] as FakePty[]);

vi.mock('os', async (importOriginal) => {
  const actual = await importOriginal<typeof import('os')>();
  return { ...actual, homedir: () => tmpHome, default: { ...actual, homedir: () => tmpHome } };
});
vi.mock('node-pty', () => ({
  spawn: vi.fn((file: string, args: string[]) => {
    const terminal = { pid: 4242 + spawned.length, file, args, process: file, write: vi.fn(), kill: vi.fn(), resize: vi.fn(), onData: vi.fn(() => ({ dispose() {} })), onExit: vi.fn() };
    spawned.push(terminal);
    return terminal;
  }),
}));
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
vi.mock('../../../electron/utils/broadcast', () => ({ broadcastToAllWindows: vi.fn() }));
vi.mock('../../../electron/services/tasmania-client', () => ({
  getTasmaniaStatus: vi.fn(async () => ({ status: 'running', endpoint: 'http://127.0.0.1:9/v1', modelName: 'local-model' })),
}));

type Handler = (event: unknown, ...args: unknown[]) => Promise<unknown>;
const handlers = new Map<string, Handler>();

import { registerIpcHandlers, type IpcHandlerDependencies } from '../../../electron/handlers/ipc-handlers';
import { agents, initAgentPty } from '../../../electron/core/agent-manager';
import { restartAgent } from '../../../electron/core/agent-restart';
import { cliRunningIn, spawnAgentPty } from '../../../electron/core/agent-pty';
import { noteEndAsked } from '../../../electron/core/agent-stop';
import { ptyProcesses } from '../../../electron/core/pty-manager';
import { launchAgent, resetLaunches, sessionStarted, sessionStarting } from '../../../electron/core/agent-launch';
import { resetResumeTracking } from '../../../electron/utils/resume-session';
import { getProvider } from '../../../electron/providers';
import { resumeInterrupted } from '../../../electron/services/crash-resume';
import { resetStateMod } from '../../../electron/services/state-mod';
import { registerAgentRoutes } from '../../../electron/services/api-routes/agent-routes';
import type { RouteApp, RouteContext, RouteRequest } from '../../../electron/services/api-routes/types';
import type { AgentStatus, AppSettings } from '../../../electron/types';
import { cannotPlantPosixInstall } from '../../setup/posix-install-layout';

const project = path.join(tmpHome, 'project');
const TASK = 'Check the harbor lights';
let script: string;
let run = 0;

function deps(): IpcHandlerDependencies {
  const fixed: Record<string, unknown> = {
    agents, ptyProcesses, saveAgents: vi.fn(), getAppSettings: () => ({} as AppSettings),
    initAgentPty: (agent: AgentStatus) => initAgentPty(agent, null, vi.fn(), vi.fn()),
  };
  return new Proxy(fixed, {
    get(target, key: string) {
      if (key in target) return target[key];
      target[key] = key.endsWith('ptyProcesses') ? new Map() : vi.fn();
      return target[key];
    },
  }) as unknown as IpcHandlerDependencies;
}

/** An agent at rest with no terminal, its claude started by the script, and its project's orchestrator. */
function worker(more: Partial<AgentStatus> = {}): AgentStatus {
  const rest = { status: 'idle', provider: 'claude', projectPath: project, skills: [], output: [], lastActivity: new Date().toISOString(), permissionMode: 'bypass' };
  agents.set('orch', { ...rest, id: 'orch', name: 'Orchestrator', role: 'orchestrator', status: 'running' } as unknown as AgentStatus);
  const agent = { ...rest, id: 'worker', name: 'Harbor Worker', cliPath: script, ...more } as unknown as AgentStatus;
  agents.set(agent.id, agent);
  return agent;
}

type Answer = { status: number; data: Record<string, unknown> };
const fromTheWindow = (prompt = '') => handlers.get('agent:start')!({}, { id: 'worker', prompt, options: {} }) as Promise<{ success: boolean; cliRunning?: boolean; error?: string }>;

/** POST /api/agents/worker/start from the project's orchestrator, through the real route. */
function throughTheApi(prompt = TASK): Promise<Answer> {
  const app: RouteApp = {
    routes: [],
    add(method, pattern, handler) { this.routes.push({ method, pattern, handler }); },
    get(pattern, handler) { this.add('GET', pattern, handler); },
    post(pattern, handler) { this.add('POST', pattern, handler); },
    put(pattern, handler) { this.add('PUT', pattern, handler); },
    delete(pattern, handler) { this.add('DELETE', pattern, handler); },
  };
  registerAgentRoutes(app, {
    mainWindow: null, appSettings: {} as AppSettings, getAppSettings: () => ({} as AppSettings),
    getTelegramBot: () => null, getSlackApp: () => null, slackResponseChannel: null, slackResponseThreadTs: null,
    handleStatusChangeNotificationCallback: vi.fn(), sendNotificationCallback: vi.fn(),
    initAgentPtyCallback: vi.fn(async () => 'unused'), agentStatusEmitter: new EventEmitter(),
  } as unknown as RouteContext);
  const pathname = '/api/agents/worker/start';
  const route = app.routes.find(r => r.method === 'POST' && typeof r.pattern !== 'string' && r.pattern.test(pathname))!;
  return new Promise((resolve, reject) => {
    Promise.resolve(route.handler({
      method: 'POST', pathname, url: new URL(`http://localhost${pathname}`), body: { prompt },
      raw: { headers: {}, on: () => {} }, res: {}, params: { id: 'worker' }, callerAgentId: 'orch',
    } as unknown as RouteRequest, (data, status = 200) => resolve({ data: data as Record<string, unknown>, status }), {} as RouteContext)).catch(reject);
  });
}

const beingAsked = () => vi.waitFor(() => { if (!fs.existsSync(`${script}.asked`)) throw new Error('not asked yet'); }, { timeout: 10_000, interval: 10 });
const typed = (terminal: FakePty) => terminal.write.mock.calls.map(call => String(call[0])).join('');
/** How a terminal was given its program: by its own command, or by a line typed into its shell. One too long for a line is in a file it reads. */
function commandOf(terminal: FakePty): string {
  const text = [...terminal.args, typed(terminal)].join('\n').replace(/\x1b\[20[01]~/g, '');
  const file = /\. '([^']+\.sh)'/.exec(text)?.[1];
  return file && fs.existsSync(file) ? `${text}\n${fs.readFileSync(file, 'utf8')}` : text;
}
const programs = () => spawned.filter(terminal => commandOf(terminal).includes(script));
const current = (agent: AgentStatus) => (agent.ptyId ? ptyProcesses.get(agent.ptyId) as unknown as FakePty : undefined);
/** Stopped, as stopAgent leaves it: the stop noted, its terminal closed and gone. */
function stop(agent: AgentStatus): void {
  noteEndAsked(agent.id);
  if (agent.ptyId) ptyProcesses.delete(agent.ptyId);
  Object.assign(agent, { ptyId: undefined, status: 'stopped' });
}
/** Holds the first start that asks its CLI what its line needs, and lets every later one through. */
function holdPrepareLaunch(): { reached: Promise<void>; release: () => void } {
  let release = () => {};
  let reach = () => {};
  const held = new Promise<void>((resolve) => { release = resolve; });
  const reached = new Promise<void>((resolve) => { reach = resolve; });
  let calls = 0;
  getProvider('claude').prepareLaunch = async () => {
    calls += 1;
    if (calls > 1) return;
    reach();
    await held;
  };
  return { reached, release };
}
/** A shell waiting in the agent's terminal, no CLI in it. */
function openShell(agent: AgentStatus): FakePty {
  const shell = spawnAgentPty({
    binaryName: 'claude', shell: '/bin/bash', args: ['-l'], runsCommand: false, cwd: project, cols: 120, rows: 30, env: { CLAUDE_AGENT_ID: agent.id }, cliPath: script,
  }) as unknown as FakePty;
  ptyProcesses.set('shell', shell as never);
  Object.assign(agent, { ptyId: 'shell', ptyCwd: project });
  return shell;
}
/** A CLI in the agent's terminal that none of these starts made. */
function cliComesUp(agent: AgentStatus): FakePty {
  const terminal = spawnAgentPty({
    binaryName: 'claude', shell: '/bin/bash', args: ['-l', '-c', 'exec another'], runsCommand: true, cwd: project, cols: 120, rows: 30,
    env: { CLAUDE_AGENT_ID: agent.id }, cliPath: '/nowhere/claude',
  }) as unknown as FakePty;
  ptyProcesses.set('came-up', terminal as never);
  agent.ptyId = 'came-up';
  agent.ptyCwd = project;
  return terminal;
}

beforeEach(() => {
  fs.mkdirSync(project, { recursive: true });
  run += 1;
  script = path.join(tmpHome, `claude-${run}`);
  fs.writeFileSync(script, `#!/bin/sh\necho "$*" >> "$0.asked"\nsleep 1\necho '2.1.312 (Claude Code)'\n`, { mode: 0o755 });
  handlers.clear();
  agents.clear();
  ptyProcesses.clear();
  spawned.length = 0;
  resetLaunches();
  resetResumeTracking();
  resetStateMod();
  registerIpcHandlers(deps());
});
afterEach(() => { agents.clear(); ptyProcesses.clear(); delete getProvider('claude').prepareLaunch; });

describe.skipIf(cannotPlantPosixInstall())('a second start while the agent\'s script is asked its version', { timeout: 30_000 }, () => {
  it('S1. started with a task, then from the window: one program, with the task, and nothing typed', async () => {
    const agent = worker();
    const task = throughTheApi();
    await beingAsked();
    const refused = await fromTheWindow();
    expect((await task).status).toBe(200);
    expect(refused).toMatchObject({ success: false, cliRunning: true });
    expect(spawned).toHaveLength(1);
    expect(programs()).toEqual([spawned[0]]);
    expect(commandOf(spawned[0])).toContain(TASK);
    expect(typed(spawned[0])).toBe('');
    expect(current(agent)).toBe(spawned[0]);
    expect(agent).toMatchObject({ status: 'running', currentTask: TASK });
    expect(sessionStarting(agent)).toBe(true);
  });

  it('S2. started from the window, then with a task: the window\'s goes on alone, and the API says why', async () => {
    const agent = worker();
    const window = fromTheWindow();
    await beingAsked();
    const task = await throughTheApi();
    expect(await window).toMatchObject({ success: true });
    expect(task).toMatchObject({ status: 409, data: { starting: true } });
    expect(spawned).toHaveLength(1);
    expect(spawned[0].kill).not.toHaveBeenCalled();
    expect(programs()).toEqual([spawned[0]]);
    expect(current(agent)).toBe(spawned[0]);
  });

  it('S3. it reads as starting while the script is asked, and no longer once the start was refused', async () => {
    const agent = worker();
    const task = throughTheApi();
    await beingAsked();
    expect(sessionStarting(agent)).toBe(true);
    noteEndAsked(agent.id);
    expect((await task).status).toBe(409);
    expect(sessionStarting(agent)).toBe(false);
    expect(spawned).toEqual([]);
  });

  it.each([['through the API', () => throughTheApi()], ['from the window', () => fromTheWindow('')]] as Array<[string, () => Promise<unknown>]>)(
    'S4. a CLI that came up meanwhile is neither ended nor typed into by a start %s', async (_how, start) => {
      const agent = worker();
      const asked = start();
      await beingAsked();
      const cli = cliComesUp(agent);
      const answer = await asked as Record<string, unknown>;
      expect(answer.data ?? answer).toMatchObject({ cliRunning: true });
      expect(cli.kill).not.toHaveBeenCalled();
      expect(typed(cli)).toBe('');
      expect(current(agent)).toBe(cli);
      expect(programs()).toEqual([]);
    });

  it('S5. stopped, then started again from the window while the first start waits: it starts once', async () => {
    const agent = worker();
    const task = throughTheApi();
    await beingAsked();
    noteEndAsked(agent.id);
    const again = await fromTheWindow();
    expect((await task).status).toBe(409);
    expect(again).toMatchObject({ success: true });
    expect(programs()).toHaveLength(1);
    expect(current(agent)).toBe(programs()[0]);
  });

  it.each([['it is stopped', true], ['a CLI comes up', false]])('S6. on a local model, %s meanwhile: its terminal stays, and nothing is started', async (_what, stopped) => {
    const agent = worker({ provider: 'local', localModel: 'local-model' } as Partial<AgentStatus>);
    const shell = openShell(agent);
    const asked = fromTheWindow().then(answer => answer, (err: Error) => ({ success: false, error: err.message }));
    await beingAsked();
    if (stopped) noteEndAsked(agent.id);
    else shell.process = 'claude';
    expect(await asked).toMatchObject({ success: false });
    expect(shell.kill).not.toHaveBeenCalled();
    expect(spawned).toEqual([shell]);
    expect(typed(shell)).toBe('');
  });

  it('S7. a chat\'s runner is not marked as starting before it has its slot', async () => {
    const agent = worker({ kind: 'chat' } as Partial<AgentStatus>);
    const task = throughTheApi();
    await beingAsked();
    expect(sessionStarting(agent)).toBe(false);
    await task;
  });

  const eitherWay: Array<[string, () => Promise<unknown>]> = [['through the API', () => throughTheApi()], ['from the window', () => fromTheWindow(TASK)]];
  const refusedOnceStopped = (answer: unknown) => expect((answer as Partial<Answer>).data ?? answer).toMatchObject({ error: expect.stringContaining('was stopped or deleted') });

  it.each(eitherWay)('S8. started %s, stopped while its CLI is asked what its line needs, then started again: the second alone', async (_how, start) => {
    const agent = worker();
    const { reached, release } = holdPrepareLaunch();
    const first = start();
    await reached;
    stop(agent);
    expect(await fromTheWindow()).toMatchObject({ success: true });
    const second = current(agent);
    release();
    refusedOnceStopped(await first);
    expect(programs()).toEqual([second]);
    expect(second?.kill).not.toHaveBeenCalled();
    expect(current(agent)).toBe(second);
    expect(commandOf(second!)).not.toContain(TASK);
    expect(agent.currentTask).toBeUndefined();
  });

  it.each(eitherWay)('S8. started %s, then stopped in that wait: nothing is started, and it stays stopped', async (_how, start) => {
    const agent = worker();
    const { reached, release } = holdPrepareLaunch();
    const first = start();
    await reached;
    stop(agent);
    release();
    refusedOnceStopped(await first);
    expect(programs()).toEqual([]);
    expect(agent).toMatchObject({ status: 'stopped', ptyId: undefined });
    expect(sessionStarting(agent)).toBe(false);
  });

  it('S9. resumed after an abrupt end while the window starts it: one program, and the note once, in its session', async () => {
    const agent = worker();
    const window = fromTheWindow();
    await beingAsked();
    const notes: string[] = [];
    const running = () => cliRunningIn(agent.ptyId ? ptyProcesses.get(agent.ptyId) : undefined);
    // As services/restart-recovery.ts wires it, but for the typing itself.
    const resumed = resumeInterrupted({ working: [{ agentId: agent.id }], lastWriteAt: Date.now() - 60_000 } as never, {
      agent: () => agent, cliRunning: running, launch: (id, note) => launchAgent(id, note), sessionUp: (_id, ms) => sessionStarted(agent, ms),
      typeNote: async (_id, note) => { notes.push(note); return true; }, transcriptOf: () => undefined, tmpDirOf: () => undefined, log: () => {},
    });
    expect(await window).toMatchObject({ success: true });
    expect(notes, 'typed before its session was up').toEqual([]);
    // Its claude takes the terminal, and registers its session.
    spawned[0].process = 'claude';
    agent.sessionRegisteredAt = new Date().toISOString();
    expect(await resumed).toEqual([{ agentId: agent.id, how: 'typed' }]);
    expect(notes).toEqual([expect.stringContaining('stopped abruptly')]);
    expect(programs()).toEqual([spawned[0]]);
    expect(spawned).toHaveLength(1);
  });

  it('S10. restarted while a start of it is in hand: refused before its terminal is closed, and the start goes on', async () => {
    const agent = worker();
    const shell = openShell(agent);
    const task = throughTheApi();
    await beingAsked();
    expect(await restartAgent(agent.id)).toMatchObject({ success: false, error: expect.stringContaining('already being started') });
    expect(shell.kill).not.toHaveBeenCalled();
    expect(agent).toMatchObject({ status: 'idle', ptyId: 'shell' });
    expect((await task).status).toBe(200);
    expect(programs()).toHaveLength(1);
    expect(commandOf(programs()[0])).toContain(TASK);
  });
});

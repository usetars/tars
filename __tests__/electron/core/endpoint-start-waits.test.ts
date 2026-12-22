import { describe, it, expect, vi, beforeEach, afterEach, beforeAll, afterAll } from 'vitest';
import * as fs from 'node:fs';
import * as http from 'node:http';
import * as path from 'node:path';
import { EventEmitter } from 'node:events';

/**
 * A start of an agent on a model server while the endpoint proxy (API_PORT + 2) does not listen yet (BAC-922, the
 * Audit's refusal of #995 at 645642939). The case the ticket names: Tars is started again while the one just quit still
 * holds both ports. The local API and the proxy try again at the same moments, the API first: every start that waited
 * for the API went on at once, found the proxy one tick short of its port and was refused, once and in silence. The
 * real start paths run here (initAgentPty, the API's dispatch, a restart), with the real proxy on a real port that a
 * stand-in holds, and node-pty replaced by a terminal that records nothing.
 *
 * How it fails, written before the code:
 * W1. The window's start, a wake or a resume (initAgentPty), asked while both ports are held, is refused when both are
 *     given back together; or a terminal's token is minted, or the holder reached, while it waits.
 * W2. The same through the API (spawnAgentSession).
 * W3. The port stays held: the start waits for good, instead of being refused once the third try failed (the line at
 *     the top of the window shows from there); the refusal is an error of no kind, so the agent reads as it was and
 *     the API answers 500 "Internal server error".
 * W4. The refusal comes after the agent's terminal was ended: it loses the one it had and gets none (the API's start
 *     over a waiting shell, and a restart of a running CLI).
 * W5. The endpoint is not approved: the refusal says to try again in a minute, which changes nothing.
 * W6. An agent on no endpoint waits too.
 * W7. After Tars stopped trying, a start is refused though the port is free; or, once it started, the reason stays.
 * W8. Both ports are given back later than the third try: a start let go by the API at that instant is refused,
 *     while the proxy's own try is due in the same moment.
 * W9. Two tasks handed in a row while the port is held (the Audit's M3 at d9de9b6a7): the second waited its turn, its
 *     refusal is thrown where nobody listens, and its asker reads `starting` for good; a queued message says its
 *     terminal did not take it; or what was asked stays on the agent.
 * W10. The agent is stopped or deleted while its start waits, for the proxy or for the local API (the Audit's M4): it
 *     starts again all the same, or a deleted one gets a terminal nothing names; or the stop loses who asked for it.
 *     An agent that was stopped already, started, then stopped again while it waits: the same.
 * W11. Started, stopped, then started again from the window before the wait is over (the Audit's B2 at 78777fec8): the
 *     second start joins the opening the stop ended and is refused with it; or two starts after the stop open two
 *     terminals; or a second stop, asked while the second start waits, does not hold it.
 */

const { tmpHome, minted } = vi.hoisted(() => {
  // Its own ports, read by electron/constants at import: the proxy is on the second one after this.
  process.env.DOROTHY_API_PORT = '31743';
  process.env.DOROTHY_E2E = '1';
  return {
    tmpHome: process.getBuiltinModule('node:path').join(process.getBuiltinModule('node:os').tmpdir(), `tars-proxy-start-waits-${process.pid}-${Date.now()}`),
    minted: [] as string[],
  };
});

vi.mock('os', async (importOriginal) => {
  const actual = await importOriginal<typeof import('os')>();
  return { ...actual, homedir: () => tmpHome, default: { ...actual, homedir: () => tmpHome } };
});
vi.mock('node-pty', () => ({
  spawn: vi.fn((file: string) => ({
    pid: 4242, process: file, write: vi.fn(), kill: vi.fn(), resize: vi.fn(), onData: vi.fn(), onExit: vi.fn(),
  })),
}));
vi.mock('../../../electron/core/agent-tokens', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../electron/core/agent-tokens')>();
  return { ...actual, mintAgentToken: (id: string) => { minted.push(id); return actual.mintAgentToken(id); } };
});
vi.mock('electron-updater', () => ({
  autoUpdater: {
    autoDownload: false, autoInstallOnAppQuit: true,
    on: vi.fn(), checkForUpdates: vi.fn(), downloadUpdate: vi.fn(), quitAndInstall: vi.fn(),
  },
}));
vi.mock('electron', () => ({
  app: {
    getPath: () => tmpHome, getAppPath: () => process.cwd(), isPackaged: false,
    getVersion: () => '2.0.6', getName: () => 'Tars', on: vi.fn(), whenReady: vi.fn(),
  },
  BrowserWindow: Object.assign(vi.fn(), { getAllWindows: () => [] }),
  Notification: vi.fn(),
  ipcMain: { handle: (channel: string, handler: unknown) => { handlers.set(channel, handler as Handler); } },
  protocol: { handle: vi.fn(), registerSchemesAsPrivileged: vi.fn() },
  shell: { openExternal: vi.fn() },
  dialog: { showOpenDialog: vi.fn() },
}));
// Neither the machine's processes nor its containers are looked at: a stop here has nothing of its own to end.
vi.mock('../../../electron/core/born-processes', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../electron/core/born-processes')>()),
  endBornProcesses: async () => ({ ended: [], endedProcesses: [], spared: [], unknown: false }),
  stopLabelledContainers: async () => ({ stopped: [], unknown: false }),
}));
vi.mock('../../../electron/utils/broadcast', () => ({ broadcastToAllWindows: vi.fn() }));

type Handler = (event: unknown, ...args: unknown[]) => Promise<unknown>;
const handlers = new Map<string, Handler>();

import { registerIpcHandlers, type IpcHandlerDependencies } from '../../../electron/handlers/ipc-handlers';
import { agents, initAgentPty, startCliInTerminal } from '../../../electron/core/agent-manager';
import { stopAgent } from '../../../electron/core/agent-stop';
import { removeAgent } from '../../../electron/core/agent-remove';
import { oneTaskQueue } from '../../../electron/core/one-task';
import { ptyProcesses } from '../../../electron/core/pty-manager';
import { resetLaunches } from '../../../electron/core/agent-launch';
import { registerAgentRoutes } from '../../../electron/services/api-routes/agent-routes';
import { apiAnswerForError } from '../../../electron/core/pty-pool';
import { noteApiPhase } from '../../../electron/core/api-listening';
import { restartAgent } from '../../../electron/core/agent-restart';
import { configureTraces, ensureEndpointProxy } from '../../../electron/services/traces-runtime';
import { getEndpointProxyState, stopEndpointProxy } from '../../../electron/services/endpoint-proxy';
import { ENDPOINT_PROXY_PORT } from '../../../electron/constants';
import type { RouteApp, RouteContext, RouteRequest } from '../../../electron/services/api-routes/types';
import type { AgentStatus, AppSettings } from '../../../electron/types';

// The launch these run is darwin and linux's; on a Windows host they read it as linux.
const hostPlatform = Object.getOwnPropertyDescriptor(process, 'platform')!;
beforeAll(() => {
  if (process.platform === 'win32') Object.defineProperty(process, 'platform', { ...hostPlatform, value: 'linux' });
});
afterAll(() => { Object.defineProperty(process, 'platform', hostPlatform); });

const project = path.join(tmpHome, 'project');

function deps(): IpcHandlerDependencies {
  const fixed: Record<string, unknown> = {
    agents,
    ptyProcesses,
    saveAgents: vi.fn(),
    getAppSettings: () => ({} as AppSettings),
    // The real one, as main.ts hands it.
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

const EP = 'ep-start-waits';
const NOT_READY = 'Harbor Worker was not started: your model servers are not ready yet. Try again in a minute.';
const ADDRESS = 'http://127.0.0.1:9/v1';

/** The project's orchestrator, and an agent at rest: on the endpoint unless told otherwise. */
function restingAgent(more: Partial<AgentStatus> = {}): AgentStatus {
  agents.set('orch', {
    id: 'orch', role: 'orchestrator', name: 'Orchestrator', status: 'running', provider: 'claude', projectPath: project,
    skills: [], output: [], lastActivity: new Date().toISOString(),
  } as AgentStatus);
  const agent = {
    id: 'agent-a', name: 'Harbor Worker', status: 'idle', provider: 'claude', model: 'm', endpointId: EP,
    projectPath: project, skills: [], output: [], lastActivity: new Date().toISOString(), permissionMode: 'bypass', ...more,
  } as AgentStatus;
  agents.set(agent.id, agent);
  return agent;
}

/** A terminal the agent already has: `runs` is what runs in it. */
function openTerminal(agent: AgentStatus, runs: string): { kill: ReturnType<typeof vi.fn> } {
  const terminal = { pid: 4343, process: runs, write: vi.fn(), kill: vi.fn(), resize: vi.fn(), onData: vi.fn(), onExit: vi.fn() };
  ptyProcesses.set('old', terminal as unknown as Parameters<typeof ptyProcesses.set>[1]);
  agent.ptyId = 'old';
  agent.ptyCwd = project;
  return terminal;
}

const start = (agent: AgentStatus) => initAgentPty(agent, null, vi.fn(), vi.fn());

type Answer = { data: Record<string, unknown>; status: number };

/** A call of the real route, from the project's orchestrator, answered as soon as the route answers. */
function call(method: 'GET' | 'POST', url: string, body: Record<string, unknown> = {}): Promise<Answer> {
  const app: RouteApp = {
    routes: [],
    add(verb, pattern, handler) { this.routes.push({ method: verb, pattern, handler }); },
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
  const at = new URL(`http://localhost${url}`);
  const route = app.routes.find(r => r.method === method && typeof r.pattern !== 'string' && r.pattern.test(at.pathname))!;
  const id = (route.pattern as RegExp).exec(at.pathname)![1];
  return new Promise((resolve, reject) => {
    Promise.resolve(route.handler({
      method, pathname: at.pathname, url: at, body, raw: { headers: {}, on: () => {} }, res: {}, params: { id }, callerAgentId: 'orch',
    } as unknown as RouteRequest, (data, status = 200) => resolve({ data: data as Record<string, unknown>, status }), {} as RouteContext)).catch(reject);
  });
}
const dispatch = (id: string, message: string) => call('POST', `/api/agents/${id}/dispatch`, { message });
const runTask = (id: string, task: string) => call('POST', `/api/agents/${id}/run-task`, { task, answer: 'started' });

let holder: http.Server | null = null;
let received = 0;
const hold = () => new Promise<void>((resolve) => {
  holder = http.createServer((_req, res) => { received += 1; res.end('not tars'); });
  holder.listen(ENDPOINT_PROXY_PORT, '127.0.0.1', resolve);
});
const release = () => new Promise<void>((resolve) => {
  if (!holder) return resolve();
  const held = holder;
  holder = null;
  held.close(() => resolve());
});
const until = (what: () => boolean) => vi.waitFor(() => { if (!what()) throw new Error(JSON.stringify(getEndpointProxyState())); }, { timeout: 8_000, interval: 5 });
const failedTries = (n: number) => until(() => getEndpointProxyState().attempts === n && getEndpointProxyState().nextRetryInMs !== null);
/** What became of a start, read without waiting for it. */
const follow = <T>(p: Promise<T>) => {
  const f: { done: boolean; error?: unknown } = { done: false };
  p.then(() => { f.done = true; }, (error) => { f.done = true; f.error = error; });
  return f;
};

function onEndpoint(approved: boolean): void {
  const settings = { inferenceEndpoints: [{
    id: EP, name: 'Remote host', baseUrl: ADDRESS, models: ['m'], holdMaxSeconds: 30, extraHeaders: {},
    ...(approved ? { approved: true, approvedBaseUrl: ADDRESS, approvedExtraHeaders: {} } : { approved: false }),
  }] } as unknown as AppSettings;
  configureTraces({ getSettings: () => settings, setSettings: () => {}, writeSettings: () => {}, getAgent: (id) => agents.get(id), emit: () => {} });
}

beforeEach(() => {
  fs.rmSync(tmpHome, { recursive: true, force: true });
  fs.mkdirSync(project, { recursive: true });
  handlers.clear();
  agents.clear();
  ptyProcesses.clear();
  resetLaunches();
  minted.length = 0;
  received = 0;
  process.env.DOROTHY_API_RETRY_MS = '400';
  registerIpcHandlers(deps());
  onEndpoint(true);
});
afterEach(async () => {
  stopEndpointProxy();
  noteApiPhase('stopped', null);
  await release();
});

/** Both ports held and a start asked; then both given back, the API listening first, as at a restart of Tars. */
async function startAcrossARestart(ask: (agent: AgentStatus) => Promise<unknown>, triesBefore: number): Promise<AgentStatus> {
  // Long enough before the third try for the API to listen while the proxy's next one is still to come.
  if (triesBefore < 3) process.env.DOROTHY_API_RETRY_MS = '1500';
  await hold();
  noteApiPhase('retrying');
  const agent = restingAgent();
  ensureEndpointProxy();
  const asked = ask(agent);
  const seen = follow(asked);
  await failedTries(triesBefore);
  expect(seen.done).toBe(false);
  expect(minted).toEqual([]);
  await release();
  // The API's timer was set first: at the instant it listens, the proxy's next try is due and has not run.
  if (triesBefore >= 3) await new Promise((resolve) => setTimeout(resolve, 250));
  else expect(getEndpointProxyState().phase).toBe('retrying');
  noteApiPhase('listening');
  await asked;
  return agent;
}

describe('an agent on a model server, started while the endpoint proxy waits for its port', () => {
  it('W1. initAgentPty waits for the proxy when both ports are given back together, and nothing reached the holder', async () => {
    const agent = await startAcrossARestart(start, 1);
    expect(getEndpointProxyState().phase).toBe('listening');
    expect(ptyProcesses.size).toBe(1);
    expect(agent.error).toBeUndefined();
    expect(minted).toEqual([agent.id]);
    expect(received).toBe(0);
  });

  it('W2. so does a dispatch through the API', async () => {
    const agent = await startAcrossARestart((a) => dispatch(a.id, 'the task'), 1);
    expect(agent.ptyId && ptyProcesses.has(agent.ptyId)).toBe(true);
    expect(agent.status).toBe('running');
    expect(minted).toEqual([agent.id]);
    expect(received).toBe(0);
  });

  it('W3. the port held on, a start is refused once the third try failed: the agent says why, and the API too', async () => {
    await hold();
    const agent = restingAgent();
    const error = await start(agent).then(() => undefined, (e: unknown) => e as Error);
    expect(error?.message).toBe(NOT_READY);
    expect(getEndpointProxyState()).toMatchObject({ phase: 'retrying', attempts: 3 });
    expect(agent).toMatchObject({ status: 'error', error: NOT_READY });
    expect(apiAnswerForError(error)).toEqual({ status: 503, body: { error: NOT_READY, code: 'model_servers_not_ready' } });
    expect(minted).toEqual([]);
    expect(received).toBe(0);
  });

  it('W3. so is a dispatch, answered with the reason', async () => {
    await hold();
    const agent = restingAgent();
    expect(await dispatch(agent.id, 'the task')).toEqual({ status: 503, data: { error: NOT_READY, code: 'model_servers_not_ready' } });
    expect(agent).toMatchObject({ status: 'error', error: NOT_READY });
    // The request goes off the agent just after its asker is answered, as for a full disk: a tick later than this line.
    await vi.waitFor(() => expect(agent.taskQueue ?? []).toEqual([]));
    expect(minted).toEqual([]);
    expect(received).toBe(0);
  });

  it('W4. a refused dispatch and a refused restart leave the agent the terminal it had', async () => {
    await hold();
    const waiting = restingAgent();
    const shell = openTerminal(waiting, '/bin/bash');
    expect((await dispatch(waiting.id, 'the task')).data.error).toBe(NOT_READY);
    expect(shell.kill).not.toHaveBeenCalled();
    expect(waiting.ptyId).toBe('old');
    expect(ptyProcesses.has('old')).toBe(true);

    const running = restingAgent();
    const cli = openTerminal(running, 'claude');
    expect(await restartAgent(running.id)).toEqual({ success: false, error: NOT_READY });
    expect(cli.kill).not.toHaveBeenCalled();
    expect(running.ptyId).toBe('old');
    expect(ptyProcesses.has('old')).toBe(true);
    expect(running.error).toContain(NOT_READY);
  });

  it('W5. an endpoint that is not approved: the refusal says that, not to try again', async () => {
    onEndpoint(false);
    await hold();
    const agent = restingAgent();
    await expect(start(agent)).rejects.toThrow('The owner has not approved the endpoint "Remote host" at this address yet: Settings, AI providers.');
    expect(agent.error).toMatch(/^The owner has not approved the endpoint "Remote host"/);
  });

  it('W6. an agent on no endpoint starts at once', async () => {
    await hold();
    ensureEndpointProxy();
    await failedTries(1);
    await start(restingAgent({ endpointId: undefined, model: undefined }));
    expect(getEndpointProxyState()).toMatchObject({ phase: 'retrying', attempts: 1 });
    expect(ptyProcesses.size).toBe(1);
  });

  it('W7. after Tars stopped trying, a start tries again and goes on once the port is free, and the reason goes', async () => {
    process.env.DOROTHY_API_RETRY_MS = '200';
    await hold();
    const agent = restingAgent();
    await expect(start(agent)).rejects.toThrow(NOT_READY);
    expect(agent.error).toBe(NOT_READY);
    await until(() => getEndpointProxyState().phase === 'failed');
    await release();
    await start(agent);
    expect(getEndpointProxyState().phase).toBe('listening');
    expect(ptyProcesses.size).toBe(1);
    expect(agent.error).toBeUndefined();
  }, 15_000);

  it('W8. both ports given back after the third try: the start the API lets go waits for the try that is due', async () => {
    const agent = await startAcrossARestart(start, 3);
    expect(getEndpointProxyState()).toMatchObject({ phase: 'listening', attempts: 4 });
    expect(ptyProcesses.size).toBe(1);
    expect(agent.error).toBeUndefined();
    expect(received).toBe(0);
  });

  it('W9. two tasks and a message handed in a row while the port is held: each asker is told why its own never started', async () => {
    await hold();
    const agent = restingAgent();
    const first = runTask(agent.id, 'the first task');
    await failedTries(1);
    const second = await runTask(agent.id, 'the second task');
    const message = await dispatch(agent.id, 'a message behind them');
    expect(second.data).toMatchObject({ outcome: 'queued', queued: true });
    expect(message.data).toMatchObject({ mode: 'queued' });

    expect(await first).toMatchObject({ status: 503, data: { started: false, outcome: 'error', code: 'model_servers_not_ready' } });
    const read = await call('GET', `/api/tasks/${String(second.data.taskId)}?wait=5`);
    expect(read.data.task).toMatchObject({ outcome: 'error', error: expect.stringContaining(NOT_READY) });
    await vi.waitFor(() => expect(oneTaskQueue.lookup(String(message.data.queuedTask))).toMatchObject({ state: 'failed', error: NOT_READY }), { timeout: 5_000 });
    expect(agent.taskQueue ?? []).toEqual([]);
    expect(oneTaskQueue.busyRun(agent.id)).toBeFalsy();
    expect(ptyProcesses.size).toBe(0);
    expect(minted).toEqual([]);
  }, 20_000);

  // On Windows the CLI is the terminal's own process: its start waits before the shell it replaces is ended.
  const onWindows = (a: AgentStatus) => startCliInTerminal(a, {
    platform: 'win32', file: 'claude.exe', commandLine: '', argv: ['claude.exe'], cwd: project, env: {}, runsCommand: true,
  }, { ptyProcesses, initAgentPty: start });
  const stop = (a: AgentStatus) => stopAgent(a, { by: 'you' }, { save: () => {}, announce: () => {} });
  const paths: Array<[string, (a: AgentStatus) => Promise<unknown>]> = [
    ['initAgentPty', start], ['a dispatch', (a) => dispatch(a.id, 'the task')], ['a restart', (a) => restartAgent(a.id)], ['a start on Windows', onWindows],
  ];

  it.each(paths)('W10. stopped while it waits for the proxy, %s goes no further', async (_path, ask) => {
    await hold();
    const agent = restingAgent();
    const asked = ask(agent).catch(() => undefined);
    await failedTries(1);
    await stop(agent);
    await release();
    await asked;
    expect(getEndpointProxyState().phase).toBe('listening');
    expect(ptyProcesses.size).toBe(0);
    expect(minted).toEqual([]);
    expect(agent).toMatchObject({ status: 'stopped', stoppedBy: 'you' });
    expect(agent.error).toBeUndefined();
  });

  it.each(paths)('W10. deleted while it waits for the proxy, %s opens no terminal', async (_path, ask) => {
    await hold();
    const agent = restingAgent();
    const asked = ask(agent).catch(() => undefined);
    await failedTries(1);
    await removeAgent(agent.id);
    await release();
    await asked;
    expect(ptyProcesses.size).toBe(0);
    expect(minted).toEqual([]);
    expect(agents.has(agent.id)).toBe(false);
  });

  it.each([
    ['at rest', 'initAgentPty', start, {}],
    ['at rest', 'a dispatch', (a: AgentStatus) => dispatch(a.id, 'the task'), {}],
    ['stopped before', 'initAgentPty', start, { status: 'stopped', stoppedBy: 'Orchestrator' }],
  ] as Array<[string, string, (a: AgentStatus) => Promise<unknown>, Partial<AgentStatus>]>)('W10. an agent %s, stopped while %s waits for the local API, on no endpoint', async (_was, _path, ask, was) => {
    noteApiPhase('retrying');
    const agent = restingAgent({ endpointId: undefined, model: undefined, ...was });
    const asked = ask(agent).catch(() => undefined);
    await new Promise((resolve) => setTimeout(resolve, 50));
    await stop(agent);
    noteApiPhase('listening');
    await asked;
    expect(ptyProcesses.size).toBe(0);
    expect(minted).toEqual([]);
    expect(agent.status).toBe('stopped');
  });

  it.each([
    ['the proxy', {}],
    ['the local API', { endpointId: undefined, model: undefined }],
  ] as Array<[string, Partial<AgentStatus>]>)('W11. started, stopped and started again while %s waits for its port: it starts once', async (port, own) => {
    const onProxy = port === 'the proxy';
    if (onProxy) await hold();
    else noteApiPhase('retrying');
    const agent = restingAgent(own);
    const first = start(agent).then(() => 'opened', (e: Error) => e.message);
    if (onProxy) await failedTries(1);
    else await new Promise((resolve) => setTimeout(resolve, 50));
    await stop(agent);
    const again = [start(agent), start(agent)];
    if (onProxy) await release();
    else noteApiPhase('listening');

    expect(await first).toContain('was stopped or deleted while it waited to start');
    const [second, third] = await Promise.all(again);
    expect(second).toBe(third);
    expect([...ptyProcesses.keys()]).toEqual([second]);
    expect(minted).toEqual([agent.id]);
    expect(agent.status).toBe('idle');
    expect(agent.stoppedBy).toBeUndefined();
  });

  it('W11. stopped a second time while the second start waits, it stays stopped', async () => {
    noteApiPhase('retrying');
    const agent = restingAgent({ endpointId: undefined, model: undefined });
    const starts = [start(agent).catch(() => 'refused')];
    await stop(agent);
    starts.push(start(agent).catch(() => 'refused'));
    await stop(agent);
    noteApiPhase('listening');

    expect(await Promise.all(starts)).toEqual(['refused', 'refused']);
    expect(ptyProcesses.size).toBe(0);
    expect(agent.status).toBe('stopped');
  });

  it('W10. an agent stopped before it is started starts: only a stop that comes while it waits counts', async () => {
    const agent = restingAgent();
    await stop(agent);
    await start(agent);
    expect(ptyProcesses.size).toBe(1);
    expect(agent.status).toBe('idle');
  });
});

import { describe, it, expect, vi, beforeEach, afterEach, beforeAll, afterAll } from 'vitest';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { EventEmitter } from 'node:events';

/**
 * MiMo, Qwen, NVIDIA and Nous agents can run on OpenRouter or on their own service's key. Which agents stay on
 * OpenRouter is written in app-settings.json (keptOnOpenRouter); the keys are in another file. While that record cannot
 * be read and both keys can, an agent of these services would go to its own service's address: another service, another
 * bill, and nobody asked for it. So it is not started, and says why, until the record is read.
 *
 * The real start paths run here (the window's start, initAgentPty, the API's dispatch and run-task, a restart), on real
 * files, with the settings held as main.ts holds them (SettingsOnDisk) and node-pty replaced by a terminal that only
 * notes what it was given.
 *
 * How it fails, written before the code:
 * U1. With app-settings.json unread and both keys held, an agent recorded on OpenRouter starts on its own service, or
 *     is refused with no reason: by the settings in memory (the API), or by the file (a terminal opened by the window).
 * U2. One of the two alone is unread (the file refused since the start; or readable again, memory not yet) and the
 *     agent starts all the same. Or a file that holds no settings (cut in the middle) is taken for one that was read.
 * U3. The settings read again, the agent is still refused, starts elsewhere than on OpenRouter, asks for its model under
 *     another name, or keeps the reason.
 * U4. With one key only, or for any other service, a start that worked is refused.
 * U5. The refusal ends what the agent had: a restart, or the window's start, closes its terminal.
 * U6. The agent does not read as refused, or its reason is told again and again while a task waits.
 * U7. A task that waits its turn is taken, refused and lost; or it is handed over twice; or it stays for good once the
 *     settings are back. A task handed to an agent with nothing waiting is held in silence instead of refused.
 * U8. The settings back, an agent refused meanwhile still reads as failed, so the window's own start passes it by; or an
 *     agent that failed for another reason is put at rest with it.
 * Added before their code, from the second reader (2026-12-26). The person decides by pasting the service's own key:
 * U9. That key is pasted while the record cannot be read, and the decision is lost once it is back, or made again (a
 *     damaged file): the agents go on OpenRouter all the same. Or Tars quits before, and it is lost for the next start.
 *     Or another service's agents leave OpenRouter with it. Or the agents are at rest before the record is written.
 * U10. A setting saved over a damaged file leaves no record until the next start, so the agents stay refused; or it is
 *     made before the agents are read, naming nobody for good; or over a file that is only refused.
 * U11. The record is made as a change is held, then the save of that change, by any page of Settings, writes the file
 *     as it was before it: the record is in memory and not on disk, where an agent's command line reads it.
 */

const { tmpHome, minted } = vi.hoisted(() => {
  process.env.DOROTHY_API_PORT = '31763';
  process.env.DOROTHY_E2E = '1';
  return {
    tmpHome: process.getBuiltinModule('node:path').join(process.getBuiltinModule('node:os').tmpdir(), `tars-unread-start-${process.pid}-${Date.now()}`),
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
    getVersion: () => '2.1.3', getName: () => 'Tars', on: vi.fn(), whenReady: vi.fn(),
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

import { spawn } from 'node-pty';
import { APP_SETTINGS_FILE, DATA_DIR, PRIVATE_DIR } from '../../../electron/constants';
import { registerCLIPathsHandlers } from '../../../electron/handlers/cli-paths-handlers';
import { registerIpcHandlers, type IpcHandlerDependencies } from '../../../electron/handlers/ipc-handlers';
import { agents, initAgentPty } from '../../../electron/core/agent-manager';
import { serviceKnownAgain } from '../../../electron/core/no-terminal';
import { oneTaskQueue } from '../../../electron/core/one-task';
import { ptyProcesses } from '../../../electron/core/pty-manager';
import { resetLaunches } from '../../../electron/core/agent-launch';
import { restartAgent } from '../../../electron/core/agent-restart';
import { registerAgentRoutes, replayQueuedItem } from '../../../electron/services/api-routes/agent-routes';
import { routeUnknown } from '../../../electron/services/own-key-route';
import { keepAgentsRoute, keepRouteOnceWritten, type RouteRecordDeps } from '../../../electron/services/route-record';
import { SettingsOnDisk, notSaved } from '../../../electron/services/settings-on-disk';
import { saveSettingsSplit } from '../../../electron/services/settings-secrets';
import { configureTraces } from '../../../electron/services/traces-runtime';
import { broadcastToAllWindows } from '../../../electron/utils/broadcast';
import { cutInTheMiddle, empty, refuseToRead } from '../../setup/unread-files';
import type { RouteApp, RouteContext, RouteRequest } from '../../../electron/services/api-routes/types';
import type { AgentProvider, AgentStatus, AppSettings } from '../../../electron/types';

// The launch these run is darwin and linux's; on a Windows host they read it as linux.
const hostPlatform = Object.getOwnPropertyDescriptor(process, 'platform')!;
beforeAll(() => {
  if (process.platform === 'win32') Object.defineProperty(process, 'platform', { ...hostPlatform, value: 'linux' });
});
afterAll(() => { Object.defineProperty(process, 'platform', hostPlatform); });

const project = path.join(tmpHome, 'project');
const OPENROUTER = 'https://openrouter.ai/api';
const REASON = 'Harbor Worker was not started: Tars cannot read its settings yet, and they say which service this agent runs on.';
const FOUR = [
  ['mimo', 'mimoApiKey', 'xiaomi/mimo-v2-pro'],
  ['qwen', 'qwenApiKey', 'qwen/qwq-32b'],
  ['nvidia', 'nvidiaApiKey', 'nvidia/llama-3.1-nemotron-70b-instruct'],
  ['nous-portal', 'nousPortalApiKey', 'nous/hermes-3-llama-3.1-70b'],
] as const;

let memory: AppSettings;
let disk: SettingsOnDisk;
let giveBack: (() => void) | undefined;
let agentsKnown = true;
/** The file as it was each time the agents were saved, which is what puts them at rest. */
const whenAtRest: unknown[] = [];
const onDisk = () => JSON.parse(fs.readFileSync(APP_SETTINGS_FILE, 'utf8')) as Record<string, unknown>;
const record: RouteRecordDeps = {
  disk: { unreadSettings: () => disk.unreadSettings(), keysRead: () => disk.keysRead() },
  get: () => memory,
  set: (settings) => { memory = settings; },
  agents: () => agents.values(),
  agentsKnown: () => agentsKnown,
  saveAgents: () => { whenAtRest.push(onDisk().keptOnOpenRouter); },
};

/** The files as 2.1.3 leaves them: the keys apart, the record in app-settings.json, `agent-a` on OpenRouter. */
function files(provider: AgentProvider = 'mimo', keys: object = { openRouterApiKey: 'k-router', mimoApiKey: 'k-mimo', qwenApiKey: 'k-qwen', nvidiaApiKey: 'k-nvidia', nousPortalApiKey: 'k-nous' }): void {
  saveSettingsSplit({ notifyOnStop: true, keptOnOpenRouter: { 'agent-a': provider }, ...keys } as unknown as AppSettings);
}
/** Tars starts: the settings read as main.ts reads them. */
function load(): void {
  disk = new SettingsOnDisk({ newInstall: () => ({}) as AppSettings, get: () => memory, set: (s) => { memory = s; }, back: () => {} });
  memory = disk.load();
}
const refuse = () => { giveBack = refuseToRead(APP_SETTINGS_FILE); };
const readable = () => { giveBack?.(); giveBack = undefined; };

function agentOn(provider: AgentProvider = 'mimo', model: string = 'xiaomi/mimo-v2-pro', more: Partial<AgentStatus> = {}): AgentStatus {
  agents.set('orch', {
    id: 'orch', role: 'orchestrator', name: 'Orchestrator', status: 'running', provider: 'claude', projectPath: project,
    skills: [], output: [], lastActivity: new Date().toISOString(),
  } as AgentStatus);
  const agent = {
    id: 'agent-a', name: 'Harbor Worker', status: 'idle', provider, model,
    projectPath: project, skills: [], output: [], lastActivity: new Date().toISOString(), permissionMode: 'bypass', ...more,
  } as AgentStatus;
  agents.set(agent.id, agent);
  return agent;
}

function openTerminal(agent: AgentStatus, runs: string): { kill: ReturnType<typeof vi.fn>; write: ReturnType<typeof vi.fn> } {
  const terminal = { pid: 4343, process: runs, write: vi.fn(), kill: vi.fn(), resize: vi.fn(), onData: vi.fn(), onExit: vi.fn() };
  ptyProcesses.set('old', terminal as unknown as Parameters<typeof ptyProcesses.set>[1]);
  agent.ptyId = 'old';
  agent.ptyCwd = project;
  return terminal;
}

function deps(): IpcHandlerDependencies {
  const fixed: Record<string, unknown> = {
    agents, ptyProcesses, saveAgents: vi.fn(), getAppSettings: () => memory,
    initAgentPty: (agent: AgentStatus) => initAgentPty(agent, null, vi.fn(), vi.fn()),
    // As main.ts holds and saves them.
    setAppSettings: (settings: AppSettings) => { disk.hold(settings); keepRouteOnceWritten(record); },
    saveAppSettings: (settings: AppSettings) => {
      try {
        disk.write(settings);
        keepRouteOnceWritten(record);
        return undefined;
      } catch (err) {
        return notSaved(err);
      }
    },
  };
  return new Proxy(fixed, {
    get(target, key: string) {
      if (key in target) return target[key];
      target[key] = key.endsWith('ptyProcesses') ? new Map() : vi.fn();
      return target[key];
    },
  }) as unknown as IpcHandlerDependencies;
}

function routes(): RouteApp {
  const app: RouteApp = {
    routes: [],
    add(verb, pattern, handler) { this.routes.push({ method: verb, pattern, handler }); },
    get(pattern, handler) { this.add('GET', pattern, handler); },
    post(pattern, handler) { this.add('POST', pattern, handler); },
    put(pattern, handler) { this.add('PUT', pattern, handler); },
    delete(pattern, handler) { this.add('DELETE', pattern, handler); },
  };
  registerAgentRoutes(app, {
    mainWindow: null, appSettings: memory, getAppSettings: () => memory,
    getTelegramBot: () => null, getSlackApp: () => null, slackResponseChannel: null, slackResponseThreadTs: null,
    handleStatusChangeNotificationCallback: vi.fn(), sendNotificationCallback: vi.fn(),
    initAgentPtyCallback: vi.fn(async () => 'unused'), agentStatusEmitter: new EventEmitter(),
  } as unknown as RouteContext);
  return app;
}

type Answer = { data: Record<string, unknown>; status: number };
function call(url: string, body: Record<string, unknown>): Promise<Answer> {
  const at = new URL(`http://localhost${url}`);
  const route = routes().routes.find(r => r.method === 'POST' && typeof r.pattern !== 'string' && r.pattern.test(at.pathname))!;
  const id = (route.pattern as RegExp).exec(at.pathname)![1];
  return new Promise((resolve, reject) => {
    Promise.resolve(route.handler({
      method: 'POST', pathname: at.pathname, url: at, body, raw: { headers: {}, on: () => {} }, res: {}, params: { id }, callerAgentId: 'orch',
    } as unknown as RouteRequest, (data, status = 200) => resolve({ data: data as Record<string, unknown>, status }), {} as RouteContext)).catch(reject);
  });
}
const byTheApi = (agent: AgentStatus) => call(`/api/agents/${agent.id}/dispatch`, { message: 'the task' });
const byTheFile = (agent: AgentStatus) => initAgentPty(agent, null, vi.fn(), vi.fn());
const byTheWindow = (agent: AgentStatus) => handlers.get('agent:start')!({}, { id: agent.id, prompt: '', options: { resume: true } });
const runTask = (agent: AgentStatus, task: string) => call(`/api/agents/${agent.id}/run-task`, { task, answer: 'started' });

/** What the last terminal was opened with. */
const opened = () => {
  const [, args, options] = vi.mocked(spawn).mock.calls.at(-1)!;
  return { address: (options.env as Record<string, string>).ANTHROPIC_BASE_URL, line: String(args) };
};
const told = () => vi.mocked(broadcastToAllWindows).mock.calls.filter(([channel, e]) => channel === 'agent:status' && (e as { status?: string }).status === 'error').length;

function refused(agent: AgentStatus): void {
  expect(agent).toMatchObject({ status: 'error', error: REASON });
  expect(spawn).not.toHaveBeenCalled();
  expect(minted).toEqual([]);
}

beforeEach(() => {
  fs.rmSync(tmpHome, { recursive: true, force: true });
  for (const dir of [project, DATA_DIR, PRIVATE_DIR]) fs.mkdirSync(dir, { recursive: true });
  handlers.clear();
  agents.clear();
  ptyProcesses.clear();
  resetLaunches();
  minted.length = 0;
  whenAtRest.length = 0;
  agentsKnown = true;
  vi.mocked(spawn).mockClear();
  vi.mocked(broadcastToAllWindows).mockClear();
  memory = {} as AppSettings;
  registerIpcHandlers(deps());
  configureTraces({ getSettings: () => memory, setSettings: () => {}, writeSettings: () => {}, getAgent: (id) => agents.get(id), emit: () => {} });
});
afterEach(() => {
  readable();
  for (const task of oneTaskQueue.queued('agent-a')) oneTaskQueue.cancel(task.ref);
  oneTaskQueue.runEnded('agent-a');
});

describe.each(FOUR)('%s, both keys held and app-settings.json refused', (provider, key, model) => {
  it('U1, U3. is not started, through the API nor from the file, and starts on OpenRouter once the settings are read', async () => {
    files(provider);
    refuse();
    load();
    const agent = agentOn(provider, model);
    expect(await byTheApi(agent)).toMatchObject({ status: 503, data: { error: REASON } });
    refused(agent);
    await expect(byTheFile(agent)).rejects.toThrow(REASON);
    await expect(byTheWindow(agent)).rejects.toThrow(REASON);
    refused(agent);

    readable();
    disk.readAgain();
    expect((await byTheApi(agent)).status).toBe(200);
    expect(opened().address).toBe(OPENROUTER);
    expect(opened().line).toContain(model);
    expect(agent.error).toBeUndefined();
  });

  it('U4. with its own key alone, or with OpenRouter\'s alone, starts as before', async () => {
    files(provider, { [key]: 'k-own' });
    refuse();
    load();
    await byTheFile(agentOn(provider, model));
    expect(opened().address).toBeTruthy();
    expect(opened().address).not.toBe(OPENROUTER);

    readable();
    ptyProcesses.clear();
    files(provider, { openRouterApiKey: 'k-router' });
    refuse();
    load();
    const agent = agentOn(provider, model);
    expect((await byTheApi(agent)).status).toBe(200);
    expect(opened().address).toBe(OPENROUTER);
    expect(agent.error).toBeUndefined();
  });
});

describe('what is unread', () => {
  it('U2. the file refused after the start: a terminal opened from it is refused, the record in memory or not', async () => {
    files();
    load();
    refuse();
    const agent = agentOn();
    await expect(byTheFile(agent)).rejects.toThrow(REASON);
    refused(agent);
  });

  it('U2. the file readable again, memory not yet: the API is refused still', async () => {
    files();
    refuse();
    load();
    readable();
    const agent = agentOn();
    expect((await byTheApi(agent)).data.error).toBe(REASON);
    refused(agent);
  });

  it('U2. a file cut in the middle says nothing either', async () => {
    files();
    cutInTheMiddle(APP_SETTINGS_FILE);
    load();
    const agent = agentOn();
    expect((await byTheApi(agent)).data.error).toBe(REASON);
    await expect(byTheFile(agent)).rejects.toThrow(REASON);
    refused(agent);
  });

  it('U4. an agent of any other service starts', async () => {
    files();
    refuse();
    load();
    const agent = agentOn('openrouter', 'xiaomi/mimo-v2-pro');
    expect((await byTheApi(agent)).status).toBe(200);
    expect(opened().address).toBe(OPENROUTER);
    expect(agent.error).toBeUndefined();
  });
});

describe('the refused agent', () => {
  beforeEach(() => {
    files();
    refuse();
    load();
  });

  it('U5. keeps the terminal it had: a shell at rest typed into by nobody, a CLI not restarted', async () => {
    const waiting = agentOn();
    const shell = openTerminal(waiting, '/bin/bash');
    await expect(byTheWindow(waiting)).rejects.toThrow(REASON);
    expect((await byTheApi(waiting)).data.error).toBe(REASON);
    expect(shell.kill).not.toHaveBeenCalled();
    expect(shell.write).not.toHaveBeenCalled();
    expect(waiting.ptyId).toBe('old');

    const running = agentOn();
    const cli = openTerminal(running, 'claude');
    expect(await restartAgent(running.id)).toEqual({ success: false, error: REASON });
    expect(cli.kill).not.toHaveBeenCalled();
    expect(running.ptyId).toBe('old');
  });

  it('U6, U7. keeps the task that waits, says why once, and is handed it once when the settings are back', async () => {
    const agent = agentOn();
    routes();
    const waits = oneTaskQueue.enqueue(agent.id, {
      title: 'the waiting task', how: 'task', from: 'Orchestrator',
      replay: { kind: 'dispatch', opts: { message: 'the waiting task', task: true } },
    });
    replayQueuedItem(waits);
    await vi.waitFor(() => refused(agent));
    // Another goes behind it, and neither is given up over several looks.
    const behind = await runTask(agent, 'the task behind it');
    expect(behind.data).toMatchObject({ queued: true });
    await new Promise((resolve) => setTimeout(resolve, 1_800));
    refused(agent);
    expect(told()).toBe(1);
    expect(oneTaskQueue.queued(agent.id).map((t) => t.ref)).toEqual([waits.ref, behind.data.taskId]);
    expect(oneTaskQueue.busyRun(agent.id)).toBeFalsy();

    readable();
    disk.readAgain();
    await vi.waitFor(() => expect(oneTaskQueue.lookup(waits.ref)?.state).toBe('delivered'), { timeout: 5_000 });
    expect(spawn).toHaveBeenCalledTimes(1);
    expect(opened().address).toBe(OPENROUTER);
    expect(opened().line).toContain('the waiting task');
    expect(agent.error).toBeUndefined();
    expect(oneTaskQueue.queued(agent.id).map((t) => t.ref)).toEqual([behind.data.taskId]);
  }, 15_000);

  it('U7. with nothing waiting, a task handed to it is refused at once, with the reason, and none is kept', async () => {
    const agent = agentOn();
    expect(await runTask(agent, 'the task')).toMatchObject({ status: 503, data: { started: false, error: expect.stringContaining(REASON) } });
    refused(agent);
    expect(oneTaskQueue.queued(agent.id)).toEqual([]);
  });

  it('U8. is at rest again once the settings are back, and one that failed otherwise is not', async () => {
    const agent = agentOn();
    await expect(byTheWindow(agent)).rejects.toThrow(REASON);
    const failed = { ...agent, id: 'agent-b', error: 'The folder is gone', status: 'error' } as AgentStatus;
    agents.set(failed.id, failed);
    const save = vi.fn();
    const again = () => serviceKnownAgain(agents.values(), (a) => routeUnknown(a.provider, memory), save);
    again();
    expect(agent).toMatchObject({ status: 'error', error: REASON });
    expect(save).not.toHaveBeenCalled();

    readable();
    disk.readAgain();
    again();
    expect(agent.status).toBe('idle');
    expect(agent.error).toBeUndefined();
    expect(failed).toMatchObject({ status: 'error', error: 'The folder is gone' });
    expect(save).toHaveBeenCalledTimes(1);
  });
});

describe('the service\'s own key pasted while the record cannot be read', () => {
  const MIMO = 'https://api.xiaomimimo.com/anthropic';
  const BOTH = { 'agent-a': 'mimo', 'agent-n': 'nvidia' };
  let ours: AgentStatus;
  let other: AgentStatus;

  /** Two agents on OpenRouter, each with its own service's key stored; then the file is made unreadable, and Tars starts. */
  const start = (unread: () => void) => {
    saveSettingsSplit({ notifyOnStop: true, keptOnOpenRouter: BOTH, openRouterApiKey: 'k-router', mimoApiKey: 'k-mimo', nvidiaApiKey: 'k-nvidia' } as unknown as AppSettings);
    unread();
    disk = new SettingsOnDisk({ newInstall: () => ({}) as AppSettings, get: () => memory, set: (s) => { memory = s; }, back: () => keepAgentsRoute(record) });
    memory = disk.load();
    ours = agentOn();
    other = { ...ours, id: 'agent-n', name: 'Quay Worker', provider: 'nvidia', model: 'nvidia/llama-3.1-nemotron-70b-instruct' };
    agents.set(other.id, other);
    keepAgentsRoute(record);
    disk.watch(3_600_000);
  };
  const paste = (field: string, key: string) => handlers.get('secrets:set')!({}, field, key) as Promise<{ success: boolean; error?: string }>;
  const bothRefused = async () => {
    for (const agent of [ours, other]) {
      await expect(byTheFile(agent)).rejects.toThrow('cannot read its settings yet');
      expect(agent.status).toBe('error');
    }
    expect(whenAtRest).toEqual([]);
  };
  /** By the file (a terminal's command line) and by memory (the API): MiMo's own address and new key, NVIDIA's unmoved. */
  const eachWhereItWasDecided = async () => {
    expect(memory.keptOnOpenRouter).toEqual({ 'agent-n': 'nvidia' });
    expect(whenAtRest).toEqual([{ 'agent-n': 'nvidia' }]);
    expect(onDisk()).not.toHaveProperty('ownKeysPasted');
    expect([ours.status, other.status]).toEqual(['idle', 'idle']);
    for (const start of [byTheFile, byTheApi]) {
      ptyProcesses.clear();
      resetLaunches();
      for (const agent of [ours, other]) Object.assign(agent, { status: 'idle', ptyId: undefined });
      await start(ours);
      expect(opened().address).toBe(MIMO);
      expect((vi.mocked(spawn).mock.calls.at(-1)![2].env as Record<string, string>).ANTHROPIC_AUTH_TOKEN).toBe('k-mimo-new');
      await start(other);
      expect(opened().address).toBe(OPENROUTER);
    }
  };

  afterEach(() => { disk.lastLook(); });

  it('U9. a file refused, then given back: its agents use that key, and another service\'s stay on OpenRouter', async () => {
    start(refuse);
    await bothRefused();
    expect(await paste('mimoApiKey', 'k-mimo-new')).toMatchObject({ success: false, error: expect.stringContaining('cannot read app-settings.json') });
    await bothRefused();
    readable();
    disk.readAgain();
    await eachWhereItWasDecided();
  });

  it('U9. the same key pasted again is the same decision', async () => {
    start(refuse);
    await paste('mimoApiKey', 'k-mimo');
    readable();
    disk.readAgain();
    expect(memory.keptOnOpenRouter).toEqual({ 'agent-n': 'nvidia' });
    expect(onDisk().keptOnOpenRouter).toEqual({ 'agent-n': 'nvidia' });
  });

  it('U9. given back as Tars quits, the decision is written for the next start', async () => {
    start(refuse);
    await paste('mimoApiKey', 'k-mimo-new');
    readable();
    disk.lastLook();
    expect(onDisk().keptOnOpenRouter).toEqual({ 'agent-n': 'nvidia' });
    expect(onDisk()).not.toHaveProperty('ownKeysPasted');
  });

  it.each([['cut in the middle', cutInTheMiddle], ['emptied', empty]] as const)('U9. a file %s: the paste writes it anew, and counts', async (_how, damage) => {
    start(() => { damage(APP_SETTINGS_FILE); });
    await bothRefused();
    expect(await paste('mimoApiKey', 'k-mimo-new')).toMatchObject({ success: true });
    await eachWhereItWasDecided();
  });

  it('U10. another setting saved over a damaged file makes the record at once, with every agent that has both keys', async () => {
    start(() => { cutInTheMiddle(APP_SETTINGS_FILE); });
    await bothRefused();
    const save = (settings: Partial<AppSettings>) => handlers.get('app:saveSettings')!({}, settings);
    agentsKnown = false;
    expect(await save({ notifyOnStop: false } as Partial<AppSettings>)).toMatchObject({ success: true });
    expect(onDisk()).not.toHaveProperty('keptOnOpenRouter');
    expect([ours.status, other.status]).toEqual(['error', 'error']);

    agentsKnown = true;
    expect(await save({ notifyOnStop: true } as Partial<AppSettings>)).toMatchObject({ success: true });
    expect(whenAtRest).toEqual([BOTH]);
    expect(onDisk()).toMatchObject({ notifyOnStop: true, keptOnOpenRouter: BOTH });
    expect([ours.status, other.status]).toEqual(['idle', 'idle']);
    await byTheFile(ours);
    expect(opened().address).toBe(OPENROUTER);
  });

  it.each([
    ['cliKeys:set', ['amp', { key: 'k-amp' }]],
    ['cliPaths:save', [{ claude: '', additionalPaths: [] }]],
    ['obsidian:addVault', ['/notes']],
    ['obsidian:removeVault', ['/notes']],
  ])('U11. %s keeps the record its own change makes', async (channel, args) => {
    start(() => { cutInTheMiddle(APP_SETTINGS_FILE); });
    const { getAppSettings, setAppSettings, saveAppSettings } = deps();
    registerCLIPathsHandlers({ getAppSettings, setAppSettings, saveAppSettings, allowNewPrograms: async () => null });
    agentsKnown = false;
    expect(await handlers.get('app:saveSettings')!({}, { notifyOnStop: false })).toMatchObject({ success: true });
    expect(onDisk()).not.toHaveProperty('keptOnOpenRouter');

    agentsKnown = true;
    expect(await handlers.get(channel)!({}, ...args)).toMatchObject({ success: true });
    expect(memory.keptOnOpenRouter).toEqual(BOTH);
    expect(onDisk().keptOnOpenRouter).toEqual(BOTH);
  });

  it('U10. a setting changed while the file is only refused makes no record, and writes nothing', async () => {
    start(refuse);
    expect(await handlers.get('app:saveSettings')!({}, { notifyOnStop: false })).toMatchObject({ success: false });
    expect(memory.keptOnOpenRouter).toBeUndefined();
    await bothRefused();
    readable();
    expect(onDisk()).toMatchObject({ notifyOnStop: true, keptOnOpenRouter: BOTH });
  });
});

/**
 * What a turn cut by the network leaves behind it, through the hook route and the real task ledger (BAC-1254).
 *
 * How it fails, written before the code:
 * H1 the task is closed by the outage, and the turn that goes on opens another one: its asker reads an error, then
 *    never the answer;
 * H2 the outage is told as a failure: the status callback (the desktop, Telegram), the asker's note, the card;
 * H3 Claude Code's idle prompt, a minute after the failure, ends the wait as a rest, and the task with it; so does the
 *    pass that reads a status from the CLI's own record, or the one that looks for frozen agents;
 * H4 a refusal, or the task's own error, no longer ends the turn in error;
 * H7 a stop of its turn from the window sends an Esc to a prompt with no turn, and the agent goes on all the same;
 * H6 its queue, as agents and the window read it, does not say it waits for the network, or still does after;
 * H5 the window shows the task as if it ran, or the wait once the turn went on.
 */
import '../../../setup/throwaway-home';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { EventEmitter } from 'events';

vi.mock('electron', () => ({ BrowserWindow: { getAllWindows: vi.fn(() => []) } }));
vi.mock('../../../../electron/services/claude-accounts/switching', () => ({ onUsageLimit: () => false, onTurnEnded: () => false }));
vi.mock('../../../../electron/core/agent-pty', async (original) => ({ ...(await original<object>()), cliRunningIn: () => true }));

import { registerHooksRoutes } from '../../../../electron/services/api-routes/hooks-routes';
import { agents } from '../../../../electron/core/agent-manager';
import { ptyProcesses } from '../../../../electron/core/pty-manager';
import { agentStatusEmitter } from '../../../../electron/services/agent-events';
import { checkModelWaits, startModelWait } from '../../../../electron/services/model-wait';
import { checkStalls } from '../../../../electron/services/stall-watch';
import { checkStatuses } from '../../../../electron/services/status-truth';
import { startTaskWatch, stopTaskWatch } from '../../../../electron/services/task-watch';
import { liveTaskLedger } from '../../../../electron/services/task-ledger';
import { buildTickPayload } from '../../../../electron/utils/agents-tick';
import { interruptTurn } from '../../../../electron/services/bus-delivery';
import { oneTaskQueue } from '../../../../electron/core/one-task';
import { queueView } from '../../../../electron/services/agent-queues';
import type { RouteApp, RouteContext, RouteRequest } from '../../../../electron/services/api-routes/types';
import type { AgentStatus, AppSettings } from '../../../../electron/types';
import { sid } from '../../../fixtures/session-id';

const DOWN = { status: 'error', event: 'StopFailure', error_kind: 'server_error', error_message: 'API Error: Unable to connect to API (ENOTFOUND)' };
const changed = vi.fn();
const heard = vi.fn();
let post: (body: Record<string, unknown>) => Promise<void>;
let agent: AgentStatus;
let up = false;
let dir: string;

const begins = (text: string) => post({ status: 'running', event: 'UserPromptSubmit', current_task: text });
const task = () => liveTaskLedger()!.tasks().filter((t) => t.agentId === agent.id);
const card = () => buildTickPayload().find((a) => a.id === agent.id)!;

beforeEach(async () => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tars-outage-'));
  startTaskWatch(path.join(dir, 'ledger.jsonl'), path.join(dir, 'texts.jsonl'), path.join(dir, 'results.jsonl'));
  up = false;
  startModelWait({ modelReachable: async () => up, modelAddressOf: () => ({ key: 'vendor.example', name: 'vendor.example' }), limitResetOf: () => undefined } as never,
    { goOn: () => 'typed', failed: vi.fn(), back: vi.fn(), changed: vi.fn() } as never);
  agents.clear();
  ptyProcesses.set('pty-1', { pid: 1, write: vi.fn() } as never);
  agents.set('worker', { id: 'worker', name: 'Worker', provider: 'claude', status: 'idle', ptyId: 'pty-1', projectPath: '/p', skills: [], output: [], lastActivity: '', currentSessionId: sid('s1') } as unknown as AgentStatus);
  agent = agents.get('worker')!;
  const settings = {} as AppSettings;
  const ctx = {
    mainWindow: null, appSettings: settings, getAppSettings: () => settings, handleStatusChangeNotificationCallback: changed,
    sendNotificationCallback: vi.fn(), initAgentPtyCallback: vi.fn(), agentStatusEmitter: new EventEmitter(),
  } as unknown as RouteContext;
  const routes = new Map<string, (...a: unknown[]) => unknown>();
  registerHooksRoutes({ post: (p: string, fn: (...a: unknown[]) => unknown) => { routes.set(p, fn); }, get() {}, put() {}, delete() {}, add() {}, routes: [] } as unknown as RouteApp, ctx);
  post = async (body) => { await routes.get('/api/hooks/status')!({ body: { agent_id: 'worker', session_id: sid('s1'), ...body }, params: {} } as RouteRequest, vi.fn(), ctx); };
  await begins('do the work');
  agentStatusEmitter.on('fleet-change', heard);
  changed.mockClear();
  heard.mockClear();
});
afterEach(() => {
  agentStatusEmitter.off('fleet-change', heard);
  stopTaskWatch();
  ptyProcesses.clear();
  fs.rmSync(dir, { recursive: true, force: true });
});

describe('a turn the network cut', () => {
  it('H1: its task stays open, under its id, until the turn that goes on ends', async () => {
    const [{ id }] = task();
    await post(DOWN);
    expect(task()).toMatchObject([{ id, outcome: 'running', endedAt: null }]);
    up = true;
    await checkModelWaits();
    await begins('[Tars] Your model could not be reached');
    expect(task()).toMatchObject([{ id, outcome: 'running', turns: 2 }]);
    await post({ status: 'idle', hook: 'Stop' });
    expect(task()).toMatchObject([{ id, outcome: 'completed' }]);
  });

  it('H2: is no failure to anybody', async () => {
    await post(DOWN);
    expect(agent.status).toBe('running');
    expect(agent.error).toBeUndefined();
    expect(changed).not.toHaveBeenCalled();
    expect(heard).not.toHaveBeenCalled();
  });

  it('H3: the idle prompt, the status pass and the stall watch leave it waiting', async () => {
    const long = new Date(Date.now() - 60 * 60_000).toISOString();
    Object.assign(agent, { workHandedAt: long, lastTurnStartedAt: long });
    await post(DOWN);
    await post({ status: 'waiting', waiting_reason: 'idle' });
    expect(agent.status).toBe('running');

    const transcripts = path.join(process.env.HOME!, '.claude', 'projects', '-p');
    fs.mkdirSync(transcripts, { recursive: true });
    fs.writeFileSync(path.join(transcripts, `${sid('s1')}.jsonl`), [
      { type: 'user', timestamp: long, message: { role: 'user', content: 'do the work' } },
      { type: 'system', subtype: 'turn_duration', timestamp: long },
    ].map((l) => JSON.stringify(l)).join('\n') + '\n');
    expect(await checkStatuses(async () => false, Date.now() + 60 * 60_000)).toEqual([]);
    await checkStalls(Date.now() + 60 * 60_000, {
      procs: async () => [{ pid: 1, ppid: 0, stat: 'S', command: 'claude' }], writtenAt: () => 0, mcpServers: () => [],
    });
    expect(agent.stalledSince).toBeUndefined();
    expect(agent.status).toBe('running');
    expect(task()).toMatchObject([{ outcome: 'running' }]);
  });

  it('H4: a refusal ends it in error, as before', async () => {
    await post({ ...DOWN, error_message: 'API Error: Repeated 529 Overloaded errors.' });
    expect(agent.status).toBe('error');
    expect(agent.error).toContain('529');
    expect(task()).toMatchObject([{ outcome: 'error' }]);
  });

  it('H5: the card says it waits for the network and goes on by itself, then its task again', async () => {
    await post(DOWN);
    expect(card()).toMatchObject({ displayStatus: 'working', currentTask: expect.stringMatching(/network.*by itself/i) });
    expect(agent.currentTask).toBe('do the work');
    up = true;
    await checkModelWaits();
    expect(card().currentTask).toBe('do the work');
  });

  it('H7: its turn stopped from the window ends the wait, its task with it, and no key is sent', async () => {
    await post(DOWN);
    const pty = { write: vi.fn() };
    expect(await interruptTurn(agent, pty)).toBe(true);
    expect(pty.write).not.toHaveBeenCalled();
    expect(agent.status).toBe('error');
    expect(card().currentTask).not.toMatch(/network/i);
  });

  it('H6: its queue says so, with nothing in it too, until the turn goes on', async () => {
    expect(queueView(oneTaskQueue, 'worker').modelWait).toBeUndefined();
    await post(DOWN);
    expect(queueView(oneTaskQueue, 'worker').modelWait).toMatch(/network.*by itself/i);
    up = true;
    await checkModelWaits();
    expect(queueView(oneTaskQueue, 'worker').modelWait).toBeUndefined();
  });
});

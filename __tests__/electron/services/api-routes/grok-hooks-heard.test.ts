import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

/**
 * A Grok session whose hooks are not heard behaves as in 2.1.1 (BAC-1121).
 *
 * How it fails, written before the code:
 * 1. A Grok session with no hook ever is still taken for a CLI whose turns
 *    Tars sees: its task is followed for ever instead of being delivered, and
 *    the queue waits behind a turn that never ends.
 * 2. The first hook from a Grok session does not turn its end-of-turn flag on,
 *    so a working session is treated as one without hooks.
 * 3. A new Grok session inherits the previous session's flag: a restart with
 *    no hooks is still followed, instead of delivered at once.
 * 4. The stall watch ignores a silent Grok turn, or does not turn its flag
 *    off: the caller waiting on it never gets delivered and the queue stays
 *    blocked.
 * 5. The next end hook after a stall (idle, completed or error) closes the
 *    turn, ends its task and releases the heavy-run lease; a requester already
 *    told `delivered` gets one end note, and a second end hook adds none.
 * 6. A late end hook from a turn a newer prompt replaced closes or answers the
 *    new task, for the same requester or another one.
 * 7. Another CLI's end-of-turn rule changes with Grok's flag.
 */

vi.mock('electron', () => ({ app: { getPath: () => os.tmpdir(), getAppPath: () => process.cwd() }, BrowserWindow: vi.fn() }));
vi.mock('node-pty', () => ({ spawn: vi.fn() }));
vi.mock('../../../../electron/utils/broadcast', () => ({ broadcastToAllWindows: vi.fn() }));
vi.mock('../../../../electron/utils/agents-tick', () => ({ scheduleTick: vi.fn() }));
vi.mock('../../../../electron/utils/path-builder', () => ({ buildFullPath: vi.fn(() => '/usr/bin') }));
vi.mock('../../../../electron/services/heavy-slot-runtime', () => ({ slotTurnEnded: vi.fn() }));
vi.mock('../../../../electron/core/pty-manager', async (importOriginal) => {
  const real = await importOriginal<typeof import('../../../../electron/core/pty-manager')>();
  return {
    ...real,
    ptyProcesses: new Map(),
    writeProgrammaticInput: vi.fn(),
    noteSessionStarted: vi.fn(),
    noteSubmitted: vi.fn(),
    rememberTerminalOwner: vi.fn(),
  };
});

import { agents } from '../../../../electron/core/agent-manager';
import { launchIntoTerminal } from '../../../../electron/core/agent-manager';
import { registerHooksRoutes } from '../../../../electron/services/api-routes/hooks-routes';
import { deliveredText } from '../../../../electron/services/api-routes/agent-routes';
import { ptyProcesses, writeProgrammaticInput } from '../../../../electron/core/pty-manager';
import { startAgentWatch, stopAgentWatch } from '../../../../electron/services/agent-watch';
import { hasEndOfTurn } from '../../../../electron/core/end-of-turn';
import { holdsMessages, oneTaskQueue, terminalTurnOf } from '../../../../electron/core/one-task';
import { checkStalls } from '../../../../electron/services/stall-watch';
import { grokTranscriptPath } from '../../../../electron/services/terminal-answer';
import { liveTaskLedger } from '../../../../electron/services/task-ledger';
import { startTaskWatch, stopTaskWatch } from '../../../../electron/services/task-watch';
import { slotTurnEnded } from '../../../../electron/services/heavy-slot-runtime';
import type { Launch } from '../../../../electron/platform';
import type { RouteApp, RouteContext, RouteRequest } from '../../../../electron/services/api-routes/types';
import type { AgentStatus } from '../../../../electron/types';

const OWN = '0193f6a2-7c1e-7d3b-9a4e-5f2b8c1d0e7a';
const NOW = Date.UTC(2026, 11, 23, 4, 0, 0);
const MIN = 60_000;

let projectPath: string;
let grokHome: string;
let savedGrokHome: string | undefined;

const ctx = {
  mainWindow: null, appSettings: {}, getAppSettings: () => ({}), getTelegramBot: () => null, getSlackApp: () => null,
  slackResponseChannel: null, slackResponseThreadTs: null, handleStatusChangeNotificationCallback: vi.fn(), sendNotificationCallback: vi.fn(),
  initAgentPtyCallback: vi.fn(async () => 'x'), agentStatusEmitter: { emit: vi.fn(), on: vi.fn() },
} as unknown as RouteContext;

function statusRoute(): (req: RouteRequest, send: unknown) => unknown {
  const list: Array<{ pattern: string | RegExp; handler: (req: RouteRequest, send: unknown) => unknown }> = [];
  const add = (pattern: string | RegExp, handler: (req: RouteRequest, send: unknown) => unknown) => { list.push({ pattern, handler }); };
  registerHooksRoutes({ get: add, post: add, put: add, delete: add, patch: add } as unknown as RouteApp, ctx);
  return list.find((r) => r.pattern === '/api/hooks/status')!.handler;
}

async function postStatus(body: Record<string, unknown>): Promise<Record<string, unknown>> {
  const answer: Record<string, unknown> = {};
  await statusRoute()({ body, params: {}, raw: { headers: {} } } as unknown as RouteRequest, ((payload: Record<string, unknown>) => { Object.assign(answer, payload); }) as never);
  await new Promise((r) => setTimeout(r, 20));
  return answer;
}

function grokAgent(over: Partial<AgentStatus> = {}): AgentStatus {
  const a = {
    id: 'g1', name: 'G', provider: 'grok', status: 'idle', projectPath, ptyCwd: projectPath, skills: [], output: [],
    lastActivity: new Date().toISOString(), ...over,
  } as AgentStatus;
  agents.set(a.id, a);
  return a;
}

function fakeTerminal(id = 'pty-g1', pid = 4242): { id: string; pid: number; write: ReturnType<typeof vi.fn>; onData: ReturnType<typeof vi.fn>; onExit: ReturnType<typeof vi.fn> } {
  const pty = { id, pid, write: vi.fn(), onData: vi.fn(), onExit: vi.fn() };
  (ptyProcesses as Map<string, unknown>).set(id, pty);
  return pty;
}

const launch = (cwd: string): Launch => ({
  platform: 'posix', shell: '/bin/bash', args: ['-l', '-c', `cd '${cwd}' && exec grok`],
  typedLine: `cd '${cwd}' && grok`, cwd, env: {},
} as Launch);

const procs = [
  { pid: 100, ppid: 1, stat: 'S+', age: 3600, command: '/bin/zsh -l' },
  { pid: 101, ppid: 100, stat: 'S+', age: 3600, command: '/Users/x/.local/bin/grok --trust' },
];

beforeEach(() => {
  agents.clear();
  (ptyProcesses as Map<string, unknown>).clear();
  projectPath = fs.mkdtempSync(path.join(os.tmpdir(), 'tars-grok-project-'));
  grokHome = fs.mkdtempSync(path.join(os.tmpdir(), 'tars-grok-home-'));
  savedGrokHome = process.env.GROK_HOME;
  process.env.GROK_HOME = grokHome;
});

afterEach(() => {
  stopAgentWatch();
  stopTaskWatch();
  oneTaskQueue.runEnded('g1');
  for (const item of oneTaskQueue.queued('g1')) oneTaskQueue.cancel(item.ref);
  if (savedGrokHome === undefined) delete process.env.GROK_HOME;
  else process.env.GROK_HOME = savedGrokHome;
  vi.restoreAllMocks();
});

describe('Grok hooks heard flag (BAC-1121)', () => {
  it('1, 2: starts off, and the first hook from the session turns it on', async () => {
    const a = grokAgent();
    expect(hasEndOfTurn(a)).toBe(false);
    expect(terminalTurnOf({ ...a, status: 'running' }, true)).toBeUndefined();
    expect(holdsMessages({ ...a, status: 'running' })).toBe(false);

    const started = await postStatus({ agent_id: a.id, session_id: OWN, status: 'idle', source: 'startup' });
    expect(started.registered).toBe(true);
    expect(hasEndOfTurn(a)).toBe(true);
    expect(terminalTurnOf({ ...a, status: 'running' }, true)).toBeDefined();
  });

  it('2: a first turn hook without SessionStart also turns the flag on', async () => {
    const a = grokAgent();
    expect(hasEndOfTurn(a)).toBe(false);
    await postStatus({ agent_id: a.id, session_id: OWN, status: 'running', event: 'UserPromptSubmit', hook: 'UserPromptSubmit', current_task: 'work' });
    expect(a.currentSessionId).toBe(OWN);
    expect(hasEndOfTurn(a)).toBe(true);
  });

  it('3: a new session starts from zero, after the last one had its hooks heard', async () => {
    const a = grokAgent();
    await postStatus({ agent_id: a.id, session_id: OWN, status: 'idle', source: 'startup' });
    expect(hasEndOfTurn(a)).toBe(true);

    const pty = fakeTerminal();
    await launchIntoTerminal(a, pty as never, launch(projectPath), { ptyProcesses, initAgentPty: vi.fn(async () => 'x'), delayMs: 0 });
    expect(hasEndOfTurn(a)).toBe(false);
  });

  it('4: a silent Grok turn is found by the stall watch and turns the flag off', async () => {
    const a = grokAgent({ status: 'running', currentSessionId: OWN, ptyId: 'pty-g1' });
    fakeTerminal('pty-g1', 100);
    await postStatus({ agent_id: a.id, session_id: OWN, status: 'running', event: 'UserPromptSubmit', hook: 'UserPromptSubmit', current_task: 'work' });
    expect(hasEndOfTurn(a)).toBe(true);
    const file = grokTranscriptPath(projectPath, OWN, os.homedir())!;
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, '{}\n');
    const old = new Date(NOW - 31 * MIN);
    fs.utimesSync(file, old, old);

    await checkStalls(NOW, { procs: async () => procs, mcpServers: () => [] });
    expect(a.stalledSince).toBeTruthy();
    expect(hasEndOfTurn(a)).toBe(false);
    expect(holdsMessages({ ...a, status: 'running' })).toBe(false);
  });

  it.each(['idle', 'completed', 'error'] as const)('5: the next end hook after a stall closes the turn (%s)', async (end) => {
    const ledgerDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tars-grok-ledger-'));
    startTaskWatch(path.join(ledgerDir, 'l.jsonl'), path.join(ledgerDir, 't.jsonl'), path.join(ledgerDir, 'r.jsonl'));
    const a = grokAgent({ status: 'running', currentSessionId: OWN, ptyId: 'pty-g1' });
    fakeTerminal('pty-g1', 100);
    await postStatus({ agent_id: a.id, session_id: OWN, status: 'running', event: 'UserPromptSubmit', hook: 'UserPromptSubmit', current_task: 'work' });
    const task = liveTaskLedger()!.openTaskOf(a.id)!;
    expect(task).toBeTruthy();
    const delivered = oneTaskQueue.enqueue(a.id, { title: 'already delivered', how: 'task' });
    oneTaskQueue.takeTurn(a.id, delivered.ref, undefined);
    oneTaskQueue.delivered(delivered.ref, 'typed');
    const callerAnswer = oneTaskQueue.lookup(delivered.ref);
    const file = grokTranscriptPath(projectPath, OWN, os.homedir())!;
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, '{}\n');
    const old = new Date(NOW - 31 * MIN);
    fs.utimesSync(file, old, old);
    await checkStalls(NOW, { procs: async () => procs, mcpServers: () => [] });
    expect(hasEndOfTurn(a)).toBe(false);
    expect(a.stalledSince).toBeTruthy();
    vi.mocked(slotTurnEnded).mockClear();
    vi.mocked(ctx.handleStatusChangeNotificationCallback).mockClear();

    await postStatus({
      agent_id: a.id, session_id: OWN, status: end,
      event: end === 'idle' ? 'Stop' : 'StopFailure', hook: end === 'idle' ? 'Stop' : 'StopFailure',
      ...(end === 'error' ? { error_message: 'the turn failed' } : {}),
    });
    expect(hasEndOfTurn(a)).toBe(true);
    expect(a.status).toBe(end);
    expect(a.stalledSince).toBeUndefined();
    expect(ctx.handleStatusChangeNotificationCallback).toHaveBeenCalledTimes(1);
    const ended = liveTaskLedger()!.task(task.id);
    expect(ended?.endedAt).not.toBeNull();
    expect(ended?.outcome).toBe(end === 'error' ? 'error' : 'completed');
    expect(liveTaskLedger()!.openTaskOf(a.id)).toBeUndefined();
    expect(slotTurnEnded).toHaveBeenCalledTimes(1);
    expect(slotTurnEnded).toHaveBeenCalledWith(a.id);
    expect(oneTaskQueue.lookup(delivered.ref)).toEqual(callerAnswer);
  });

  it('5b: a requester told delivered gets one end note after the late hook, and a second adds none', async () => {
    startAgentWatch();
    grokAgent({ id: 'r1', name: 'Requester', provider: 'claude', status: 'idle', ptyId: 'pty-r1', currentSessionId: 'sess-r1' });
    fakeTerminal('pty-r1');
    const a = grokAgent({
      id: 'g1', name: 'Grok', status: 'running', currentSessionId: OWN, ptyId: 'pty-g1',
      requestedBy: { agentId: 'r1', ptyId: 'pty-g1', taskRef: 't-12345678' },
    });
    fakeTerminal('pty-g1', 100);
    await postStatus({
      agent_id: a.id, session_id: OWN, status: 'running', event: 'UserPromptSubmit', hook: 'UserPromptSubmit',
      current_task: 'work', turn_key: 'prompt-a',
    });
    const file = grokTranscriptPath(projectPath, OWN, os.homedir())!;
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, '{}\n');
    const old = new Date(NOW - 31 * MIN);
    fs.utimesSync(file, old, old);
    await checkStalls(NOW, { procs: async () => procs, mcpServers: () => [] });
    expect(a.stalledSince).toBeTruthy();
    expect(deliveredText(a)).toContain('lost sight');
    expect(deliveredText({ ...a, stalledSince: undefined })).toContain('gives Tars no hook');
    expect(deliveredText({ ...a, stalledSince: undefined })).not.toContain('lost sight');

    vi.mocked(writeProgrammaticInput).mockClear();
    const late = { agent_id: a.id, session_id: OWN, status: 'idle', event: 'Stop', hook: 'Stop', turn_key: 'prompt-a' };
    await postStatus(late);
    expect(writeProgrammaticInput).toHaveBeenCalledTimes(1);
    expect(String(vi.mocked(writeProgrammaticInput).mock.calls[0][1])).toContain('has finished its turn');
    await postStatus(late);
    expect(writeProgrammaticInput).toHaveBeenCalledTimes(1);
  });

  it.each([
    ['the same requester', 'r1', 'r1'],
    ['another requester', 'r1', 'r2'],
  ] as const)('6: a late end hook from the previous turn does not close or answer the next task (%s)', async (_label, first, second) => {
    startAgentWatch();
    const ledgerDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tars-grok-ledger-'));
    startTaskWatch(path.join(ledgerDir, 'l.jsonl'), path.join(ledgerDir, 't.jsonl'), path.join(ledgerDir, 'r.jsonl'));
    grokAgent({ id: 'r1', name: 'Requester one', provider: 'claude', status: 'idle', ptyId: 'pty-r1', currentSessionId: 'sess-r1' });
    fakeTerminal('pty-r1');
    grokAgent({ id: 'r2', name: 'Requester two', provider: 'claude', status: 'idle', ptyId: 'pty-r2', currentSessionId: 'sess-r2' });
    fakeTerminal('pty-r2');
    const a = grokAgent({
      id: 'g1', name: 'Grok', status: 'running', currentSessionId: OWN, ptyId: 'pty-g1',
      requestedBy: { agentId: first, ptyId: 'pty-g1', taskRef: 't-aaaaaaaa' },
    });
    fakeTerminal('pty-g1', 100);
    await postStatus({
      agent_id: a.id, session_id: OWN, status: 'running', event: 'UserPromptSubmit', hook: 'UserPromptSubmit',
      current_task: 'first work', turn_key: 'prompt-a',
    });
    const file = grokTranscriptPath(projectPath, OWN, os.homedir())!;
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, '{}\n');
    const old = new Date(NOW - 31 * MIN);
    fs.utimesSync(file, old, old);
    await checkStalls(NOW, { procs: async () => procs, mcpServers: () => [] });
    expect(a.stalledSince).toBeTruthy();

    // The next task goes into the same terminal before the stalled turn's end arrives.
    a.requestedBy = { agentId: second, ptyId: 'pty-g1', taskRef: 't-bbbbbbbb' };
    await postStatus({
      agent_id: a.id, session_id: OWN, status: 'running', event: 'UserPromptSubmit', hook: 'UserPromptSubmit',
      current_task: 'second work', turn_key: 'prompt-b',
    });
    expect(a.status).toBe('running');
    expect(a.stalledSince).toBeUndefined();
    const open = liveTaskLedger()!.openTaskOf(a.id);
    expect(open).toBeTruthy();
    vi.mocked(writeProgrammaticInput).mockClear();

    // The first turn's late end hook arrives while the second turn works.
    await postStatus({ agent_id: a.id, session_id: OWN, status: 'idle', event: 'Stop', hook: 'Stop', turn_key: 'prompt-a' });
    expect(a.status).toBe('running');
    expect(liveTaskLedger()!.openTaskOf(a.id)?.id).toBe(open!.id);
    expect(writeProgrammaticInput).not.toHaveBeenCalled();

    // The second turn's own end closes it and tells only its requester.
    await postStatus({ agent_id: a.id, session_id: OWN, status: 'idle', event: 'Stop', hook: 'Stop', turn_key: 'prompt-b' });
    expect(a.status).toBe('idle');
    expect(liveTaskLedger()!.openTaskOf(a.id)).toBeUndefined();
    expect(writeProgrammaticInput).toHaveBeenCalledTimes(1);
    const note = String(vi.mocked(writeProgrammaticInput).mock.calls[0][1]);
    expect(note).toContain('has finished its turn');
    expect(note).toContain('t-bbbbbbbb');
    expect(note).not.toContain('t-aaaaaaaa');
    expect(vi.mocked(writeProgrammaticInput).mock.calls[0][0]).toBe(second === 'r1' ? 'pty-r1' : 'pty-r2');
  });

  it('7: another CLI keeps its end-of-turn rule with the Grok flag off', () => {
    expect(hasEndOfTurn({ provider: 'claude' })).toBe(true);
    expect(hasEndOfTurn({ provider: 'qwen-code' })).toBe(true);
    expect(hasEndOfTurn({ provider: 'codex' })).toBe(true);
    expect(hasEndOfTurn({ provider: 'opencode' })).toBe(false);
  });
});

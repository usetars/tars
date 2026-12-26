import { describe, it, expect, beforeEach, vi } from 'vitest';

/**
 * sleepHeld and agents.json (BAC-920).
 *
 * How it fails, written before the code:
 * 1. The sleep pass sets sleepHeld, or changes its why, without marking the
 *    agent list dirty: agents.json keeps the old reason, or none, while the
 *    window and the API show another one.
 * 2. The pass marks the list dirty when only `at` moved, so every minute
 *    rewrites agents.json for nothing.
 * 3. Putting an agent to sleep clears sleepHeld without marking the list
 *    dirty, so a reader of the file still sees it held awake.
 * 4. (the Audit's B1 on #996) An agent with no terminal keeps the reason it was held for when it had one, and the API
 *    serves it as if it were true now: its terminal ended between two passes, or while a pass waits on ps. Or its
 *    clearing is not marked, or marked again at every pass.
 * 5. (BAC-1241) The pass decides on transcripts nobody read ahead, each read whole in its turn: every agent at rest
 *    whose last Stop counted nothing is read ahead before ps, and one it counted, or one at work, is not.
 */

vi.mock('../../../electron/core/agent-manager', () => ({
  agents: new Map(),
  saveAgents: vi.fn(),
  markAgentsDirty: vi.fn(),
}));
vi.mock('../../../electron/core/pty-manager', () => ({
  ptyProcesses: new Map(),
  endTerminalTree: vi.fn(async () => undefined),
  fieldInUse: vi.fn(() => false),
}));
vi.mock('../../../electron/core/terminal-mirror', () => ({ terminalSnapshot: vi.fn(() => '') }));
vi.mock('../../../electron/core/agent-asleep', () => ({
  fallAsleep: vi.fn((agent: { status: string }) => { agent.status = 'asleep'; }),
  waitsOnItself: vi.fn(() => false),
  restPendingOf: vi.fn(() => undefined),
}));
vi.mock('../../../electron/core/agent-pty', () => ({
  cliRunningIn: vi.fn((terminal: unknown) => !!terminal),
  terminalIsTheCli: vi.fn(() => false),
}));
vi.mock('../../../electron/core/agent-launch', () => ({ cliLaunchedAt: vi.fn(() => 0), sessionStarting: vi.fn(() => false) }));
vi.mock('../../../electron/core/end-of-turn', () => ({ hasClaudeHooks: vi.fn(() => true) }));
vi.mock('../../../electron/core/task-requests', () => ({ isOwedByRequests: vi.fn(() => false) }));
vi.mock('../../../electron/core/born-processes', () => ({ readBornProcesses: vi.fn(async () => []) }));
vi.mock('../../../electron/services/traces-runtime', () => ({ noteTarsEnding: vi.fn() }));
vi.mock('../../../electron/services/agent-events', () => ({ emitAgentStatus: vi.fn() }));
vi.mock('../../../electron/utils/broadcast', () => ({ broadcastToAllWindows: vi.fn() }));
vi.mock('../../../electron/utils/agents-tick', () => ({ scheduleTick: vi.fn() }));
vi.mock('../../../electron/services/agent-watch', () => ({ holdsFor: vi.fn(() => false) }));
vi.mock('../../../electron/services/agent-truth', () => ({ pendingBackgroundWork: vi.fn(() => 0), readBackgroundAhead: vi.fn(async () => undefined) }));
vi.mock('../../../electron/services/api-routes/kanban-routes', () => ({ owedKanban: vi.fn(() => []) }));
vi.mock('../../../electron/services/bus-store', () => ({ waitingDeliveries: vi.fn(() => []) }));
vi.mock('../../../electron/services/user-questions', () => ({ openQuestionOf: vi.fn(() => undefined) }));
vi.mock('../../../electron/services/stall-watch', () => ({
  cliProcess: vi.fn(() => ({ pid: 4100 })),
  mcpServersFor: vi.fn(() => []),
  readProcesses: vi.fn(async () => []),
  signOfLife: vi.fn(() => false),
  toolAtWork: vi.fn(() => false),
}));
vi.mock('../../../electron/providers', () => ({ getProvider: vi.fn(() => ({ binaryName: 'claude' })) }));
vi.mock('../../../electron/utils', () => ({ isSuperAgent: vi.fn((a: { role?: string }) => a.role === 'orchestrator') }));
vi.mock('../../../electron/utils/resume-session', () => ({ resolveResumeSessionId: vi.fn(() => 'resume-id') }));

import { agents, markAgentsDirty } from '../../../electron/core/agent-manager';
import { ptyProcesses } from '../../../electron/core/pty-manager';
import { readBackgroundAhead } from '../../../electron/services/agent-truth';
import { checkSleep, sleepNow } from '../../../electron/services/agent-sleep';
import type { AgentStatus } from '../../../electron/types';

const NOW = Date.parse('2026-10-05T12:00:00.000Z');
const ago = (minutes: number) => new Date(NOW - minutes * 60_000).toISOString();

function agent(id: string, over: Partial<AgentStatus> = {}): AgentStatus {
  return {
    id,
    name: id,
    character: 'robot',
    projectPath: '/p',
    skills: [],
    output: [],
    lastActivity: '',
    provider: 'claude',
    status: 'idle',
    statusSince: ago(40),
    lastTurnStartedAt: ago(42),
    workHandedAt: ago(43),
    ...over,
  } as AgentStatus;
}

beforeEach(() => {
  agents.clear();
  ptyProcesses.clear();
  vi.mocked(markAgentsDirty).mockClear();
});

describe('sleepHeld marks agents.json dirty (BAC-920)', () => {
  it('1 and 2. marks it when sleepHeld is set or its why changes, and not when only at moves', async () => {
    const lead = agent('lead', { role: 'orchestrator', ptyId: 'p-lead' });
    const busy = agent('busy', { role: 'worker', status: 'running', ptyId: 'p-busy' });
    agents.set('lead', lead);
    agents.set('busy', busy);

    await checkSleep(NOW);
    expect(lead.sleepHeld).toEqual({ why: 'orchestrator', at: new Date(NOW).toISOString() });
    expect(busy.sleepHeld).toEqual({ why: 'not-at-rest', at: new Date(NOW).toISOString() });
    expect(vi.mocked(markAgentsDirty)).toHaveBeenCalledTimes(2);

    // Same reasons a minute later: `at` moves, the list is not marked dirty.
    vi.mocked(markAgentsDirty).mockClear();
    const later = NOW + 60_000;
    await checkSleep(later);
    expect(lead.sleepHeld).toEqual({ why: 'orchestrator', at: new Date(later).toISOString() });
    expect(vi.mocked(markAgentsDirty)).not.toHaveBeenCalled();

    // The worker stops working and has no terminal: its reason changes, so the list is marked.
    busy.status = 'idle';
    await checkSleep(later + 60_000);
    expect(busy.sleepHeld?.why).toBe('no-cli');
    expect(vi.mocked(markAgentsDirty)).toHaveBeenCalledTimes(1);
  });

  it('4. clears it once the agent has no terminal, and marks the list once', async () => {
    const held = agent('held', { status: 'running', ptyId: 'p-held' });
    agents.set('held', held);
    await checkSleep(NOW);
    expect(held.sleepHeld?.why).toBe('not-at-rest');

    held.ptyId = undefined;
    held.status = 'stopped';
    vi.mocked(markAgentsDirty).mockClear();
    await checkSleep(NOW + 60_000);
    expect(held.sleepHeld).toBeUndefined();
    expect(vi.mocked(markAgentsDirty)).toHaveBeenCalledTimes(1);
    await checkSleep(NOW + 120_000);
    expect(vi.mocked(markAgentsDirty)).toHaveBeenCalledTimes(1);
  });

  it('4. leaves none to an agent whose terminal ends while the pass waits on ps', async () => {
    const ending = agent('ending', { ptyId: 'p-end', sleepHeld: { why: 'busy', at: ago(1) } });
    agents.set('ending', ending);
    ptyProcesses.set('p-end', {} as never);

    const outcomes = await checkSleep(NOW, { procs: async () => { ending.ptyId = undefined; return []; } });

    expect(outcomes).toEqual([{ agentId: 'ending', slept: false, why: 'no-cli' }]);
    expect(ending.sleepHeld).toBeUndefined();
  });

  it('5. the transcripts it will decide on are read ahead, before ps', async () => {
    agents.set('resting', agent('resting', { ptyId: 'p1' }));
    agents.set('counted', agent('counted', { ptyId: 'p2', restPending: { crons: 0, background: 0 } }));
    agents.set('working', agent('working', { ptyId: 'p3', status: 'running' }));
    const order: string[] = [];
    vi.mocked(readBackgroundAhead).mockImplementation(async (a) => {
      await new Promise(resolve => setTimeout(resolve, 20));
      order.push((a as AgentStatus).id);
    });
    await checkSleep(NOW, { procs: async () => { order.push('ps'); return []; } });
    vi.mocked(readBackgroundAhead).mockImplementation(async () => undefined);
    expect(order).toEqual(['resting', 'ps']);
  });

  it('3. marks it when putting an agent to sleep clears sleepHeld', async () => {
    const resting = agent('resting', { ptyId: 'p-rest', sleepHeld: { why: 'recent', at: ago(1) } });
    agents.set('resting', resting);
    ptyProcesses.set('p-rest', {} as never);

    await sleepNow(resting, 'test');

    expect(resting.sleepHeld).toBeUndefined();
    expect(vi.mocked(markAgentsDirty)).toHaveBeenCalled();
  });
});

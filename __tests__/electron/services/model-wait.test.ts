/**
 * An agent's queue waits while its model does not answer (electron/services/model-wait.ts, BAC-1245), on the queue's
 * own pause (core/one-task.ts). Tars asks nothing that is paid for: an address that answers, a reset it knows, or an
 * answer an agent received.
 *
 * How it fails, written before the code:
 * W1 the queue is not paused when the model does not answer: the next task goes in and fails the same way; or its
 *    items are lost, or out of order;
 * W2 the task's own error pauses the queue;
 * W3 a pause somebody set (the owner, the orchestrator, a stop) is replaced, or lifted by Tars;
 * W4 an empty queue is paused, and what is sent to the agent later waits where nothing shows it; or a queue emptied
 *    while it waits stays paused;
 * W5 the network is back and the queue stays paused; or it goes on while the network is still cut;
 * W6 the account's reset is known and the queue goes on before it (an agent whose turn was still open answers), or not after it; its reset is not known and it goes on;
 * W7 an answer received by another agent on the same model and account does not let the queue go on; or one on another
 *    model, account, endpoint or provider does;
 * W8 an outage that lasts empties the queue one task per check: after one try by itself, the queue goes on only once
 *    the agent has an answer, or by hand; and its own answer always lets it go on;
 * W9 resumed by hand, or the agent gone, while an address is being read: the read's end lifts a later pause;
 * W10 whoever handed the task that was cut is not told it is unfinished, or why, or what waits; or is told so of an
 *    error that is the task's own, or of a later error;
 * W11 a check that throws stops the others.
 */
import { describe, it, expect, beforeEach, vi } from 'vitest';
import type { AgentStatus } from '../../../electron/types';

const NETWORK = ['server_error', 'API Error: Unable to connect to API (ENOTFOUND)'] as const;
const REFUSED = ['server_error', 'API Error: Repeated 529 Overloaded errors.'] as const;
const LIMIT = ['rate_limit', "You've hit your session limit · resets 3:45pm"] as const;
const OWN = ['invalid_request', 'API Error: 400 the request is not valid'] as const;

// Fresh at each test: what waits is kept in the module.
let oneTaskQueue: typeof import('../../../electron/core/one-task').oneTaskQueue;
let wait: typeof import('../../../electron/services/model-wait');
const checkModelWaits = (now?: number) => wait.checkModelWaits(now);
const modelAnswered = (agent: AgentStatus) => wait.modelAnswered(agent);
const workCut = (agent: AgentStatus) => wait.workCut(agent);
let n = 0;
let reachable: ReturnType<typeof vi.fn>;
let resetOf: ReturnType<typeof vi.fn>;

const agentOf = (over: Partial<AgentStatus> = {}) => ({ id: `agent-${++n}`, provider: 'claude', model: 'opus', status: 'running', ...over }) as unknown as AgentStatus;
const line = (a: AgentStatus) => oneTaskQueue.queued(a.id).map((t) => t.title);
const paused = (a: AgentStatus) => oneTaskQueue.pausedOf(a.id);

function withQueue(over: Partial<AgentStatus> = {}): AgentStatus {
  const agent = agentOf(over);
  for (const title of ['second', 'third']) oneTaskQueue.enqueue(agent.id, { title });
  return agent;
}

function fails(agent: AgentStatus, [kind, message]: readonly [string, string], now?: number): void {
  agent.status = 'error';
  agent.error = message;
  wait.modelFailed(agent, kind, message, now);
}

beforeEach(async () => {
  vi.resetModules();
  ({ oneTaskQueue } = await import('../../../electron/core/one-task'));
  wait = await import('../../../electron/services/model-wait');
  reachable = vi.fn(async () => false);
  resetOf = vi.fn(() => undefined);
  wait.startModelWait({ modelReachable: reachable, limitResetOf: resetOf } as never);
});

describe('a turn cut because the model does not answer', () => {
  it('W1: pauses the queue, which keeps its items in order, and says why', () => {
    for (const [failure, why] of [[NETWORK, /could not be reached/], [REFUSED, /refused/], [LIMIT, /limit/]] as const) {
      const agent = withQueue();
      fails(agent, failure);
      expect(paused(agent)?.why).toMatch(why);
      expect(line(agent)).toEqual(['second', 'third']);
      expect(oneTaskQueue.takeTurn(agent.id, oneTaskQueue.queued(agent.id)[0].ref, undefined)).toBe(false);
    }
  });

  it("W2: the task's own error does not", () => {
    const agent = withQueue();
    fails(agent, OWN);
    expect(paused(agent)).toBeUndefined();
  });

  it('W3: a pause somebody set is kept as it is, and never lifted', async () => {
    const agent = withQueue();
    oneTaskQueue.pause(agent.id, 'paused by you', 5);
    fails(agent, NETWORK);
    reachable.mockResolvedValue(true);
    await checkModelWaits();
    modelAnswered(agent);
    expect(paused(agent)).toEqual({ since: 5, why: 'paused by you' });
  });

  it('W3: nor one set over the wait', async () => {
    const agent = withQueue();
    fails(agent, NETWORK);
    oneTaskQueue.pause(agent.id, 'paused by you', 5);
    reachable.mockResolvedValue(true);
    await checkModelWaits();
    modelAnswered(agent);
    expect(paused(agent)).toEqual({ since: 5, why: 'paused by you' });
  });

  it('W4: an empty queue is not paused, and one emptied while it waits is let go', async () => {
    const idle = agentOf();
    fails(idle, NETWORK);
    expect(paused(idle)).toBeUndefined();

    const agent = withQueue();
    fails(agent, REFUSED);
    for (const task of oneTaskQueue.queued(agent.id)) oneTaskQueue.cancel(task.ref);
    await checkModelWaits();
    expect(paused(agent)).toBeUndefined();
  });
});

describe('the queue goes on', () => {
  it('W5: once the address answers, and not before', async () => {
    const agent = withQueue();
    fails(agent, NETWORK);
    await checkModelWaits();
    expect(paused(agent)).toBeDefined();
    reachable.mockResolvedValue(true);
    await checkModelWaits();
    expect(paused(agent)).toBeUndefined();
    expect(line(agent)).toEqual(['second', 'third']);
  });

  it('W5: a server that refuses is not asked whether its address answers: it does', async () => {
    const agent = withQueue();
    fails(agent, REFUSED);
    reachable.mockResolvedValue(true);
    await checkModelWaits();
    expect(reachable).not.toHaveBeenCalled();
    expect(paused(agent)).toBeDefined();
  });

  it('W6: at the reset of the account, and never on a reset nobody knows', async () => {
    const agent = withQueue();
    resetOf.mockReturnValue(1_000_000);
    fails(agent, LIMIT, 1_000);
    await checkModelWaits(1_000_000);
    modelAnswered(agentOf());
    expect(paused(agent)).toBeDefined();
    await checkModelWaits(1_000_000 + 60_000);
    expect(paused(agent)).toBeUndefined();

    const unknown = withQueue();
    resetOf.mockReturnValue(undefined);
    fails(unknown, LIMIT, 1_000);
    reachable.mockResolvedValue(true);
    await checkModelWaits(Number.MAX_SAFE_INTEGER);
    expect(paused(unknown)).toBeDefined();
  });

  it('W7: when another agent on the same model and account has an answer, and no other one', () => {
    const agent = withQueue({ claudeAccountId: 'default' });
    fails(agent, REFUSED);
    for (const other of [{ model: 'haiku' }, { claudeAccountId: 'acct-aaaaaa' }, { endpointId: 'ep-000001' }, { provider: 'codex' as const }]) {
      modelAnswered(agentOf({ claudeAccountId: 'default', ...other }));
      expect(paused(agent), JSON.stringify(other)).toBeDefined();
    }
    modelAnswered(agentOf({ claudeAccountId: 'default' }));
    expect(paused(agent)).toBeUndefined();
  });

  it('W8: once by itself; then only on its own answer, or by hand', async () => {
    const agent = withQueue();
    reachable.mockResolvedValue(true);
    fails(agent, NETWORK);
    await checkModelWaits();
    expect(paused(agent)).toBeUndefined();

    // The outage lasts: the next task failed the same way.
    fails(agent, NETWORK);
    await checkModelWaits();
    modelAnswered(agentOf());
    expect(paused(agent)).toBeDefined();
    modelAnswered(agent);
    expect(paused(agent)).toBeUndefined();

    // It answered: a later outage is a new one.
    fails(agent, NETWORK);
    await checkModelWaits();
    expect(paused(agent)).toBeUndefined();
  });

  it('W9: a read that ends late lifts nothing that came after it', async () => {
    const agent = withQueue();
    let answer!: (up: boolean) => void;
    reachable.mockImplementationOnce(() => new Promise<boolean>((resolve) => { answer = resolve; }));
    fails(agent, NETWORK);
    const reading = checkModelWaits();
    oneTaskQueue.resume(agent.id);
    fails(agent, REFUSED);
    answer(true);
    await reading;
    expect(paused(agent)?.why).toMatch(/refused/);
  });

  it('W11: a read that fails is no answer, and the others are still read', async () => {
    const first = withQueue();
    const second = withQueue();
    fails(first, NETWORK);
    fails(second, NETWORK);
    reachable.mockImplementation(async (a: AgentStatus) => { if (a.id === first.id) throw new Error('no settings'); return true; });
    await checkModelWaits();
    expect(paused(first)).toBeDefined();
    expect(paused(second)).toBeUndefined();
  });
});

describe('W10: what whoever handed the task is told', () => {
  it('why it is unfinished, in the words of the CLI, and what waits', () => {
    const agent = withQueue();
    fails(agent, NETWORK);
    const said = workCut(agent);
    expect(said).toMatch(/could not be reached/);
    expect(said).toContain('ENOTFOUND');
    expect(said).toMatch(/2 .*wait/);
  });

  it('with nothing waiting, only why', () => {
    const agent = agentOf();
    fails(agent, REFUSED);
    expect(workCut(agent)).toMatch(/refused/);
    expect(workCut(agent)).not.toMatch(/wait/);
  });

  it("nothing of the kind for the task's own error, nor for a later one", () => {
    const agent = withQueue();
    fails(agent, OWN);
    expect(workCut(agent)).toBeUndefined();

    const later = agentOf();
    fails(later, NETWORK);
    later.error = 'its terminal ended';
    expect(workCut(later)).toBeUndefined();
  });
});

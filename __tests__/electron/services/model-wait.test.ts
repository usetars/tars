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
 * W11 a check that throws stops the others;
 * W12 nothing says whether the model answers (no address Tars knows, a bridge on this computer, a server that refused)
 *    and the queue waits for good; or it goes on before two minutes, or without doubling the wait after each task cut
 *    again, or after more than an hour; or an answer does not bring the wait back to two minutes;
 * W13 the address is read as still cut, and a task is spent on it because time went by;
 * W14 only a person can end it (a key refused, a limit whose end nobody knows) and the pause does not say what to do,
 *    or the queue is emptied into it one task at a time;
 * W15 what the owner must do before the address may be read is not said, stays said once it is done, or is written over
 *    a pause somebody set; or the queue does not go on by itself once it is done;
 * W16 (Frontend's review of 26/12) one of the owner's own model servers refused (a 503), its list of models still says it
 *    is down, and a task is spent on it because time went by; or a list that reads is taken for the end of an overload,
 *    and a task goes in before its delay; or a list that cannot be read holds the queue for good; or what the owner must
 *    do first stays said once it is done.
 */
import { describe, it, expect, beforeEach, vi } from 'vitest';
import type { AgentStatus } from '../../../electron/types';

const NETWORK = ['server_error', 'API Error: Unable to connect to API (ENOTFOUND)'] as const;
const REFUSED = ['server_error', 'API Error: Repeated 529 Overloaded errors.'] as const;
const LIMIT = ['rate_limit', "You've hit your session limit · resets 3:45pm"] as const;
const ACCOUNT = ['authentication_failed', 'API Error: 401 invalid key'] as const;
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

describe('a pause Tars set always ends by itself, or says what to do', () => {
  const MINUTE = 60_000;

  it('W12: with nothing to read, the first task is tried after 2 minutes, then twice as long each time, an hour at most', async () => {
    for (const [failure, read] of [[NETWORK, undefined], [REFUSED, false]] as const) {
      reachable.mockResolvedValue(read);
      const agent = agentOf({ provider: 'grok' });
      for (let i = 1; i <= 9; i++) oneTaskQueue.enqueue(agent.id, { title: `task ${i}` });
      let at = 0;
      for (const minutes of [2, 4, 8, 16, 32, 60, 60]) {
        fails(agent, failure, at);
        const waiting = line(agent);
        await checkModelWaits(at + minutes * MINUTE - 1);
        expect(paused(agent), `${failure[1]}: before ${minutes} minutes`).toBeDefined();
        at += minutes * MINUTE;
        await checkModelWaits(at);
        expect(paused(agent), `${failure[1]}: after ${minutes} minutes`).toBeUndefined();
        expect(line(agent)).toEqual(waiting);
        oneTaskQueue.cancel(oneTaskQueue.queued(agent.id)[0].ref);
      }
      modelAnswered(agent);
      fails(agent, failure, at);
      await checkModelWaits(at + 2 * MINUTE);
      expect(paused(agent), 'an answer, then a new outage').toBeUndefined();
    }
  });

  it('W12: an address that answers while the task was cut again is not enough, and the wait still ends', async () => {
    const agent = withQueue();
    reachable.mockResolvedValue(true);
    fails(agent, NETWORK, 0);
    await checkModelWaits(1);
    expect(paused(agent)).toBeUndefined();
    fails(agent, NETWORK, 0);
    await checkModelWaits(4 * MINUTE - 1);
    expect(paused(agent)).toBeDefined();
    await checkModelWaits(4 * MINUTE);
    expect(paused(agent)).toBeUndefined();
  });

  it('W13: no task is spent on an address read as still cut, however long', async () => {
    const agent = withQueue();
    fails(agent, NETWORK, 0);
    await checkModelWaits(Number.MAX_SAFE_INTEGER);
    expect(paused(agent)).toBeDefined();
    expect(line(agent)).toEqual(['second', 'third']);
  });

  it('W14: a key refused, or a limit whose end nobody knows, says what to do and keeps the queue', async () => {
    for (const [failure, todo] of [[ACCOUNT, /Settings.*resume its queue/], [LIMIT, /resume its queue.*limit/]] as const) {
      const agent = withQueue();
      fails(agent, failure, 0);
      expect(paused(agent)?.why).toMatch(todo);
      await checkModelWaits(Number.MAX_SAFE_INTEGER);
      expect(line(agent)).toEqual(['second', 'third']);
      expect(paused(agent)).toBeDefined();
      modelAnswered(agentOf());
      expect(paused(agent), 'its model answers another agent').toBeUndefined();
    }
  });

  it('W14: a limit whose end Tars knows asks nothing of anybody', () => {
    const agent = withQueue();
    resetOf.mockReturnValue(1_000_000);
    fails(agent, LIMIT, 0);
    expect(paused(agent)?.why).not.toMatch(/resume/);
  });

  it('W15: what the owner must do is said while it is to do, and the queue goes on once it is done', async () => {
    const agent = withQueue();
    fails(agent, NETWORK, 5);
    reachable.mockResolvedValue('approve its model server');
    await checkModelWaits(Number.MAX_SAFE_INTEGER);
    expect(paused(agent)).toEqual({ since: 5, why: 'approve its model server' });
    reachable.mockResolvedValue(false);
    await checkModelWaits(6);
    expect(paused(agent)?.why).toMatch(/could not be reached/);
    reachable.mockResolvedValue(true);
    await checkModelWaits(7);
    expect(paused(agent)).toBeUndefined();
  });

  it('W15: and never over a pause somebody set while the address was read', async () => {
    const agent = withQueue();
    let answer!: (todo: string) => void;
    reachable.mockImplementationOnce(() => new Promise<string>((resolve) => { answer = resolve; }));
    fails(agent, NETWORK);
    const reading = checkModelWaits();
    oneTaskQueue.pause(agent.id, 'paused by you', 5);
    answer('approve its model server');
    await reading;
    expect(paused(agent)).toEqual({ since: 5, why: 'paused by you' });
  });
});

describe("W16: one of the owner's own model servers refused, and Tars can read its list of models for free", () => {
  const MINUTE = 60_000;
  const DOWN = ['server_error', 'API Error: 503 Service Unavailable'] as const;

  it('while the list says it is down, no task leaves the queue; once it reads, the first goes in', async () => {
    const agent = withQueue({ endpointId: 'ep-000001' });
    fails(agent, DOWN, 0);
    for (const minutes of [2, 4, 30, 60, 600]) {
      await checkModelWaits(minutes * MINUTE);
      expect(paused(agent)?.why, `after ${minutes} minutes`).toMatch(/refused to answer/);
    }
    expect(line(agent)).toEqual(['second', 'third']);
    reachable.mockResolvedValue(true);
    await checkModelWaits(601 * MINUTE);
    expect(paused(agent)).toBeUndefined();
    expect(line(agent)).toEqual(['second', 'third']);
  });

  it('a list that reads, that says nothing or that cannot be read leaves the delays as they are', async () => {
    const reads: Array<[string, () => Promise<unknown>]> = [
      ['reads', async () => true], ['says nothing', async () => undefined], ['cannot be read', async () => { throw new Error('no settings'); }],
    ];
    for (const [what, read] of reads) {
      reachable.mockImplementation(read);
      const agent = withQueue({ endpointId: 'ep-000001' });
      let at = 0;
      for (const minutes of [2, 4]) {
        fails(agent, DOWN, at);
        await checkModelWaits(at + minutes * MINUTE - 1);
        expect(paused(agent), `${what}: before ${minutes} minutes`).toBeDefined();
        at += minutes * MINUTE;
        await checkModelWaits(at);
        expect(paused(agent), `${what}: after ${minutes} minutes`).toBeUndefined();
      }
    }
  });

  it('what the owner must do first is said while it is to do, and no longer once it is done', async () => {
    const agent = withQueue({ endpointId: 'ep-000001' });
    fails(agent, DOWN, 5);
    reachable.mockResolvedValue('approve its model server');
    await checkModelWaits(10 * MINUTE);
    expect(paused(agent)).toEqual({ since: 5, why: 'approve its model server' });
    for (const read of [false, true]) {
      reachable.mockResolvedValue('approve its model server');
      await checkModelWaits(6);
      reachable.mockResolvedValue(read);
      await checkModelWaits(7);
      expect(paused(agent)?.why, String(read)).toMatch(/refused to answer/);
    }
    await checkModelWaits(5 + 2 * MINUTE);
    expect(paused(agent)).toBeUndefined();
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

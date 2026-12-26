/**
 * An agent whose turn a network outage cut goes on by itself once its model answers (electron/services/model-wait.ts,
 * BAC-1254), on the signs of an outage and of its end the queue already waits on (BAC-1245). What types in its
 * terminal is turn-again.test.ts's.
 *
 * How it fails, written before the code:
 * A1 a turn cut by the network ends in error: its task is closed, and nothing brings the agent back;
 * A2 one that ended for another reason is kept as cut: a refusal (key, quota), a limit, an invalid request, a full
 *    conversation; or one whose model Tars has no way to read, which would wait for good;
 * A3 the agent goes on while the network is still cut, or does not once it is back; an answer another agent on the
 *    same model received is not taken as the end of the outage;
 * A4 it goes on in a loop: cut again while its model's address answers, it is sent on again and again, or waits for
 *    good. It reads in error then. A second outage, seen by an address that stopped answering, is a new one: it goes on;
 * A5 it is sent on although somebody wrote to it since, stopped it or only its task (an Esc at a prompt with no turn
 *    leaves no trace), or restarted it;
 * A6 its terminal cannot take the line now (a draft, a menu): the line is lost, or counted as the one try;
 * A7 the line does not say what happened, from when to when;
 * A8 the queue goes on although the turn before it did not; or what was handed during the outage is not held once
 *    the agent is in error, and fails one task after the other;
 * A9 the return is announced once per agent, or never;
 * A10 the agent is said to wait once it no longer does;
 * A12 the owner and the agents cannot tell which address does not answer, since when and who waits: agents on one address
 *    are listed apart, one is left listed once its model is back or it no longer waits, or a change is never told;
 * A11 a read that ends late sends on an agent somebody wrote to meanwhile;
 * A13 its model server is no longer approved, or was taken out of Tars: the agent says it waits for the network, for
 *    good, and nobody is told what to do;
 * A14 its model server answers but will not say whether it serves: the agent waits for good, or is sent on at once.
 */
import { describe, it, expect, beforeEach, vi } from 'vitest';
import type { AgentStatus } from '../../../electron/types';

const CUT = ['codex_turn_failed', 'unexpected status 502 Bad Gateway: The endpoint could not be reached (ETIMEDOUT).'] as const;
const AT = Date.UTC(2026, 11, 26, 0, 30);
const BACK = Date.UTC(2026, 11, 26, 1, 29);

let oneTaskQueue: typeof import('../../../electron/core/one-task').oneTaskQueue;
let wait: typeof import('../../../electron/services/model-wait');
let n = 0;
let reachable: ReturnType<typeof vi.fn>;
let addressOf: ReturnType<typeof vi.fn>;
let changed: ReturnType<typeof vi.fn>;
let goOn: ReturnType<typeof vi.fn>;
let failed: ReturnType<typeof vi.fn>;
let back: ReturnType<typeof vi.fn>;

const agentOf = (over: Partial<AgentStatus> = {}) => ({
  id: `agent-${++n}`, name: `Agent ${n}`, provider: 'codex', status: 'running', ptyId: `pty-${n}`, lastTurnStartedAt: '2026-12-26T00:00:00.000Z', ...over,
}) as unknown as AgentStatus;

/** As the hook route does it: in error, then at work again when Tars keeps the turn. */
function cut(agent: AgentStatus, [kind, message]: readonly [string, string] = CUT, now = AT): boolean {
  agent.status = 'error';
  agent.error = message;
  const kept = wait.modelFailed(agent, kind, message, now);
  if (kept) { agent.status = 'running'; agent.error = undefined; }
  return kept;
}
/** A turn began: Tars's line, or somebody's. */
const turnBegins = (agent: AgentStatus) => { agent.lastTurnStartedAt = new Date(Date.parse(agent.lastTurnStartedAt!) + 1000).toISOString(); };

beforeEach(async () => {
  vi.resetModules();
  ({ oneTaskQueue } = await import('../../../electron/core/one-task'));
  wait = await import('../../../electron/services/model-wait');
  reachable = vi.fn(async () => true);
  addressOf = vi.fn((a: AgentStatus) => ({ key: a.endpointId ?? 'vendor.example', name: a.endpointId ? 'My server' : 'vendor.example' }));
  changed = vi.fn();
  goOn = vi.fn((agent: AgentStatus) => { turnBegins(agent); return 'typed'; });
  failed = vi.fn();
  back = vi.fn();
  wait.startModelWait({ modelReachable: reachable, modelAddressOf: addressOf, limitResetOf: () => undefined } as never, { goOn, failed, back, changed } as never);
});

describe('which turns are kept', () => {
  it('A1: one the network cut', () => {
    const agent = agentOf();
    expect(cut(agent)).toBe(true);
    expect(wait.outageLine(agent)).toMatch(/00:30 UTC/);
  });

  it.each([
    ['a key refused', ['authentication_failed', '401 invalid x-api-key']],
    ['a quota', ['codex_turn_failed', "You've hit your usage limit."]],
    ['a server that refuses', ['server_error', 'API Error: Repeated 529 Overloaded errors.']],
    ['an invalid request', ['invalid_request', 'API Error: 400 the request is not valid']],
    ['a full conversation', ['ContextOverflowError', 'the conversation is too long']],
    ['its own error', ['codex_turn_failed', 'the tool failed']],
  ] as const)('A2: not %s', async (_name, why) => {
    const agent = agentOf();
    expect(cut(agent, why)).toBe(false);
    expect(wait.outageLine(agent)).toBeUndefined();
    await wait.checkModelWaits(BACK);
    expect(goOn).not.toHaveBeenCalled();
  });

  it('A2: nor one whose model Tars cannot read', () => {
    addressOf.mockReturnValue(undefined);
    expect(cut(agentOf())).toBe(false);
  });
});

describe('when it goes on', () => {
  it('A3 and A7: once the model answers, not before, told from when to when', async () => {
    const agent = agentOf();
    cut(agent);
    reachable.mockResolvedValue(false);
    await wait.checkModelWaits(AT + 30_000);
    expect(goOn).not.toHaveBeenCalled();
    reachable.mockResolvedValue(true);
    await wait.checkModelWaits(BACK);
    await wait.checkModelWaits(BACK + 30_000);
    expect(goOn).toHaveBeenCalledTimes(1);
    const line = goOn.mock.calls[0][1] as string;
    expect(line).toMatch(/00:30 UTC.*01:29 UTC/);
    expect(line).toMatch(/could not be reached/);
    expect(line).not.toContain('\n');
  });

  it('A3: on an answer another agent on the same model has, and no other', () => {
    const agent = agentOf({ endpointId: 'ep-000001' });
    cut(agent);
    wait.modelAnswered(agentOf({ endpointId: 'ep-000002' }), BACK);
    expect(goOn).not.toHaveBeenCalled();
    wait.modelAnswered(agentOf({ endpointId: 'ep-000001' }), BACK);
    expect(goOn).toHaveBeenCalledTimes(1);
  });

  it('A4: cut again while the address answers, it is in error, and never sent on again', async () => {
    const agent = agentOf();
    cut(agent);
    await wait.checkModelWaits(BACK);
    expect(cut(agent)).toBe(true);
    await wait.checkModelWaits(BACK + 60_000);
    await wait.checkModelWaits(BACK + 90_000);
    expect(goOn).toHaveBeenCalledTimes(1);
    expect(failed).toHaveBeenCalledTimes(1);
    expect(failed).toHaveBeenCalledWith(agent);
    expect(agent.status).toBe('error');
    expect(agent.error).toBe(CUT[1]);
    expect(wait.workCut(agent)).toMatch(/could not be reached/);
    expect(wait.outageLine(agent)).toBeUndefined();
  });

  it('A4: a second outage, seen, is a new one, with no answer of its own between the two', async () => {
    const agent = agentOf();
    cut(agent);
    await wait.checkModelWaits(BACK);
    cut(agent, CUT, BACK + 14 * 60_000);
    reachable.mockResolvedValue(false);
    await wait.checkModelWaits(BACK + 15 * 60_000);
    reachable.mockResolvedValue(true);
    await wait.checkModelWaits(BACK + 70 * 60_000);
    expect(goOn).toHaveBeenCalledTimes(2);
    expect(failed).not.toHaveBeenCalled();
  });

  it.each([
    ['somebody wrote to it', (a: AgentStatus) => turnBegins(a)],
    ['it was stopped', (a: AgentStatus) => { a.status = 'stopped'; }],
    ['it was restarted', (a: AgentStatus) => { a.ptyId = 'another'; }],
  ])('A5 and A10: never when %s since', async (_name, since) => {
    const agent = agentOf();
    cut(agent);
    since(agent);
    const { status } = agent;
    expect(wait.outageLine(agent)).toBeUndefined();
    await wait.checkModelWaits(BACK);
    wait.modelAnswered(agentOf(), BACK);
    expect(goOn).not.toHaveBeenCalled();
    expect(failed).not.toHaveBeenCalled();
    expect(agent.status).toBe(status);
  });

  it('A5: nor once somebody stopped its turn: in error then, its queue still held until the model answers', async () => {
    const agent = agentOf();
    cut(agent);
    oneTaskQueue.enqueue(agent.id, { title: 'next' });
    expect(wait.stopWaiting(agent)).toBe(true);
    expect(agent.status).toBe('error');
    expect(agent.error).toBe(CUT[1]);
    expect(failed).toHaveBeenCalledTimes(1);
    expect(changed).toHaveBeenLastCalledWith([]);
    expect(oneTaskQueue.pausedOf(agent.id)).toBeDefined();
    await wait.checkModelWaits(BACK);
    expect(goOn).not.toHaveBeenCalled();
    expect(oneTaskQueue.pausedOf(agent.id)).toBeUndefined();
    expect(wait.stopWaiting(agent)).toBe(false);
  });

  it('A6: a terminal that cannot take the line now is asked again, and it stays the one try', async () => {
    const agent = agentOf();
    cut(agent);
    goOn.mockReturnValueOnce('later');
    await wait.checkModelWaits(BACK);
    expect(wait.outageLine(agent)).toBeDefined();
    await wait.checkModelWaits(BACK + 30_000);
    expect(goOn).toHaveBeenCalledTimes(2);
    expect(failed).not.toHaveBeenCalled();
    expect(wait.outageLine(agent)).toBeUndefined();
  });

  it('A6: one whose terminal is gone is left alone', async () => {
    const agent = agentOf();
    cut(agent);
    goOn.mockReturnValue('gone');
    await wait.checkModelWaits(BACK);
    await wait.checkModelWaits(BACK + 30_000);
    expect(goOn).toHaveBeenCalledTimes(1);
    expect(back).not.toHaveBeenCalled();
  });

  it('A8: its queue stays paused until its turn goes on', async () => {
    const agent = agentOf();
    oneTaskQueue.enqueue(agent.id, { title: 'next' });
    cut(agent);
    goOn.mockReturnValueOnce('later');
    await wait.checkModelWaits(BACK);
    expect(oneTaskQueue.pausedOf(agent.id)).toBeDefined();
    await wait.checkModelWaits(BACK + 30_000);
    expect(oneTaskQueue.pausedOf(agent.id)).toBeUndefined();
    expect(oneTaskQueue.queued(agent.id)).toHaveLength(1);
  });

  it('A8: what was handed during the outage is held too when the agent ends in error', async () => {
    const agent = agentOf();
    cut(agent);
    await wait.checkModelWaits(BACK);
    cut(agent);
    oneTaskQueue.enqueue(agent.id, { title: 'next' });
    let held: unknown;
    failed.mockImplementation(() => { held = oneTaskQueue.pausedOf(agent.id); });
    await wait.checkModelWaits(BACK + 60_000);
    expect(agent.status).toBe('error');
    expect(held).toBeDefined();
  });

  it('A11: not on a read that ends after somebody wrote to it', async () => {
    const agent = agentOf();
    let answer!: (up: boolean) => void;
    reachable.mockImplementationOnce(() => new Promise<boolean>((resolve) => { answer = resolve; }));
    cut(agent);
    const reading = wait.checkModelWaits(BACK);
    turnBegins(agent);
    answer(true);
    await reading;
    expect(goOn).not.toHaveBeenCalled();
  });
});

describe('a wait always ends by itself, or says what to do', () => {
  it('A13: in error with what the owner must do, its queue going on by itself once it is done', async () => {
    const agent = agentOf({ endpointId: 'ep-000001' });
    oneTaskQueue.enqueue(agent.id, { title: 'next' });
    cut(agent);
    reachable.mockResolvedValue('approve its model server');
    await wait.checkModelWaits(AT + 30_000);
    expect(goOn).not.toHaveBeenCalled();
    expect(agent.status).toBe('error');
    expect(agent.error).toBe('approve its model server');
    expect(failed).toHaveBeenCalledTimes(1);
    expect(wait.outageLine(agent)).toBeUndefined();
    expect(wait.workCut(agent)).toMatch(/approve its model server/);
    expect(oneTaskQueue.pausedOf(agent.id)?.why).toBe('approve its model server');
    reachable.mockResolvedValue(true);
    await wait.checkModelWaits(BACK);
    expect(oneTaskQueue.pausedOf(agent.id)).toBeUndefined();
    expect(oneTaskQueue.queued(agent.id)).toHaveLength(1);
  });

  it('A14: sent on after two minutes, and in error when it is cut again', async () => {
    const agent = agentOf({ endpointId: 'ep-000001' });
    cut(agent);
    reachable.mockResolvedValue(undefined);
    await wait.checkModelWaits(AT + 119_000);
    expect(goOn).not.toHaveBeenCalled();
    await wait.checkModelWaits(AT + 120_000);
    expect(goOn).toHaveBeenCalledTimes(1);
    cut(agent, CUT, AT + 180_000);
    await wait.checkModelWaits(AT + 180_000 + 4 * 60_000);
    expect(goOn).toHaveBeenCalledTimes(1);
    expect(agent.status).toBe('error');
  });
});

describe('A9: what the owner hears', () => {
  it('one word for all the agents that went on, once the last of them did', async () => {
    const [first, second] = [agentOf(), agentOf()];
    cut(first);
    cut(second, CUT, AT + 60_000);
    goOn.mockReturnValueOnce('later');
    await wait.checkModelWaits(BACK);
    await wait.checkModelWaits(BACK + 30_000);
    expect(back).not.toHaveBeenCalled();
    await wait.checkModelWaits(BACK + 60_000);
    await wait.checkModelWaits(BACK + 90_000);
    expect(back).toHaveBeenCalledTimes(1);
    const [names, since] = back.mock.calls[0] as [string[], number];
    expect([...names].sort()).toEqual([first.name, second.name].sort());
    expect(since).toBe(AT);
  });
});

describe('A12: which address does not answer', () => {
  const shown = () => wait.modelOutages().map((o) => ({ address: o.address, endpointId: o.endpointId, since: o.since, agents: o.agents.map((a) => a.id) }));

  it('one line an address: since its first cut, with every agent that waits on it, and that they go on by themselves', () => {
    const [a, b, c] = [agentOf({ endpointId: 'ep-000001' }), agentOf({ endpointId: 'ep-000001' }), agentOf()];
    cut(a);
    cut(b, CUT, AT + 60_000);
    cut(c, CUT, AT + 90_000);
    expect(shown()).toEqual([
      { address: 'My server', endpointId: 'ep-000001', since: new Date(AT).toISOString(), agents: [a.id, b.id] },
      { address: 'vendor.example', endpointId: undefined, since: new Date(AT + 90_000).toISOString(), agents: [c.id] },
    ]);
    expect(wait.modelOutages()[0].words).toMatch(/My server.*00:30 UTC.*2 agents.*by themselves/);
    expect(wait.modelOutages()[1].words).toMatch(/1 agent .*by itself/);
    expect(changed).toHaveBeenCalledTimes(3);
  });

  it('gone once the address answers, even for an agent whose terminal cannot take the line yet', async () => {
    const agent = agentOf();
    cut(agent);
    goOn.mockReturnValueOnce('later');
    await wait.checkModelWaits(BACK);
    expect(shown()).toEqual([]);
    expect(changed).toHaveBeenLastCalledWith([]);
    expect(wait.outageLine(agent)).toMatch(/answers again/);
    expect(wait.outageLine(agent)).not.toMatch(/Waiting for the network/);
  });

  it('without an agent that no longer waits, told at the next look', async () => {
    const [a, b] = [agentOf(), agentOf()];
    cut(a);
    cut(b);
    reachable.mockResolvedValue(false);
    a.status = 'stopped';
    expect(shown()[0].agents).toEqual([b.id]);
    changed.mockClear();
    await wait.checkModelWaits(AT + 30_000);
    expect(changed).toHaveBeenCalledTimes(1);
    await wait.checkModelWaits(AT + 60_000);
    expect(changed).toHaveBeenCalledTimes(1);
  });
});

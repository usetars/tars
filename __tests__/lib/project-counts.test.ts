import { describe, it, expect } from 'vitest';
import { countsLine, countsOf, stateOf } from '../../src/lib/project-counts';
import type { AgentStatus } from '../../src/types/electron';

/**
 * The state of an agent and the counts of a project, worked out in one place for the sidebar and Home (the rules of the
 * review of design/b/shell-home.pen, 22/12). Written before the code. How it can fail:
 * 1. an agent at its prompt, whose CLI only waits for more words, reads as asking: "asks you" is a permission or a
 *    question, and nothing else;
 * 2. a permission or a question does not read as asking, or one Tars cannot name is passed over in silence;
 * 3. one that asks is counted as working too, or an agent of another project is counted;
 * 4. the orchestrator, or the agent that runs a chat, pinned, snoozed or settled as it may be, is left out;
 * 5. what asks is not first;
 * 6. those at rest are counted while somebody works or asks, or are not when nobody does;
 * 7. a project whose folder was saved with a slash at its end counts nobody;
 * 8. an agent whose CLI says it is blocked (OSC 7501), and whose turns Tars reads elsewhere, is running all the same: it
 *    reads as working, and nobody learns that it asks. The word of one stopped or asleep since still counts for nothing.
 */

const agent = (o: Partial<AgentStatus>): AgentStatus => ({
  id: 'a', name: 'A', status: 'idle', role: 'worker', projectPath: '/p/atlas', restSince: '2026-12-22T09:00:00.000Z', ...o,
} as AgentStatus);
const waiting = (o: Partial<AgentStatus>) => agent({ status: 'waiting', restSince: undefined, ...o });
const asking = waiting({ waitingOn: { kind: 'permission', text: 'Bash: npm test' } });

describe('stateOf', () => {
  it('is asking for a permission, a question, and a wait nobody can name (2)', () => {
    expect(stateOf(asking)).toBe('asks');
    expect(stateOf(waiting({ waitingOn: { kind: 'question', text: 'Which branch?' } }))).toBe('asks');
    expect(stateOf(waiting({ permissionAsk: {} as AgentStatus['permissionAsk'] }))).toBe('asks');
    expect(stateOf(waiting({}))).toBe('asks');
  });

  it('is at rest at its prompt (1)', () => {
    expect(stateOf(agent({ status: 'waiting' }))).toBe('rest');
  });
});

describe('stateOf, on a CLI that says it is blocked (8)', () => {
  const blocked = { state: 'blocked', kind: 'question', msg: 'Which branch?', at: '2026-12-22T09:00:00.000Z' } as AgentStatus['programStatus'];
  const done = { state: 'done', at: '2026-12-22T09:00:00.000Z' } as AgentStatus['programStatus'];

  it('is asking, running or at its prompt as its turns say it is', () => {
    expect(stateOf(agent({ status: 'running', programStatus: blocked }))).toBe('asks');
    expect(stateOf(agent({ status: 'waiting', programStatus: blocked }))).toBe('asks');
  });

  it('is what its turns say once it is not blocked, and nothing asks from a stopped or an asleep one', () => {
    expect(stateOf(agent({ status: 'running', programStatus: done }))).toBe('working');
    expect(stateOf(agent({ status: 'stopped', programStatus: blocked }))).toBe('stopped');
    expect(stateOf(agent({ status: 'asleep', programStatus: blocked }))).toBe('asleep');
  });
});

describe('countsOf', () => {
  it('counts every agent of the project once, by its state (3, 4, 7)', () => {
    const got = countsOf([
      agent({ id: 'o', role: 'orchestrator', status: 'running' }), agent({ id: 'r', kind: 'chat', chatId: 'c', status: 'running' }),
      asking, agent({ id: 'i' }), agent({ id: 'z', status: 'asleep' }), agent({ id: 'x', projectPath: '/p/pier', status: 'running' }),
    ], '/p/atlas/');
    expect(got).toEqual({ asks: 1, working: 2, error: 0, waking: 0, stopped: 0, asleep: 1, rest: 1 });
  });
});

describe('countsLine', () => {
  const line = (...agents: AgentStatus[]) => countsLine(countsOf(agents, '/p/atlas'));
  const running = agent({ status: 'running' });
  const failed = agent({ status: 'error' });

  it('says who asks first, then who works, and nobody at rest beside them (5, 6)', () => {
    expect(line(running, agent({}), asking, running)).toBe('1 asks you \u00b7 2 working');
    expect(line(running, failed, agent({ status: 'asleep' }))).toBe('1 working \u00b7 1 error');
    // Stopped is not at rest: somebody stopped it (5.12 of design/b/shell-home.pen).
    expect(line(running, failed, agent({ status: 'stopped' }), agent({}))).toBe('1 working \u00b7 1 error \u00b7 1 stopped');
    expect(line(asking, asking, agent({}))).toBe('2 ask you');
  });

  it('counts those at rest when nobody works or asks, and says nothing of an empty project (6)', () => {
    expect(line(agent({}), agent({}), agent({ status: 'asleep' }))).toBe('1 asleep \u00b7 2 idle');
    expect(line(failed, failed, agent({ status: 'stopped' }), agent({}))).toBe('2 errors \u00b7 1 stopped \u00b7 1 idle');
    expect(line()).toBe('');
  });
});

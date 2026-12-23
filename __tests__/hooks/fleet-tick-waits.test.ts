import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { mount, settle, type Mount } from '../components/hook-runtime';
import { useElectronAgents } from '../../src/hooks/useElectron';
import { stateOf } from '../../src/lib/project-counts';
import type { AgentStatus, AgentTickItem } from '../../src/types/electron';

vi.mock('react', async (importOriginal) => ({
  ...(await importOriginal<typeof import('react')>()),
  ...(await import('../components/hook-runtime')).hooks,
}));

/**
 * The window's copy of an agent follows what agents:tick says it waits on, and since when it rests. The sidebar reads
 * "asks you" from both (stateOf), and a tick that moved them was dropped: an agent listed at rest, then at a question,
 * kept its old rest and read as resting. Written before the fix. How it can fail:
 * 1. a question asked after a rest reads as a rest: the copy keeps `restSince` and never takes `waitingOn`;
 * 2. the question answered, the agent back at its prompt keeps reading as asking;
 * 3. the time beside an agent stays its first rest's;
 * 4. a tick that moves nothing renders the page again.
 */

const REST = '2026-12-22T09:00:00.000Z';
const LATER = '2026-12-22T09:30:00.000Z';
const listed = { id: 'a1', name: 'QA', status: 'waiting', projectPath: '/p', skills: [], output: [], lastActivity: REST, currentTask: 'Test', restSince: REST, statusSince: REST } as unknown as AgentStatus;
const item = (o: Partial<AgentTickItem>) => ({ id: 'a1', name: 'QA', status: 'waiting', currentTask: 'Test', lastActivity: REST, restSince: REST, statusSince: REST, ...o } as AgentTickItem);

describe('useElectronAgents, a wait on the tick', () => {
  let tick: (items: AgentTickItem[]) => void;
  let hook: Mount<ReturnType<typeof useElectronAgents>>;
  const g = globalThis as unknown as { window?: unknown };

  beforeEach(async () => {
    const noop = () => () => {};
    g.window = { electronAPI: { agent: { list: async () => [listed], onOutput: noop, onError: noop, onComplete: noop, onStatus: noop, onTick: (cb: typeof tick) => { tick = cb; return () => {}; } } } };
    hook = mount(() => useElectronAgents());
    await settle();
    expect(stateOf(hook.result.agents[0])).toBe('rest');
  });
  afterEach(() => { hook.unmount(); delete g.window; });

  it('reads a question asked after a rest as asking, and its answer as a rest again (1, 2, 3)', () => {
    tick([item({ restSince: undefined, statusSince: LATER, waitingOn: { kind: 'question', text: 'Keep it?' } })]);
    expect(stateOf(hook.result.agents[0])).toBe('asks');
    expect(hook.result.agents[0]).toMatchObject({ waitingOn: { text: 'Keep it?' }, statusSince: LATER });
    tick([item({ restSince: LATER, statusSince: LATER })]);
    expect(stateOf(hook.result.agents[0])).toBe('rest');
    expect(hook.result.agents[0].restSince).toBe(LATER);
  });

  it('renders nothing for a tick that moves nothing (4)', () => {
    const renders = hook.renders;
    tick([item({})]);
    expect(hook.renders).toBe(renders);
  });
});

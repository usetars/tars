import { beforeEach, afterEach, describe, expect, it, vi } from 'vitest';
import type { AgentTools } from '../../src/types/electron';

/**
 * What the window knows of an agent's tools once Tars was away (electron/services/tools-come-back.ts), and what its
 * button does. Written before the code. How it can fail:
 * 1. a window opened after the cut shows nothing: the event only reaches one that was already listening;
 * 2. a cut that comes while the window is open is not shown;
 * 3. the first read lands after an event and brings back what the event had ended;
 * 4. the line stays once the tools are back, or for an agent that is gone, whose end is the same event;
 * 5. a CLI with no command of its own keeps a Retry that does nothing, or its Restart starts a new conversation;
 * 6. a press is sent twice, or a press that failed says nothing, or leaves the button dead;
 * 7. a preload without these calls throws, and takes the page with it;
 * 8. one agent's cut is shown on another;
 * 9. a button is shown where main offers none (a restart would lose the conversation, or the agent works), or stays
 *    once main takes it back;
 * 10. a restart main refuses, the agent having begun to work meanwhile, is told as failed, or its button stays.
 */
type Pushed = { agentId: string; state: AgentTools['state'] | null; button?: boolean };
const settle = () => new Promise(done => setTimeout(done, 0));
const g = globalThis as unknown as { window?: unknown };

async function open(agents: AgentTools[] = [], over: Record<string, unknown> = {}) {
  let push: (tools: Pushed) => void = () => {};
  const agent = {
    toolsStates: vi.fn(async () => ({ success: true, agents })),
    onTools: vi.fn((callback: typeof push) => { push = callback; return () => {}; }),
    toolsRetry: vi.fn(async (): Promise<{ success: boolean; restart?: true }> => ({ success: true })),
    toolsRestart: vi.fn(async (): Promise<{ success: boolean; error?: string }> => ({ success: true })),
    ...over,
  };
  g.window = { electronAPI: { agent } };
  const store = await import('../../src/lib/agent-tools');
  const heard = vi.fn();
  store.subscribeTools(heard);
  return { agent, store, heard, push: (tools: Pushed) => push(tools), line: (id: string) => { const t = store.toolsOf(id); return t && store.toolsLine(t); }, button: (id: string) => { const t = store.toolsOf(id); return t && store.toolsButton(t); } };
}

beforeEach(() => vi.resetModules());
afterEach(() => { delete g.window; });

describe('the tools of an agent, as the window says them', () => {
  it('reads what was cut before it opened (1, 8)', async () => {
    const w = await open([{ agentId: 'a', state: 'cut', button: true }, { agentId: 'b', state: 'waiting', button: false }, { agentId: 'c', state: 'unknown', button: true }]);
    await settle();
    expect(['a', 'b', 'c', 'd'].map(w.line)).toEqual(['Tools cut off', 'Tools coming back', 'Tools not answering yet', undefined]);
    expect(['a', 'b', 'c'].map(w.button)).toEqual(['Retry', null, 'Retry']);
    expect(w.heard).toHaveBeenCalled();
  });

  it('shows a cut as it comes, and drops it when the tools are back or the agent is gone (2, 4, 8)', async () => {
    const w = await open();
    await settle();
    w.push({ agentId: 'a', state: 'cut', button: true });
    expect([w.line('a'), w.line('b')]).toEqual(['Tools cut off', undefined]);
    w.push({ agentId: 'a', state: null });
    expect(w.line('a')).toBeUndefined();
  });

  it('keeps what an event said over a read that lands after it (3)', async () => {
    const w = await open([{ agentId: 'a', state: 'cut', button: true }]);
    w.push({ agentId: 'a', state: null });
    await settle();
    expect(w.line('a')).toBeUndefined();
  });

  it('retries once a press, and shows what Tars answers by its event (6)', async () => {
    let answer: (r: { success: boolean }) => void = () => {};
    const w = await open([{ agentId: 'a', state: 'cut', button: true }], { toolsRetry: vi.fn(() => new Promise(done => { answer = done; })) });
    await settle();
    const first = w.store.pressTools('a');
    expect(w.store.toolsOf('a')?.busy).toBe(true);
    await w.store.pressTools('a');
    expect(w.agent.toolsRetry).toHaveBeenCalledTimes(1);
    w.push({ agentId: 'a', state: 'waiting', button: false });
    answer({ success: true });
    await first;
    expect([w.line('a'), w.button('a'), w.store.toolsOf('a')?.busy]).toEqual(['Tools coming back', null, false]);
  });

  it('offers the restart to a CLI that has no command for it, on its own conversation (5)', async () => {
    const w = await open([{ agentId: 'c', state: 'unknown', button: true }], { toolsRetry: vi.fn(async () => ({ success: false, restart: true })) });
    await settle();
    await w.store.pressTools('c');
    expect([w.line('c'), w.button('c')]).toEqual(['Tools not answering yet', 'Restart']);
    expect(w.agent.toolsRestart).not.toHaveBeenCalled();
    await w.store.pressTools('c');
    expect(w.agent.toolsRestart).toHaveBeenCalledWith('c');
    expect(w.agent.toolsRetry).toHaveBeenCalledTimes(1);
    w.push({ agentId: 'c', state: null });
    expect(w.line('c')).toBeUndefined();
    w.push({ agentId: 'c', state: 'unknown', button: true });
    expect(w.button('c')).toBe('Retry');
  });

  it('says why a restart did not happen, and can be pressed again (6)', async () => {
    const w = await open([{ agentId: 'c', state: 'cut', button: true }], {
      toolsRetry: vi.fn(async () => ({ success: false, restart: true })),
      toolsRestart: vi.fn(async () => ({ success: false, error: 'no terminal left' })),
    });
    await settle();
    await w.store.pressTools('c');
    await w.store.pressTools('c');
    expect([w.line('c'), w.button('c'), w.store.toolsOf('c')?.busy]).toEqual(['no terminal left', 'Restart', false]);
  });

  it('keeps the line and shows no button where main offers none, and follows it as it changes (9)', async () => {
    const w = await open([{ agentId: 'c', state: 'unknown', button: false }]);
    await settle();
    expect([w.line('c'), w.button('c')]).toEqual(['Tools not answering yet', null]);
    w.push({ agentId: 'c', state: 'unknown', button: true });
    expect(w.button('c')).toBe('Retry');
    w.push({ agentId: 'c', state: 'unknown', button: false });
    expect([w.line('c'), w.button('c')]).toEqual(['Tools not answering yet', null]);
  });

  it('a restart main refuses now leaves the line, with no button and no failure (10)', async () => {
    const agents: AgentTools[] = [{ agentId: 'c', state: 'unknown', button: true }];
    const w = await open(agents, {
      toolsRetry: vi.fn(async () => ({ success: false, restart: true })),
      toolsRestart: vi.fn(async () => { agents[0] = { ...agents[0], button: false }; return { success: false }; }),
    });
    await settle();
    await w.store.pressTools('c');
    expect(w.button('c')).toBe('Restart');
    await w.store.pressTools('c');
    expect([w.line('c'), w.button('c'), w.store.toolsOf('c')?.busy]).toEqual(['Tools not answering yet', null, false]);
  });

  it('reads again when Tars owes that agent nothing, and survives a call that fails (4, 6)', async () => {
    const agents: AgentTools[] = [{ agentId: 'a', state: 'cut', button: true }, { agentId: 'b', state: 'cut', button: true }];
    const w = await open(agents, { toolsRetry: vi.fn(async (id: string) => { if (id === 'b') throw new Error('gone'); agents.shift(); return { success: false }; }) });
    await settle();
    await w.store.pressTools('b');
    expect([w.line('b'), w.button('b'), w.store.toolsOf('b')?.busy]).toEqual(['Tools cut off', 'Retry', false]);
    await w.store.pressTools('a');
    expect(w.line('a')).toBeUndefined();
  });

  it('says nothing, and breaks nothing, without these calls (7)', async () => {
    const w = await open([], { toolsStates: undefined, onTools: undefined, toolsRetry: undefined, toolsRestart: undefined });
    await settle();
    await w.store.pressTools('a');
    expect(w.line('a')).toBeUndefined();
    vi.resetModules();
    g.window = {};
    const bare = await import('../../src/lib/agent-tools');
    expect(() => bare.subscribeTools(() => {})()).not.toThrow();
    expect(bare.toolsOf('a')).toBeUndefined();
  });
});

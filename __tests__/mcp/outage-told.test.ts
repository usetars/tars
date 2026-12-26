import { describe, it, expect, vi, beforeEach } from 'vitest';

/**
 * What an agent reads of a teammate whose model cannot be reached (BAC-1254), through task_status and agent_queue.
 *
 * How it fails, written before the code:
 * O1 task_status says "still working" of a task that waits for the network, or that it is over: the asker hands it again;
 * O2 agent_queue says nothing of it, least of all with an empty queue;
 * O3 either says so of an agent that does not wait.
 */

vi.mock('../../mcp-orchestrator/src/utils/api.js', () => ({
  apiRequest: (...args: unknown[]) => mockApiRequest(...args),
  getCallerIdentity: () => ({ agentId: '', projectPath: '' }),
}));
let mockApiRequest: ReturnType<typeof vi.fn>;

const LINE = 'Waiting for the network since 2026-12-26 00:30 UTC: goes on by itself once its model answers';

async function said(name: string, args: Record<string, unknown>, answer: unknown): Promise<string> {
  mockApiRequest.mockImplementation(async () => answer);
  const tools = new Map<string, (args: Record<string, unknown>) => Promise<{ content: { text: string }[] }>>();
  const { registerAgentTools } = await import('../../mcp-orchestrator/src/tools/agents.js');
  registerAgentTools({ tool: (n: string, ...rest: unknown[]) => { tools.set(n, rest[rest.length - 1] as never); } } as never);
  return (await tools.get(name)!(args)).content[0].text;
}
const running = (over = {}) => ({ task: { id: 't-0000beef', agentId: 'w1', outcome: 'running', ...over } });

beforeEach(() => { mockApiRequest = vi.fn(); vi.resetModules(); });

describe('a teammate whose model cannot be reached', () => {
  it('O1: its task is said to wait, not to be handed again', async () => {
    const text = await said('task_status', { taskId: 't-0000beef' }, running({ modelWait: LINE }));
    expect(text).toContain(LINE);
    expect(text).toMatch(/do not hand it again/i);
    expect(text).not.toContain('still working');
  });

  it('O2: its queue says so, empty or not', async () => {
    const item = { ref: 't-0000000a', position: 1, title: 'next', queuedAt: '2026-12-26T00:31:00.000Z' };
    expect(await said('agent_queue', { id: 'w1' }, { agentId: 'w1', items: [], modelWait: LINE })).toContain(LINE);
    const text = await said('agent_queue', { id: 'w1' }, { agentId: 'w1', items: [item], modelWait: LINE });
    expect(text).toContain(LINE);
    expect(text).toContain('t-0000000a');
  });

  it('O3: nothing of it otherwise', async () => {
    expect(await said('task_status', { taskId: 't-0000beef' }, running())).toContain('still working');
    expect(await said('agent_queue', { id: 'w1' }, { agentId: 'w1', items: [] })).toBe("w1's queue: Nothing waits in it.");
  });
});

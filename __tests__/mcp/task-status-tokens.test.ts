import { describe, it, expect, vi, beforeEach } from 'vitest';

/**
 * What task_status says a delegated task used and cost (BAC-1053, matrix row 9).
 *
 * How it fails, written before the code:
 * T1. A completed task with tokens and no known price gives its answer with no tokens and no "cost unknown": the
 *     asker cannot tell whether the CLI gave nothing or the price is unknown.
 * T2. A known price is not shown in dollars, or an unknown price is shown as $0.
 * T3. A task whose CLI gave no usage says nothing, or 0 tokens / $0, instead of "tokens unknown".
 * T4. A usage without totalTokens (an ACP run) is not summed from its parts.
 * T5. The note sits on a later line, where matrix row 9's reader (the head line, then its note) does not see it.
 * T6. A positive cost below $0.00005 is shown as $0.0000 instead of an amount above zero or "< $0.0001".
 */

vi.mock('../../mcp-orchestrator/src/utils/api.js', () => ({
  apiRequest: (...args: unknown[]) => mockApiRequest(...args),
  getCallerIdentity: () => ({ agentId: '', projectPath: '' }),
}));

let mockApiRequest: ReturnType<typeof vi.fn>;

async function tool(name: string) {
  const tools = new Map<string, (args: Record<string, unknown>) => Promise<unknown>>();
  const { registerAgentTools } = await import('../../mcp-orchestrator/src/tools/agents.js');
  registerAgentTools({ tool: (n: string, ...rest: unknown[]) => { tools.set(n, rest[rest.length - 1] as (args: Record<string, unknown>) => Promise<unknown>); } } as never);
  return tools.get(name)!;
}

type Result = { content: { text: string }[]; isError?: boolean };

const task = (over: Record<string, unknown> = {}) => ({
  id: 't-0000beef', agentId: 'w1', outcome: 'completed', stopReason: 'end_turn', result: 'The answer.', ...over,
});

async function statusOf(t: Record<string, unknown>): Promise<string> {
  mockApiRequest.mockImplementation(async () => ({ task: t }));
  return ((await (await tool('task_status'))({ taskId: String(t.id) })) as Result).content[0].text;
}

/** What matrix row 9 reads: the header line up to its period, then the note on that same line. */
function noteOf(text: string): string {
  const first = text.split('\n')[0];
  const head = /^Task (t-[0-9a-f]{8}) on agent w1: ([a-z_]+)(?: \([^)]*\))?\./.exec(first);
  expect(head?.[2]).toBe('completed');
  return first.slice(head![0].length);
}

beforeEach(() => {
  mockApiRequest = vi.fn();
  vi.resetModules();
});

describe('task_status says what the task used and cost', () => {
  it('T1, T5: tokens and an unknown cost are on the head line, never a dollar amount', async () => {
    const text = await statusOf(task({
      usage: { totalTokens: 1234, inputTokens: 12, outputTokens: 34, cachedReadTokens: 1188, cachedWriteTokens: 0, costUSD: null },
    }));
    const note = noteOf(text);
    expect(note).toMatch(/\b1234 tokens\b/);
    expect(note).toMatch(/\b12 input\b/);
    expect(note).toMatch(/\b34 output\b/);
    expect(note).toMatch(/\bcost unknown\b/);
    expect(note).not.toMatch(/\$/);
    expect(text).toContain('The answer.');
  });

  it('T2: a known price is shown in dollars, not as unknown', async () => {
    const text = await statusOf(task({
      usage: { totalTokens: 150, inputTokens: 100, outputTokens: 50, cachedReadTokens: 0, cachedWriteTokens: 0, costUSD: 0.0123 },
    }));
    const note = noteOf(text);
    expect(note).toMatch(/\b150 tokens\b/);
    expect(note).toMatch(/\b100 input\b/);
    expect(note).toMatch(/\b50 output\b/);
    expect(note).toContain('$0.0123');
    expect(note).not.toMatch(/unknown/);
  });

  it('T3: a CLI that gave no usage says tokens unknown and cost unknown, never 0 or $0', async () => {
    const text = await statusOf(task({ usage: undefined }));
    const note = noteOf(text);
    expect(note).toMatch(/\btokens unknown\b/);
    expect(note).toMatch(/\bcost unknown\b/);
    expect(note).not.toMatch(/\$/);
    expect(note).not.toMatch(/\b0 tokens\b/);
  });

  it('T4: a usage without totalTokens sums its parts, as an ACP run reports them', async () => {
    const text = await statusOf(task({
      usage: { inputTokens: 10, outputTokens: 20, cachedReadTokens: 30, cachedWriteTokens: 40, costUSD: null },
    }));
    const note = noteOf(text);
    expect(note).toMatch(/\b100 tokens\b/);
    expect(note).toMatch(/\b10 input\b/);
    expect(note).toMatch(/\b20 output\b/);
    expect(note).toMatch(/\bcost unknown\b/);
  });

  it('T6: a positive cost below $0.0001 is never shown as $0.0000', async () => {
    const text = await statusOf(task({
      usage: { totalTokens: 3, inputTokens: 3, outputTokens: 0, cachedReadTokens: 0, cachedWriteTokens: 0, costUSD: 0.00003 },
    }));
    const note = noteOf(text);
    expect(note).not.toMatch(/cost unknown/);
    expect(note).not.toContain('$0.0000');
    expect(note).toContain('< $0.0001');
  });
});

import { describe, it, expect, vi, beforeEach } from 'vitest';
import * as fs from 'node:fs';
import * as path from 'node:path';

/**
 * No orchestration tool waits more than 45 seconds (BAC-1242, HQ's decision).
 *
 * How this fails, written before the code:
 * W1. delegate_task with no timeoutSeconds, or an hour, holds the call past 45 s.
 * W2. A timeoutSeconds above 45 is refused by the schema, or an hour is not brought down to 45.
 * W3. At the deadline with the task still running, the answer is an error, does not say it is still running, or does not name the task id and task_status.
 * W4. delegate_task queued at the deadline does not name the task or task_status.
 * W5. wait_for_agent with 300 or 3600 s holds the call past 45 s, or its deadline is an error without saying the agent is still in progress and how to follow it.
 * W6. heavy_slot_take with wait_seconds 600 is refused or waits past 45 s; at the deadline it does not hand back the ticket.
 * W7. A request made by a capped tool is given a timeout past the 45 s deadline (a hung Tars holds it longer).
 * W8. delegate_task called again for the same task while it is in flight hands it a second time; or a retry with the same clientRequestId does not keep it.
 * W9. Tool descriptions, the guide or the orchestrator text still promise 3600 s, an hour, two-minute steps, or "start + wait + get result".
 */

vi.mock('../../mcp-orchestrator/src/utils/api.js', () => ({
  apiRequest: (...args: unknown[]) => mockApiRequest(...args),
  getCallerIdentity: () => ({ agentId: 'orch', projectPath: '/tars' }),
}));

let mockApiRequest: ReturnType<typeof vi.fn>;
let calls: Array<{ endpoint: string; timeoutMs: number | undefined; at: number }>;
let startAt: number;

type Result = { content: { text: string }[]; isError?: boolean };
type Registered = {
  description: string;
  schema: Record<string, { safeParse: (value: unknown) => { success: boolean } }>;
  run: (args: Record<string, unknown>, extra?: unknown) => Promise<unknown>;
};

function fakeServer() {
  const tools = new Map<string, Registered>();
  return {
    tools,
    tool(name: string, ...rest: unknown[]) {
      tools.set(name, {
        description: String(rest[0]),
        schema: rest[1] as Registered['schema'],
        run: rest[rest.length - 1] as Registered['run'],
      });
    },
  };
}

async function loadAgentTools() {
  const server = fakeServer();
  const { registerAgentTools } = await import('../../mcp-orchestrator/src/tools/agents.js');
  registerAgentTools(server as never);
  return server.tools;
}

async function loadHeavyTools() {
  const server = fakeServer();
  const { registerHeavySlotTools } = await import('../../mcp-orchestrator/src/tools/heavy.js');
  registerHeavySlotTools(server as never);
  return server.tools;
}

function fakeApi(handler: (endpoint: string, timeoutMs: number | undefined) => Promise<unknown>) {
  mockApiRequest.mockImplementation((endpoint: string, _method?: string, _body?: unknown, timeoutMs?: number) => {
    calls.push({ endpoint, timeoutMs, at: Date.now() - startAt });
    return handler(endpoint, timeoutMs);
  });
}

/** A long-poll that answers at its own `seconds`, or aborts first when the client's timeout is shorter. */
async function hold(seconds: number, timeoutMs: number | undefined, answer: () => unknown): Promise<unknown> {
  const waitMs = seconds * 1000;
  if (timeoutMs !== undefined && timeoutMs < waitMs) {
    await new Promise((r) => setTimeout(r, timeoutMs));
    const err = new Error('Tars did not answer');
    err.name = 'AbortError';
    throw err;
  }
  await new Promise((r) => setTimeout(r, waitMs));
  return answer();
}

async function runWithFakeTime<T>(call: () => Promise<T>): Promise<{ result: T; elapsed: number }> {
  let settledAt: number | undefined;
  const pending = call().then((result) => {
    settledAt = Date.now();
    return result;
  });
  await vi.advanceTimersByTimeAsync(46_000);
  const result = await pending;
  return { result, elapsed: (settledAt ?? Date.now()) - startAt };
}

function expectRequestsInsideCap() {
  for (const call of calls) {
    expect(call.timeoutMs, call.endpoint).toBeDefined();
    expect(call.at + (call.timeoutMs ?? 0), `${call.endpoint} may outlive the 45 s cap`).toBeLessThanOrEqual(45_100);
  }
}

beforeEach(() => {
  mockApiRequest = vi.fn();
  calls = [];
  startAt = 0;
  vi.resetModules();
  vi.useRealTimers();
});

describe('delegate_task waits at most 45 s', () => {
  it.each([
    ['no timeoutSeconds', undefined],
    ['an hour asked', 3600],
    ['300 s asked', 300],
  ])('W1, W2, W3, W7: %s: returns at 45 s saying the task is still running, with its id and task_status', async (_label, asked) => {
    vi.useFakeTimers();
    try {
      const tools = await loadAgentTools();
      fakeApi(async (endpoint, timeoutMs) => {
        if (endpoint.includes('/run-task')) return { ok: true, started: true, taskId: 't-0000aaaa', outcome: 'running' };
        if (endpoint.startsWith('/api/tasks/t-0000aaaa')) {
          const wait = Number(new URL(endpoint, 'http://x').searchParams.get('wait'));
          return hold(wait, timeoutMs, () => ({ timeout: true, task: { id: 't-0000aaaa', agentId: 'a1', outcome: 'running' } }));
        }
        throw new Error(`unexpected ${endpoint}`);
      });
      startAt = Date.now();
      const { result, elapsed } = await runWithFakeTime(() => tools.get('delegate_task')!.run({
        id: 'a1', prompt: 'do the thing', ...(asked === undefined ? {} : { timeoutSeconds: asked }),
      }) as Promise<Result>);

      expect(elapsed).toBeLessThanOrEqual(45_000);
      expect(result.isError).toBeFalsy();
      expect(result.content[0].text).toMatch(/still running/);
      expect(result.content[0].text).toContain('t-0000aaaa');
      expect(result.content[0].text).toContain('task_status({ taskId: "t-0000aaaa" })');
      expect(result.content[0].text).toContain('45 s');
      expectRequestsInsideCap();
    } finally {
      vi.useRealTimers();
    }
  });

  it('W4: a task still queued at 45 s names its id, task_status and that it is still waiting its turn', async () => {
    vi.useFakeTimers();
    try {
      const tools = await loadAgentTools();
      const queued = {
        ok: true, started: false, queued: true, outcome: 'queued', taskId: 't-0000bbbb',
        queuedBehind: 'task t-1 from "Lead", since 2026-10-18T01:00:00.000Z', queuedAt: '2026-10-18T01:00:05.000Z',
      };
      fakeApi(async (endpoint, timeoutMs) => {
        if (endpoint.includes('/run-task')) return queued;
        if (endpoint.startsWith('/api/tasks/t-0000bbbb')) {
          const wait = Number(new URL(endpoint, 'http://x').searchParams.get('wait'));
          return hold(wait, timeoutMs, () => ({ timeout: true, task: { id: 't-0000bbbb', agentId: 'a1', ...queued } }));
        }
        throw new Error(`unexpected ${endpoint}`);
      });
      startAt = Date.now();
      const { result, elapsed } = await runWithFakeTime(() => tools.get('delegate_task')!.run({
        id: 'a1', prompt: 'wait behind the other task',
      }) as Promise<Result>);

      expect(elapsed).toBeLessThanOrEqual(45_000);
      expect(result.isError).toBeFalsy();
      expect(result.content[0].text).toContain('Task t-0000bbbb is queued');
      expect(result.content[0].text).toContain('task_status({ taskId: "t-0000bbbb" })');
      expect(result.content[0].text).toContain('stopped waiting after 45 s');
      expectRequestsInsideCap();
    } finally {
      vi.useRealTimers();
    }
  });

  it('W8: asking again for the same in-flight task follows it with the same clientRequestId, never handing it twice', async () => {
    vi.useFakeTimers();
    try {
      const tools = await loadAgentTools();
      const bodies: Array<Record<string, unknown>> = [];
      fakeApi(async (endpoint, timeoutMs) => {
        if (endpoint.includes('/run-task')) {
          bodies.push(mockApiRequest.mock.calls.at(-1)![2] as Record<string, unknown>);
          return { ok: true, started: true, taskId: 't-0000cccc', outcome: 'running', ...(bodies.length > 1 ? { duplicate: true } : {}) };
        }
        if (endpoint.startsWith('/api/tasks/t-0000cccc')) {
          const wait = Number(new URL(endpoint, 'http://x').searchParams.get('wait'));
          return hold(wait, timeoutMs, () => ({ timeout: true, task: { id: 't-0000cccc', agentId: 'a1', outcome: 'running' } }));
        }
        throw new Error(`unexpected ${endpoint}`);
      });
      startAt = Date.now();
      const first = await runWithFakeTime(() => tools.get('delegate_task')!.run({ id: 'a1', prompt: 'same task' }) as Promise<Result>);
      expect(first.result.content[0].text).toMatch(/still running/);
      startAt = Date.now();
      const again = await runWithFakeTime(() => tools.get('delegate_task')!.run({ id: 'a1', prompt: 'same task' }) as Promise<Result>);
      expect(again.result.content[0].text).toMatch(/still running/);
      expect(again.result.content[0].text).toContain('t-0000cccc');
      expect(bodies).toHaveLength(2);
      expect(bodies[1].clientRequestId).toBe(bodies[0].clientRequestId);
      expect(bodies[1]).toEqual(bodies[0]);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('wait_for_agent waits at most 45 s', () => {
  it.each([
    ['no timeoutSeconds', undefined],
    ['an hour asked', 3600],
    ['300 s asked', 300],
  ])('W5, W7: %s: returns at 45 s saying the agent is still in progress and how to follow it', async (_label, asked) => {
    vi.useFakeTimers();
    try {
      const tools = await loadAgentTools();
      fakeApi(async (endpoint, timeoutMs) => {
        if (endpoint === '/api/agents/w') return { agent: { id: 'w', name: 'Worker', status: 'running' } };
        if (endpoint.includes('/api/agents/w/wait')) {
          const wait = Number(new URL(endpoint, 'http://x').searchParams.get('timeout'));
          return hold(wait, timeoutMs, () => ({ status: 'running', timeout: true }));
        }
        throw new Error(`unexpected ${endpoint}`);
      });
      startAt = Date.now();
      const { result, elapsed } = await runWithFakeTime(() => tools.get('wait_for_agent')!.run({
        id: 'w', ...(asked === undefined ? {} : { timeoutSeconds: asked }),
      }) as Promise<Result>);

      expect(elapsed).toBeLessThanOrEqual(45_000);
      expect(result.isError).toBeFalsy();
      expect(result.content[0].text).toContain('Timeout after 45s');
      expect(result.content[0].text).toContain("still 'running'");
      expect(result.content[0].text).toContain('wait_for_agent');
      expect(result.content[0].text).toContain('get_agent_output');
      expectRequestsInsideCap();
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('heavy_slot_take waits at most 45 s', () => {
  it('W6, W7: wait_seconds 600 is accepted, brought down to 45 s, and hands back the ticket', async () => {
    vi.useFakeTimers();
    try {
      const tools = await loadHeavyTools();
      const waiting = {
        id: 'slot-1', state: 'waiting', position: 1, why: 'the machine has room for no further run', priority: 'normal',
        label: 'e2e suite', agentName: 'Worker', project: 'tars', alerts: [],
      };
      fakeApi(async (endpoint) => {
        if (endpoint === '/api/heavy-slot/ask') return { ticket: waiting };
        if (endpoint === '/api/heavy-slot/tickets/slot-1') return { ticket: waiting };
        throw new Error(`unexpected ${endpoint}`);
      });
      startAt = Date.now();
      const { result, elapsed } = await runWithFakeTime(() => tools.get('heavy_slot_take')!.run({
        wait_seconds: 600, label: 'e2e suite',
      }) as Promise<Result>);

      expect(elapsed).toBeLessThanOrEqual(45_000);
      expect(result.isError).toBeFalsy();
      expect(result.content[0].text).toContain('Waiting (position 1)');
      expect(result.content[0].text).toContain('slot-1');
      expect(result.content[0].text).toContain('call heavy_slot_take with this ticket to wait again');
      expectRequestsInsideCap();
    } finally {
      vi.useRealTimers();
    }
  });

  it('W2, W6: schemas accept an hour and 600 s without refusing them', async () => {
    const agents = await loadAgentTools();
    const heavy = await loadHeavyTools();
    expect(agents.get('delegate_task')!.schema.timeoutSeconds.safeParse(3600).success).toBe(true);
    expect(agents.get('wait_for_agent')!.schema.timeoutSeconds.safeParse(3600).success).toBe(true);
    expect(heavy.get('heavy_slot_take')!.schema.wait_seconds.safeParse(600).success).toBe(true);
  });
});

describe('the instructions say 45 s, never an hour', () => {
  it('W9: tool descriptions, the guide, the orchestrator text and the docs no longer promise 3600 s or start + wait + get result', async () => {
    const agents = await loadAgentTools();
    const heavy = await loadHeavyTools();
    for (const name of ['delegate_task', 'wait_for_agent']) {
      const description = agents.get(name)!.description;
      expect(description, name).not.toMatch(/3600|an hour/i);
      expect(description, name).toMatch(/45 s/);
    }
    expect(agents.get('delegate_task')!.schema.timeoutSeconds).toBeDefined();
    expect(heavy.get('heavy_slot_take')!.description).toMatch(/45 s/);

    const read = (relative: string) => fs.readFileSync(path.join(process.cwd(), relative), 'utf8');
    const guide = read('electron/services/agent-guide.ts');
    expect(guide).not.toMatch(/3600|in steps of two minutes/);
    expect(guide).toMatch(/45 s/);
    const orchestrator = read('electron/resources/super-agent-instructions.md');
    expect(orchestrator).not.toMatch(/3600|start \+ wait \+ get result|Start agent \+ wait \+ get result/i);
    expect(orchestrator).toMatch(/45 s/);
    const specs = read('SPECS.md');
    expect(specs).not.toMatch(/3600 when the caller gives none/);
    const operations = read('OPERATIONS.md');
    expect(operations).not.toMatch(/3600 s when you give none|no request waits more than 150 s/);
  });
});

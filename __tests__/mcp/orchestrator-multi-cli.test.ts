import { describe, it, expect, vi, beforeEach } from 'vitest';

/**
 * What the orchestrator server's tools say to an agent of any CLI (BAC-906, the owner's 2.1.0: Claude Code, Codex,
 * Qwen Code, Antigravity, OpenCode and Pi orchestrated together). A CLI reads a tool's description and its answers,
 * and Codex and Qwen Code read them to the letter.
 *
 * Every way it can fail, written before the code (2026-12-17):
 *  D1. delegate_task's wait ends while the task runs, and the answer is an error (isError): a lead reads it as a
 *      failure and hands the task a second time. A lead on Codex or Qwen Code, which runs its calls one at a time,
 *      gives a short timeoutSeconds to have two tasks run at once, so this is the answer it gets every time.
 *  D2. That answer does not say the task runs, its id, that this is no failure, not to hand it again, and how its end
 *      comes (typed into the terminal, or task_status).
 *  D3. A real failure or refusal stops being an error.
 *  D4. delegate_task's description says nothing of the short wait, for a lead that wants tasks at once.
 *  S1. send_message's description or its answer to a running agent advises waiting (wait_for_agent, "Prefer
 *      waiting"): two agents sat waiting on each other for five minutes.
 *  S2. send_message's description does not say it is Tars's, not the CLI's own SendMessage, nor how to wait for an
 *      answer: an orchestrator ends its turn; a worker in a delegated task, whose turn ending is its report, asks in
 *      that report.
 *  S3. wait_for_agent's description lets an agent wait in it for an answer.
 *  R1. send_message's restart and steer modes say they are refused across another asker's work with no word of
 *      #947 or BAC-913: the worker's own project's orchestrator may steer or restart it, with a reason, which ends
 *      the task it holds and tells its asker; another project's orchestrator stays refused.
 *  K1. create_agent's and update_agent's cliPath say any executable file is taken, where only a CLI Tars knows for
 *      the provider is (the owner's decision of 17/12, about 13:00; services/known-cli-path.ts, #935): an
 *      orchestrator tries a program of its own, and is refused without having been told why.
 *  C1. allowCrossProject, and list_agents's `all`, are described as off-limits with no word of when they are not: the
 *      user, or the task the orchestrator was given, names the other project; and a worker never sets it.
 *
 * The real tools, loaded as the server loads them; only the API is replaced.
 */

vi.mock('../../mcp-orchestrator/src/utils/api.js', () => ({
  apiRequest: (...args: unknown[]) => mockApiRequest(...args),
  getCallerIdentity: () => ({ agentId: '', projectPath: '' }),
}));

let mockApiRequest: ReturnType<typeof vi.fn>;

type Shape = Record<string, { description?: string }>;
type Registered = { description: string; schema: Shape; run: (args: Record<string, unknown>) => Promise<unknown> };
type Result = { content: { text: string }[]; isError?: boolean };

async function load(): Promise<Map<string, Registered>> {
  const { registerAgentTools } = await import('../../mcp-orchestrator/src/tools/agents.js');
  const tools = new Map<string, Registered>();
  const server = {
    tool(name: string, ...rest: unknown[]) {
      tools.set(name, { description: rest[0] as string, schema: rest[1] as Shape, run: rest[rest.length - 1] as Registered['run'] });
    },
  };
  registerAgentTools(server as never);
  return tools;
}

beforeEach(() => {
  mockApiRequest = vi.fn();
  vi.resetModules();
});

describe('delegate_task, its wait over before the task', () => {
  it('D1, D2. answers that the task runs, by its id, that this is no failure, and not to hand it again', async () => {
    const tools = await load();
    mockApiRequest.mockImplementation(async (endpoint: string) => {
      if (endpoint.includes('/run-task')) return { success: true, taskId: 't-1a2b3c4d', outcome: 'running' };
      if (endpoint.startsWith('/api/tasks/')) {
        await new Promise((r) => setTimeout(r, 1100));
        return { task: { id: 't-1a2b3c4d', agentId: 'dev', outcome: 'running' } };
      }
      throw new Error(`unexpected ${endpoint}`);
    });

    const result = await tools.get('delegate_task')!.run({ id: 'dev', prompt: 'write the parser', timeoutSeconds: 1 }) as Result;

    expect(result.isError, result.content[0].text).toBeFalsy();
    const said = result.content[0].text;
    expect(said).toContain('t-1a2b3c4d');
    expect(said).toMatch(/still running/);
    expect(said).toMatch(/no failure/);
    expect(said).toMatch(/Do not hand it again/);
    expect(said).toMatch(/typed into your terminal/);
    expect(said).toContain('task_status({ taskId: "t-1a2b3c4d" })');
    expect(mockApiRequest.mock.calls.filter((c) => String(c[0]).includes('/run-task'))).toHaveLength(1);
  });

  it('D3. a refusal is still an error', async () => {
    const tools = await load();
    mockApiRequest.mockImplementation(async () => {
      throw Object.assign(new Error('worker_may_not_order'), { status: 403, body: { error: 'worker_may_not_order' } });
    });
    const result = await tools.get('delegate_task')!.run({ id: 'dev', prompt: 'x', timeoutSeconds: 30 }) as Result;
    expect(result.isError).toBe(true);
  });

  it('D4. its description tells a lead how to have tasks run at once, and that a wait ending first is no failure', async () => {
    const d = (await load()).get('delegate_task')!;
    expect(d.description).toMatch(/several tasks run at once/);
    expect(d.description).toMatch(/short timeoutSeconds \(30\)/);
    expect(d.description).toMatch(/no failure/);
    expect(d.description).toMatch(/never hand it again/);
    expect(d.schema.timeoutSeconds.description).toMatch(/A short one \(30\) hands the task and returns/);
  });
});

describe('send_message and wait_for_agent: nobody waits on anybody', () => {
  it('S1. neither the description nor the answer to a running agent advises waiting', async () => {
    const tools = await load();
    const send = tools.get('send_message')!;
    expect(send.description).not.toMatch(/Prefer waiting|WARNING/);
    mockApiRequest.mockImplementation(async () => ({ success: true, previousStatus: 'running', agent: { id: 'dev', name: 'Dev', status: 'running' } }));
    const result = await send.run({ id: 'dev', message: 'the branch moved' }) as Result;
    const said = result.content[0].text;
    expect(said).not.toMatch(/wait_for_agent/);
    expect(said).toMatch(/Wait in no call for its answer: it is typed into your terminal when it comes/);
    expect(said).toContain('Message sent: "the branch moved"');
  });

  it('S2. its description says it is Tars\'s, not the CLI\'s own, and that an answer is waited for by ending the turn', async () => {
    const send = (await load()).get('send_message')!;
    expect(send.description).toMatch(/Tars's send_message \(server claude-mgr-orchestrator\), not your CLI's own SendMessage/);
    expect(send.description).toMatch(/two agents waiting on each other wait for nothing/);
    expect(send.description).toMatch(/an orchestrator ends its turn/);
    expect(send.description).toMatch(/a worker in a delegated task asks in its final report instead/);
  });

  it('S3. wait_for_agent is not for an answer', async () => {
    const wait = (await load()).get('wait_for_agent')!;
    expect(wait.description).toMatch(/Not for an answer to a message: it is typed into your terminal when it comes/);
    expect(wait.description).toMatch(/two agents that wait on each other wait for nothing/);
  });
});

describe('a steer or restart across another asker\'s work (#947, BAC-913)', () => {
  it('R1. send_message\'s mode and reason say the worker\'s own project\'s orchestrator may steer or restart, with a reason', async () => {
    const send = (await load()).get('send_message')!;
    const mode = send.schema.mode.description ?? '';
    const reason = send.schema.reason.description ?? '';
    expect(mode).toMatch(/except for the worker's own project's orchestrator, which may steer or restart it with a reason \(reason_required without one\)/);
    expect(mode).toMatch(/a steer as interrupted by the orchestrator and why; a restart as stopped while working on it/);
    expect(mode).toMatch(/Another project's orchestrator stays refused/);
    expect(reason).toMatch(/With mode 'restart' or 'steer'/);
    expect(reason).toMatch(/required when the worker's own project's orchestrator cuts another asker's work \(reason_required without one\)/);
  });
});

describe('the CLI an agent may name', () => {
  it('K1. create_agent\'s and update_agent\'s cliPath take only a CLI Tars knows, and say the refusal\'s code', async () => {
    // The server's author's words (Tars-Backend-3, #935), kept as they are.
    const tools = await load();
    for (const name of ['create_agent', 'update_agent']) {
      const said = tools.get(name)!.schema.cliPath.description ?? '';
      expect(said, name).toMatch(/as Tars knows it: the one set in Tars's Settings \(CLI paths\) or the one Tars found on this computer/);
      expect(said, name).toMatch(/the user sets it in the Agents page of Tars/);
      expect(said, name).toContain('cli_path_not_known');
      expect(said, name).not.toMatch(/Refused unless it is an executable file/);
    }
  });
});

describe('another project, on request', () => {
  it('C1. every allowCrossProject, and list_agents, say when another project is allowed, and that a worker never sets it', async () => {
    const tools = await load();
    const withIt = [...tools.entries()].filter(([, t]) => t.schema?.allowCrossProject);
    expect(withIt.map(([name]) => name).sort()).toEqual(['create_agent', 'delegate_task', 'remove_agent', 'send_message', 'start_agent', 'stop_agent']);
    for (const [name, t] of withIt) {
      const said = t.schema.allowCrossProject.description ?? '';
      expect(said, name).toMatch(/the user, or the task you were given, names that project/);
      expect(said, name).toMatch(/A worker never sets it: it asks its orchestrator/);
    }
    const list = tools.get('list_agents')!.description;
    expect(list).not.toMatch(/undelegatable/);
    expect(list).toMatch(/the user, or the task you were given, names its project/);
  });
});

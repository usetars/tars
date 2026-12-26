import { describe, it, expect, vi, beforeEach } from 'vitest';

/**
 * create_agent can ask for an agent in another project, and only when told to.
 *
 * Since lot 4 the API holds creation to the line it holds every route that
 * drives an agent: an agent adds to its own project, and to another only with
 * allowCrossProject. The five other tools that act on an agent already carried
 * that flag; this one did not, so the refusal would have told an orchestrator
 * to pass a flag it had no way to pass.
 *
 * The tool is the real one, registered on a fake server that validates the
 * arguments against the tool's own schema the way the SDK does, so a flag the
 * schema does not declare is dropped here as it would be there.
 *
 * Any provider and any CLI (2.0.2, JeanBrasse: "ça doit supporter n'importe quel
 * provider/cli"). How it fails, written before the code (2026-10-14):
 * 6. The schema does not declare provider, model, effort, permissionMode or
 *    cliPath: they are dropped, and the agent is made on Claude.
 * 7. The description does not name the providers by id: an orchestrator has
 *    nothing to ask for but Claude, and says so ("my tool only makes Claude
 *    agents", measured by JeanBrasse on 2026-10-14).
 * 8. An effort or a permission mode outside its values reaches the API.
 *
 * On an inference endpoint (BAC-1252, create_agent on any model). How it fails,
 * written before the code (2026-12-26):
 * E1. The schema does not declare endpointId: the SDK drops it before the
 *     handler, and the description does not say where to take an id and where
 *     to give the endpoint's model.
 * E2. endpointId is not sent with the provider and the model to POST /api/agents.
 * E3. An endpointId that is not ep- followed by six lowercase hex digits
 *     reaches the API.
 * E4. endpointId is sent when nobody asked for one (absent or null).
 * E5. The orchestrator cannot tell from the tool's words that it may create an
 *     agent on any model already configured in Tars, without asking the user
 *     for a server address or an API key.
 */

vi.mock('../../mcp-orchestrator/src/utils/api.js', () => ({
  apiRequest: (...args: unknown[]) => mockApiRequest(...args),
  getCallerIdentity: () => ({ agentId: 'agent-alpha', projectPath: '/projects/alpha' }),
}));

let mockApiRequest: ReturnType<typeof vi.fn>;

/**
 * One field of a tool's schema, in whichever zod built it.
 *
 * That is not the same zod everywhere, which is why this file imports none.
 * The schema is built by the zod the orchestrator resolves: its own 3.25 where
 * mcp-orchestrator/node_modules is installed, as in the main checkout, and the
 * root's 4.4 where it is not, as in a worktree. Wrapped in the root's
 * `z.object`, the fields held only in the second: measured on 24f1889, both
 * tests below failed in the main checkout with "Invalid element at key
 * projectPath: expected a Zod schema", and passed in the worktree they were
 * written in. So each field is checked by its own `parse`, the code's zod by
 * construction, and a key the shape does not declare is dropped the way the
 * SDK's object schema drops it. The SDK does the same thing its own way: it
 * builds that object with the zod the shape was made with.
 */
type FieldSchema = { parse(value: unknown): unknown };

function makeFakeServer() {
  const tools = new Map<string, (args: Record<string, unknown>) => Promise<unknown>>();
  const shapes = new Map<string, Record<string, FieldSchema & { description?: string }>>();
  return {
    tools,
    shapes,
    tool(name: string, _desc: string, shape: Record<string, FieldSchema>, handler: (args: Record<string, unknown>) => Promise<unknown>) {
      shapes.set(name, shape);
      tools.set(name, args => {
        const parsed: Record<string, unknown> = {};
        for (const [key, field] of Object.entries(shape)) {
          const value = field.parse(args[key]);
          if (value !== undefined) parsed[key] = value;
        }
        return handler(parsed);
      });
    },
  };
}

async function loadCreateAgent() {
  const { registerAgentTools } = await import('../../mcp-orchestrator/src/tools/agents.js');
  const server = makeFakeServer();
  registerAgentTools(server as never);
  return server.tools.get('create_agent')!;
}

beforeEach(() => {
  mockApiRequest = vi.fn(async () => ({ agent: { id: 'new', name: 'fresh' } }));
  vi.resetModules();
});

describe('create_agent', () => {
  it('passes allowCrossProject on when it is asked to', async () => {
    const create = await loadCreateAgent();

    await create({ projectPath: '/projects/beta', name: 'fresh', allowCrossProject: true });

    const [endpoint, method, body] = mockApiRequest.mock.calls[0];
    expect([endpoint, method]).toEqual(['/api/agents', 'POST']);
    expect(body).toMatchObject({ projectPath: '/projects/beta', allowCrossProject: true });
  });

  it('does not cross on its own', async () => {
    const create = await loadCreateAgent();

    await create({ projectPath: '/projects/beta', name: 'fresh' });

    const [, , body] = mockApiRequest.mock.calls[0];
    expect((body as Record<string, unknown>).allowCrossProject).toBeUndefined();
  });
});

describe('create_agent: any provider and any CLI (2.0.2)', () => {
  it('6. passes provider, model, effort, permissionMode and cliPath on to the API', async () => {
    const create = await loadCreateAgent();
    await create({ name: 'tester', provider: 'codex', model: 'gpt-5-codex', effort: 'high', permissionMode: 'normal', cliPath: '/opt/bin/codex' });
    const [, , body] = mockApiRequest.mock.calls[0];
    expect(body).toMatchObject({ provider: 'codex', model: 'gpt-5-codex', effort: 'high', permissionMode: 'normal', cliPath: '/opt/bin/codex' });
  });

  it('7. names every provider a new agent may have by its id, in the schema the model reads', async () => {
    const { registerAgentTools } = await import('../../mcp-orchestrator/src/tools/agents.js');
    const server = makeFakeServer();
    registerAgentTools(server as never);
    const description = server.shapes.get('create_agent')!.provider?.description ?? '';
    const { offeredProviderIds } = await import('../../electron/providers/not-offered');
    for (const id of offeredProviderIds()) expect(description).toContain(id);
    // No new agent on Gemini CLI (2.1.0): never among the ids to ask for.
    expect(description).not.toMatch(/\bgemini\b/);
    // Nor on the old Custom (OpenAI-compatible) (2.1.0, 18/12): its name is now the model servers'.
    expect(description).not.toMatch(/\bcustom-openai\b/);
  });

  it('8. refuses an effort or a permission mode outside its values before the API', async () => {
    const create = await loadCreateAgent();
    await expect(async () => create({ effort: 'extreme' })).rejects.toThrow();
    await expect(async () => create({ permissionMode: 'yolo' })).rejects.toThrow();
    expect(mockApiRequest).not.toHaveBeenCalled();
  });
});

describe('create_agent: on an inference endpoint (BAC-1252)', () => {
  it('E1. declares endpointId, and says where its id and the model come from', async () => {
    const { registerAgentTools } = await import('../../mcp-orchestrator/src/tools/agents.js');
    const server = makeFakeServer();
    registerAgentTools(server as never);
    const field = server.shapes.get('create_agent')!.endpointId;
    expect(field, 'the schema declares endpointId').toBeDefined();
    expect(field.parse('ep-0a0b0c')).toBe('ep-0a0b0c');
    expect(field.parse(null)).toBeNull();
    expect(field.parse(undefined)).toBeUndefined();
    expect(field.description ?? '').toMatch(/endpoint_list/);
    expect(field.description ?? '').toMatch(/model/);
    expect(field.description ?? '').toMatch(/configured in Tars/);
    expect(field.description ?? '').toMatch(/never ask/i);
    expect(field.description ?? '').toMatch(/address/i);
    expect(field.description ?? '').toMatch(/key/i);
  });

  it('E2. passes endpointId with the provider and the model on to the API', async () => {
    const create = await loadCreateAgent();
    await create({ name: 'remote', provider: 'claude', model: 'open-coder-1', endpointId: 'ep-0a0b0c', permissionMode: 'bypass' });
    const [endpoint, method, body] = mockApiRequest.mock.calls[0];
    expect([endpoint, method]).toEqual(['/api/agents', 'POST']);
    expect(body).toMatchObject({ provider: 'claude', model: 'open-coder-1', endpointId: 'ep-0a0b0c', permissionMode: 'bypass' });
  });

  it('E3. refuses a malformed endpointId before the API', async () => {
    const create = await loadCreateAgent();
    for (const bad of ['ep-0A0B0C', 'ep-0a0b0', 'ep-0a0b0c1', '0a0b0c', 'not-an-id', '']) {
      await expect(async () => create({ name: 'x', endpointId: bad }), bad).rejects.toThrow();
    }
    expect(mockApiRequest).not.toHaveBeenCalled();
  });

  it('E4. sends no endpointId when nobody asked for one', async () => {
    const create = await loadCreateAgent();
    await create({ name: 'plain', provider: 'codex', model: 'gpt-x' });
    const body = mockApiRequest.mock.calls[0][2] as Record<string, unknown>;
    expect('endpointId' in body).toBe(false);
    await create({ name: 'own account', endpointId: null });
    const withNull = mockApiRequest.mock.calls[1][2] as Record<string, unknown>;
    expect(withNull.endpointId ?? undefined).toBeUndefined();
  });

  it('E5. says in create_agent that any model configured in Tars is ready, with no address or key to ask for', async () => {
    const { registerAgentTools } = await import('../../mcp-orchestrator/src/tools/agents.js');
    const server = makeFakeServer();
    let description = '';
    const fake = {
      tool(name: string, desc: string, shape: Record<string, FieldSchema>, handler: (args: Record<string, unknown>) => Promise<unknown>) {
        if (name === 'create_agent') description = desc;
        return server.tool(name, desc, shape, handler);
      },
    };
    registerAgentTools(fake as never);
    expect(description).toMatch(/configured in Tars/i);
    expect(description).toMatch(/endpoint_list/);
    expect(description).toMatch(/never ask/i);
    expect(description).toMatch(/address/i);
    expect(description).toMatch(/key/i);
  });
});

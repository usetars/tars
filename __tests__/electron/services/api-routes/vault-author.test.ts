import { describe, it, expect, vi, beforeEach } from 'vitest';

vi.mock('uuid', () => ({
  v4: vi.fn(() => 'vault-uuid'),
}));

vi.mock('../../../../electron/constants', () => ({
  VAULT_DIR: '/tmp/vault-test',
  PRIVATE_DIR: '/tmp/private-test',
  MIME_TYPES: { '.png': 'image/png', '.jpg': 'image/jpeg' },
}));

const mockPrepare = vi.fn();
const mockDb = { prepare: mockPrepare };

vi.mock('../../../../electron/services/vault-db', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../../electron/services/vault-db')>();
  return {
    ...actual,
    getVaultDb: () => mockDb,
  };
});

const mockAgents = vi.hoisted(() => new Map<string, { id: string; name: string }>());

vi.mock('../../../../electron/core/agent-manager', () => ({
  agents: mockAgents,
}));

import { registerVaultRoutes } from '../../../../electron/services/api-routes/vault-routes';
import { RouteApp, RouteContext, RouteRequest } from '../../../../electron/services/api-routes/types';
import { AppSettings } from '../../../../electron/types';

/**
 * A document's author is the agent whose token wrote it.
 * The user's window still writes as the user.
 *
 * How it fails:
 * 1. A document written with an agent's token is recorded under another author.
 * 2. A document written without an agent's token is recorded under an agent.
 * 3. An update changes the author or the agent of the document.
 *
 * The routes that write or change a document: POST /api/vault/documents and
 * PUT /api/vault/documents/:id.
 */

function makeRouteApp(): RouteApp {
  const app: RouteApp = {
    routes: [],
    add(method, pattern, handler) { this.routes.push({ method, pattern, handler }); },
    get(pattern, handler) { this.add('GET', pattern, handler); },
    post(pattern, handler) { this.add('POST', pattern, handler); },
    put(pattern, handler) { this.add('PUT', pattern, handler); },
    delete(pattern, handler) { this.add('DELETE', pattern, handler); },
  };
  return app;
}

function makeReq(overrides: Partial<RouteRequest> = {}): RouteRequest {
  return {
    method: 'GET',
    pathname: '',
    url: new URL('http://localhost/'),
    body: {},
    raw: {} as any,
    res: {} as any,
    params: {},
    ...overrides,
  };
}

let ctx: RouteContext;

beforeEach(() => {
  vi.restoreAllMocks();
  mockPrepare.mockReset();
  mockAgents.clear();

  ctx = {
    mainWindow: { isDestroyed: () => false, webContents: { send: vi.fn() } } as any,
    appSettings: {} as AppSettings,
    getTelegramBot: () => null,
    getSlackApp: () => null,
    slackResponseChannel: null,
    slackResponseThreadTs: null,
    handleStatusChangeNotificationCallback: vi.fn(),
    sendNotificationCallback: vi.fn(),
    initAgentPtyCallback: vi.fn(),
    agentStatusEmitter: {} as any,
  };
});

describe('vault document author', () => {
  it('records the agent whose token wrote the document as its author, and the user as the author without an agent token', async () => {
    mockAgents.set('agent-1', { id: 'agent-1', name: 'Tars-Backend' });
    const run = vi.fn();
    mockPrepare
      .mockReturnValueOnce({ run })
      .mockReturnValueOnce({
        get: vi.fn(() => ({
          id: 'vault-uuid',
          title: 'Report',
          content: 'Body',
          folder_id: null,
          author: run.mock.calls[0]?.[4],
          agent_id: run.mock.calls[0]?.[5],
          tags: '[]',
        })),
      });

    const app = makeRouteApp();
    registerVaultRoutes(app, ctx);
    const handler = app.routes.find(r => r.method === 'POST' && r.pattern === '/api/vault/documents')!.handler;
    const sendJson = vi.fn();

    await handler(makeReq({
      body: { title: 'Report', content: 'Body', author: 'Tars-Frontend', agent_id: 'agent-2' },
      callerAgentId: 'agent-1',
    }), sendJson, ctx);
    expect(sendJson).toHaveBeenCalledWith({
      success: true,
      document: expect.objectContaining({ author: 'Tars-Backend', agent_id: 'agent-1' }),
    });

    run.mockClear();
    mockPrepare.mockReset();
    mockPrepare
      .mockReturnValueOnce({ run })
      .mockReturnValueOnce({
        get: vi.fn(() => ({
          id: 'vault-uuid',
          title: 'Note',
          content: 'Body',
          folder_id: null,
          author: run.mock.calls[0]?.[4],
          agent_id: run.mock.calls[0]?.[5],
          tags: '[]',
        })),
      });
    sendJson.mockClear();

    await handler(makeReq({
      body: { title: 'Note', content: 'Body', author: 'user' },
    }), sendJson, ctx);
    expect(sendJson).toHaveBeenCalledWith({
      success: true,
      document: expect.objectContaining({ author: 'user', agent_id: null }),
    });
  });

  it('keeps the author of a document an agent updates', async () => {
    mockAgents.set('agent-2', { id: 'agent-2', name: 'Tars-Frontend' });
    const updateRun = vi.fn();
    mockPrepare
      .mockReturnValueOnce({ get: vi.fn(() => ({ id: 'd1' })) })
      .mockReturnValueOnce({ run: updateRun })
      .mockReturnValueOnce({
        get: vi.fn(() => ({ id: 'd1', title: 'Updated', author: 'Tars-Backend', agent_id: 'agent-1' })),
      });

    const app = makeRouteApp();
    registerVaultRoutes(app, ctx);
    const handler = app.routes.find(r => r.method === 'PUT')!.handler;
    const sendJson = vi.fn();

    await handler(makeReq({
      method: 'PUT',
      params: { id: 'd1' },
      callerAgentId: 'agent-2',
      body: { title: 'Updated', author: 'Someone Else', agent_id: 'agent-9' },
    }), sendJson, ctx);

    const statements = mockPrepare.mock.calls.map(c => String(c[0]));
    expect(statements.some(q => /UPDATE\s+documents/i.test(q) && /\bauthor\b|\bagent_id\b/i.test(q))).toBe(false);
    expect(updateRun).toHaveBeenCalled();
    expect(updateRun.mock.calls[0]).not.toContain('Someone Else');
    expect(updateRun.mock.calls[0]).not.toContain('agent-9');
    expect(sendJson).toHaveBeenCalledWith({
      success: true,
      document: { id: 'd1', title: 'Updated', author: 'Tars-Backend', agent_id: 'agent-1' },
    });
  });
});

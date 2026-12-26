import { describe, it, expect, vi, beforeEach } from 'vitest';
import type { EventEmitter } from 'node:events';

/**
 * Posting on X is an orchestrator's, never a worker's (2.1.3).
 *
 * POST /api/x/request, what mcp-x's post, reply and delete tools call, read no caller and no role: any agent
 * holding its own token, and the shared token itself, could post on the user's account while Posting was on in
 * Settings. The MCP proxy already refused a worker (`mcp-routes.ts`: an orchestrator-only server), not this route.
 * The rule here is the proxy's, with no exception for the lone agent of a project and none for Tars's own pass:
 * the caller is an agent of the fleet with the orchestrator's powers (the project's orchestrator, or a chat's
 * runner), named by its bearer token and never by a header.
 *
 * How it fails, written before the fix (2026-12-26):
 * 1. A worker with its own token posts: taken (200), and the request goes out to X.
 * 2. A caller with no agent behind it (the shared token) or Tars's own pass (`internal`) posts.
 * 3. An agent id Tars does not know posts.
 * 4. The orchestrator, or a chat's runner, is refused while Posting is on with keys set.
 * 5. With Posting off, the refusal is no longer the Posting switch's (403, "Posting is off").
 *
 * The route is the real one, registered on a fake app as in mcp-deadlines.test.ts. https is a recorder: nothing
 * here reaches X.
 */

type FakeResponse = EventEmitter & { statusCode: number; setEncoding: (encoding: string) => void };
type FakeRequest = EventEmitter & {
  destroyed: boolean;
  setTimeout: (ms: number) => FakeRequest;
  write: (body: string) => void;
  end: () => void;
  destroy: (err?: Error) => FakeRequest;
};
const sent = vi.hoisted(() => [] as Array<{ options: Record<string, unknown>; body: string }>);

async function transport(actual: Record<string, unknown>) {
  const { EventEmitter } = await import('node:events');
  const request = (options: Record<string, unknown>, cb?: (res: FakeResponse) => void) => {
    const entry = { options, body: '' };
    sent.push(entry);
    const req = Object.assign(new EventEmitter(), {
      destroyed: false,
      setTimeout() { return req; },
      write(body: string) { entry.body += body; },
      end() {
        const res = Object.assign(new EventEmitter(), { statusCode: 201, setEncoding() {} });
        cb?.(res);
        setImmediate(() => {
          res.emit('data', '{"data":{"id":"42","text":"hello"}}');
          res.emit('end');
        });
      },
      destroy(err?: Error) { req.destroyed = true; if (err) req.emit('error', err); return req; },
    }) as FakeRequest;
    return req;
  };
  return { ...actual, request, default: { ...actual, request } };
}
vi.mock('https', async importOriginal => transport(await importOriginal() as Record<string, unknown>));
vi.mock('../../../../electron/core/agent-manager', () => ({ agents: new Map() }));

import { registerIntegrationRoutes } from '../../../../electron/services/api-routes/integration-routes';
import { agents } from '../../../../electron/core/agent-manager';
import type { RouteRequest } from '../../../../electron/services/api-routes/types';
import type { AgentStatus, AppSettings } from '../../../../electron/types';

const KEYS = { xApiKey: 'k', xApiSecret: 's', xAccessToken: 't', xAccessTokenSecret: 'ts' };
let settings: Partial<AppSettings> = {};

function agent(id: string, fields: Partial<AgentStatus> = {}): AgentStatus {
  const record = {
    id, name: id, status: 'idle', projectPath: '/projects/alpha', skills: [], output: [],
    lastActivity: new Date().toISOString(), provider: 'claude', permissionMode: 'normal', role: 'worker', ...fields,
  } as AgentStatus;
  agents.set(id, record);
  return record;
}

type Caller = { callerAgentId?: string; internal?: boolean };
async function postX(body: Record<string, unknown>, caller: Caller): Promise<{ status: number; answer: Record<string, unknown> }> {
  const routes = new Map<string, (req: RouteRequest, send: (data: unknown, status?: number) => void) => Promise<void>>();
  registerIntegrationRoutes(
    { post: (route: string, handler: never) => routes.set(route, handler), get: () => {} } as never,
    { getAppSettings: () => settings } as never,
  );
  const sendJson = vi.fn();
  await routes.get('/api/x/request')!({
    method: 'POST', pathname: '/api/x/request', url: new URL('http://localhost/api/x/request'),
    body, params: {}, raw: {}, res: {}, ...caller,
  } as unknown as RouteRequest, sendJson);
  const [answer, status] = sendJson.mock.calls[0] as [Record<string, unknown>, number | undefined];
  return { status: status ?? 200, answer };
}

const tweet = { method: 'POST', endpoint: '/2/tweets', body: { text: 'hello' } };

beforeEach(() => {
  agents.clear();
  sent.length = 0;
  settings = { ...KEYS, xPostingEnabled: true };
  agent('lead', { role: 'orchestrator', permissionMode: 'bypass' });
  agent('runner', { kind: 'chat', chatId: 'c-1', permissionMode: 'bypass' });
  agent('worker', { permissionMode: 'bypass' });
});

describe('POST /api/x/request', () => {
  it('1. refuses a worker with its own token, and sends nothing', async () => {
    const { status, answer } = await postX(tweet, { callerAgentId: 'worker' });
    expect(status).toBe(403);
    expect(String(answer.error)).toMatch(/orchestrator/i);
    expect(sent).toEqual([]);
  });

  it('2. refuses a caller with no agent behind it, the shared token and Tars\'s own pass, and sends nothing', async () => {
    for (const caller of [{}, { internal: true }, { callerAgentId: 'ghost' }] as Caller[]) {
      const { status } = await postX(tweet, caller);
      expect(status, JSON.stringify(caller)).toBe(403);
    }
    expect(sent).toEqual([]);
  });

  it('4. lets the orchestrator and a chat\'s runner post while Posting is on, to X\'s tweets endpoint', async () => {
    for (const callerAgentId of ['lead', 'runner']) {
      sent.length = 0;
      const { status, answer } = await postX(tweet, { callerAgentId });
      expect(status, `${callerAgentId}: ${JSON.stringify(answer)}`).toBe(200);
      expect(sent, callerAgentId).toHaveLength(1);
      expect(sent[0].options).toMatchObject({ hostname: 'api.x.com', path: '/2/tweets', method: 'POST' });
      expect(sent[0].body).toBe(JSON.stringify({ text: 'hello' }));
    }
  });

  it('5. with Posting off, refuses the orchestrator too, in the Posting switch\'s words, and sends nothing', async () => {
    settings = { ...KEYS, xPostingEnabled: false };
    const { status, answer } = await postX(tweet, { callerAgentId: 'lead' });
    expect(status).toBe(403);
    expect(String(answer.error)).toContain('Posting is off');
    expect(sent).toEqual([]);
  });
});

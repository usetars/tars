import { describe, it, expect, vi, beforeEach } from 'vitest';

/**
 * A grok run inside an agent's terminal does not take that agent's session (2.1.0).
 *
 * grok runs its hooks from its background service, under grok's own sandbox, where `ps` reads nothing (measured on
 * 2.0.21 in the test sandbox, reports/grok-mesures-1712.md): a hook cannot name the CLI that runs it, as agy's do
 * (tars_cli_above_shell), and its posts name none, which the route takes as the terminal's own CLI. A grok started
 * from inside an agent's terminal inherits the agent's id, its token and Tars's hooks, all of it. What tells them
 * apart is the session: Tars chooses the id of every grok session it starts (`-s <uuid>`, or the one `--resume`
 * continues), and only that one may register.
 *
 * How it fails, written before the code:
 *  S1. A nested grok's SessionStart registers its own session as the agent's, though Tars started the agent on another.
 *  S2. The session Tars started is refused.
 *  S3. For an agent nobody owns yet (its SessionStart lost), a nested grok's first post is adopted as its session.
 *  S4. An agent of another CLI, for which Tars chose no session, is refused anything it was accepted before.
 *  S5. A session expectation left for an agent that now runs another CLI refuses that CLI's session.
 */

vi.mock('electron', () => ({ app: { getPath: () => '/Users/test', getAppPath: () => process.cwd() }, BrowserWindow: vi.fn() }));
vi.mock('node-pty', () => ({ spawn: vi.fn() }));
vi.mock('../../../../electron/utils/broadcast', () => ({ broadcastToAllWindows: vi.fn() }));
vi.mock('../../../../electron/core/pty-manager', () => ({ ptyProcesses: new Map(), writeProgrammaticInput: vi.fn(), rememberTerminalOwner: vi.fn(), noteSubmitted: vi.fn(), noteSessionStarted: vi.fn() }));
vi.mock('../../../../electron/utils/path-builder', () => ({ buildFullPath: vi.fn(() => '/usr/bin') }));

import { agents } from '../../../../electron/core/agent-manager';
import { registerHooksRoutes } from '../../../../electron/services/api-routes/hooks-routes';
import { ptyProcesses } from '../../../../electron/core/pty-manager';
import { expectLaunchSession } from '../../../../electron/core/launch-session';
import type { RouteApp, RouteContext, RouteRequest } from '../../../../electron/services/api-routes/types';
import type { AgentStatus } from '../../../../electron/types';

const OWN = '0193f6a2-7c1e-7d3b-9a4e-5f2b8c1d0e7a';
const NESTED = 'e47d5d39-65b3-4326-a79c-71ab78dace66';

const ctx = {
  mainWindow: null, appSettings: {}, getAppSettings: () => ({}), getTelegramBot: () => null, getSlackApp: () => null,
  slackResponseChannel: null, slackResponseThreadTs: null, handleStatusChangeNotificationCallback: vi.fn(), sendNotificationCallback: vi.fn(),
  initAgentPtyCallback: vi.fn(async () => 'x'), agentStatusEmitter: { emit: vi.fn(), on: vi.fn() },
} as unknown as RouteContext;

function statusRoute(): (req: RouteRequest, send: unknown) => unknown {
  const list: Array<{ pattern: string | RegExp; handler: (req: RouteRequest, send: unknown) => unknown }> = [];
  const add = (pattern: string | RegExp, handler: (req: RouteRequest, send: unknown) => unknown) => { list.push({ pattern, handler }); };
  registerHooksRoutes({ get: add, post: add, put: add, delete: add, patch: add } as unknown as RouteApp, ctx);
  return list.find((r) => r.pattern === '/api/hooks/status')!.handler;
}

async function post(body: Record<string, unknown>): Promise<Record<string, unknown>> {
  const answer: Record<string, unknown> = {};
  await statusRoute()({ body, params: {}, raw: { headers: {} } } as unknown as RouteRequest, ((payload: Record<string, unknown>) => { Object.assign(answer, payload); }) as never);
  await new Promise((r) => setTimeout(r, 50));
  return answer;
}

function agent(over: Partial<AgentStatus> = {}): AgentStatus {
  const a = { id: 'g1', name: 'G', provider: 'grok', status: 'running', projectPath: '/work/p', skills: [], output: [], lastActivity: new Date().toISOString(), ...over } as AgentStatus;
  agents.set(a.id, a);
  return a;
}

beforeEach(() => { agents.clear(); ptyProcesses.clear(); });

describe('a grok session registers only under the id Tars started it with', () => {
  it('S1, S2: a nested grok\'s session is refused, the one Tars started is registered', async () => {
    const a = agent();
    expectLaunchSession('g1', OWN);
    const nested = await post({ agent_id: 'g1', session_id: NESTED, status: 'running', source: 'startup' });
    expect(nested.success).toBe(false);
    expect(a.currentSessionId).toBeUndefined();
    const own = await post({ agent_id: 'g1', session_id: OWN, status: 'running', source: 'startup' });
    expect(own.registered).toBe(true);
    expect(a.currentSessionId).toBe(OWN);
  });

  it('S3: for an agent nobody owns, a nested grok\'s post is not adopted; the session Tars started is', async () => {
    const a = agent();
    expectLaunchSession('g1', OWN);
    await post({ agent_id: 'g1', session_id: NESTED, status: 'running', event: 'UserPromptSubmit', hook: 'UserPromptSubmit', current_task: 'x' });
    expect(a.currentSessionId).toBeUndefined();
    await post({ agent_id: 'g1', session_id: OWN, status: 'running', event: 'UserPromptSubmit', hook: 'UserPromptSubmit', current_task: 'x' });
    expect(a.currentSessionId).toBe(OWN);
  });

  it('S4: an agent for which Tars chose no session registers as before', async () => {
    const a = agent({ id: 'c1', provider: 'claude' });
    const own = await post({ agent_id: 'c1', session_id: NESTED, status: 'running', source: 'startup' });
    expect(own.registered).toBe(true);
    expect(a.currentSessionId).toBe(NESTED);
  });

  it('S5: an agent now on another CLI is not refused by a session expected when it ran grok', async () => {
    const a = agent({ id: 'c1', provider: 'claude' });
    expectLaunchSession('c1', OWN);
    const own = await post({ agent_id: 'c1', session_id: NESTED, status: 'running', source: 'startup' });
    expect(own.registered).toBe(true);
    expect(a.currentSessionId).toBe(NESTED);
  });
});

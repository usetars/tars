/**
 * The hook route tells the queue what a turn's end says of the model (services/model-wait.ts, BAC-1245).
 *
 * How it fails, written before the code:
 * R1 the failure reaches the queue after the status is told: the next item takes its turn in between;
 * R2 the task's own error, or a post from another session, pauses the queue;
 * R3 a limit whose agent Tars is about to move to another account leaves its queue going meanwhile;
 * R4 an answer (the Stop hook's, the state mod's, Kilo's) does not let the queue go on;
 * R5 what a session writes as it closes (its last answer, again) is taken for a new answer of the model; so is the
 *    idle of a turn a person interrupted.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { EventEmitter } from 'events';

vi.mock('../../../../electron/core/agent-manager', () => ({
  agents: new Map(), saveAgents: vi.fn(), noteSessionRegistered: vi.fn(), noteTurnStarted: vi.fn(),
}));
vi.mock('electron', () => ({ BrowserWindow: { getAllWindows: vi.fn(() => []) } }));
const h = vi.hoisted(() => ({ moving: false }));
vi.mock('../../../../electron/services/claude-accounts/switching', () => ({ onUsageLimit: () => h.moving, onTurnEnded: () => false }));

import { registerHooksRoutes } from '../../../../electron/services/api-routes/hooks-routes';
import { agents } from '../../../../electron/core/agent-manager';
import { oneTaskQueue } from '../../../../electron/core/one-task';
import { agentStatusEmitter } from '../../../../electron/services/agent-events';
import { stopModelWait } from '../../../../electron/services/model-wait';
import type { RouteApp, RouteContext, RouteRequest } from '../../../../electron/services/api-routes/types';
import type { AgentStatus, AppSettings } from '../../../../electron/types';
import { sid } from '../../../fixtures/session-id';

let post: (route: string, body: Record<string, unknown>) => Promise<void>;
let id = '';
let n = 0;

beforeEach(() => {
  agents.clear();
  stopModelWait();
  h.moving = false;
  const settings = {} as AppSettings;
  const ctx = {
    mainWindow: null, appSettings: settings, getAppSettings: () => settings, handleStatusChangeNotificationCallback: vi.fn(),
    sendNotificationCallback: vi.fn(), initAgentPtyCallback: vi.fn(), agentStatusEmitter: new EventEmitter(),
  } as unknown as RouteContext;
  const routes = new Map<string, (...a: unknown[]) => unknown>();
  const app = { post: (p: string, fn: (...a: unknown[]) => unknown) => { routes.set(p, fn); }, get() {}, put() {}, delete() {}, add() {}, routes: [] } as unknown as RouteApp;
  registerHooksRoutes(app, ctx);
  post = async (route, body) => { await routes.get(route)!({ body: { agent_id: id, session_id: sid('s1'), ...body }, params: {} } as RouteRequest, vi.fn(), ctx); };
  id = `hooked-${++n}`;
});

function working(over: Partial<AgentStatus> = {}): AgentStatus {
  const agent = { id, status: 'running', projectPath: '/p', skills: [], output: [], lastActivity: '', currentSessionId: sid('s1'), ...over } as unknown as AgentStatus;
  agents.set(id, agent);
  oneTaskQueue.enqueue(id, { title: 'next' });
  return agent;
}
const cut = (kind = 'server_error', message = 'API Error: Unable to connect to API (ENOTFOUND)') => post('/api/hooks/status', { status: 'error', event: 'StopFailure', error_kind: kind, error_message: message });
const isPaused = () => !!oneTaskQueue.pausedOf(id);

describe('a turn that ends because the model does not answer', () => {
  it('R1: the queue is paused before anybody hears the turn is over', async () => {
    working();
    const heard: boolean[] = [];
    const spy = vi.spyOn(agentStatusEmitter, 'emit').mockImplementation(() => { heard.push(isPaused()); return true; });
    await cut();
    spy.mockRestore();
    expect(heard.length).toBeGreaterThan(0);
    expect(heard.every(Boolean)).toBe(true);
  });

  it("R2: not on the task's own error, nor from another session", async () => {
    working();
    await cut('invalid_request', 'API Error: 400');
    expect(isPaused()).toBe(false);
    agents.get(id)!.status = 'running';
    await post('/api/hooks/status', { status: 'error', error_kind: 'server_error', error_message: '529', session_id: sid('old') });
    expect(isPaused()).toBe(false);
  });

  it('R3: on a limit too, whether or not its agent is about to move to another account', async () => {
    for (const moving of [false, true]) {
      h.moving = moving;
      id = `hooked-${++n}`;
      working();
      await cut('rate_limit', "You've hit your session limit");
      expect(isPaused(), `moving: ${moving}`).toBe(true);
    }
  });
});

describe('an answer of the model', () => {
  it("R4: the Stop hook's, the state mod's and Kilo's let the queue go on", async () => {
    for (const [body, over] of [[{ hook: 'Stop' }, {}], [{ via: 'mod' }, {}], [{}, { provider: 'kilo' as const }]] as const) {
      id = `hooked-${++n}`;
      working(over);
      await cut();
      expect(isPaused()).toBe(true);
      await post('/api/hooks/output', { output: 'here it is', ...body });
      expect(isPaused(), JSON.stringify(body)).toBe(false);
    }
  });

  it('R5: what a closing session writes again, or the idle of an interrupted turn, does not', async () => {
    working();
    await cut();
    await post('/api/hooks/output', { output: 'an earlier answer' });
    await post('/api/hooks/status', { status: 'idle', hook: 'Stop' });
    expect(isPaused()).toBe(true);
  });
});

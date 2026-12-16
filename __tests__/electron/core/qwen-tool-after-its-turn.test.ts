import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { EventEmitter } from 'events';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { sid } from '../../fixtures/session-id';

/**
 * A Qwen Code agent whose turn is over, and whose CLI uses tools by itself (QA, 2026-12-16, on the real 0.25.2: idle at
 * the end of its task, then glob and read_file two seconds later, its automatic memory at work). Its PostToolUse hook
 * posts `running`, no Stop follows, and it read as running for good: the next task never came.
 *
 * Every way it can fail, written before the code:
 * R1. A tool used after the turn's end puts the agent back to work.
 * R2. The start of a real turn (UserPromptSubmit) no longer does.
 * R3. A permission given in the middle of a turn no longer does: the tool that follows is the only word of it.
 * R4. A tool used in the turn changes anything: it runs, and stays so.
 * R5. Claude Code is held to it too: there, background work can go on with no new prompt, and this post may be the
 *     only word of it.
 * R6. What the last Stop counted as still held (restPending) is forgotten for a tool that opened no turn.
 */

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'tars-qwen-rest-'));
vi.mock('../../../electron/constants', async (importOriginal) => {
  const actual = await importOriginal<Record<string, unknown>>();
  return { ...actual, DATA_DIR: tmp, AGENTS_FILE: path.join(tmp, 'agents.json') };
});
vi.mock('electron', () => ({
  app: { getPath: () => tmp, getAppPath: () => tmp, getVersion: () => '1.8.0' },
  BrowserWindow: { getAllWindows: () => [] },
  ipcMain: { handle: () => undefined, on: () => undefined },
  Notification: vi.fn(),
}));
vi.mock('../../../electron/utils/broadcast', () => ({ broadcastToAllWindows: () => undefined }));

type AgentStatus = import('../../../electron/types').AgentStatus;
type RouteApp = import('../../../electron/services/api-routes/types').RouteApp;
type RouteContext = import('../../../electron/services/api-routes/types').RouteContext;
let manager: typeof import('../../../electron/core/agent-manager');
let post: (body: Record<string, unknown>) => Promise<void>;

beforeEach(async () => {
  vi.resetModules();
  manager = await import('../../../electron/core/agent-manager');
  manager.agents.clear();
  manager.agents.set('a1', {
    id: 'a1', name: 'Worker', status: 'running', projectPath: tmp, output: [], skills: [], provider: 'qwen-code',
    lastActivity: new Date().toISOString(), currentSessionId: sid('sess-1'),
  } as AgentStatus);
  const { registerHooksRoutes } = await import('../../../electron/services/api-routes/hooks-routes');
  const app: RouteApp = {
    routes: [],
    add(method, pattern, handler) { this.routes.push({ method, pattern, handler }); },
    get(pattern, handler) { this.add('GET', pattern, handler); },
    post(pattern, handler) { this.add('POST', pattern, handler); },
    put(pattern, handler) { this.add('PUT', pattern, handler); },
    delete(pattern, handler) { this.add('DELETE', pattern, handler); },
  };
  const ctx = {
    mainWindow: null, appSettings: {}, getAppSettings: () => ({}), getTelegramBot: () => null, getSlackApp: () => null,
    slackResponseChannel: null, slackResponseThreadTs: null, handleStatusChangeNotificationCallback: vi.fn(),
    sendNotificationCallback: vi.fn(), initAgentPtyCallback: vi.fn(), agentStatusEmitter: new EventEmitter(),
  } as unknown as RouteContext;
  registerHooksRoutes(app, ctx);
  const route = app.routes.find(r => r.pattern === '/api/hooks/status')!;
  post = async body => { await route.handler({ body: { agent_id: 'a1', session_id: sid('sess-1'), ...body }, params: {} } as never, vi.fn(), ctx); };
});

afterEach(() => {
  manager.stopAgentAutosave();
});

const a1 = () => manager.agents.get('a1')!;
/** What hooks/post-tool-use.sh posts after each tool: no event's name. */
const toolUsed = () => post({ status: 'running' });

describe('a tool used once the turn is over', { timeout: 20_000 }, () => {
  it('R1. leaves a Qwen Code agent at rest, however its turn ended', async () => {
    await post({ status: 'idle' });
    await toolUsed();
    expect(a1().status).toBe('idle');

    await post({ status: 'waiting', waiting_reason: 'idle' });
    const rested = [a1().status, a1().waitingReason];
    await toolUsed();
    expect([a1().status, a1().waitingReason]).toEqual(rested);

    await post({ status: 'running', event: 'UserPromptSubmit', current_task: 'x' });
    await post({ status: 'error', error_message: 'overloaded' });
    await toolUsed();
    expect(a1().status).toBe('error');
  });

  it('R2. and the start of a real turn puts it to work', async () => {
    await post({ status: 'idle' });
    await toolUsed();
    await post({ status: 'running', event: 'UserPromptSubmit', current_task: 'read the notes' });
    expect(a1().status).toBe('running');
    expect(a1().currentTask).toBe('read the notes');
  });

  it('R3, R4. in the turn it runs, after a permission too', async () => {
    await toolUsed();
    expect(a1().status).toBe('running');
    await post({ status: 'waiting', waiting_reason: 'permission', tool_name: 'run_shell_command', tool_input: { command: 'touch x' } });
    expect(a1().status).toBe('waiting');
    await toolUsed();
    expect(a1().status).toBe('running');
  });

  it('R5. Claude Code is put back to work, as before', async () => {
    a1().provider = 'claude';
    await post({ status: 'idle' });
    await toolUsed();
    expect(a1().status).toBe('running');
  });

  it('R6. what its last turn left running is still known', async () => {
    await post({ status: 'idle' });
    a1().restPending = { crons: 0, background: 1 };
    await toolUsed();
    expect(a1().restPending).toEqual({ crons: 0, background: 1 });
  });
});

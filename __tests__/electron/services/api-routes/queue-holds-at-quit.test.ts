import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { EventEmitter } from 'node:events';

/**
 * A task that waits its turn as Tars quits is there at the next launch (BAC-1135). The routes, the queue and its file are
 * the real ones; the terminal is a fake.
 *
 * How it fails, written before the fix: the terminals are gone first, so an agent cut in its turn reads as free. The task
 * that waited behind that turn takes its turn, is refused a session, and leaves the queue, its file and its asker's
 * requests without a word, however it came to wait.
 */

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'tars-queue-at-quit-'));

vi.mock('node-pty', () => ({ spawn: vi.fn() }));
vi.mock('electron', () => ({
  app: { getPath: () => os.tmpdir(), getAppPath: () => process.cwd() },
  BrowserWindow: { getAllWindows: () => [] },
}));
vi.mock('../../../../electron/utils/broadcast', () => ({ broadcastToAllWindows: vi.fn() }));
const quit = vi.hoisted(() => ({ begun: false }));
vi.mock('../../../../electron/core/quit-state', async (original) => ({ ...(await original<object>()), isQuitting: () => quit.begun }));
vi.mock('../../../../electron/constants', async (original) => {
  const real = await original<typeof import('../../../../electron/constants')>();
  return { ...real, privatePath: (...s: string[]) => path.join(tmp, 'private', ...s) };
});
const typed: string[] = [];
vi.mock('../../../../electron/core/pty-manager', async (original) => ({
  ...(await original<typeof import('../../../../electron/core/pty-manager')>()),
  ptyProcesses: new Map(),
  writeProgrammaticInput: vi.fn((_pty: unknown, data: string) => { typed.push(data); return 'written'; }),
}));
const spawns: string[] = [];
vi.mock('../../../../electron/core/agent-pty', async (original) => ({
  ...(await original<typeof import('../../../../electron/core/agent-pty')>()),
  cliRunningIn: (p: unknown) => !!p,
  cliStoppedIn: (p: unknown) => !p,
  spawnAgentPty: vi.fn(() => { spawns.push('spawned'); throw new Error('no session of its own'); }),
}));
vi.mock('../../../../electron/services/memory-hub', () => ({ needsPromptInjection: () => false, assembleDigest: async () => '', wrapDigestForPrompt: (d: string) => d }));

import { registerAgentRoutes } from '../../../../electron/services/api-routes/agent-routes';
import { agents } from '../../../../electron/core/agent-manager';
import { ptyProcesses } from '../../../../electron/core/pty-manager';
import { oneTaskQueue } from '../../../../electron/core/one-task';
import { setRequestsEndedHook } from '../../../../electron/core/task-requests';
import { emitAgentStatus } from '../../../../electron/services/agent-events';
import { QUEUES_FILE, keepQueue, stopQueueKeeping } from '../../../../electron/services/agent-queues';
import { noteTurn } from '../../../../electron/services/task-ledger';
import { startTaskWatch, stopTaskWatch } from '../../../../electron/services/task-watch';
import type { RouteApp, RouteContext, RouteRequest } from '../../../../electron/services/api-routes/types';
import type { AgentStatus, AppSettings } from '../../../../electron/types';

let routes: RouteApp;
let told: string[];
let dev: AgentStatus;

function agent(id: string, over: Partial<AgentStatus> = {}): AgentStatus {
  const a = {
    id, name: id, status: 'waiting', waitingReason: 'idle', role: 'worker', provider: 'claude', projectPath: tmp, ptyCwd: tmp,
    skills: [], output: [], lastActivity: new Date().toISOString(), currentSessionId: `sid-${id}`, ptyId: `pty-${id}`, ...over,
  } as AgentStatus;
  agents.set(id, a);
  return a;
}
async function asLead(action: string, body: Record<string, unknown>): Promise<Record<string, unknown>> {
  const pathname = `/api/agents/dev/${action}`;
  const route = routes.routes.find((r) => r.method === 'POST' && typeof r.pattern !== 'string' && r.pattern.test(pathname))!;
  return new Promise((resolve) => {
    void route.handler(
      { method: 'POST', pathname, url: new URL(`http://localhost${pathname}`), body, raw: { headers: {}, on: () => {} }, res: {}, params: { id: 'dev' }, callerAgentId: 'lead' } as unknown as RouteRequest,
      (data) => resolve(data as Record<string, unknown>), {} as RouteContext,
    );
  });
}
const waiting = () => oneTaskQueue.queued('dev').map((t) => t.ref);
const aWhile = (ms: number) => new Promise((r) => setTimeout(r, ms));

beforeEach(() => {
  typed.length = 0; spawns.length = 0; told = []; agents.clear();
  fs.rmSync(path.join(tmp, 'private'), { recursive: true, force: true });
  const ledger = fs.mkdtempSync(path.join(tmp, 'ledger-'));
  startTaskWatch(path.join(ledger, 'l.jsonl'), path.join(ledger, 't.jsonl'), path.join(ledger, 'r.jsonl'));
  setRequestsEndedHook((_worker, requests) => { for (const r of requests) told.push(r.ref); });
  routes = {
    routes: [],
    add(method, pattern, handler) { this.routes.push({ method, pattern, handler }); },
    get(p, h) { this.add('GET', p, h); }, post(p, h) { this.add('POST', p, h); }, put(p, h) { this.add('PUT', p, h); }, delete(p, h) { this.add('DELETE', p, h); },
  };
  registerAgentRoutes(routes, {
    mainWindow: null, appSettings: {} as AppSettings, getAppSettings: () => ({}) as AppSettings, getTelegramBot: () => null, getSlackApp: () => null,
    slackResponseChannel: null, slackResponseThreadTs: null, handleStatusChangeNotificationCallback: vi.fn(), sendNotificationCallback: vi.fn(),
    initAgentPtyCallback: vi.fn(async () => 'unused'), agentStatusEmitter: new EventEmitter(),
  } as RouteContext);
  agent('lead', { role: 'orchestrator', status: 'running' });
  dev = agent('dev');
  (ptyProcesses as Map<string, unknown>).set('pty-dev', { id: 'pty-dev', pid: 4242, write: vi.fn(), onExit: vi.fn(), onData: vi.fn() });
  keepQueue(oneTaskQueue);
});

afterEach(async () => {
  stopQueueKeeping();
  quit.begun = false;
  for (const ref of waiting()) oneTaskQueue.cancel(ref);
  agents.clear();
  (ptyProcesses as Map<string, unknown>).clear();
  await aWhile(600);
  oneTaskQueue.runEnded('dev');
  setRequestsEndedHook(undefined);
  stopTaskWatch();
});

describe('a task that waits as Tars quits', () => {
  it.each([
    ['sent to wait for the rest', async () => String((await asLead('dispatch', { message: 'then publish it', mode: 'queue' })).taskRef)],
    ['handed over with an id', async () => String((await asLead('run-task', { task: 'then publish it', answer: 'started' })).taskId)],
  ])('%s: it keeps its place, behind a turn its agent was cut in', async (_how, wait) => {
    dev.status = 'running';
    noteTurn(dev, { sessionId: 'sid-dev', text: 'look at the build' });
    emitAgentStatus('dev');
    const ref = await wait();
    expect(waiting()).toEqual([ref]);

    quit.begun = true;
    (ptyProcesses as Map<string, unknown>).clear();
    await aWhile(1_200);
    expect(waiting()).toEqual([ref]);
    expect(fs.readFileSync(QUEUES_FILE(), 'utf8')).toContain(ref);
    expect(dev.taskQueue?.map((r) => r.ref)).toContain(ref);
    expect([spawns, typed, told]).toEqual([[], [], []]);
  });
});

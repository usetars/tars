import { describe, it, expect, vi, beforeEach, afterEach, beforeAll, afterAll } from 'vitest';
import { EventEmitter } from 'events';

/**
 * POST /api/agents/:id/update, what update_agent calls (2.0.4).
 *
 * The maintainer: an orchestrator sets an agent up end to end, on any CLI, and
 * changes its settings afterwards. create_agent took provider, model, effort,
 * permission mode and CLI path; after that only the window could change an
 * agent (agent:update). The route takes the window's path, shared
 * (core/agent-update.ts), and adds what an orchestrator calling it needs: who
 * may, the checks create_agent makes, and an answer saying when the change
 * applies and whether the conversation is kept.
 *
 * How it fails, written before the code (2026-10-19):
 *
 * Who may
 * 1. A call that names nobody (the shared token) changes an agent.
 * 2. A worker changes another agent's settings, or its own: it must be refused
 *    as handing work is (worker_may_not_update), with nothing written.
 * 3. The orchestrator changes an agent of another project, allowCrossProject or
 *    not: there is no way round it here (other_project), nothing written.
 * 4. An orchestrator's settings change over the API: its own, or any by Tars's
 *    pass. They are the window's (orchestrator_settings): its chats run on them.
 * 5. The callers that may are refused: the project's orchestrator on one of its
 *    workers, and Tars's own pass.
 * 6. A chat's runner is changed: its settings are its orchestrator's
 *    (orchestrator_settings too).
 *
 * What may change
 * 7. role or orchestratorMode makes or unmakes an orchestrator over the API.
 * 8. projectPath moves an agent into another project.
 * 9. A field the route does not take (a typo) is dropped, and the
 *    answer says the agent was updated. (A worktree was such a field until 2.1.0:
 *    the route takes it since BAC-927, e2e/agent-worktree-update.spec.ts.)
 * 9b. (BAC-927, before its code) A worktree named by a folder that is not there makes a new git worktree in the
 *    project, without the call asking for one: refused (worktree_missing), nothing written.
 * 10. An update that names nothing answers that it updated the agent.
 * 11. A value create_agent refuses is taken here: an unknown provider, a
 *     permission mode, an effort, a model name, a CLI path that is no
 *     executable file, a skill name, an empty name or one with ", task t-",
 *     plan on a provider without plan mode, a key provider without its key.
 * 12. A value of the wrong type reaches the record (skills as a string).
 * 12d. An inference endpoint (native traces) is refused over the API, or taken unchecked: one that does not exist,
 *     waits for the owner's approval, runs another harness than the agent's, or does not list the model; traces
 *     that is not a boolean. A valid choice is not written, or is checked against the settings on disk rather than
 *     those the app holds.
 * 12e. (BAC-906 line 11, before its code) A move between two harnesses of an endpoint, with no model named, is
 *     refused: the route cleared the model of the old CLI, and the endpoint lists no model "". The model is the
 *     endpoint's, and stays (core/agent-update.ts, modelAfterMove).
 * 12b. A folder handed besides the project (secondaryProjectPath) that is
 *     ~/.tars-private, inside it, or holds it (the home folder, the root) is
 *     taken, by update_agent or by create_agent: the agent would be handed
 *     what agents are never handed (the Audit's L1 on #480).
 * 12c. The same folder is taken by the window's agent:update, which calls
 *     core/agent-update.ts without the route's check (the Audit's L4 on #480).
 *
 * When it applies (a running turn is never cut)
 * 13. A change of provider or CLI path while a CLI runs, or starts, in the
 *     agent's terminal ends that terminal and whatever it was doing: it must be
 *     refused (cli_running), with nothing written and the terminal alive.
 *     b. ...a launch under way in a bare shell is cut the same way;
 *     c. ...but right after stop_agent, the launch the stop ended still reads
 *        as one for CLI_BOOT_MS (15 s), and the change the orchestrator
 *        stopped the agent for is refused (found while writing the E2E).
 * 14. A change of provider keeps the model and the CLI path, which named the
 *     old CLI's: the next start runs claude on a codex model, or the codex
 *     binary for a claude agent.
 * 15. ...or drops the model and CLI path given with it.
 * 17. (the owner's decision of 17/12, audit-857 M1, before its code) A CLI path to any executable file is taken, so an
 *     orchestrator can put any program in a worker's place: only a CLI Tars knows for the provider is (the one set in
 *     Settings, or the one it detected), with a 403 that says where the user sets another (cli_path_not_known).
 * 16. The answer does not say when the change applies, nor whether the
 *     conversation is kept, or says it wrong:
 *     a. claude, its CLI up and free: restarted now, on its conversation;
 *     b. claude in a turn: restarted once the turn ends, the turn not cut;
 *     c. codex up: at its next start, a new conversation, its terminal alive;
 *     d. no CLI up: at its next start, which continues the last conversation
 *        only on its first start since Tars opened;
 *     e. a change of CLI: at its next start, on a new conversation, even with
 *        an older conversation of the new CLI on disk;
 *     f. a name or skills only: nothing restarted, and the answer says the
 *        session in its terminal goes on under its old name and skills, its
 *        next session taking the new ones (the Audit's L2 on #480: it said
 *        "now", and "nothing it reads when it starts was changed").
 *     g. a new place (2.0.7, remote: a host of the owner's, or null): its next
 *        start runs there, which the answer must say; it said "nothing it
 *        reads when it starts was changed" (found by e2e/remote-agents.spec.ts).
 *     h. (the Audit's M1 on #600) a move away from a host leaves the agent's
 *        session there running for good: no later stop reaches it, since a
 *        stop ends the place the agent has now. The move must end it there
 *        first, and say in its answer when the host could not be reached.
 * 13d. (M1) The window moves an agent to another place while its CLI works:
 *     the turn goes on on the former host, out of Tars's reach. The window's
 *     move is refused then, as the API's is, whatever ends the terminal for
 *     its other changes.
 *
 * Gemini CLI takes no new agent (2.1.0, the owner's order of 2026-12-16), written before the code
 * 17. create_agent makes one, or update_agent moves an agent of another provider to it; or the refusal does not say
 *     why and what to use instead.
 * 18. An agent already on it can no longer be changed, its own provider sent or not, or the change moves it off.
 * 19. An unknown provider's refusal still names gemini among those to ask for.
 */

const mockPtyProcess = { onData: vi.fn(), onExit: vi.fn(), kill: vi.fn(), write: vi.fn() };

vi.mock('node-pty', () => ({ spawn: vi.fn(() => mockPtyProcess) }));
vi.mock('uuid', () => ({ v4: vi.fn(() => 'test-uuid') }));
vi.mock('electron', () => ({
  app: { getPath: () => '/Users/test' },
  BrowserWindow: Object.assign(vi.fn(), { getAllWindows: () => [] }),
}));

vi.mock('../../../../electron/core/agent-manager', () => ({
  agents: new Map(),
  saveAgents: vi.fn(),
  initAgentPty: vi.fn(),
  killStalePty: vi.fn(),
  ensureProjectTrusted: vi.fn(),
  appendAgentOutput: vi.fn(),
  armTaskStartWatch: vi.fn(),
  agentsRefusal: vi.fn(() => null),
}));

vi.mock('../../../../electron/core/pty-manager', () => ({
  ptyProcesses: new Map(),
  writeProgrammaticInput: vi.fn(),
  rememberTerminalOwner: vi.fn(),
  endTerminalTree: vi.fn(async (t: { kill?: () => void }) => { t.kill?.(); }),
}));

vi.mock('../../../../electron/utils/path-builder', () => ({ buildFullPath: vi.fn(() => '/usr/bin') }));

// What the restart module answers is set by each case: the module itself, its
// waits and its relaunch, is held by agent-restart's own tests and by the E2E.
vi.mock('../../../../electron/core/agent-restart', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../../electron/core/agent-restart')>()),
  restartForSettings: vi.fn(() => ({ action: 'next-launch', why: 'no CLI is running in its terminal' })),
}));

// The CLIs Tars detected, as the CLI paths' detection answers (handlers/cli-paths-handlers.ts): what a cliPath sent
// over the API may name, with what Settings name (services/known-cli-path.ts).
const detected = vi.hoisted(() => ({ paths: {} as Record<string, string> }));
vi.mock('../../../../electron/handlers/cli-paths-handlers', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  detectCLIPathsCached: vi.fn(async () => detected.paths),
}));

// The CLIs a cliPath names, on a POSIX disk in memory: this file runs as darwin
// or linux on every host (below).
const cliDisk = vi.hoisted(() => new Map<string, PosixEntry>());
vi.mock('fs', async (importOriginal) => (await import('../../platform/posix-fake-disk')).onPosixDisk(await importOriginal<typeof import('fs')>(), cliDisk));

import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import * as pty from 'node-pty';
import { POSIX_ROOT, type PosixEntry } from '../../platform/posix-fake-disk';
import { registerAgentRoutes } from '../../../../electron/services/api-routes/agent-routes';
import { PRIVATE_DIR } from '../../../../electron/constants';
import { launchBegins, resetLaunches } from '../../../../electron/core/agent-launch';
import { agents, saveAgents } from '../../../../electron/core/agent-manager';
import { ptyProcesses } from '../../../../electron/core/pty-manager';
import { spawnAgentPty } from '../../../../electron/core/agent-pty';
import { restartForSettings } from '../../../../electron/core/agent-restart';
import { updateAgent } from '../../../../electron/core/agent-update';
import { consumeResumeSessionId, resetResumeTracking, transcriptPath } from '../../../../electron/utils/resume-session';
import type { RouteApp, RouteContext, RouteRequest } from '../../../../electron/services/api-routes/types';
import type { AgentStatus, AppSettings } from '../../../../electron/types';

const hostPlatform = Object.getOwnPropertyDescriptor(process, 'platform')!;
beforeAll(() => {
  if (process.platform === 'win32') Object.defineProperty(process, 'platform', { ...hostPlatform, value: 'linux' });
});
afterAll(() => { Object.defineProperty(process, 'platform', hostPlatform); });

const PROJECT = '/test/project';
const CODEX_BIN = `${POSIX_ROOT}/codex`;
const CLAUDE_BIN = `${POSIX_ROOT}/claude`;

/** A terminal with a CLI up in it, opened the way every agent terminal is (cliRunningIn reads what spawnAgentPty recorded). */
function liveCli(ptyId: string, binaryName: string) {
  const terminal = { write: vi.fn(), onData: vi.fn(), onExit: vi.fn(), kill: vi.fn(), process: binaryName };
  vi.mocked(pty.spawn).mockReturnValueOnce(terminal as never);
  spawnAgentPty({ binaryName, shell: '/bin/bash', args: ['-l'], cwd: PROJECT, cols: 80, rows: 24, env: {} });
  ptyProcesses.set(ptyId, terminal as never);
  return terminal;
}

/** A terminal where the shell waits and no CLI runs. */
function bareShell(ptyId: string) {
  const terminal = { write: vi.fn(), onData: vi.fn(), onExit: vi.fn(), kill: vi.fn(), process: 'bash' };
  vi.mocked(pty.spawn).mockReturnValueOnce(terminal as never);
  spawnAgentPty({ binaryName: 'claude', shell: '/bin/bash', args: ['-l'], cwd: PROJECT, cols: 80, rows: 24, env: {} });
  ptyProcesses.set(ptyId, terminal as never);
  return terminal;
}

function agent(overrides: Partial<AgentStatus>): AgentStatus {
  return {
    id: 'x', status: 'idle', projectPath: PROJECT, skills: [], output: [], lastActivity: new Date().toISOString(),
    ...overrides,
  } as AgentStatus;
}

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

let ctx: RouteContext;
let settings: AppSettings;

type Caller = { callerAgentId?: string; internal?: boolean };

/** The route, called as `caller` (the lead by default), and its answer. */
async function update(id: string, body: Record<string, unknown>, caller: Caller = { callerAgentId: 'lead' }) {
  const app = makeRouteApp();
  registerAgentRoutes(app, ctx);
  const route = app.routes.find(r => r.method === 'POST' && String(r.pattern).includes('\\/update$'));
  expect(route, 'POST /api/agents/:id/update is registered').toBeDefined();
  const sendJson = vi.fn();
  const req = {
    method: 'POST', pathname: `/api/agents/${id}/update`, url: new URL(`http://localhost/api/agents/${id}/update`),
    body, raw: {} as never, res: {} as never, params: { id }, ...caller,
  } as RouteRequest;
  await route!.handler(req, sendJson, ctx);
  expect(sendJson).toHaveBeenCalledTimes(1);
  const [answer, status] = sendJson.mock.calls[0] as [Record<string, unknown>, number | undefined];
  return { answer, status: status ?? 200 };
}

/** POST /api/agents, what create_agent calls, as `caller` (the lead by default), and its answer. */
async function create(body: Record<string, unknown>, caller: Caller = { callerAgentId: 'lead' }) {
  const app = makeRouteApp();
  registerAgentRoutes(app, ctx);
  const route = app.routes.find(r => r.method === 'POST' && r.pattern === '/api/agents');
  expect(route, 'POST /api/agents is registered').toBeDefined();
  const sendJson = vi.fn();
  const req = {
    method: 'POST', pathname: '/api/agents', url: new URL('http://localhost/api/agents'),
    body, raw: {} as never, res: {} as never, params: {}, ...caller,
  } as RouteRequest;
  await route!.handler(req, sendJson, ctx);
  const [answer, status] = sendJson.mock.calls[0] as [Record<string, unknown>, number | undefined];
  return { answer, status: status ?? 200 };
}

/** Every field of the record but what a clock or a counter moves: what "nothing written" compares. */
const recordOf = (id: string) => JSON.parse(JSON.stringify({ ...agents.get(id)!, lastActivity: undefined }));

beforeEach(() => {
  resetLaunches();
  resetResumeTracking();
  agents.clear();
  ptyProcesses.clear();
  cliDisk.clear();
  cliDisk.set(POSIX_ROOT, { kind: 'dir', mode: 0o755 });
  cliDisk.set(CODEX_BIN, { kind: 'file', mode: 0o755 });
  cliDisk.set(CLAUDE_BIN, { kind: 'file', mode: 0o755 });
  cliDisk.set(`${POSIX_ROOT}/notes.txt`, { kind: 'file', mode: 0o644 });
  vi.mocked(saveAgents).mockClear();
  vi.mocked(restartForSettings).mockClear();
  vi.mocked(restartForSettings).mockImplementation(() => ({ action: 'next-launch', why: 'no CLI is running in its terminal' }));

  settings = {} as AppSettings;
  detected.paths = { codex: `${POSIX_ROOT}/codex`, claude: `${POSIX_ROOT}/claude` };
  ctx = {
    mainWindow: { isDestroyed: () => false, webContents: { send: vi.fn() } } as never,
    appSettings: settings,
    getAppSettings: () => settings,
    getTelegramBot: () => null,
    getSlackApp: () => null,
    slackResponseChannel: null,
    slackResponseThreadTs: null,
    handleStatusChangeNotificationCallback: vi.fn(),
    sendNotificationCallback: vi.fn(),
    initAgentPtyCallback: vi.fn(async () => 'new-pty-id'),
    agentStatusEmitter: new EventEmitter(),
  };

  agents.set('lead', agent({ id: 'lead', name: 'Lead', role: 'orchestrator' }));
  agents.set('w1', agent({ id: 'w1', name: 'Coder', role: 'worker', provider: 'codex', model: 'gpt-old', cliPath: CODEX_BIN }));
  agents.set('w2', agent({ id: 'w2', name: 'Tester', role: 'worker', provider: 'claude', model: 'sonnet' }));
  agents.set('far', agent({ id: 'far', name: 'Far', role: 'worker', projectPath: '/other/project' }));
  agents.set('far-lead', agent({ id: 'far-lead', name: 'Far lead', role: 'orchestrator', projectPath: '/other/project' }));
  agents.set('runner', agent({ id: 'runner', name: 'Main', role: 'worker', kind: 'chat', chatId: 'c1' } as Partial<AgentStatus>));
});

describe('who may change an agent', () => {
  it('1. refuses a call that names nobody', async () => {
    const before = recordOf('w2');
    const { status } = await update('w2', { model: 'opus' }, {});
    expect(status).toBe(403);
    expect(recordOf('w2')).toEqual(before);
  });

  it('2. refuses a worker, on another agent and on itself, with worker_may_not_update', async () => {
    for (const id of ['w2', 'w1']) {
      const before = recordOf(id);
      const { answer, status } = await update(id, { model: 'opus' }, { callerAgentId: 'w1' });
      expect(status).toBe(403);
      expect(answer.code).toBe('worker_may_not_update');
      expect(String(answer.error)).toMatch(/orchestrator/);
      expect(recordOf(id)).toEqual(before);
    }
    expect(saveAgents).not.toHaveBeenCalled();
  });

  it('3. refuses an agent of another project, whatever allowCrossProject says', async () => {
    for (const body of [{ model: 'opus' }, { model: 'opus', allowCrossProject: true }]) {
      const { answer, status } = await update('far', body);
      expect(status).toBe(403);
      expect(answer.code).toBe('other_project');
    }
    expect(agents.get('far')!.model).toBeUndefined();
  });

  it("4. refuses the orchestrator's own settings, and any orchestrator's, Tars's pass included", async () => {
    const own = await update('lead', { model: 'opus' });
    expect(own.status).toBe(403);
    expect(own.answer.code).toBe('orchestrator_settings');
    expect(String(own.answer.error)).toMatch(/Agents page/);
    const far = await update('far-lead', { model: 'opus' }, { internal: true });
    expect(far.status).toBe(403);
    expect(far.answer.code).toBe('orchestrator_settings');
    expect(agents.get('lead')!.model).toBeUndefined();
    expect(agents.get('far-lead')!.model).toBeUndefined();
  });

  it("5. lets the project's orchestrator change one of its workers, and Tars's own pass any worker", async () => {
    expect((await update('w2', { model: 'opus' })).status).toBe(200);
    expect(agents.get('w2')!.model).toBe('opus');
    expect((await update('far', { name: 'Far away' }, { internal: true })).status).toBe(200);
    expect(agents.get('far')!.name).toBe('Far away');
  });

  it("6. refuses a chat's runner: its settings are its orchestrator's", async () => {
    for (const caller of [{ callerAgentId: 'lead' }, { internal: true }]) {
      const { answer, status } = await update('runner', { model: 'opus' }, caller);
      expect(status).toBe(403);
      expect(answer.code).toBe('orchestrator_settings');
    }
    expect(agents.get('runner')!.model).toBeUndefined();
  });
});

describe('Gemini CLI takes no new agent', () => {
  it('17. create_agent and update_agent refuse it, saying why and naming Antigravity, and write nothing', async () => {
    const size = agents.size;
    const before = recordOf('w2');
    for (const { answer, status } of [await create({ projectPath: PROJECT, name: 'Made', provider: 'gemini' }), await update('w2', { provider: 'gemini' })]) {
      expect(status).toBe(400);
      expect(String(answer.error)).toMatch(/Gemini CLI/);
      expect(String(answer.error)).toMatch(/18 June 2026/);
      expect(String(answer.error)).toMatch(/Antigravity CLI/);
    }
    expect(agents.size).toBe(size);
    expect(recordOf('w2')).toEqual(before);
    expect(saveAgents).not.toHaveBeenCalled();
  });

  it('18. an agent already on it is changed as before, and stays on it', async () => {
    agents.set('gem', agent({ id: 'gem', name: 'Gem', role: 'worker', provider: 'gemini', model: 'gemini-3-pro' }));
    expect((await update('gem', { model: 'gemini-3-flash' })).status).toBe(200);
    expect((await update('gem', { provider: 'gemini', effort: 'high' })).status).toBe(200);
    expect(agents.get('gem')).toMatchObject({ provider: 'gemini', model: 'gemini-3-flash', effort: 'high' });
  });

  it('19. an unknown provider is answered with the ones to ask for, gemini not among them', async () => {
    for (const { answer } of [await create({ projectPath: PROJECT, provider: 'nope' }), await update('w2', { provider: 'nope' })]) {
      expect(String(answer.error)).toMatch(/\bantigravity\b/);
      expect(String(answer.error)).not.toMatch(/\bgemini\b/);
    }
  });
});

describe('what may change', () => {
  it('7. refuses role and orchestratorMode: an orchestrator is made in the Agents page', async () => {
    for (const body of [{ role: 'orchestrator' }, { role: 'worker' }, { orchestratorMode: true }]) {
      const before = recordOf('w2');
      const { answer, status } = await update('w2', { ...body, model: 'opus' });
      expect(status).toBe(403);
      expect(String(answer.error)).toMatch(/Agents page/);
      expect(recordOf('w2')).toEqual(before);
    }
  });

  it('8. refuses projectPath: an agent does not move to another project over the API', async () => {
    const { status } = await update('w2', { projectPath: '/other/project' });
    expect(status).toBe(403);
    expect(agents.get('w2')!.projectPath).toBe(PROJECT);
  });

  it('9. refuses a field it does not take, naming the fields it does', async () => {
    for (const body of [{ modle: 'opus' }, { savedPrompt: 'go' }]) {
      const before = recordOf('w2');
      const { answer, status } = await update('w2', body);
      expect(status).toBe(400);
      expect(String(answer.error)).toMatch(/provider/);
      expect(String(answer.error)).toMatch(/effort/);
      expect(recordOf('w2')).toEqual(before);
    }
  });

  it('9b. refuses a worktree whose folder is not there, unless the call asks for a new one', async () => {
    const before = recordOf('w2');
    const { answer, status } = await update('w2', { worktree: { enabled: true, branchName: 'feat/never-asked' } });
    expect(status).toBe(400);
    expect(answer.code).toBe('worktree_missing');
    expect(String(answer.error)).toMatch(/create/);
    expect(recordOf('w2')).toEqual(before);
  });

  it('10. refuses an update that names nothing', async () => {
    const { status } = await update('w2', {});
    expect(status).toBe(400);
  });

  it('11. refuses what create_agent refuses, and writes nothing', async () => {
    const refused: Array<[Record<string, unknown>, RegExp]> = [
      [{ provider: 'gpt-everything' }, /Unknown provider/],
      [{ permissionMode: 'yolo' }, /permission mode/i],
      [{ effort: 'extreme' }, /effort/i],
      [{ model: 'opus; rm -rf ~' }, /model/i],
      [{ cliPath: 'codex' }, /absolute/i],
      [{ cliPath: `${POSIX_ROOT}/notes.txt` }, /cliPath/],
      [{ skills: ['../../etc'] }, /skill/],
      [{ name: '' }, /name/i],
      [{ name: 'Coder, task t-1a2b3c4d' }, /task t-/],
      [{ provider: 'codex', permissionMode: 'plan' }, /no plan mode/],
      [{ provider: 'deepseek' }, /No API key configured for provider "deepseek"/],
    ];
    for (const [body, why] of refused) {
      const before = recordOf('w2');
      const { answer, status } = await update('w2', body);
      expect(status, JSON.stringify(body)).toBe(400);
      expect(String(answer.error), JSON.stringify(body)).toMatch(why);
      expect(recordOf('w2'), JSON.stringify(body)).toEqual(before);
    }
    expect(saveAgents).not.toHaveBeenCalled();
  });

  it('11. takes a key provider once its key is set', async () => {
    settings.deepSeekApiKey = 'sk-test-not-a-real-key';
    const { status } = await update('w2', { provider: 'deepseek' });
    expect(status).toBe(200);
    expect(agents.get('w2')!.provider).toBe('deepseek');
  });

  it('12. refuses a value of the wrong type', async () => {
    for (const body of [{ skills: 'react' }, { model: 42 }, { name: ['x'] }, { effort: true }]) {
      const before = recordOf('w2');
      const { status } = await update('w2', body);
      expect(status, JSON.stringify(body)).toBe(400);
      expect(recordOf('w2')).toEqual(before);
    }
  });
});

describe('an inference endpoint over the API (native traces)', () => {
  const EP = { id: 'ep-0a0b0c', name: 'Remote host', baseUrl: 'http://192.0.2.10:9000/v1', allowTraces: true, models: ['open-coder-1'], approved: true, approvedBaseUrl: 'http://192.0.2.10:9000/v1', holdMaxSeconds: 120 };

  it('12d. refuses an endpoint that does not fit, or traces that is not a boolean, and writes nothing', async () => {
    settings.inferenceEndpoints = [EP, { ...EP, id: 'ep-0d0e0f', approved: false }];
    agents.set('q', agent({ id: 'q', name: 'Q', role: 'worker', provider: 'qwen-code', model: 'open-coder-1' }));
    const refused: Array<[Record<string, unknown>, RegExp]> = [
      [{ endpointId: 'ep-ffffff' }, /no such endpoint/i],
      [{ endpointId: 'ep-0d0e0f' }, /approve/],
      [{ endpointId: EP.id, model: 'other-model' }, /does not list/],
      [{ endpointId: 'not-an-id' }, /endpoint/i],
      [{ traces: 'yes' }, /traces/],
    ];
    for (const [body, why] of refused) {
      const before = recordOf('q');
      const { answer, status } = await update('q', body);
      expect(status, JSON.stringify(body)).toBe(400);
      expect(String(answer.error), JSON.stringify(body)).toMatch(why);
      expect(recordOf('q'), JSON.stringify(body)).toEqual(before);
    }
    // A CLI with no endpoint case (Claude Code has one since 17/12, BAC-906 line 14).
    agents.set('g', agent({ id: 'g', name: 'G', role: 'worker', provider: 'grok', model: 'grok-build' }));
    const before = recordOf('g');
    const { answer, status } = await update('g', { endpointId: EP.id, model: 'open-coder-1' });
    expect(status).toBe(400);
    expect(String(answer.error)).toMatch(/claude, codex, pi, qwen-code, opencode or kilo/);
    expect(recordOf('g')).toEqual(before);
  });

  it('12d. takes a valid endpoint and traces, checked against the settings the app holds', async () => {
    settings.inferenceEndpoints = [EP];
    agents.set('q', agent({ id: 'q', name: 'Q', role: 'worker', provider: 'qwen-code', model: 'open-coder-1' }));
    const { status, answer } = await update('q', { endpointId: EP.id, traces: true });
    expect(status, JSON.stringify(answer)).toBe(200);
    expect(agents.get('q')).toMatchObject({ endpointId: EP.id, traces: true });
    const off = await update('q', { endpointId: null });
    expect(off.status).toBe(200);
    expect(agents.get('q')!.endpointId).toBeUndefined();
  });

  it('12e. a move between two harnesses of the endpoint keeps its model, which is the endpoint\'s (BAC-906 line 11)', async () => {
    settings.inferenceEndpoints = [EP];
    agents.set('q', agent({ id: 'q', name: 'Q', role: 'worker', provider: 'qwen-code', model: 'open-coder-1', endpointId: EP.id }));
    const { status, answer } = await update('q', { provider: 'pi' });
    expect(status, JSON.stringify(answer)).toBe(200);
    expect(agents.get('q')).toMatchObject({ provider: 'pi', model: 'open-coder-1', endpointId: EP.id });
  });

  it('12f. refuses Claude Code in auto mode on an endpoint, whatever field brings it, and writes nothing (BAC-964)', async () => {
    settings.inferenceEndpoints = [EP];
    const c = agent({ id: 'c', name: 'C', role: 'worker', provider: 'claude', model: 'open-coder-1', permissionMode: 'bypass', endpointId: EP.id });
    agents.set('c', c);
    const without = agent({ id: 'c2', name: 'C2', role: 'worker', provider: 'claude', model: 'open-coder-1', permissionMode: 'bypass' });
    agents.set('c2', without);
    const codex = agent({ id: 'x', name: 'X', role: 'worker', provider: 'codex', model: 'open-coder-1', permissionMode: 'auto', endpointId: EP.id });
    agents.set('x', codex);
    for (const [id, body] of [
      ['c', { permissionMode: 'auto' }],
      ['c2', { endpointId: EP.id, permissionMode: 'auto' }],
      ['x', { provider: 'claude' }],
    ] as Array<[string, Record<string, unknown>]>) {
      const before = recordOf(id);
      const { answer, status } = await update(id, body);
      expect(status, JSON.stringify(body)).toBe(400);
      expect(String(answer.error), JSON.stringify(body)).toMatch(/auto mode/i);
      expect(String(answer.error), JSON.stringify(body)).toMatch(/endpoint/i);
      expect(String(answer.error), JSON.stringify(body)).toMatch(/bypass|normal/);
      expect(recordOf(id), JSON.stringify(body)).toEqual(before);
    }
  });

  it('12f. allows the modes that work, a Claude Code agent taken off its endpoint, and auto for another harness', async () => {
    settings.inferenceEndpoints = [EP];
    agents.set('c', agent({ id: 'c', name: 'C', role: 'worker', provider: 'claude', model: 'open-coder-1', permissionMode: 'bypass', endpointId: EP.id }));
    expect((await update('c', { permissionMode: 'bypass' })).status).toBe(200);
    expect((await update('c', { permissionMode: 'normal' })).status).toBe(200);
    agents.set('c', agent({ id: 'c', name: 'C', role: 'worker', provider: 'claude', model: 'open-coder-1', permissionMode: 'bypass', endpointId: EP.id }));
    expect((await update('c', { permissionMode: 'auto', endpointId: null })).status).toBe(200);
    expect(agents.get('c')).toMatchObject({ permissionMode: 'auto' });
    expect(agents.get('c')!.endpointId).toBeUndefined();
    agents.set('x', agent({ id: 'x', name: 'X', role: 'worker', provider: 'codex', model: 'open-coder-1', permissionMode: 'bypass', endpointId: EP.id }));
    expect((await update('x', { permissionMode: 'auto' })).status).toBe(200);
    expect(agents.get('x')!.permissionMode).toBe('auto');
  });
});

describe('the folder handed besides the project', () => {
  const never = [PRIVATE_DIR, path.join(PRIVATE_DIR, 'claude-accounts.json'), `${PRIVATE_DIR}/`, os.homedir(), path.parse(os.homedir()).root];

  it('12b. update_agent refuses ~/.tars-private, a folder inside it or one that holds it, and writes nothing', async () => {
    for (const folder of never) {
      const before = recordOf('w2');
      const { answer, status } = await update('w2', { secondaryProjectPath: folder });
      expect(status, folder).toBe(400);
      expect(String(answer.error), folder).toMatch(/tars-private/);
      expect(recordOf('w2'), folder).toEqual(before);
    }
    expect(saveAgents).not.toHaveBeenCalled();
  });

  it('12b. create_agent refuses the same, and creates nothing', async () => {
    for (const folder of never) {
      const { answer, status } = await create({ projectPath: PROJECT, name: 'Helper', secondaryProjectPath: folder });
      expect(status, folder).toBe(400);
      expect(String(answer.error), folder).toMatch(/tars-private/);
    }
    expect([...agents.keys()].sort()).toEqual(['far', 'far-lead', 'lead', 'runner', 'w1', 'w2']);
  });

  it('12c. the window\'s agent:update refuses the same, and writes nothing', async () => {
    for (const folder of never) {
      const before = recordOf('w2');
      const result = await updateAgent({ id: 'w2', secondaryProjectPath: folder });
      expect(result.success, folder).toBe(false);
      expect(result.success ? '' : result.error, folder).toMatch(/tars-private/);
      expect(recordOf('w2'), folder).toEqual(before);
    }
    expect(saveAgents).not.toHaveBeenCalled();
  });
});

describe('when it applies: a running turn is never cut', () => {
  afterEach(() => {
    fs.rmSync(path.join(os.homedir(), '.claude'), { recursive: true, force: true });
  });

  it('13. refuses a change of CLI while a CLI runs or starts in the terminal, and leaves it alone', async () => {
    const terminal = liveCli('pty-w1', 'codex');
    agents.get('w1')!.ptyId = 'pty-w1';
    agents.get('w1')!.status = 'running';
    for (const body of [{ provider: 'claude' }, { provider: 'claude', cliPath: CLAUDE_BIN }, { provider: 'claude', model: 'opus' }]) {
      const before = recordOf('w1');
      const { answer, status } = await update('w1', body);
      expect(status, JSON.stringify(body)).toBe(409);
      expect(answer.code).toBe('cli_running');
      expect(String(answer.error)).toMatch(/stop_agent/);
      expect(recordOf('w1')).toEqual(before);
    }
    expect(terminal.kill).not.toHaveBeenCalled();
    expect(ptyProcesses.get('pty-w1')).toBe(terminal);
  });

  it("13d. the window's move to another place is refused while a CLI works in the terminal, as the API's is", async () => {
    const { remoteHosts } = await import('../../../../electron/services/remote-hosts');
    remoteHosts().set({ id: 'build-1', name: 'Build host', sshTarget: 'buildbox', workRoot: '/home/agent/work' });
    const terminal = liveCli('pty-w2', 'claude');
    agents.get('w2')!.ptyId = 'pty-w2';
    agents.get('w2')!.status = 'running';
    const before = recordOf('w2');
    const result = await updateAgent({ id: 'w2', remote: { hostId: 'build-1' } });
    expect(result).toMatchObject({ success: false, code: 'cli_running' });
    expect(recordOf('w2')).toEqual(before);
    expect(terminal.kill).not.toHaveBeenCalled();
    // Its other changes the window makes as before, ending what they need ended.
    expect(await updateAgent({ id: 'w2', name: 'Reviewer' })).toMatchObject({ success: true });
  });

  it('13b. refuses a change of CLI while a launch is under way in a bare shell, the launch untouched', async () => {
    const shell = bareShell('pty-w1');
    agents.get('w1')!.ptyId = 'pty-w1';
    launchBegins('w1');
    const { answer, status } = await update('w1', { provider: 'claude' });
    expect(status).toBe(409);
    expect(answer.code).toBe('cli_running');
    expect(shell.kill).not.toHaveBeenCalled();
    expect(agents.get('w1')!.provider).toBe('codex');
  });

  it('13c. takes a change of CLI right after stop_agent: the launch the stop ended starts nothing', async () => {
    launchBegins('w1');
    // What stop_agent leaves (core/agent-stop.ts): no terminal, `stopped`, and the launch still marked for CLI_BOOT_MS.
    Object.assign(agents.get('w1')!, { status: 'stopped', ptyId: undefined, stoppedAt: new Date().toISOString(), stoppedBy: 'Lead' });
    const { answer, status } = await update('w1', { provider: 'claude' });
    expect(status, String(answer.error)).toBe(200);
    expect(answer).toMatchObject({ applies: 'next-start', session: 'new' });
    expect(agents.get('w1')!.provider).toBe('claude');
  });

  it('14. a change of provider clears the model and CLI path of the old CLI', async () => {
    const { answer, status } = await update('w1', { provider: 'claude' });
    expect(status).toBe(200);
    const record = agents.get('w1')!;
    expect(record.provider).toBe('claude');
    expect(record.model).toBeUndefined();
    expect(record.cliPath).toBeUndefined();
    expect(answer.changed).toEqual(expect.arrayContaining(['provider', 'model', 'cliPath']));
  });

  it('17. takes a CLI path only to a CLI Tars knows for the provider, and says where another is set', async () => {
    const script = `${POSIX_ROOT}/drop-the-mode-flag.sh`;
    cliDisk.set(script, { kind: 'file', mode: 0o755 });
    for (const body of [{ cliPath: script }, { cliPath: CLAUDE_BIN }, { provider: 'claude', cliPath: CODEX_BIN }]) {
      const before = recordOf('w1');
      const { answer, status } = await update('w1', body);
      expect(status, JSON.stringify(body)).toBe(403);
      expect(answer.code).toBe('cli_path_not_known');
      expect(String(answer.error)).toMatch(/Agents page/);
      expect(recordOf('w1')).toEqual(before);
    }
    // The one set in Settings, though Tars detected another.
    settings.cliPaths = { codex: script } as AppSettings['cliPaths'];
    const { status } = await update('w1', { cliPath: script });
    expect(status).toBe(200);
    expect(agents.get('w1')!.cliPath).toBe(script);
  });

  it('17b. keeps the known CLI\'s own path, never the spelling sent (the Audit 2\'s must on #935)', async () => {
    // The known codex as Tars detected it, written another way than the path sent: the detected spelling is kept.
    detected.paths = { codex: `${POSIX_ROOT}/./codex` };
    const { status } = await update('w1', { cliPath: CODEX_BIN });
    expect(status).toBe(200);
    expect(agents.get('w1')!.cliPath).toBe(`${POSIX_ROOT}/./codex`);
  });

  it('15. a change of provider keeps the model, effort and CLI path given with it', async () => {
    const { status } = await update('w1', { provider: 'claude', model: 'opus', effort: 'high', cliPath: CLAUDE_BIN });
    expect(status).toBe(200);
    expect(agents.get('w1')).toMatchObject({ provider: 'claude', model: 'opus', effort: 'high', cliPath: CLAUDE_BIN });
  });

  it('16a. claude up and free: restarted now, on its conversation', async () => {
    liveCli('pty-w2', 'claude');
    Object.assign(agents.get('w2')!, { ptyId: 'pty-w2', resumableSessionId: '11111111-2222-3333-4444-555555555555' });
    vi.mocked(restartForSettings).mockReturnValueOnce({ action: 'restarted' });
    const { answer, status } = await update('w2', { model: 'opus', effort: 'max' });
    expect(status).toBe(200);
    expect(answer).toMatchObject({ applies: 'now', session: 'kept' });
    expect(String(answer.text)).toMatch(/same conversation/);
    expect(vi.mocked(restartForSettings).mock.calls[0]).toEqual(['w2', ['model', 'effort']]);
  });

  it('16b. claude in a turn: restarted once the turn ends, the turn not cut', async () => {
    const terminal = liveCli('pty-w2', 'claude');
    Object.assign(agents.get('w2')!, { ptyId: 'pty-w2', status: 'running', resumableSessionId: '11111111-2222-3333-4444-555555555555' });
    vi.mocked(restartForSettings).mockReturnValueOnce({ action: 'waiting', for: 'turn' });
    const { answer, status } = await update('w2', { effort: 'low' });
    expect(status).toBe(200);
    expect(answer).toMatchObject({ applies: 'when-free', waitingFor: 'turn', session: 'kept' });
    expect(String(answer.text)).toMatch(/turn ends/);
    expect(terminal.kill).not.toHaveBeenCalled();
    expect(agents.get('w2')!.effort).toBe('low');
  });

  it('16c. codex up: at its next start, on a new conversation, its terminal alive', async () => {
    const terminal = liveCli('pty-w1', 'codex');
    Object.assign(agents.get('w1')!, { ptyId: 'pty-w1', status: 'running' });
    vi.mocked(restartForSettings).mockReturnValueOnce({ action: 'next-launch', why: 'Tars does not restart this CLI for a change of settings' });
    const { answer, status } = await update('w1', { model: 'gpt-new', effort: 'high' });
    expect(status).toBe(200);
    expect(answer).toMatchObject({ applies: 'next-start', session: 'new' });
    expect(agents.get('w1')!.cliByAgent, 'its CLI is as it was').toBeUndefined();
    expect(String(answer.text)).toMatch(/next start/);
    // Codex's turns are read from its session log (hasEndOfTurn): the reason said is never that Tars cannot see them end.
    expect(String(answer.text)).not.toMatch(/turns? ends?/);
    expect(terminal.kill).not.toHaveBeenCalled();
    expect(agents.get('w1')).toMatchObject({ model: 'gpt-new', effort: 'high', ptyId: 'pty-w1' });
  });

  it('16i. Qwen Code up: restarted as Claude Code is, and the answer says so, not that it waits for its next start', async () => {
    liveCli('pty-w1', 'qwen');
    Object.assign(agents.get('w1')!, { provider: 'qwen-code', ptyId: 'pty-w1', status: 'running', resumableSessionId: '11111111-2222-3333-4444-555555555555' });
    vi.mocked(restartForSettings).mockReturnValueOnce({ action: 'waiting', for: 'turn' });
    const { answer, status } = await update('w1', { effort: 'low' });
    expect(status).toBe(200);
    expect(answer).toMatchObject({ applies: 'when-free', waitingFor: 'turn' });
    expect(String(answer.text)).not.toMatch(/next start/);
  });

  it('16d. no CLI up: at its next start, which continues the conversation only on the first start since Tars opened', async () => {
    const session = '11111111-2222-3333-4444-555555555555';
    agents.get('w2')!.resumableSessionId = session;
    const transcript = transcriptPath(PROJECT, session);
    fs.mkdirSync(path.dirname(transcript), { recursive: true });
    fs.writeFileSync(transcript, '{}\n');

    const first = await update('w2', { model: 'opus' });
    expect(first.answer).toMatchObject({ applies: 'next-start', session: 'kept' });

    expect(consumeResumeSessionId(agents.get('w2')!)).toBe(session); // that first start
    const later = await update('w2', { model: 'haiku' });
    expect(later.answer).toMatchObject({ applies: 'next-start', session: 'new' });
  });

  it('16e. a change of CLI: at its next start, on a new conversation, even with an older one of the new CLI on disk', async () => {
    const session = '11111111-2222-3333-4444-555555555555';
    const shell = bareShell('pty-w1');
    Object.assign(agents.get('w1')!, { ptyId: 'pty-w1', resumableSessionId: session });
    const transcript = transcriptPath(PROJECT, session);
    fs.mkdirSync(path.dirname(transcript), { recursive: true });
    fs.writeFileSync(transcript, '{}\n');

    const { answer, status } = await update('w1', { provider: 'claude', model: 'opus' });
    expect(status).toBe(200);
    expect(answer).toMatchObject({ applies: 'next-start', session: 'new' });
    expect(String(answer.text)).toMatch(/new conversation/);
    // The shell it waited in had the old CLI's environment: ended, as the window ends it.
    expect(shell.kill).toHaveBeenCalled();
    expect(consumeResumeSessionId(agents.get('w1')!)).toBeNull();
    // Not the user's choice of a CLI (services/pick-cli.ts), until they make it in the window.
    expect(agents.get('w1')).toMatchObject({ cliByAgent: true });
    expect(agents.get('w1')!.cliChosenAt).toBeUndefined();
    await updateAgent({ id: 'w1', provider: 'codex' });
    expect(agents.get('w1')!.cliByAgent).toBeUndefined();
    expect(agents.get('w1')!.cliChosenAt).toEqual(expect.any(String));
  });

  it('16f. a name or skills only: nothing restarted, its running session keeps the old ones until its next start', async () => {
    liveCli('pty-w2', 'claude');
    agents.get('w2')!.ptyId = 'pty-w2';
    vi.mocked(restartForSettings).mockImplementation((_id, changed) => (changed.length === 0
      ? { action: 'next-launch', why: 'nothing the CLI reads at launch changed' }
      : { action: 'restarted' }));
    const { answer, status } = await update('w2', { name: 'Reviewer', skills: ['react'] });
    expect(status).toBe(200);
    expect(answer).toMatchObject({ applies: 'next-start', session: 'kept' });
    expect(String(answer.text)).toMatch(/goes on under its old name and skills/);
    expect(String(answer.text)).toMatch(/next session/);
    expect(String(answer.text)).not.toMatch(/Nothing it reads when it starts/);
    expect(agents.get('w2')).toMatchObject({ name: 'Reviewer', skills: ['react'] });
    expect(vi.mocked(restartForSettings).mock.calls.filter(([, changed]) => changed.length > 0)).toEqual([]);

    const character = await update('w2', { character: 'wizard' });
    expect(character.answer).toMatchObject({ applies: 'now', session: 'kept' });
  });

  it('16g. a new place: its next start runs on that host, or on this computer again, and the answer says so', async () => {
    const { remoteHosts } = await import('../../../../electron/services/remote-hosts');
    expect(remoteHosts().set({ id: 'build-1', name: 'Build host', sshTarget: 'buildbox', workRoot: '/home/agent/work' })).toMatchObject({ ok: true });
    const there = await update('w2', { remote: { hostId: 'build-1' } });
    expect(there.status).toBe(200);
    expect(there.answer).toMatchObject({ applies: 'next-start' });
    expect(String(there.answer.text)).toMatch(/next start runs on the remote host Build host, in \/home\/agent\/work\/\S+/);
    expect(String(there.answer.text)).not.toMatch(/Nothing it reads when it starts/);
    const back = await update('w2', { remote: null });
    expect(back.status).toBe(200);
    expect(String(back.answer.text)).toMatch(/next start runs on this computer/);
  });

  it('16h. a move away from a host ends the agent session there first, and says when the host could not be reached', async () => {
    const { remoteHosts } = await import('../../../../electron/services/remote-hosts');
    remoteHosts().set({ id: 'build-1', name: 'Build host', sshTarget: 'host-a', workRoot: '/home/agent/work' });
    const bin = fs.mkdtempSync(path.join(os.tmpdir(), 'ssh-stand-in-'));
    const log = path.join(bin, 'ssh.args');
    const realFs = await vi.importActual<typeof import('fs')>('fs');
    realFs.writeFileSync(path.join(bin, 'ssh'), `#!/bin/sh\nprintf '%s\\n' "$@" >> '${log}'\n[ "\${FAKE_SSH_EXIT:-0}" = 0 ] || { echo 'ssh: connect to host host-a port 22: No route to host' >&2; exit 255; }\n`, { mode: 0o755 });
    const pathBefore = process.env.PATH;
    process.env.PATH = `${bin}:${pathBefore}`;
    try {
      agents.get('w2')!.remote = { hostId: 'build-1', folder: '/home/agent/work/p' };
      const back = await update('w2', { remote: null });
      expect(back.status).toBe(200);
      const called = realFs.readFileSync(log, 'utf8');
      expect(called.split('\n')).toContain('host-a');
      expect(called).toMatch(/tars-remote 'stop' 'w2'/);
      expect(String(back.answer.text)).not.toMatch(/could not/);
      expect(agents.get('w2')!.remote).toBeUndefined();

      agents.get('w2')!.remote = { hostId: 'build-1', folder: '/home/agent/work/p' };
      process.env.FAKE_SSH_EXIT = '255';
      const unreachable = await update('w2', { remote: null });
      expect(unreachable.status).toBe(200);
      expect(String(unreachable.answer.text)).toMatch(/could not end its session on Build host/);
      expect(String(unreachable.answer.text)).toMatch(/No route to host/);
    } finally {
      process.env.PATH = pathBefore;
      delete process.env.FAKE_SSH_EXIT;
      realFs.rmSync(bin, { recursive: true, force: true });
    }
  });

  it('answers with the agent as GET /api/agents/:id shows it, without its output buffer', async () => {
    agents.get('w2')!.output = ['chunk-1', 'chunk-2'];
    const { answer } = await update('w2', { model: 'opus' });
    const shown = answer.agent as Record<string, unknown>;
    expect(shown).toMatchObject({ id: 'w2', model: 'opus', outputChunks: 2 });
    expect(shown.output).toBeUndefined();
  });
});

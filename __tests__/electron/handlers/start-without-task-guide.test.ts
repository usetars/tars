import { describe, it, expect, vi, beforeEach, afterEach, beforeAll, afterAll } from 'vitest';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { EventEmitter } from 'node:events';

/**
 * How Tars works (services/agent-guide.ts) reaches a CLI without Claude's
 * SessionStart hook that the window's launcher starts with no task: Start from
 * the Dashboard or the Agents page, autostart, a restart, a wake. The Audit's
 * N1 on #448 (head 8e7c000c): the launcher gave such a start the section as its
 * prompt, so `opencode run '<section>'` and `amp -x '<section>'` ran one turn
 * and exited instead of opening their screen, and codex, gemini, grok and pi
 * started a turn nobody asked for while Tars showed them idle.
 *
 * How this can fail, written before the code:
 * 1. a start without a task hands the CLI a prompt: the section, the project's
 *    memory, or the skills line alone (six providers wrapped an empty prompt in
 *    "[IMPORTANT: Use these skills ...]" before 2.0.4), and the CLI runs a turn,
 *    or runs once and exits;
 * 2. such a session never learns how Tars works, nor its memory: nothing gives
 *    it the section afterwards;
 * 3. it gets the section with every message Tars types in, not with the first
 *    one only;
 * 4. the section is typed in on its own, as a message of its own, and starts the
 *    turn nobody asked for after all, rather than going in with the first task;
 * 5. it goes in under the sender's line, as if the sender had written it, or
 *    the message loses its sender's line;
 * 6. a start with a task gets the section in its command and then again with
 *    the first message typed into that session;
 * 7. a claude agent, whose bootstrap carries the section, is given it by either
 *    path;
 * 8. a message that never went in (withdrawn, or dropped because the CLI is
 *    gone) uses it up, and the next one that does go in goes without it.
 * 9. (the Audit's L-B and QA's L1 on #448, written before the fix) a CLI
 *    launched again into a terminal that still owes the section, as a bot does
 *    with launchIntoTerminal, the section in its own command: the next message
 *    typed in carries the section a second time, with the memory as it was at
 *    the first start.
 * 10. (the Audit's M1 on #465, written before the fix) the session never told
 *    whose it is: no line of what Tars gives it names the agent, so codex's
 *    session log, which Tars binds to an agent only on evidence, has none in
 *    its first message, and on Windows, where the codex holding a file cannot
 *    be read, no session of an agent started from the window is ever its own.
 *    The first message typed in, or the command of a start with a task, says
 *    it once: Tars's identity line, `(id <agent id>)`, as spawnAgentSession's.
 * 11. (19/10, a gemini agent's first delegated task, written before the fix)
 *    Tars's words typed ahead of the sender's line push that line out of the
 *    prompt's start: a CLI whose hooks report the prompt (gemini's BeforeAgent,
 *    its first 200 bytes) never shows whose task the turn is, nor its id, and
 *    the task is filed as nobody's, its asker answered 404.
 * 13. (22/12, the first request of a real Qwen Code 0.25.2, then the Audit's B1 on #1014, written before the fixes) Qwen
 *    Code is given it twice: by Tars, in its command or with its first message, and by its own SessionStart hook, which
 *    asks Tars for the same text. Started from the window without a task, with one, or by the local API for a
 *    delegated task.
 * 14. (the same day) a lead on Qwen Code, told once by its hook, is not told how to have tasks run at once on a CLI that
 *    makes its calls one at a time; or a lead on Claude Code, which does not, is.
 * 15. (the same day, written before the fix) nobody gives it: Tars left it to Qwen Code's hook, which did not run, or
 *    whose answer that version does not read.
 * 16. the hook is told nothing for good: a conversation begun later in the same terminal (/clear, a compaction) starts
 *    without its role.
 * 17. what Tars put in a prompt silences the hook of the agent moved to Claude Code, which has nothing but its hook.
 * 18. a first turn that took none of it (a slash command that is a prompt) lets the hook speak while the text is still
 *    owed to the next message: /clear, then that message, and it is there twice.
 *
 * 12. (22/12, BAC-1054, written after the fix and shown red on the code before it) the first message is typed by a
 *    person, in the window: it carries none of this, on any of these CLIs.
 *
 * And the guide route (the Audit's L-A on #448): GET /api/guide?topic=project-folder
 * says why a project's folder could not be made, and so does the section
 * agentGuideSection writes, rather than blaming the project's path.
 *
 * The handlers here are the real ones (registered with registerIpcHandlers), as
 * are initAgentPty, spawnAgentPty, the writer and the dispatch route; only
 * node-pty is replaced, by a terminal that records what is typed into it and
 * whose foreground can be set the way node-pty reports it.
 */

const { codexBin, tmpHome } = vi.hoisted(() => ({
  /** Where a stand-in codex is, first on the PATH Tars builds: never the codex of the machine running the suite. */
  codexBin: process.getBuiltinModule('node:path').join(process.getBuiltinModule('node:os').tmpdir(), `tars-start-no-task-codex-${process.pid}-${Date.now()}`),
  tmpHome: process.getBuiltinModule('node:path').join(process.getBuiltinModule('node:os').tmpdir(), `tars-start-no-task-${process.pid}-${Date.now()}`),
}));

type FakePty = {
  pid: number;
  process: string;
  write: ReturnType<typeof vi.fn>;
  kill: ReturnType<typeof vi.fn>;
  resize: ReturnType<typeof vi.fn>;
  onData: ReturnType<typeof vi.fn>;
  onExit: ReturnType<typeof vi.fn>;
};

const spawned = vi.hoisted(() => [] as FakePty[]);

vi.mock('os', async (importOriginal) => {
  const actual = await importOriginal<typeof import('os')>();
  return { ...actual, homedir: () => tmpHome, default: { ...actual, homedir: () => tmpHome } };
});
vi.mock('../../../electron/utils/path-builder', () => ({ buildFullPath: () => `${codexBin}:${process.env.PATH}` }));
vi.mock('node-pty', () => ({
  spawn: vi.fn((file: string): FakePty => {
    const terminal: FakePty = {
      pid: 5252 + spawned.length,
      process: file,
      write: vi.fn(),
      kill: vi.fn(),
      resize: vi.fn(),
      onData: vi.fn(),
      onExit: vi.fn(),
    };
    spawned.push(terminal);
    return terminal;
  }),
}));
vi.mock('electron-updater', () => ({
  autoUpdater: {
    autoDownload: false, autoInstallOnAppQuit: true,
    on: vi.fn(), checkForUpdates: vi.fn(), downloadUpdate: vi.fn(), quitAndInstall: vi.fn(),
  },
}));
vi.mock('electron', () => ({
  app: {
    getPath: () => tmpHome, getAppPath: () => process.cwd(), isPackaged: false,
    getVersion: () => '2.0.4', getName: () => 'Tars', on: vi.fn(), whenReady: vi.fn(),
  },
  BrowserWindow: Object.assign(vi.fn(), { getAllWindows: () => [] }),
  Notification: vi.fn(),
  ipcMain: { handle: (channel: string, handler: unknown) => { handlers.set(channel, handler as Handler); } },
  protocol: { handle: vi.fn(), registerSchemesAsPrivileged: vi.fn() },
  shell: { openExternal: vi.fn() },
  dialog: { showOpenDialog: vi.fn() },
}));
vi.mock('../../../electron/utils/broadcast', () => ({ broadcastToAllWindows: vi.fn() }));

type Handler = (event: unknown, ...args: unknown[]) => Promise<unknown>;
const handlers = new Map<string, Handler>();

import { registerIpcHandlers, type IpcHandlerDependencies } from '../../../electron/handlers/ipc-handlers';
import { agents, initAgentPty, launchIntoTerminal } from '../../../electron/core/agent-manager';
import { toLaunch } from '../../../electron/platform/launch';
import { ptyProcesses, resetTerminalInput, writeProgrammaticInput, withdrawWaiting, writeHumanInput } from '../../../electron/core/pty-manager';
import { resetResumeTracking, encodeProjectDirName } from '../../../electron/utils/resume-session';
import { resetAgentRestarts } from '../../../electron/core/agent-restart';
import { resetLaunches } from '../../../electron/core/agent-launch';
import { resetAgentWatch } from '../../../electron/services/agent-watch';
import { registerAgentRoutes } from '../../../electron/services/api-routes/agent-routes';
import { registerHooksRoutes } from '../../../electron/services/api-routes/hooks-routes';
import { registerMemoryRoutes } from '../../../electron/services/api-routes/memory-routes';
import { agentGuideSection, bootstrapText } from '../../../electron/services/agent-guide';
import { readCodexFlags } from '../../../electron/providers/codex-cli';
import { projectFilesDir } from '../../../electron/utils/project-files';
import type { RouteApp, RouteContext, RouteRequest } from '../../../electron/services/api-routes/types';
import type { AgentStatus, AppSettings } from '../../../electron/types';
import { spawn } from 'node-pty';
import { sid } from '../../fixtures/session-id';

// The launch these hold is darwin and linux's: a line typed into the shell. On
// a Windows host they read it as linux; the win32 launch replaces the shell by
// the CLI, through the same launcher and the same writer.
const hostPlatform = Object.getOwnPropertyDescriptor(process, 'platform')!;
beforeAll(() => {
  if (process.platform === 'win32') Object.defineProperty(process, 'platform', { ...hostPlatform, value: 'linux' });
});
afterAll(() => { Object.defineProperty(process, 'platform', hostPlatform); });

// A codex launch first reads codex's flags from its --help, a real process (CodexProvider.prepareLaunch, in every mode
// since --no-daemon): read here once, before beforeEach fakes the clock, as a Tars run has by its second codex launch.
// Under the fake clock that read ends after `settled` has run the clock past the terminal's half second, and the launch
// then waits for good.
beforeAll(async () => {
  fs.mkdirSync(codexBin, { recursive: true });
  fs.writeFileSync(path.join(codexBin, 'codex'), '#!/bin/sh\necho "      --no-daemon"\n', { mode: 0o755 });
  expect(await readCodexFlags('codex'), 'the stand-in codex answered').toBeDefined();
});
afterAll(() => fs.rmSync(codexBin, { recursive: true, force: true }));

const project = path.join(tmpHome, 'project');
const SECTION = '## How Tars works';
const MEMORY = 'NOTE-7731 the build runs on Node 22';
// Every CLI whose config folder is not Claude's, so with no SessionStart hook.
const NO_HOOK = ['opencode', 'amp', 'codex', 'gemini', 'grok', 'pi'] as const;

function deps(): IpcHandlerDependencies {
  const fixed: Record<string, unknown> = {
    agents,
    ptyProcesses,
    saveAgents: vi.fn(),
    getAppSettings: () => ({} as AppSettings),
    initAgentPty: (agent: AgentStatus) => initAgentPty(agent, null, vi.fn(), vi.fn()),
  };
  return new Proxy(fixed, {
    get(target, key: string) {
      if (key in target) return target[key];
      target[key] = key.endsWith('ptyProcesses') ? new Map() : vi.fn();
      return target[key];
    },
  }) as unknown as IpcHandlerDependencies;
}

function agentAtRest(fields: Partial<AgentStatus>): AgentStatus {
  const agent = {
    id: 'agent-a', name: 'Worker', status: 'idle', provider: 'opencode', projectPath: project,
    skills: ['frontend-design'], output: [], lastActivity: new Date().toISOString(),
    permissionMode: 'normal', role: 'worker',
    ...fields,
  } as AgentStatus;
  agents.set(agent.id, agent);
  return agent;
}

const start = (id: string, prompt = '') =>
  handlers.get('agent:start')!({}, { id, prompt, options: {} }) as Promise<{ success: boolean; error?: string }>;

/** A launch, with the clock run past the half second a fresh terminal is given. */
async function settled<T>(launch: Promise<T>, ms = 600): Promise<T> {
  const outcome = launch.then(value => ({ value }), (error: unknown) => ({ error }));
  await vi.advanceTimersByTimeAsync(ms);
  const done = await outcome;
  if ('error' in done) throw done.error;
  return done.value;
}

/** Everything typed into a terminal, as one string. */
// What the field shows: every piece goes in bracket paste markers since 22/10.
const typedInto = (terminal: FakePty) => terminal.write.mock.calls.map(call => String(call[0])).join('').replace(/\x1b\[20[01]~/g, '');

/** A launch too long for one typed line is written to a script the shell sources (`. '<file>'`). */
const commandOf = (typed: string) => {
  const script = /\. '([^']+\.sh)'/.exec(typed)?.[1];
  return script && fs.existsSync(script) ? fs.readFileSync(script, 'utf8') : typed;
};
const count = (text: string, what = SECTION) => text.split(what).length - 1;

/** The agent started from the window, its CLI then up in its terminal. */
async function startedFromWindow(prompt: string, fields: Partial<AgentStatus> = {}): Promise<{ agent: AgentStatus; terminal: FakePty; command: string }> {
  const agent = agentAtRest(fields);
  expect(await settled(start(agent.id, prompt))).toMatchObject({ success: true });
  const terminal = spawned[0];
  const command = commandOf(typedInto(terminal));
  // node-pty names the CLI once it runs in the terminal's foreground.
  terminal.process = agent.provider ?? 'opencode';
  terminal.write.mockClear();
  return { agent, terminal, command };
}

function routes(): RouteApp {
  const app: RouteApp = {
    routes: [],
    add(method, pattern, handler) { this.routes.push({ method, pattern, handler }); },
    get(pattern, handler) { this.add('GET', pattern, handler); },
    post(pattern, handler) { this.add('POST', pattern, handler); },
    put(pattern, handler) { this.add('PUT', pattern, handler); },
    delete(pattern, handler) { this.add('DELETE', pattern, handler); },
  };
  const ctx = {
    mainWindow: null, appSettings: {} as AppSettings, getAppSettings: () => ({} as AppSettings),
    getTelegramBot: () => null, getSlackApp: () => null, slackResponseChannel: null, slackResponseThreadTs: null,
    handleStatusChangeNotificationCallback: vi.fn(), sendNotificationCallback: vi.fn(),
    initAgentPtyCallback: vi.fn(async () => 'unused'), agentStatusEmitter: new EventEmitter(),
  } as unknown as RouteContext;
  registerAgentRoutes(app, ctx);
  registerMemoryRoutes(app, ctx);
  registerHooksRoutes(app, ctx);
  return app;
}

/** POST /api/agents/:id/dispatch from the project's orchestrator, through the real route. */
async function dispatch(agentId: string, message: string): Promise<Record<string, unknown>> {
  if (!agents.has('orch')) {
    agents.set('orch', {
      id: 'orch', name: 'Lead', status: 'running', provider: 'claude', projectPath: project,
      skills: [], output: [], lastActivity: new Date().toISOString(), role: 'orchestrator',
    } as AgentStatus);
  }
  const app = routes();
  const pathname = `/api/agents/${agentId}/dispatch`;
  const route = app.routes.find(r => r.method === 'POST' && typeof r.pattern !== 'string' && r.pattern.test(pathname))!;
  let answer: Record<string, unknown> = {};
  await settled(Promise.resolve(route.handler({
    method: 'POST', pathname, url: new URL(`http://localhost${pathname}`), body: { message },
    raw: { headers: {}, on: () => {} }, res: {}, params: { id: agentId }, callerAgentId: 'orch',
  } as unknown as RouteRequest, (json) => { answer = json as Record<string, unknown>; }, {} as RouteContext)), 2_000);
  return answer;
}

/** GET /api/guide?topic=, as tars_guide calls it, with the token of `callerAgentId`. */
async function guide(topic: string, callerAgentId?: string): Promise<Record<string, unknown>> {
  const app = routes();
  const route = app.routes.find(r => r.method === 'GET' && r.pattern === '/api/guide')!;
  let answer: Record<string, unknown> = {};
  await route.handler({
    method: 'GET', pathname: '/api/guide', url: new URL(`http://localhost/api/guide?topic=${topic}`), body: {},
    raw: { headers: {}, on: () => {} }, res: {}, params: {}, callerAgentId,
  } as unknown as RouteRequest, (json) => { answer = json as Record<string, unknown>; }, {} as RouteContext);
  return answer;
}

/** What the agent's SessionStart hook is answered, the two reads of hooks/session-start.sh and hooks/tars-hook.mjs. */
async function hookAnswer(agentId: string): Promise<string> {
  const app = routes();
  const said: string[] = [];
  for (const at of [`/api/agents/${agentId}/bootstrap`, `/api/memory/context?agent_id=${agentId}&project_path=${encodeURIComponent(project)}`]) {
    const url = new URL(`http://localhost${at}`);
    const route = app.routes.find(r => r.method === 'GET' && (typeof r.pattern === 'string' ? r.pattern === url.pathname : r.pattern.test(url.pathname)))!;
    await route.handler({
      method: 'GET', pathname: url.pathname, url, body: {}, raw: { headers: {}, on: () => {} }, res: {}, params: { id: agentId }, callerAgentId: agentId,
    } as unknown as RouteRequest, (json) => { said.push((json as { context: string }).context); }, {} as RouteContext);
  }
  return said.filter(Boolean).join('\n\n');
}

/** The CLI begins a turn, as its UserPromptSubmit hook says. */
async function turnBegins(agentId: string): Promise<void> {
  const route = routes().routes.find(r => r.pattern === '/api/hooks/status')!;
  await route.handler({
    body: { agent_id: agentId, session_id: sid('turn'), status: 'running', event: 'UserPromptSubmit', current_task: 'a turn' }, params: {}, raw: { headers: {} },
  } as unknown as RouteRequest, () => {}, {} as RouteContext);
}

/** A file where the project's folder goes: mkdir fails as on a full disk, the path absolute and fine. */
function folderBlocked(): string {
  const dir = projectFilesDir(project)!;
  fs.mkdirSync(path.dirname(dir), { recursive: true });
  fs.writeFileSync(dir, 'in the way');
  return dir;
}

beforeEach(() => {
  vi.useFakeTimers();
  fs.rmSync(tmpHome, { recursive: true, force: true });
  fs.mkdirSync(project, { recursive: true });
  // The project's memory, which a CLI without the hook gets with the section.
  const memory = path.join(tmpHome, '.claude', 'projects', encodeProjectDirName(project), 'memory');
  fs.mkdirSync(memory, { recursive: true });
  fs.writeFileSync(path.join(memory, 'MEMORY.md'), `${MEMORY}\n`);
  handlers.clear();
  spawned.length = 0;
  agents.clear();
  ptyProcesses.clear();
  resetResumeTracking();
  resetAgentRestarts();
  resetAgentWatch();
  resetLaunches();
  registerIpcHandlers(deps());
});

afterEach(async () => {
  await vi.runAllTimersAsync();
  for (const terminal of spawned) resetTerminalInput(terminal as never);
  resetAgentRestarts();
  vi.useRealTimers();
});

describe('a CLI without Claude\'s hook started from the window with no task', () => {
  it.each(NO_HOOK)('%s starts on no prompt: no section, no memory, no skills line (1)', async (provider) => {
    const { agent, command } = await startedFromWindow('', { provider });
    expect(count(command), command).toBe(0);
    expect(command).not.toContain(MEMORY);
    expect(command).not.toContain('Use these skills');
    if (provider === 'opencode') expect(command).not.toMatch(/ run '/);
    if (provider === 'amp') expect(command).not.toMatch(/ -x '/);
    // And Tars shows it as what it is: at its prompt.
    expect(agent.status).toBe('idle');
  });

  it.each([...NO_HOOK, 'kilo', 'antigravity', 'qwen-code'] as const)('%s gets the section and its memory with the first message its owner types, once (12)', async (provider) => {
    const { agent, terminal } = await startedFromWindow('', { provider });
    // Qwen Code's hooks register its session before it counts as up, as claude's do.
    agent.sessionRegisteredAt = new Date().toISOString();
    const types = async (text: string) => {
      for (const key of [...text, '\r']) await handlers.get('agent:input')!({}, { id: agent.id, input: key });
      await vi.advanceTimersByTimeAsync(2_000);
    };
    await types('bonjour');
    const first = typedInto(terminal);
    expect(count(first), first).toBe(1);
    expect(first).toContain(MEMORY);
    expect(first).toContain(`(id ${agent.id})`);
    expect(first.startsWith('bonjour\n\nMessage from Tars: ')).toBe(true);
    await types('and then');
    expect(count(typedInto(terminal))).toBe(1);
  });

  it('gets the section and its memory with the first task typed in, once, under Tars\'s line (2, 3, 4, 5)', async () => {
    const { agent, terminal } = await startedFromWindow('');

    expect(await dispatch(agent.id, 'FIRST>> rebase onto main')).toMatchObject({ success: true, mode: 'message' });
    const first = typedInto(terminal);
    expect(count(first), first).toBe(1);
    expect(first).toContain(MEMORY);
    // A worker's section (2.0.7: its kanban line follows Hermes, absent here, so a line every worker gets).
    expect(first).toContain('send_message to "orchestrator"');
    // One message, one Enter: the section goes in with the task, not as a turn of its own.
    expect(count(first, '\r')).toBe(1);
    // The task under its sender's line, which opens the prompt (11), then Tars's words under Tars's line.
    const tars = first.indexOf('Message from Tars: ');
    const sender = first.indexOf('Message from agent "Lead" ("orch")');
    expect(sender, first).toBe(0);
    expect(first.indexOf('FIRST>> rebase onto main')).toBeGreaterThan(sender);
    expect(tars).toBeGreaterThan(first.indexOf('FIRST>> rebase onto main'));
    expect(first.indexOf(SECTION)).toBeGreaterThan(tars);
    expect(first.indexOf(MEMORY)).toBeGreaterThan(tars);

    terminal.write.mockClear();
    expect(await dispatch(agent.id, 'SECOND>> and push it')).toMatchObject({ success: true, mode: 'message' });
    const second = typedInto(terminal);
    expect(second).toContain('SECOND>> and push it');
    expect(count(second), second).toBe(0);
    expect(second).not.toContain(MEMORY);
  });

  it('keeps it for the first message that goes in, not one withdrawn before it did (8)', async () => {
    const { agent, terminal } = await startedFromWindow('');
    // Somebody is typing: the message waits, and is withdrawn while it waits.
    writeHumanInput(terminal as never, 'x');
    const held = writeProgrammaticInput(terminal as never, 'WITHDRAWN>> never mind', true, {
      agentId: agent.id, from: 'Lead', sender: { kind: 'agent', id: 'orch', name: 'Lead' }, taskRef: 't-gone',
    });
    expect(held).toBe('held');
    expect(withdrawWaiting(terminal as never, 't-gone')).toBe(1);
    writeHumanInput(terminal as never, '\x7f');
    await vi.advanceTimersByTimeAsync(10_000);
    terminal.write.mockClear();

    expect(await dispatch(agent.id, 'FIRST>> rebase onto main')).toMatchObject({ success: true });
    const first = typedInto(terminal);
    expect(first).toContain('FIRST>> rebase onto main');
    expect(count(first), first).toBe(1);
  });
});

describe('a CLI launched again into a terminal that still owes the section', () => {
  it('owes nothing from the earlier start: the next message carries no section (9)', async () => {
    const { agent, terminal } = await startedFromWindow('');
    // Its CLI quits, the shell is back in front, and a bot launches it again
    // there with the task, the section in its command (bot-core.ts, withGuide).
    terminal.process = 'bash';
    const relaunch = toLaunch(`'opencode' --prompt '${SECTION} BOT>> the task from Telegram'`, project, process.env);
    // On win32 a launch replaces the terminal (startCliInTerminal), and what the
    // old one owed goes with it: the case is the typed launch of darwin and linux.
    if (relaunch.platform !== 'win32') {
      await launchIntoTerminal(agent, terminal as never, relaunch, { ptyProcesses, initAgentPty });
      terminal.process = 'opencode';
      terminal.write.mockClear();

      expect(await dispatch(agent.id, 'NEXT>> and push it')).toMatchObject({ success: true, mode: 'message' });
      const next = typedInto(terminal);
      expect(next).toContain('NEXT>> and push it');
      expect(count(next), next).toBe(0);
      expect(next).not.toContain(MEMORY);
    }
  });
});

describe("whose session it is (10)", () => {
  it.each(NO_HOOK)("%s: the first task typed in says whose session it is, once, and the next message does not", async (provider) => {
    const { agent, terminal } = await startedFromWindow('', { provider });
    const identity = `[Tars: you are agent "${agent.name}" (id ${agent.id}),`;
    await dispatch(agent.id, 'FIRST>> rebase onto main');
    const first = typedInto(terminal);
    expect(count(first, identity), first).toBe(1);
    expect(first.indexOf(identity)).toBeLessThan(first.indexOf(SECTION));

    terminal.write.mockClear();
    await dispatch(agent.id, 'NEXT>> and push it');
    expect(count(typedInto(terminal), identity)).toBe(0);
  });

  it('a start with a task says it in its command, once', async () => {
    const { agent, command } = await startedFromWindow('WINDOW>> read the guide', { provider: 'codex' });
    expect(count(command, `(id ${agent.id})`), command).toBe(1);
  });
});

describe('a start that carries a task, and a claude agent', () => {
  it('a task: the section in the command, and not again with the next message (6)', async () => {
    const { agent, terminal, command } = await startedFromWindow('WINDOW>> read the guide');
    expect(count(command), command).toBe(1);
    expect(command).toContain('WINDOW>> read the guide');
    expect(command).toContain(MEMORY);

    await dispatch(agent.id, 'NEXT>> and push it');
    const next = typedInto(terminal);
    expect(next).toContain('NEXT>> and push it');
    expect(count(next), next).toBe(0);
  });

  it('claude: neither in its command nor with its first message (7)', async () => {
    const { agent, terminal, command } = await startedFromWindow('', { provider: 'claude' });
    expect(count(command)).toBe(0);
    // claude registers its session before it counts as up (agent-launch.ts).
    agent.sessionRegisteredAt = new Date().toISOString();
    expect(await dispatch(agent.id, 'FIRST>> rebase onto main')).toMatchObject({ success: true, mode: 'message' });
    const first = typedInto(terminal);
    expect(first).toContain('FIRST>> rebase onto main');
    expect(count(first)).toBe(0);
  });
});

describe('Qwen Code, whose own SessionStart hook asks for it too (13 to 18)', () => {
  const qwen = { provider: 'qwen-code' } as const;
  /** Once, in what Tars gave; and the hook, whatever its version does with an answer, was given nothing to add. */
  const once = (given: string, hook: string) => {
    expect([count(given), count(given, MEMORY)], given).toEqual([1, 1]);
    expect(hook).toBe('');
  };

  it('started without a task: with its first message, not from its hook (13, 15)', async () => {
    const { agent, terminal, command } = await startedFromWindow('', qwen);
    const hook = await hookAnswer(agent.id);
    // Its hooks register its session before it counts as up, as claude's do.
    agent.sessionRegisteredAt = new Date().toISOString();
    expect(await dispatch(agent.id, 'FIRST>> rebase onto main')).toMatchObject({ success: true, mode: 'message' });
    once(command + typedInto(terminal), hook);
  });

  it('started with a task from the window: in its command, not from its hook (13, 15)', async () => {
    const { agent, terminal, command } = await startedFromWindow('WINDOW>> read the guide', qwen);
    expect(command).toContain('WINDOW>> read the guide');
    const hook = await hookAnswer(agent.id);
    await turnBegins(agent.id);
    agent.sessionRegisteredAt = new Date().toISOString();
    await dispatch(agent.id, 'NEXT>> and push it');
    once(command + typedInto(terminal), hook);
  });

  it('started by the local API for a delegated task: in its command, not from its hook (13, 15)', async () => {
    const agent = agentAtRest(qwen);
    expect(await dispatch(agent.id, 'API>> rebase onto main')).toMatchObject({ success: true, mode: 'start' });
    const command = commandOf((vi.mocked(spawn).mock.lastCall![1] as string[]).join(' '));
    expect(command).toContain('API>> rebase onto main');
    once(command, await hookAnswer(agent.id));
  });

  it('a conversation begun later in the same terminal has it from its hook (16)', async () => {
    const { agent } = await startedFromWindow('WINDOW>> read the guide', qwen);
    await hookAnswer(agent.id);
    await turnBegins(agent.id);
    const hook = await hookAnswer(agent.id);
    expect([count(hook), count(hook, MEMORY)]).toEqual([1, 1]);
  });

  it('an agent moved to Claude Code has it from its hook (17)', async () => {
    const { agent } = await startedFromWindow('WINDOW>> read the guide', qwen);
    agent.provider = 'claude';
    expect(count(await hookAnswer(agent.id))).toBe(1);
  });

  it('while the text is still owed, a turn that took none of it does not let the hook speak (18)', async () => {
    const { agent, terminal } = await startedFromWindow('', qwen);
    const types = async (text: string) => {
      for (const key of [...text, '\r']) writeHumanInput(terminal as never, key);
      await vi.advanceTimersByTimeAsync(2_000);
    };
    await types('/summarize-it');
    await turnBegins(agent.id);
    const hook = await hookAnswer(agent.id);
    await types('rebase onto main');
    once(typedInto(terminal), hook);
  });

  it('a lead\'s bootstrap says how to have tasks run at once, and a claude lead\'s does not (14)', () => {
    const line = 'If your CLI makes its tool calls one at a time';
    expect(bootstrapText(agentAtRest({ role: 'orchestrator', provider: 'qwen-code' }))).toContain(line);
    expect(bootstrapText(agentAtRest({ role: 'orchestrator', provider: 'claude' }))).not.toContain(line);
  });
});

describe('a project folder Tars could not make (the Audit\'s L-A on #448)', () => {
  it('the section an agent gets says why, not that the path is not absolute', () => {
    const dir = folderBlocked();
    const section = agentGuideSection(agentAtRest({}));
    expect(section).toContain(dir);
    expect(section).toMatch(/could not be made/);
    expect(section).not.toMatch(/absolute/);
  });

  it('tars_guide\'s project-folder topic says why, for the agent its token names', async () => {
    const dir = folderBlocked();
    agentAtRest({});
    const answer = await guide('project-folder', 'agent-a');
    expect(String(answer.text)).toContain(dir);
    expect(String(answer.text)).toMatch(/could not be made/);
    expect(String(answer.text)).not.toMatch(/absolute/);
  });

  it('tars_guide without an agent behind the token says so, and names no folder', async () => {
    const answer = await guide('project-folder');
    expect(String(answer.text)).toContain('no agent is named by the token that asked');
    expect(String(answer.text)).not.toContain('project-files');
  });
});

import { describe, it, expect, vi, beforeAll, afterAll, beforeEach, afterEach } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { EventEmitter } from 'node:events';

/**
 * delegate_task gives the task to the agent's own permanent terminal (2.0.4,
 * the maintainer's decision of 2026-10-18): POST /api/agents/:id/run-task
 * types it into the session its card shows, or starts that session with it,
 * and GET /api/tasks/:id follows it to its end, read from that session. No run
 * over ACP is opened to delegate any more.
 *
 * The route, the one-task queue, the dispatch, the real task ledger and the
 * real task watch; only node-pty is replaced, by a terminal that records what
 * is typed into it, and the CLI's hooks by the calls they make (a turn begins,
 * the agent rests) and the transcript Claude Code writes.
 *
 * Every way it can fail, written before the code:
 *  D1. The task is not typed into the terminal the agent's card shows: a run
 *      over ACP is opened, or a second terminal is spawned beside the first.
 *  D2. It is typed without the asker's line and its task id, so the agent
 *      cannot tell who asked, and the turn cannot be told apart.
 *  D3. With `answer: 'started'` the caller is not answered at once with a task
 *      id it can follow, or is answered `running` before any turn began.
 *  D4. Followed by that id, the task is not `starting` before its turn, nor
 *      the ledger's task from its turn on, nor its end once the agent rests.
 *  D5. The answer is the hooks' copy, cut at 4000 bytes, or the session's
 *      earlier conversation, not the transcript's final message for the task
 *      in full; why it ended is missing.
 *  D6. A turn interrupted (Esc, stop task) never ends the task: Claude Code
 *      sends no Stop for it. Or it ends as `completed`.
 *  D7. A turn that fails ends as completed, or without what the CLI said.
 *  D8. A second task given while the first works goes into the turn in hand,
 *      or is typed before the first's answer was read, which is then the
 *      second's.
 *  D9. The asker following its task by its id is also told its end in its own
 *      terminal: the same answer twice, a turn spent reading it.
 *  D10. A task the terminal refuses (a permission dialog is open) is followed
 *      for ever as `starting`, and the queue stays held.
 *  D11. A model asked for one task is said taken while the agent's session was
 *      already open, which a model cannot change.
 *  D12. A CLI whose turns Tars cannot see (no hook: opencode, amp, pi)
 *      is followed for ever, or said to have answered what it did not.
 *
 * Added with codex's session log (fix/codex-works, 2026-10-18), before the code:
 *  D18. codex, whose turns Tars reads from its session log and posts as the
 *      hooks would (services/codex-sessions.ts), is said delivered as a CLI
 *      Tars cannot see, or followed to its end without its answer.
 *  D19. A codex turn interrupted (its log's turn_aborted, then the rest it
 *      comes to) ends the task as completed, or never ends it.
 *  D20. A task delegated to a grok worker, whose hooks now tell Tars its
 *      turns, is still said delivered, or answered with the hooks' 4000 byte
 *      copy, instead of the worker's final answer read from grok's transcript.
 *  D13. Another project's orchestrator that passed allowCrossProject: true is
 *      refused, or its task goes anywhere but the target's terminal (moved
 *      here from run-task-answer-at-start.test.ts, S8, with the run over ACP).
 *
 * Added after the Audit's gate of 6fb17592, before the code (2026-10-18):
 *  D14. (H1) An earlier turn that left background work running keeps its
 *      task open; the delegated task's turn is counted into that task, whose
 *      requester is someone else: its asker reads 404 "never started" and asks
 *      again, and the task runs twice.
 *  D15. (M1) A delegated task that leaves a server running in the background
 *      never ends: delegate_task never answers, and the agent's next task waits
 *      in the line for as long as the server lives. Or it ends without saying
 *      what it left running.
 *  D16. (W1) A turn whose prompt carries another task's id is taken as this
 *      task's turn.
 *  D18. (#461's E2E, 19/10) The interrupt watch (agent-watch) reads the Esc
 *      first and sets the agent at rest: the task ends `completed`, `end_turn`,
 *      though its turn was cut. Whichever reads the cut first, it ends
 *      `stopped`, `interrupted`.
 *  D17. (W2) A task whose turn writes no text is answered with the previous
 *      task's final message.
 *  D20. (BAC-1053, Audit #1007) A task followed again after another task ran in
 *      the same session counts the later task's replies in its own tokens.
 *
 * Added 19/10 (the QA's CLI matrix, gemini as B), before the code:
 *  G1. A gemini agent, whose hooks say when its turn begins (BeforeAgent) and
 *      ends (AfterAgent), is taken for a CLI with no hook: its task is said
 *      delivered at once, its answer never read, its end never told.
 *  G2. A second task to it waits for ever behind the first's turn, or goes in
 *      before that turn ended.
 *  G3. (the Audit's L2 on #478) A gemini whose hooks never post (a version
 *      older than them, or an install that failed) is followed to a turn that
 *      never begins, for ever, and every task behind it waits for ever too.
 *
 * Added with the re-check of #536 at 8dab4d39 (2.0.5, lot 2), before the code:
 *  K1. A run-task kept across a restart of Tars (services/agent-queues.ts) goes
 *      back in under Tars's line, or its requester's as it is named today, not
 *      under the sender line it was queued with.
 *  K2. A kept item whose sender reads "the user" (a line only
 *      services/user-questions.ts may produce) is typed after that line.
 *  K3. (the Audit's Low at d50fd606) The same, for a kept dispatch (a message
 *      queued behind a busy agent): typed after "the user", or under another
 *      line than the one it was queued with.
 *
 * Added with the Audit's gate of #550 (M1, L1) and the orchestrator's decision on
 * who reads an agent's answers, before the code:
 *  R1. A caller who is neither the task's asker, the agent itself, its
 *      project's orchestrator (or a chat's runner, which has its powers), nor
 *      Tars reads the agent's last answer (lastAnswer), or the hooks' copy of
 *      it (lastCleanOutput), on GET /api/agents/:id or its /wait; or one of
 *      those readers is refused it; or the refused caller is not told why.
 *  R2. The project's orchestrator that did not ask a task cannot read it by
 *      its id (GET /api/tasks/:id).
 *  R3. (the Audit's L3 on the train) Another project's orchestrator reads it
 *      by its id: the orchestrator's powers are its own project's only.
 *
 * Added with BAC-1072 (the final answer after the last action), before the code:
 *  T1. The final transcript line is written just after the task ended:
 *      runInTerminal reads once, finds no final answer, and the task ends
 *      without it.
 *  T2. No final answer is in the transcript (only a tool_use narration): the
 *      hooks' lastCleanOutput copy of that narration is returned as the answer
 *      instead of saying the final answer is missing.
 *  T3. A turn cut on a tool call loses what its agent had written, or waits.
 *  T4. No transcript is there to read (a folder Tars does not know): the hooks'
 *      copy, all there is, is no longer given.
 *  T5. The wait holds the agent: the next task goes in only once it is over.
 *  T6. The next task in, the end of the first one's wait gives back the turn
 *      the next one took: a third would go in beside it.
 *  T7. The next task in, the first one is given what the next one left on the
 *      agent (the hooks' copy).
 *
 * Added with BAC-1072 beside BAC-1093 (the Audit's B1 on #1034), before the code:
 *  Q1. The agent's question to the user, kept while Hermes was down, goes at
 *      last between the end of its task and its final line: Tars types the
 *      notice there, the notice reads as the next prompt, and the final line,
 *      written after it, is not the task's: the task ends without an answer.
 *  Q2. The same with the user's own reply to that question. Or that reply,
 *      put off, is lost, or typed twice.
 *  Q3. The final line never comes: what was put off never goes in, or what the
 *      agent says to it is given as the task's answer.
 *  Q4. The agent stops while the user's reply is put off: they are told it was
 *      passed on, and the question closes on an answer nobody read.
 *  Q5. A notice in the middle of a turn, with no answer to wait for, waits too.
 *
 * Added for a task read by its id just after its end, with no `wait` (task_status, get_agent_output), before the code:
 *  W1. Its answer is still being read: it is said completed with no answer, which its asker takes for a missing one.
 *  W2. The answer never comes: the read is held for ever, or the task is not said completed without one.
 *  W3. A task still at work is held too, by a read that asked for no wait.
 *  W4. A `wait` that runs out while the answer is being read is answered completed with no answer.
 *  W5. The reading itself never ends: every read of the task is held with it, or the task goes back to running.
 */

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'tars-run-task-terminal-'));

vi.mock('node-pty', () => ({ spawn: vi.fn() }));
vi.mock('electron', () => ({
  app: { getPath: () => os.tmpdir(), getAppPath: () => process.cwd() },
  BrowserWindow: { getAllWindows: () => [] },
}));
vi.mock('../../../../electron/utils/broadcast', () => ({ broadcastToAllWindows: vi.fn() }));

/** Set by a test: a final answer is read only once this settles (W5). */
let readingHeld: Promise<void> | undefined;
vi.mock('../../../../electron/services/terminal-answer', async (original) => {
  const real = await original<typeof import('../../../../electron/services/terminal-answer')>();
  return {
    ...real,
    readFinalAnswerWhenReady: async (...args: Parameters<typeof real.readFinalAnswerWhenReady>) => {
      await readingHeld;
      return real.readFinalAnswerWhenReady(...args);
    },
  };
});

type Typed = { ptyId: string; data: string; taskRef?: string; sender?: { kind: string; id?: string } };
const typed: Typed[] = [];
/** What the terminal does with a message: written at once, or refused. */
let writeOutcome: 'written' | 'refused' = 'written';
/** What the CLI does with what is typed into it at its prompt, for the tests that need it. */
let cliTakes: ((data: string) => void) | undefined;
vi.mock('../../../../electron/core/pty-manager', async (original) => {
  const real = await original<typeof import('../../../../electron/core/pty-manager')>();
  const ledger = await import('../../../../electron/services/task-ledger');
  return {
    ...real,
    ptyProcesses: new Map(),
    // As the real writer does (takeField): the line's id only under a sender, and the hand-off the turn takes noted once written.
    writeProgrammaticInput: vi.fn((pty: { id: string }, data: string, _bp: boolean, origin?: { agentId: string; taskRef?: string; sender?: Typed['sender']; onWritten?: () => void }) => {
      if (writeOutcome === 'refused') return 'refused';
      const taskRef = origin?.sender ? origin.taskRef : undefined;
      typed.push({ ptyId: pty.id, data, taskRef, sender: origin?.sender });
      origin?.onWritten?.();
      if (origin) ledger.noteHandOff(origin.agentId, { ...ledger.handOffFrom(origin.sender as never), text: data, ref: taskRef });
      cliTakes?.(data);
      return 'written';
    }),
  };
});
vi.mock('../../../../electron/core/agent-pty', async (original) => ({
  ...(await original<typeof import('../../../../electron/core/agent-pty')>()),
  cliRunningIn: (p: unknown) => !!p,
  spawnAgentPty: vi.fn(() => { throw new Error('no second terminal'); }),
}));
const acpRuns: unknown[] = [];
vi.mock('../../../../electron/services/acp/delegate', async (original) => ({
  ...(await original<typeof import('../../../../electron/services/acp/delegate')>()),
  canDelegateOverAcp: () => true,
  delegateOverAcp: async (opts: unknown) => { acpRuns.push(opts); return { ok: true, started: true, text: 'over ACP' }; },
}));
vi.mock('../../../../electron/services/memory-hub', () => ({
  needsPromptInjection: () => false,
  assembleDigest: async () => '',
  wrapDigestForPrompt: (d: string) => d,
}));

import { registerAgentRoutes, replayQueuedItem } from '../../../../electron/services/api-routes/agent-routes';
import { registerHooksRoutes } from '../../../../electron/services/api-routes/hooks-routes';
import { agents } from '../../../../electron/core/agent-manager';
import { ptyProcesses } from '../../../../electron/core/pty-manager';
import { noteTurn, liveTaskLedger } from '../../../../electron/services/task-ledger';
import { startTaskWatch, stopTaskWatch, turnInterrupted } from '../../../../electron/services/task-watch';
import { emitAgentStatus } from '../../../../electron/services/agent-events';
import { oneTaskQueue } from '../../../../electron/core/one-task';
import { endInterruptedTurnsNow } from '../../../../electron/services/agent-watch';
import { transcriptPath } from '../../../../electron/utils/resume-session';
import { FINAL_ANSWER_WAIT_MS, grokTranscriptPath } from '../../../../electron/services/terminal-answer';
import { checkStalls } from '../../../../electron/services/stall-watch';
import { askUser, openQuestionOf, startUserQuestions } from '../../../../electron/services/user-questions';
import { relayTick, startHermesRelay, stopHermesRelay } from '../../../../electron/services/hermes-relay';
import { writeHermesConnection } from '../../../../electron/services/hermes-config';
import { startFakeRelay, type FakeRelay } from '../../../fixtures/fake-tars-relay';
import type { RouteApp, RouteContext, RouteRequest } from '../../../../electron/services/api-routes/types';
import type { AgentStatus, AppSettings } from '../../../../electron/types';

let routes: RouteApp;
let ledgerDir: string;
let routeCtx: RouteContext;

beforeEach(() => {
  typed.length = 0;
  acpRuns.length = 0;
  writeOutcome = 'written';
  cliTakes = undefined;
  agents.clear();
  (ptyProcesses as Map<string, unknown>).clear();
  ledgerDir = fs.mkdtempSync(path.join(tmp, 'ledger-'));
  startTaskWatch(path.join(ledgerDir, 'l.jsonl'), path.join(ledgerDir, 't.jsonl'), path.join(ledgerDir, 'r.jsonl'));
  routes = {
    routes: [],
    add(method, pattern, handler) { this.routes.push({ method, pattern, handler }); },
    get(pattern, handler) { this.add('GET', pattern, handler); },
    post(pattern, handler) { this.add('POST', pattern, handler); },
    put(pattern, handler) { this.add('PUT', pattern, handler); },
    delete(pattern, handler) { this.add('DELETE', pattern, handler); },
  };
  routeCtx = {
    mainWindow: null,
    appSettings: {} as AppSettings,
    getAppSettings: () => ({}) as AppSettings,
    getTelegramBot: () => null,
    getSlackApp: () => null,
    slackResponseChannel: null,
    slackResponseThreadTs: null,
    handleStatusChangeNotificationCallback: vi.fn(),
    sendNotificationCallback: vi.fn(),
    initAgentPtyCallback: vi.fn(async () => 'unused'),
    agentStatusEmitter: new EventEmitter(),
  } as RouteContext;
  registerAgentRoutes(routes, routeCtx);
  registerHooksRoutes(routes, routeCtx);
});

afterEach(async () => {
  // A task left open by a test ends with its agent: the next test's queue is free.
  agents.clear();
  await until(() => ['dev', 'oc', 'lead'].every((id) => !oneTaskQueue.busyRun(id) && !oneTaskQueue.queued(id).length));
  stopTaskWatch();
});

type Answer = { data: Record<string, unknown>; status: number };
function call(method: 'GET' | 'POST', url: string, callerAgentId: string | undefined, body?: Record<string, unknown>, opts: { internal?: boolean } = {}) {
  const u = new URL(`http://localhost${url}`);
  const route = routes.routes.find(r => r.method === method && typeof r.pattern !== 'string' && r.pattern.test(u.pathname))!;
  const match = (route.pattern as RegExp).exec(u.pathname)!;
  let got: Answer | undefined;
  let settle!: (a: Answer) => void;
  const answer = new Promise<Answer>((resolve) => { settle = resolve; });
  const req = {
    method, pathname: u.pathname, url: u, body: body ?? {},
    raw: { headers: {}, on: () => {} }, res: {}, params: { id: match[1] }, callerAgentId, ...(opts.internal ? { internal: true } : {}),
  } as unknown as RouteRequest;
  void route.handler(req, (data, status = 200) => {
    if (got) return;
    got = { data: data as Record<string, unknown>, status };
    settle(got);
  }, {} as RouteContext);
  return { answer, answered: () => got };
}

async function postHook(body: Record<string, unknown>): Promise<Record<string, unknown>> {
  const route = routes.routes.find(r => r.method === 'POST' && r.pattern === '/api/hooks/status')!;
  let answer: Record<string, unknown> = {};
  await route.handler({ body, params: {}, raw: { headers: {} } } as unknown as RouteRequest, (data: unknown) => {
    answer = data as Record<string, unknown>;
  }, routeCtx);
  return answer;
}

const project = () => {
  const p = path.join(tmp, 'project');
  fs.mkdirSync(p, { recursive: true });
  return p;
};

/** An agent whose CLI runs in its terminal, at its prompt, in session `sid`. */
function liveAgent(id: string, over: Partial<AgentStatus> = {}): AgentStatus {
  const ptyId = `pty-${id}`;
  (ptyProcesses as Map<string, unknown>).set(ptyId, { id: ptyId, pid: 4242, write: vi.fn(), onExit: vi.fn(), onData: vi.fn() });
  const agent = {
    id, name: id, status: 'waiting', waitingReason: 'idle', provider: 'claude', projectPath: project(), ptyCwd: project(),
    skills: [], output: [], lastActivity: new Date().toISOString(), ptyId, currentSessionId: `sid-${id}`,
    ...over,
  } as AgentStatus;
  agents.set(id, agent);
  return agent;
}

function orchestrator(): AgentStatus {
  const lead = { id: 'lead', name: 'Lead', status: 'running', role: 'orchestrator', provider: 'claude', projectPath: project(), skills: [], output: [], lastActivity: new Date().toISOString() } as AgentStatus;
  agents.set('lead', lead);
  return lead;
}

/** The transcript line Claude Code writes for a reply. */
function reply(agent: AgentStatus, text: string, at = Date.now(), usage?: { input: number; output: number }) {
  const file = transcriptPath(agent.projectPath, agent.currentSessionId!, os.homedir());
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.appendFileSync(file, JSON.stringify({
    type: 'assistant', timestamp: new Date(at).toISOString(),
    message: {
      id: `m-${at}`, role: 'assistant', model: 'claude-opus-5', content: [{ type: 'text', text }],
      ...(usage ? { usage: { input_tokens: usage.input, output_tokens: usage.output } } : {}),
    },
  }) + '\n');
}

let saidSeq = 0;
/** A Claude Code assistant message with its stop_reason, as the CLI writes it (BAC-1072). */
function claudeSays(agent: AgentStatus, content: unknown[], stopReason: string, at = Date.now(), id = `m-${at}-${++saidSeq}`) {
  const file = transcriptPath(agent.projectPath, agent.currentSessionId!, os.homedir());
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.appendFileSync(file, JSON.stringify({
    type: 'assistant', timestamp: new Date(at).toISOString(),
    message: { id, role: 'assistant', model: 'claude-opus-5', stop_reason: stopReason, content },
  }) + '\n');
}

/** What the CLI's hooks do around a turn: UserPromptSubmit, then the rest it comes to. */
function turnBegins(agent: AgentStatus, prompt: string) {
  agent.status = 'running';
  noteTurn(agent, { sessionId: agent.currentSessionId, text: prompt });
  emitAgentStatus(agent.id);
}
function rests(agent: AgentStatus, status: 'idle' | 'error' = 'idle', error?: string) {
  agent.status = status;
  if (error) agent.error = error;
  emitAgentStatus(agent.id);
}

const until = async (what: () => unknown, ms = 5_000) => {
  const end = Date.now() + ms;
  while (!what()) {
    if (Date.now() > end) throw new Error('waited too long');
    await new Promise((r) => setTimeout(r, 20));
  }
};

/** The envelope a sender line carries, as the real writer types it. */
const promptOf = (t: Typed) => (t.taskRef ? `Message from agent "Lead" ("lead"), task ${t.taskRef}: ${t.data}` : t.data);

describe('a task delegated into the agent\'s own terminal', () => {
  it('(D1, D2, D3) is typed into the terminal its card shows, under its asker\'s line, and answered at once with an id to follow', async () => {
    orchestrator();
    liveAgent('dev');
    const run = call('POST', '/api/agents/dev/run-task', 'lead', { task: 'review the notes', answer: 'started' });
    const { data, status } = await run.answer;
    expect(status).toBe(200);
    expect(data).toMatchObject({ ok: true, queued: false, outcome: 'starting' });
    expect(String(data.taskId)).toMatch(/^t-[0-9a-f]{8}$/);
    await until(() => typed.length === 1);
    expect(typed[0]).toMatchObject({ ptyId: 'pty-dev', data: 'review the notes', taskRef: data.taskId, sender: { kind: 'agent', id: 'lead' } });
    expect(acpRuns).toHaveLength(0);
  });

  it('(D4, D5) followed by its id: starting, then the ledger\'s task, then its end with the transcript\'s final message in full', async () => {
    orchestrator();
    const dev = liveAgent('dev');
    const { data } = await call('POST', '/api/agents/dev/run-task', 'lead', { task: 'review the notes', answer: 'started' }).answer;
    const ref = String(data.taskId);
    await until(() => typed.length === 1);
    expect((await call('GET', `/api/tasks/${ref}`, 'lead').answer).data.task).toMatchObject({ id: ref, outcome: 'starting' });

    reply(dev, 'an answer to an earlier task', Date.now() - 60_000);
    turnBegins(dev, promptOf(typed[0]));
    await new Promise((r) => setTimeout(r, 30));
    const running = (await call('GET', `/api/tasks/${ref}`, 'lead').answer).data.task as Record<string, unknown>;
    expect(running.outcome).toBe('running');
    expect(running.id).not.toBe(ref);

    const long = `The notes are fine. ${'detail '.repeat(1200)}END`;
    expect(Buffer.byteLength(long)).toBeGreaterThan(4000);
    reply(dev, 'Let me read them.');
    reply(dev, long, Date.now() + 5);
    dev.lastCleanOutput = long.slice(0, 4000);
    rests(dev);
    const wait = call('GET', `/api/tasks/${ref}?wait=10`, 'lead');
    const ended = (await wait.answer).data.task as Record<string, unknown>;
    expect(ended).toMatchObject({ outcome: 'completed', stopReason: 'end_turn', result: long });
    expect(liveTaskLedger()!.task(String(ended.id))).toMatchObject({ stopReason: 'end_turn', result: long });
  });

  it('(D6) an interrupted turn ends the task as stopped, interrupted, though no Stop came', async () => {
    orchestrator();
    const dev = liveAgent('dev');
    const { data } = await call('POST', '/api/agents/dev/run-task', 'lead', { task: 'a long job', answer: 'started' }).answer;
    await until(() => typed.length === 1);
    turnBegins(dev, promptOf(typed[0]));
    await new Promise((r) => setTimeout(r, 30));
    reply(dev, 'Starting the long job.');
    const file = transcriptPath(dev.projectPath, dev.currentSessionId!, os.homedir());
    fs.appendFileSync(file, JSON.stringify({ type: 'user', timestamp: new Date(Date.now() + 10).toISOString(), message: { role: 'user', content: [{ type: 'text', text: '[Request interrupted by user]' }] } }) + '\n');
    const ended = (await call('GET', `/api/tasks/${data.taskId}?wait=10`, 'lead').answer).data.task as Record<string, unknown>;
    expect(ended).toMatchObject({ outcome: 'stopped', stopReason: 'interrupted', result: 'Starting the long job.' });
  });

  it('(D7) a turn that fails ends as error, with what the CLI said', async () => {
    orchestrator();
    const dev = liveAgent('dev');
    const { data } = await call('POST', '/api/agents/dev/run-task', 'lead', { task: 'a job', answer: 'started' }).answer;
    await until(() => typed.length === 1);
    turnBegins(dev, promptOf(typed[0]));
    await new Promise((r) => setTimeout(r, 30));
    rests(dev, 'error', 'Not logged in · Please run /login');
    const ended = (await call('GET', `/api/tasks/${data.taskId}?wait=10`, 'lead').answer).data.task as Record<string, unknown>;
    expect(ended).toMatchObject({ outcome: 'error', stopReason: 'error' });
    expect(String(ended.error)).toContain('Not logged in');
  });

  it('(D8) a second task waits its turn, and goes in only after the first\'s answer was read', async () => {
    orchestrator();
    const dev = liveAgent('dev');
    const first = await call('POST', '/api/agents/dev/run-task', 'lead', { task: 'first job', answer: 'started' }).answer;
    await until(() => typed.length === 1);
    turnBegins(dev, promptOf(typed[0]));
    const second = await call('POST', '/api/agents/dev/run-task', 'lead', { task: 'second job', answer: 'started' }).answer;
    expect(second.data).toMatchObject({ queued: true, outcome: 'queued' });
    expect(String(second.data.queuedBehind)).toMatch(/from "Lead"/);
    await new Promise((r) => setTimeout(r, 600));
    expect(typed).toHaveLength(1);
    reply(dev, 'first answer');
    rests(dev);
    const one = (await call('GET', `/api/tasks/${first.data.taskId}?wait=10`, 'lead').answer).data.task as Record<string, unknown>;
    expect(one).toMatchObject({ outcome: 'completed', result: 'first answer' });
    await until(() => typed.length === 2);
    expect(typed[1]).toMatchObject({ ptyId: 'pty-dev', data: 'second job', taskRef: second.data.taskId });
  });

  it('(D10) a task the terminal refuses never started, says why, and frees the queue', async () => {
    orchestrator();
    liveAgent('dev');
    writeOutcome = 'refused';
    const { data } = await call('POST', '/api/agents/dev/run-task', 'lead', { task: 'a job', answer: 'started' }).answer;
    const ended = (await call('GET', `/api/tasks/${data.taskId}?wait=10`, 'lead').answer).data.task as Record<string, unknown>;
    expect(ended.outcome).toBe('error');
    expect(String(ended.error)).toMatch(/never started/);
    writeOutcome = 'written';
    const next = await call('POST', '/api/agents/dev/run-task', 'lead', { task: 'another', answer: 'started' }).answer;
    expect(next.data).toMatchObject({ queued: false });
  });

  it('(D11) a model asked for one task, the session already open, is said not taken', async () => {
    orchestrator();
    liveAgent('dev', { model: 'sonnet' });
    const { data } = await call('POST', '/api/agents/dev/run-task', 'lead', { task: 'a job', model: 'opus', answer: 'started' }).answer;
    await until(() => typed.length === 1);
    const task = (await call('GET', `/api/tasks/${data.taskId}`, 'lead').answer).data.task as Record<string, unknown>;
    expect(task.model).toMatchObject({ asked: 'opus', taken: false, own: 'sonnet' });
  });

  it('(D12) a CLI whose turns Tars cannot see: typed in, then said delivered, with what is not read', async () => {
    orchestrator();
    liveAgent('oc', { provider: 'opencode' });
    const { data } = await call('POST', '/api/agents/oc/run-task', 'lead', { task: 'a job', answer: 'started' }).answer;
    await until(() => typed.length === 1);
    const task = (await call('GET', `/api/tasks/${data.taskId}?wait=5`, 'lead').answer).data.task as Record<string, unknown>;
    expect(task.outcome).toBe('delivered');
    expect(String(task.error)).toMatch(/opencode/);
    expect(String(task.error)).toMatch(/cannot see when its turn ends/);
  });

  it('(D20) a task keeps its own tokens when another task follows in the same session', async () => {
    orchestrator();
    const dev = liveAgent('dev');
    const first = await call('POST', '/api/agents/dev/run-task', 'lead', { task: 'first job', answer: 'started' }).answer;
    await until(() => typed.length === 1);
    turnBegins(dev, promptOf(typed[0]));
    await new Promise((r) => setTimeout(r, 20));
    reply(dev, 'first answer', Date.now(), { input: 1000, output: 10 });
    rests(dev);
    const one = (await call('GET', `/api/tasks/${first.data.taskId}?wait=10`, 'lead').answer).data.task as Record<string, unknown>;
    expect(one).toMatchObject({ outcome: 'completed', result: 'first answer' });

    await new Promise((r) => setTimeout(r, 20));
    const second = await call('POST', '/api/agents/dev/run-task', 'lead', { task: 'second job', answer: 'started' }).answer;
    await until(() => typed.length === 2);
    turnBegins(dev, promptOf(typed[1]));
    await new Promise((r) => setTimeout(r, 20));
    reply(dev, 'second answer', Date.now(), { input: 2000, output: 20 });
    rests(dev);
    const two = (await call('GET', `/api/tasks/${second.data.taskId}?wait=10`, 'lead').answer).data.task as Record<string, unknown>;
    expect(two).toMatchObject({ outcome: 'completed', result: 'second answer' });

    const again = (await call('GET', `/api/tasks/${first.data.taskId}`, 'lead').answer).data.task as Record<string, unknown>;
    expect(again.usage).toMatchObject({ inputTokens: 1000, outputTokens: 10, totalTokens: 1010 });
  });
});

describe('a task delegated into a gemini agent, whose hooks say when its turns begin and end', () => {
  it('(G1) is followed to its turn\'s end, and answered with what its hooks gave', async () => {
    orchestrator();
    const gem = liveAgent('gem', { provider: 'gemini' });
    const { data } = await call('POST', '/api/agents/gem/run-task', 'lead', { task: 'review the notes', answer: 'started' }).answer;
    await until(() => typed.length === 1);
    turnBegins(gem, promptOf(typed[0]));
    await new Promise((r) => setTimeout(r, 30));
    expect(((await call('GET', `/api/tasks/${data.taskId}`, 'lead').answer).data.task as Record<string, unknown>).outcome).toBe('running');
    // AfterAgent: its answer (prompt_response), then the rest.
    gem.lastCleanOutput = 'The notes are fine.';
    rests(gem);
    const ended = (await call('GET', `/api/tasks/${data.taskId}?wait=10`, 'lead').answer).data.task as Record<string, unknown>;
    expect(ended).toMatchObject({ outcome: 'completed', stopReason: 'end_turn', result: 'The notes are fine.' });
  });

  it('(G2) a second task goes in at the first\'s end, and is answered with its own', async () => {
    orchestrator();
    const gem = liveAgent('gem', { provider: 'gemini' });
    const first = await call('POST', '/api/agents/gem/run-task', 'lead', { task: 'first job', answer: 'started' }).answer;
    await until(() => typed.length === 1);
    turnBegins(gem, promptOf(typed[0]));
    const second = await call('POST', '/api/agents/gem/run-task', 'lead', { task: 'second job', answer: 'started' }).answer;
    expect(second.data).toMatchObject({ queued: true, outcome: 'queued' });
    await new Promise((r) => setTimeout(r, 300));
    expect(typed).toHaveLength(1);
    gem.lastCleanOutput = 'first answer';
    rests(gem);
    expect(((await call('GET', `/api/tasks/${first.data.taskId}?wait=10`, 'lead').answer).data.task as Record<string, unknown>).result).toBe('first answer');
    await until(() => typed.length === 2);
    turnBegins(gem, promptOf(typed[1]));
    await new Promise((r) => setTimeout(r, 30));
    gem.lastCleanOutput = 'second answer';
    rests(gem);
    expect(((await call('GET', `/api/tasks/${second.data.taskId}?wait=10`, 'lead').answer).data.task as Record<string, unknown>)).toMatchObject({ outcome: 'completed', result: 'second answer' });
  });
});

describe('a task delegated into a gemini whose hooks never post (the Audit\'s L2 on #478)', () => {
  it('(G3) ends as an error once its turn has not begun within the wait, and the next task goes in', async () => {
    orchestrator();
    liveAgent('gem', { provider: 'gemini' });
    const first = await call('POST', '/api/agents/gem/run-task', 'lead', { task: 'first job', answer: 'started' }).answer;
    await until(() => typed.length === 1);
    const second = await call('POST', '/api/agents/gem/run-task', 'lead', { task: 'second job', answer: 'started' }).answer;
    expect(second.data).toMatchObject({ queued: true });
    // The wait for its turn is counted from when it went in: the clock is taken from there on.
    vi.useFakeTimers({ shouldAdvanceTime: true, toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'Date'] });
    try {
      // No BeforeAgent ever comes: nothing but the wait ends it.
      await vi.advanceTimersByTimeAsync(15 * 60_000 + 5_000);
      const ended = (await call('GET', `/api/tasks/${first.data.taskId}?wait=5`, 'lead').answer).data.task as Record<string, unknown>;
      expect(ended.outcome).toBe('error');
      expect(String(ended.error)).toMatch(/did not begin within 15 minutes/);
      await until(() => typed.length === 2);
      expect(typed[1].data).toContain('second job');
    } finally {
      vi.useRealTimers();
    }
  }, 120_000);
});

describe('a task delegated to a codex agent', () => {
  it("(D18) is followed to its turn's end, as codex's session log tells it, and answered with its final message", async () => {
    orchestrator();
    const dev = liveAgent('dev', { provider: 'codex' });
    const { data } = await call('POST', '/api/agents/dev/run-task', 'lead', { task: 'a job', answer: 'started' }).answer;
    await until(() => typed.length === 1);
    turnBegins(dev, promptOf(typed[0]));
    await new Promise((r) => setTimeout(r, 30));
    // The answer codex wrote at the turn's end (task_complete's last_agent_message), posted in full.
    const long = `Done. ${'detail '.repeat(1200)}END`;
    dev.lastCleanOutput = long;
    rests(dev);
    const ended = (await call('GET', `/api/tasks/${data.taskId}?wait=10`, 'lead').answer).data.task as Record<string, unknown>;
    expect(ended).toMatchObject({ outcome: 'completed', stopReason: 'end_turn', result: long });
  });
});

describe('a task delegated to a codex agent, its turn interrupted', () => {
  it('(D19) ends as stopped, interrupted, when codex logs the turn aborted, then rests', async () => {
    orchestrator();
    const dev = liveAgent('dev', { provider: 'codex' });
    const { data } = await call('POST', '/api/agents/dev/run-task', 'lead', { task: 'a long job', answer: 'started' }).answer;
    await until(() => typed.length === 1);
    turnBegins(dev, promptOf(typed[0]));
    await new Promise((r) => setTimeout(r, 30));
    // What the session watch does on codex's turn_aborted (main.ts wires it to this), then its post of the rest.
    turnInterrupted(dev.id, dev.currentSessionId!);
    rests(dev);
    const ended = (await call('GET', `/api/tasks/${data.taskId}?wait=10`, 'lead').answer).data.task as Record<string, unknown>;
    expect(ended).toMatchObject({ outcome: 'stopped', stopReason: 'interrupted' });
  });

  it("(D19) an interrupt from a session that is not the agent's is not its task's", async () => {
    orchestrator();
    const dev = liveAgent('dev', { provider: 'codex' });
    const { data } = await call('POST', '/api/agents/dev/run-task', 'lead', { task: 'a job', answer: 'started' }).answer;
    await until(() => typed.length === 1);
    turnBegins(dev, promptOf(typed[0]));
    await new Promise((r) => setTimeout(r, 30));
    turnInterrupted(dev.id, 'an-older-session');
    dev.lastCleanOutput = 'all done';
    rests(dev);
    const ended = (await call('GET', `/api/tasks/${data.taskId}?wait=10`, 'lead').answer).data.task as Record<string, unknown>;
    expect(ended).toMatchObject({ outcome: 'completed', stopReason: 'end_turn', result: 'all done' });
  });
});

describe('a task delegated to a grok agent', () => {
  const SESSION = '0193f6a2-7c1e-7d3b-9a4e-5f2b8c1d0e7a';
  const savedGrokHome = process.env.GROK_HOME;
  afterEach(() => {
    if (savedGrokHome === undefined) delete process.env.GROK_HOME;
    else process.env.GROK_HOME = savedGrokHome;
  });

  it('(D20) is answered with the worker\'s final answer from grok\'s transcript, in full, not "delivered" or the hooks\' copy', async () => {
    const grokHome = fs.mkdtempSync(path.join(os.tmpdir(), 'tars-grok-home-'));
    process.env.GROK_HOME = grokHome;
    orchestrator();
    const dev = liveAgent('dev', { provider: 'grok', currentSessionId: SESSION });
    await postHook({ agent_id: 'dev', session_id: SESSION, status: 'waiting', source: 'startup', waiting_reason: 'idle' });
    const { data } = await call('POST', '/api/agents/dev/run-task', 'lead', { task: 'review the notes', answer: 'started' }).answer;
    await until(() => typed.length === 1);
    const userPrompt = promptOf(typed[0]);
    turnBegins(dev, userPrompt);
    await new Promise((r) => setTimeout(r, 30));
    const long = `The notes are fine. ${'detail '.repeat(1200)}END`;
    const file = grokTranscriptPath(dev.projectPath, SESSION, os.homedir())!;
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, [
      JSON.stringify({ role: 'user', message: { content: [{ type: 'text', text: `<timestamp>2026-12-19T10:00:00.000Z</timestamp>\n<user_query>\n${userPrompt}\n</user_query>` }] } }),
      JSON.stringify({ role: 'assistant', message: { content: [{ type: 'text', text: 'Let me read the notes.' }, { type: 'tool_use', id: 'c1', name: 'Read', input: {} }] } }),
      JSON.stringify({ role: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 'c1', content: 'ok' }] } }),
      JSON.stringify({ role: 'assistant', message: { content: [{ type: 'text', text: long }] } }),
    ].join('\n') + '\n');
    dev.lastCleanOutput = long.slice(0, 4000);
    rests(dev);
    const ended = (await call('GET', `/api/tasks/${data.taskId}?wait=10`, 'lead').answer).data.task as Record<string, unknown>;
    expect(ended).toMatchObject({ outcome: 'completed', stopReason: 'end_turn', result: long });
    expect(ended.outcome).not.toBe('delivered');
    expect(ended.result).not.toBe(dev.lastCleanOutput);
  });

  it('(BAC-1121) no hook ever: the task is delivered at once, not followed for a turn that never comes', async () => {
    orchestrator();
    const dev = liveAgent('dev', { provider: 'grok', currentSessionId: SESSION, status: 'waiting', waitingReason: 'idle' });
    const { data } = await call('POST', '/api/agents/dev/run-task', 'lead', { task: 'review the notes', answer: 'started' }).answer;
    expect(data).toMatchObject({ ok: true, started: true, outcome: 'delivered' });
    expect(String(data.error)).toMatch(/gives Tars no hook/);
    await until(() => typed.length === 1);
    expect(dev.status).toBe('running');
  });

  it('(BAC-1121) a turn with no end hook: the stall watch delivers it, and the caller stops waiting', async () => {
    orchestrator();
    const dev = liveAgent('dev', { provider: 'grok', currentSessionId: SESSION, status: 'waiting', waitingReason: 'idle' });
    await postHook({ agent_id: 'dev', session_id: SESSION, status: 'waiting', source: 'startup', waiting_reason: 'idle' });
    const run = call('POST', '/api/agents/dev/run-task', 'lead', { task: 'a long job' });
    await until(() => typed.length === 1);
    turnBegins(dev, promptOf(typed[0]));
    await new Promise((r) => setTimeout(r, 30));
    const file = grokTranscriptPath(dev.projectPath, SESSION, os.homedir())!;
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, '{}\n');
    const old = new Date(Date.UTC(2026, 11, 23, 4, 0, 0) - 31 * 60_000);
    fs.utimesSync(file, old, old);
    await checkStalls(Date.UTC(2026, 11, 23, 4, 0, 0), {
      procs: async () => [
        { pid: 4242, ppid: 1, stat: 'S+', age: 3600, command: '/bin/zsh -l' },
        { pid: 4243, ppid: 4242, stat: 'S+', age: 3600, command: '/Users/x/.local/bin/grok --trust' },
      ],
      mcpServers: () => [],
    });
    expect(dev.stalledSince).toBeTruthy();
    const { data } = await run.answer;
    expect(data).toMatchObject({ ok: true, started: true, outcome: 'delivered' });
  });
});

describe('a task\'s final answer after the last action (BAC-1072)', () => {
  it('(T1) waits for a final line written just after the task ended', async () => {
    orchestrator();
    const dev = liveAgent('dev');
    const { data } = await call('POST', '/api/agents/dev/run-task', 'lead', { task: 'review the notes', answer: 'started' }).answer;
    const ref = String(data.taskId);
    await until(() => typed.length === 1);
    turnBegins(dev, promptOf(typed[0]));
    await new Promise((r) => setTimeout(r, 30));
    const narrationId = `m-narr-${++saidSeq}`;
    claudeSays(dev, [{ type: 'text', text: 'Let me read the notes, and check every detail before I answer this task.' }], 'tool_use', Date.now(), narrationId);
    claudeSays(dev, [{ type: 'tool_use', id: 'tu1', name: 'Read', input: { file_path: 'a' } }], 'tool_use', Date.now(), narrationId);
    // The task ends before the CLI has written its final line (the race behind BAC-1072).
    rests(dev);
    const late = setTimeout(() => {
      claudeSays(dev, [{ type: 'text', text: 'The notes are fine.' }], 'end_turn', Date.now() + 5);
    }, 150);
    const ended = (await call('GET', `/api/tasks/${ref}?wait=10`, 'lead').answer).data.task as Record<string, unknown>;
    clearTimeout(late);
    expect(ended).toMatchObject({ outcome: 'completed', stopReason: 'end_turn', result: 'The notes are fine.' });
  });

  it('(T2) says the final answer is missing instead of returning the stale lastCleanOutput', async () => {
    orchestrator();
    const dev = liveAgent('dev');
    const { data } = await call('POST', '/api/agents/dev/run-task', 'lead', { task: 'review the notes', answer: 'started' }).answer;
    const ref = String(data.taskId);
    await until(() => typed.length === 1);
    turnBegins(dev, promptOf(typed[0]));
    await new Promise((r) => setTimeout(r, 30));
    const narration = 'Let me read the notes, and check every detail before I answer this task.';
    claudeSays(dev, [{ type: 'text', text: narration }], 'tool_use');
    dev.lastCleanOutput = narration;
    vi.useFakeTimers({ shouldAdvanceTime: true, toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'Date'] });
    try {
      rests(dev);
      await vi.advanceTimersByTimeAsync(FINAL_ANSWER_WAIT_MS + 2_000);
      const ended = (await call('GET', `/api/tasks/${ref}?wait=5`, 'lead').answer).data.task as Record<string, unknown>;
      expect(ended.outcome).toBe('completed');
      expect(ended.result).toBeUndefined();
    } finally {
      vi.useRealTimers();
    }
  }, 30_000);

  it('(T3) a turn cut on a tool call keeps what the agent had written, at once', async () => {
    orchestrator();
    const dev = liveAgent('dev');
    const { data } = await call('POST', '/api/agents/dev/run-task', 'lead', { task: 'a long job', answer: 'started' }).answer;
    await until(() => typed.length === 1);
    turnBegins(dev, promptOf(typed[0]));
    await new Promise((r) => setTimeout(r, 30));
    claudeSays(dev, [{ type: 'text', text: 'Starting the long job.' }, { type: 'tool_use', id: 'tu1', name: 'Bash', input: {} }], 'tool_use');
    const file = transcriptPath(dev.projectPath, dev.currentSessionId!, os.homedir());
    fs.appendFileSync(file, JSON.stringify({ type: 'user', timestamp: new Date(Date.now() + 10).toISOString(), message: { role: 'user', content: [{ type: 'text', text: '[Request interrupted by user]' }] } }) + '\n');
    const ended = (await call('GET', `/api/tasks/${data.taskId}?wait=10`, 'lead').answer).data.task as Record<string, unknown>;
    expect(ended).toMatchObject({ outcome: 'stopped', stopReason: 'interrupted', result: 'Starting the long job.' });
  });

  it('(T4) no transcript to read: the hooks\' copy is the answer, as before', async () => {
    orchestrator();
    const dev = liveAgent('dev');
    const { data } = await call('POST', '/api/agents/dev/run-task', 'lead', { task: 'a job', answer: 'started' }).answer;
    await until(() => typed.length === 1);
    turnBegins(dev, promptOf(typed[0]));
    await new Promise((r) => setTimeout(r, 30));
    dev.lastCleanOutput = 'What the Stop hook gave.';
    rests(dev);
    const ended = (await call('GET', `/api/tasks/${data.taskId}?wait=10`, 'lead').answer).data.task as Record<string, unknown>;
    expect(ended).toMatchObject({ outcome: 'completed', result: 'What the Stop hook gave.' });
  });
});

describe('a task read by its id just after its end', () => {
  /** A task whose turn just ended, its last words beside an action: the ledger has its end, its answer is still to come. */
  async function justEnded(): Promise<{ dev: AgentStatus; ref: string; ledgerId: string }> {
    orchestrator();
    const dev = liveAgent('dev');
    const { data } = await call('POST', '/api/agents/dev/run-task', 'lead', { task: 'review the notes', answer: 'started' }).answer;
    const ref = String(data.taskId);
    await until(() => typed.length === 1);
    turnBegins(dev, promptOf(typed[0]));
    claudeSays(dev, [{ type: 'text', text: 'Let me read the notes before I answer.' }, { type: 'tool_use', id: 'tu1', name: 'Read', input: {} }], 'tool_use');
    await new Promise((r) => setTimeout(r, 30));
    const asked = Date.now();
    const running = (await call('GET', `/api/tasks/${ref}`, 'lead').answer).data.task as Record<string, unknown>;
    expect(running.outcome).toBe('running');
    expect(Date.now() - asked, '(W3) a task at work is not held').toBeLessThan(400);
    rests(dev);
    const ledgerId = String(running.id);
    expect(liveTaskLedger()!.task(ledgerId)).toMatchObject({ outcome: 'completed' });
    return { dev, ref, ledgerId };
  }
  const read = async (id: string, wait = '') => (await call('GET', `/api/tasks/${id}${wait}`, 'lead').answer).data.task as Record<string, unknown>;
  let later: ReturnType<typeof setTimeout> | undefined;
  /** Its final line, written that long after its end (under the 2 s the reader takes a line within), and never once the case is over: the next one has the same transcript. */
  const answersIn = (dev: AgentStatus, ms: number) => { later = setTimeout(() => claudeSays(dev, [{ type: 'text', text: 'The notes are fine.' }], 'end_turn'), ms); };
  afterEach(() => clearTimeout(later));

  it('(W1, W3) is given with its answer, by either of its ids', async () => {
    const { dev, ref, ledgerId } = await justEnded();
    answersIn(dev, 1_200);
    const both = await Promise.all([read(ref), read(ledgerId)]);
    for (const task of both) expect(task).toMatchObject({ outcome: 'completed', stopReason: 'end_turn', result: 'The notes are fine.' });
  });

  it('(W2) is said completed without an answer when none comes, within seconds', async () => {
    const { ref } = await justEnded();
    const asked = Date.now();
    const task = await read(ref);
    expect(task.outcome).toBe('completed');
    expect(task.result).toBeUndefined();
    expect(Date.now() - asked).toBeGreaterThan(FINAL_ANSWER_WAIT_MS - 500);
    expect(Date.now() - asked).toBeLessThan(FINAL_ANSWER_WAIT_MS + 3_000);
    const again = Date.now();
    expect((await read(ref)).result).toBeUndefined();
    expect(Date.now() - again, 'held a second time').toBeLessThan(400);
  }, 30_000);

  it('(W4) a wait that runs out while its answer is being read still gives it', async () => {
    const { dev, ref } = await justEnded();
    answersIn(dev, 1_500);
    expect(await read(ref, '?wait=1')).toMatchObject({ outcome: 'completed', result: 'The notes are fine.' });
  }, 30_000);

  it('(W5) is not held with a reading that does not end, and has its answer once it does', async () => {
    let release!: () => void;
    readingHeld = new Promise((resolve) => { release = resolve; });
    try {
      const { dev, ref } = await justEnded();
      claudeSays(dev, [{ type: 'text', text: 'The notes are fine.' }], 'end_turn');
      const task = await Promise.race([read(ref), new Promise<null>((r) => setTimeout(() => r(null), 13_000))]);
      expect(task, 'still held 13 s after its end').not.toBeNull();
      expect(task!.outcome).toBe('completed');
      expect(task!.result).toBeUndefined();
      release();
      await vi.waitFor(async () => expect(await read(ref)).toMatchObject({ outcome: 'completed', result: 'The notes are fine.' }), { timeout: 5_000 });
    } finally {
      release();
      readingHeld = undefined;
    }
  }, 30_000);
});

describe('the next task while an answer is waited for (BAC-1072)', () => {
  it('(T5, T6, T7) goes in at once, keeps its turn, and lends the first one nothing', async () => {
    orchestrator();
    const dev = liveAgent('dev');
    const first = String((await call('POST', '/api/agents/dev/run-task', 'lead', { task: 'the first job', answer: 'started' }).answer).data.taskId);
    await until(() => typed.length === 1);
    turnBegins(dev, promptOf(typed[0]));
    const second = String((await call('POST', '/api/agents/dev/run-task', 'lead', { task: 'the second job', answer: 'started' }).answer).data.taskId);
    await new Promise((r) => setTimeout(r, 30));
    // No transcript to read: the longest wait, and the hooks' copy is all there is.
    dev.lastCleanOutput = 'What the first job gave.';
    const ended = Date.now();
    rests(dev);
    await until(() => typed.length === 2, FINAL_ANSWER_WAIT_MS + 2_000);
    expect(Date.now() - ended).toBeLessThan(FINAL_ANSWER_WAIT_MS - 1_000);
    expect(oneTaskQueue.busyRun('dev')?.taskRef).toBe(second);
    dev.lastCleanOutput = 'What the second job says.';
    const read = (await call('GET', `/api/tasks/${first}?wait=10`, 'lead').answer).data.task as Record<string, unknown>;
    expect(read).toMatchObject({ outcome: 'completed', result: 'What the first job gave.' });
    await new Promise((r) => setTimeout(r, 50));
    expect(oneTaskQueue.busyRun('dev')?.taskRef).toBe(second);
    turnBegins(dev, promptOf(typed[1]));
    await new Promise((r) => setTimeout(r, 30));
    rests(dev);
    const next = (await call('GET', `/api/tasks/${second}?wait=10`, 'lead').answer).data.task as Record<string, unknown>;
    expect(next).toMatchObject({ outcome: 'completed', result: 'What the second job says.' });
    await until(() => !oneTaskQueue.busyRun('dev'));
  }, 30_000);
});

describe('what Tars types about a question while a final answer is waited for (the Audit\'s B1 on #1034)', () => {
  const FINAL = 'The migration is reversible, and both queries got their index.';
  const GONE = 'has now been sent to the user';
  const REPLY = 'Use the staging one.';
  let hermes: FakeRelay;
  beforeAll(async () => { hermes = await startFakeRelay(); });
  afterAll(async () => {
    stopHermesRelay();
    await hermes.close();
  });
  beforeEach(() => {
    fs.rmSync(path.join(os.homedir(), '.tars-private'), { recursive: true, force: true });
    hermes.mode = 'ok';
    hermes.sends.length = 0;
    hermes.replies.length = 0;
    writeHermesConnection({ mode: 'local', localPort: hermes.port, authMode: 'token', token: hermes.token });
    startHermesRelay({ pollMs: 0 });
    startUserQuestions({ sweep: false });
  });

  const typedWith = (words: string) => typed.filter((t) => t.ptyId === 'pty-dev' && t.data.includes(words)).length;
  const toldTheUser = () => hermes.sends.filter((s) => s.ref.startsWith('notice:')).map((s) => s.text);
  const taskEnd = async (ref: string) => (await call('GET', `/api/tasks/${ref}?wait=10`, 'lead').answer).data.task as Record<string, unknown>;

  /** An orchestrator at work on a task another project's gave it, which asked the user, its last words beside an action. */
  async function atWorkWithAQuestion(mode: FakeRelay['mode']): Promise<{ dev: AgentStatus; ref: string }> {
    orchestrator().projectPath = path.join(tmp, 'another-project');
    const dev = liveAgent('dev', { role: 'orchestrator' });
    const { data } = await call('POST', '/api/agents/dev/run-task', 'lead', { task: 'check the migration', answer: 'started', allowCrossProject: true }).answer;
    await until(() => typed.length === 1);
    turnBegins(dev, promptOf(typed[0]));
    hermes.mode = mode;
    expect(await askUser({ agentId: 'dev', question: 'Which database?' })).toMatchObject({ ok: true, ...(mode === 'ok' ? {} : { queued: true }) });
    hermes.mode = 'ok';
    claudeSays(dev, [{ type: 'text', text: 'Let me run the queries before I answer.' }, { type: 'tool_use', id: 'tu1', name: 'Bash', input: {} }], 'tool_use');
    await new Promise((r) => setTimeout(r, 30));
    // At its prompt, Claude Code writes what is typed there as the prompt of a turn, and answers it.
    cliTakes = (prompt) => {
      const file = transcriptPath(dev.projectPath, dev.currentSessionId!, os.homedir());
      fs.appendFileSync(file, `${JSON.stringify({ type: 'user', timestamp: new Date().toISOString(), message: { role: 'user', content: prompt } })}\n`);
    };
    return { dev, ref: String(data.taskId) };
  }
  const finalLineIn = (dev: AgentStatus, ms: number) => setTimeout(() => claudeSays(dev, [{ type: 'text', text: FINAL }], 'end_turn', Date.now() + 5), ms);

  it('(Q1) the notice that a kept question has gone leaves the task its answer, and goes in once after it', async () => {
    const { dev, ref } = await atWorkWithAQuestion('down');
    rests(dev);
    await relayTick();
    expect(hermes.sends.filter((s) => s.kind === 'question')).toHaveLength(1);
    finalLineIn(dev, 150);
    expect(await taskEnd(ref)).toMatchObject({ outcome: 'completed', stopReason: 'end_turn', result: FINAL });
    await until(() => typedWith(GONE) === 1);
    await relayTick();
    await new Promise((r) => setTimeout(r, 100));
    expect(typedWith(GONE)).toBe(1);
  }, 30_000);

  it('(Q2) the user\'s reply leaves the task its answer, and goes in once after it', async () => {
    const { dev, ref } = await atWorkWithAQuestion('ok');
    rests(dev);
    hermes.reply({ messageId: hermes.sends.find((s) => s.kind === 'question')!.messageId }, REPLY);
    const round = relayTick();
    finalLineIn(dev, 150);
    expect(await taskEnd(ref)).toMatchObject({ outcome: 'completed', stopReason: 'end_turn', result: FINAL });
    await round;
    await relayTick();
    expect(typedWith(REPLY)).toBe(1);
    expect(toldTheUser()).toEqual(['Passed to dev.']);
    expect(openQuestionOf('dev')).toBeUndefined();
  }, 30_000);

  it('(Q3) no final line comes: the notice goes in once the wait is over, and what is said to it is not the answer', async () => {
    const { dev, ref } = await atWorkWithAQuestion('down');
    const writes = cliTakes!;
    cliTakes = (prompt) => {
      writes(prompt);
      claudeSays(dev, [{ type: 'text', text: 'Good, I wait for their answer.' }], 'end_turn', Date.now() + 5);
    };
    const ended = Date.now();
    rests(dev);
    await relayTick();
    await until(() => typedWith(GONE) === 1, FINAL_ANSWER_WAIT_MS + 5_000);
    expect(Date.now() - ended).toBeGreaterThanOrEqual(FINAL_ANSWER_WAIT_MS - 50);
    const end = await taskEnd(ref);
    expect(end.outcome).toBe('completed');
    expect(end.result).toBeUndefined();
    expect(typedWith(GONE)).toBe(1);
  }, 30_000);

  it('(Q4) its agent stopped meanwhile: the user is told their reply did not go in, and the question stays open', async () => {
    const { dev } = await atWorkWithAQuestion('ok');
    rests(dev);
    hermes.reply({ messageId: hermes.sends.find((s) => s.kind === 'question')!.messageId }, REPLY);
    const round = relayTick();
    await new Promise((r) => setTimeout(r, 200));
    (ptyProcesses as Map<string, unknown>).delete('pty-dev');
    dev.ptyId = undefined;
    dev.status = 'stopped';
    await round;
    expect(typedWith(REPLY)).toBe(0);
    expect(toldTheUser()).toEqual([expect.stringMatching(/^Not delivered: dev has no session running\./)]);
    expect(openQuestionOf('dev')).toBeDefined();
  }, 30_000);

  it('(Q5) in the middle of the turn, with no answer to wait for, the notice goes in at once', async () => {
    await atWorkWithAQuestion('down');
    await relayTick();
    expect(typedWith(GONE)).toBe(1);
  });
});

describe('a task from another project', () => {
  it('(D13) allowed with allowCrossProject: true, goes into the target\'s terminal', async () => {
    const lead = orchestrator();
    lead.projectPath = path.join(tmp, 'another-project');
    liveAgent('dev');
    const { data, status } = await call('POST', '/api/agents/dev/run-task', 'lead', { task: 'cross', answer: 'started', allowCrossProject: true }).answer;
    expect(status).toBe(200);
    expect(data).toMatchObject({ ok: true, queued: false });
    await until(() => typed.length === 1);
    expect(typed[0]).toMatchObject({ ptyId: 'pty-dev', data: 'cross' });
  });
});

describe('the asker following its task', () => {
  it('(D9) is not told its end in its own terminal as well', async () => {
    const lead = orchestrator();
    // At its prompt: news for it would be typed in at once.
    lead.status = 'waiting';
    lead.waitingReason = 'idle';
    const leadPty = { id: 'pty-lead', pid: 4343, write: vi.fn(), onExit: vi.fn(), onData: vi.fn() };
    (ptyProcesses as Map<string, unknown>).set('pty-lead', leadPty);
    agents.get('lead')!.ptyId = 'pty-lead';
    const dev = liveAgent('dev');
    const { data } = await call('POST', '/api/agents/dev/run-task', 'lead', { task: 'a job', answer: 'started' }).answer;
    await until(() => typed.length === 1);
    turnBegins(dev, promptOf(typed[0]));
    const wait = call('GET', `/api/tasks/${data.taskId}?wait=10`, 'lead');
    await new Promise((r) => setTimeout(r, 50));
    reply(dev, 'done');
    rests(dev);
    expect(((await wait.answer).data.task as Record<string, unknown>).result).toBe('done');
    await new Promise((r) => setTimeout(r, 300));
    expect(typed.filter((t) => t.ptyId === 'pty-lead')).toEqual([]);
  });
});

/** A background Bash the CLI started in its turn, as Claude Code writes its result. */
function backgroundStarted(agent: AgentStatus, id: string, at = Date.now()) {
  const file = transcriptPath(agent.projectPath, agent.currentSessionId!, os.homedir());
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.appendFileSync(file, JSON.stringify({ type: 'user', timestamp: new Date(at).toISOString(), message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: `tu-${id}`, content: 'started' }] }, toolUseResult: { backgroundTaskId: id } }) + '\n');
}

describe('a delegated task and the background work of a turn (the Audit\'s gate of 6fb17592)', () => {
  it('(D14) its turn opens a task of its own after an earlier turn that left background work: its asker follows it', async () => {
    orchestrator();
    const dev = liveAgent('dev');
    turnBegins(dev, 'the user typed: start the dev server');
    await new Promise((r) => setTimeout(r, 20));
    backgroundStarted(dev, 'bgserver1');
    reply(dev, 'Started the server in the background.');
    rests(dev);
    await new Promise((r) => setTimeout(r, 100));
    const before = liveTaskLedger()!.openTaskOf('dev')?.id;
    expect(before, 'the earlier task is open while its server runs').toBeDefined();
    const { data } = await call('POST', '/api/agents/dev/run-task', 'lead', { task: 'review the notes', answer: 'started' }).answer;
    const ref = String(data.taskId);
    await until(() => typed.length === 1);
    turnBegins(dev, promptOf(typed[0]));
    await new Promise((r) => setTimeout(r, 50));
    reply(dev, 'ANSWER-TO-REVIEW');
    rests(dev);
    const g = await call('GET', `/api/tasks/${ref}?wait=3`, 'lead').answer;
    expect(g.status, JSON.stringify(g.data)).toBe(200);
    const task = g.data.task as Record<string, unknown>;
    expect(task).toMatchObject({ requesterAgentId: 'lead', outcome: 'completed', result: 'ANSWER-TO-REVIEW' });
    expect(task.id, 'counted into the earlier task').not.toBe(before);
    expect(liveTaskLedger()!.task(before!)?.endedAt, 'the earlier task still open').not.toBeNull();
  });

  it('(D15) it ends at its turn\'s rest with its answer and what it left running, and the next task is not held', async () => {
    orchestrator();
    const dev = liveAgent('dev');
    const { data } = await call('POST', '/api/agents/dev/run-task', 'lead', { task: 'start the server and report', answer: 'started' }).answer;
    const ref = String(data.taskId);
    await until(() => typed.length === 1);
    turnBegins(dev, promptOf(typed[0]));
    await new Promise((r) => setTimeout(r, 20));
    backgroundStarted(dev, 'bgserver2');
    reply(dev, 'The server runs on :3000.');
    rests(dev);
    const g = await call('GET', `/api/tasks/${ref}?wait=3`, 'lead').answer;
    const task = g.data.task as Record<string, unknown>;
    expect(task, JSON.stringify(g.data)).toMatchObject({ outcome: 'completed', result: 'The server runs on :3000.', backgroundLeft: ['bgserver2'] });
    const next = await call('POST', '/api/agents/dev/run-task', 'lead', { task: 'second task', answer: 'started' }).answer;
    expect(next.data, 'held behind the server').toMatchObject({ queued: false, outcome: 'starting' });
  });

  it('(D16) a turn tagged with another task\'s id is not this task\'s', async () => {
    orchestrator();
    const dev = liveAgent('dev');
    const { data } = await call('POST', '/api/agents/dev/run-task', 'lead', { task: 'review the notes', answer: 'started' }).answer;
    const ref = String(data.taskId);
    await until(() => typed.length === 1);
    turnBegins(dev, 'Message from agent "Lead" ("lead"), task t-0000dead: something else');
    await new Promise((r) => setTimeout(r, 300));
    expect((await call('GET', `/api/tasks/${ref}`, 'lead').answer).data.task).toMatchObject({ id: ref, outcome: 'starting' });
    rests(dev);
    await new Promise((r) => setTimeout(r, 100));
    turnBegins(dev, promptOf(typed[0]));
    reply(dev, 'mine');
    rests(dev);
    const g = await call('GET', `/api/tasks/${ref}?wait=3`, 'lead').answer;
    expect(g.data.task).toMatchObject({ outcome: 'completed', result: 'mine' });
  });

  it('(D17) a task whose turn writes no text is not answered with the task before it', async () => {
    orchestrator();
    const dev = liveAgent('dev');
    const first = await call('POST', '/api/agents/dev/run-task', 'lead', { task: 'first', answer: 'started' }).answer;
    await until(() => typed.length === 1);
    turnBegins(dev, promptOf(typed[0]));
    reply(dev, 'FIRST-ANSWER');
    rests(dev);
    expect(((await call('GET', `/api/tasks/${String(first.data.taskId)}?wait=3`, 'lead').answer).data.task as Record<string, unknown>).result).toBe('FIRST-ANSWER');
    await new Promise((r) => setTimeout(r, 50));
    const second = await call('POST', '/api/agents/dev/run-task', 'lead', { task: 'second', answer: 'started' }).answer;
    await until(() => typed.length === 2);
    turnBegins(dev, promptOf(typed[1]));
    await new Promise((r) => setTimeout(r, 50));
    rests(dev);
    const g = await call('GET', `/api/tasks/${String(second.data.taskId)}?wait=3`, 'lead').answer;
    const task = g.data.task as Record<string, unknown>;
    expect(task.outcome).toBe('completed');
    expect(task.result, 'the first task\'s answer').not.toBe('FIRST-ANSWER');
  });

  it('(D18) the interrupt watch reading the Esc first does not make the cut task end_turn', async () => {
    orchestrator();
    const dev = liveAgent('dev');
    const { data } = await call('POST', '/api/agents/dev/run-task', 'lead', { task: 'a long job', answer: 'started' }).answer;
    await until(() => typed.length === 1);
    turnBegins(dev, promptOf(typed[0]));
    await new Promise((r) => setTimeout(r, 30));
    reply(dev, 'Starting the long job.');
    const file = transcriptPath(dev.projectPath, dev.currentSessionId!, os.homedir());
    fs.appendFileSync(file, JSON.stringify({ type: 'user', timestamp: new Date(Date.now() + 10).toISOString(), message: { role: 'user', content: [{ type: 'text', text: '[Request interrupted by user]' }] } }) + '\n');
    await new Promise((r) => setTimeout(r, 20));
    // The watch's tick, before the run's next look (every 500 ms).
    endInterruptedTurnsNow();
    const ended = (await call('GET', `/api/tasks/${data.taskId}?wait=10`, 'lead').answer).data.task as Record<string, unknown>;
    expect(ended).toMatchObject({ outcome: 'stopped', stopReason: 'interrupted' });
  });
});


describe('a run-task kept across a restart of Tars (the re-check of #536 at 8dab4d39)', () => {
  const kept = (ref: string, sender: unknown) => ({
    ref, agentId: 'dev', title: 'kept', queuedAt: Date.now(), how: 'task' as const,
    replay: { kind: 'run-task', task: `kept task ${ref}`, from: 'Slack', sender },
  });
  async function replayed(item: ReturnType<typeof kept>) {
    const [restored] = oneTaskQueue.restore({ items: [item as never], paused: {} });
    replayQueuedItem(restored);
    await until(() => typed.some((t) => t.data === item.replay.task));
    return typed.find((t) => t.data === item.replay.task)!;
  }

  it('(K1) goes back in under the sender line it was queued with', async () => {
    const dev = liveAgent('dev');
    const t = await replayed(kept('t-0000000e', { kind: 'channel', channel: 'Slack' }));
    // A channel's line, as Tars's, carries no task id (only an agent's does).
    expect(t).toMatchObject({ ptyId: 'pty-dev', sender: { kind: 'channel', channel: 'Slack' } });
    turnBegins(dev, `Message from Slack: ${t.data}`);
    rests(dev);
  });

  it('(K2) never after "the user": a kept sender Tars does not write gives the default line', async () => {
    const dev = liveAgent('dev');
    const t = await replayed(kept('t-0000000f', { kind: 'user', via: 'Telegram' }));
    expect(t.sender).toEqual({ kind: 'tars' });
    turnBegins(dev, `Message from Tars: ${t.data}`);
    rests(dev);
  });

  it('(K3) a kept dispatch: its own sender line, and never "the user"', async () => {
    const dev = liveAgent('dev');
    const message = (ref: string, sender: unknown) => ({
      ref, agentId: 'dev', title: 'kept', queuedAt: Date.now(), how: 'message' as const,
      replay: { kind: 'dispatch', opts: { message: `kept message ${ref}`, from: 'Slack', sender } },
    });
    const sent = async (item: ReturnType<typeof message>) => {
      const [restored] = oneTaskQueue.restore({ items: [item as never], paused: {} });
      replayQueuedItem(restored);
      await until(() => typed.some((t) => t.data.includes(item.replay.opts.message)));
      return typed.find((t) => t.data.includes(item.replay.opts.message))!;
    };
    const slack = await sent(message('t-0000001a', { kind: 'channel', channel: 'Slack' }));
    expect(slack.sender).toEqual({ kind: 'channel', channel: 'Slack' });
    turnBegins(dev, `Message from Slack: ${slack.data}`);
    rests(dev);
    await until(() => !oneTaskQueue.busyRun('dev'));
    const user = await sent(message('t-0000001b', { kind: 'user', via: 'Telegram' }));
    expect(user.sender).toEqual({ kind: 'tars' });
    turnBegins(dev, `Message from Tars: ${user.data}`);
    rests(dev);
  });
});

describe('who reads an agent\'s answers (the Audit\'s M1 and L1 on #550, the orchestrator\'s decision)', () => {
  it('(R1, R2) its asker, the agent, its project\'s orchestrator powers and Tars read them; another of the project, or the shared token, neither', async () => {
    orchestrator();
    const dev = liveAgent('dev');
    agents.set('oc', { id: 'oc', name: 'Other Worker', status: 'idle', role: 'worker', provider: 'claude', projectPath: dev.projectPath, skills: [], output: [], lastActivity: new Date().toISOString() } as AgentStatus);
    agents.set('runner', { id: 'runner', name: 'Lead · Release', status: 'idle', role: 'worker', kind: 'chat', provider: 'claude', projectPath: dev.projectPath, skills: [], output: [], lastActivity: new Date().toISOString() } as AgentStatus);
    const { data } = await call('POST', '/api/agents/dev/run-task', 'lead', { task: 'write the report', answer: 'started' }).answer;
    await until(() => typed.length === 1);
    turnBegins(dev, promptOf(typed[0]));
    await new Promise((r) => setTimeout(r, 30));
    reply(dev, 'THE REPORT, whole.');
    dev.lastCleanOutput = 'THE REPORT, whole.';
    rests(dev);
    const ended = (await call('GET', `/api/tasks/${String(data.taskId)}?wait=10`, 'lead').answer).data.task as Record<string, unknown>;
    expect(ended).toMatchObject({ outcome: 'completed', result: 'THE REPORT, whole.' });

    const view = async (who: string | undefined, internal = false) => (await call('GET', '/api/agents/dev', who, undefined, { internal }).answer).data.agent as Record<string, unknown>;
    for (const [who, internal] of [['lead', false], ['dev', false], ['runner', false], [undefined, true]] as const) {
      const agent = await view(who, internal);
      expect((agent.lastAnswer as { result?: string } | undefined)?.result, String(who ?? 'tars')).toBe('THE REPORT, whole.');
      expect(agent.lastCleanOutput, String(who ?? 'tars')).toBe('THE REPORT, whole.');
    }
    for (const who of ['oc', undefined]) {
      const agent = await view(who);
      expect(agent.lastAnswer, String(who ?? 'shared token')).toBeUndefined();
      expect(agent.lastCleanOutput, String(who ?? 'shared token')).toBeUndefined();
      expect(agent.answersWithheld, String(who ?? 'shared token')).toMatchObject({ reason: expect.stringContaining('asker') });
      const waited = (await call('GET', '/api/agents/dev/wait?timeout=1', who).answer).data;
      expect(waited.lastCleanOutput, `wait, ${String(who ?? 'shared token')}`).toBeUndefined();
    }
    expect((await call('GET', '/api/agents/dev/wait?timeout=1', 'runner').answer).data.lastCleanOutput).toBe('THE REPORT, whole.');

    // By its id: the project's orchestrator powers read it too, though they did not ask it; another of the project does not.
    expect(((await call('GET', `/api/tasks/${String(data.taskId)}`, 'runner').answer).data.task as Record<string, unknown> | undefined)?.result).toBe('THE REPORT, whole.');
    expect((await call('GET', `/api/tasks/${String(data.taskId)}`, 'oc').answer).status).toBe(404);
  });

  it('(R3) another project\'s orchestrator does not read a task by its id', async () => {
    orchestrator();
    const dev = liveAgent('dev');
    const elsewhere = path.join(tmp, 'elsewhere');
    fs.mkdirSync(elsewhere, { recursive: true });
    agents.set('far', { id: 'far', name: 'Far Lead', status: 'idle', role: 'orchestrator', provider: 'claude', projectPath: elsewhere, skills: [], output: [], lastActivity: new Date().toISOString() } as AgentStatus);
    const { data } = await call('POST', '/api/agents/dev/run-task', 'lead', { task: 'write the report', answer: 'started' }).answer;
    await until(() => typed.length === 1);
    turnBegins(dev, promptOf(typed[0]));
    await new Promise((r) => setTimeout(r, 30));
    reply(dev, 'THE REPORT, whole.');
    rests(dev);
    expect(((await call('GET', `/api/tasks/${String(data.taskId)}?wait=10`, 'lead').answer).data.task as Record<string, unknown>).result).toBe('THE REPORT, whole.');
    const far = await call('GET', `/api/tasks/${String(data.taskId)}`, 'far').answer;
    expect(far.status).toBe(404);
    expect(JSON.stringify(far.data)).not.toContain('THE REPORT');
  });
});

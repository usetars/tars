import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { EventEmitter } from 'node:events';

/**
 * The project's orchestrator steers its worker off another asker's work
 * (BAC-913, the Audit's first refusal of #993). The routes, the requests, the
 * watch that tells the askers, the queue, the ledger and the terminals' writer
 * are the real ones; the terminals are fake ptys, and a claude's transcript is
 * the file Claude Code would write, in the suite's throwaway HOME.
 *
 * How it fails, written before the code (2026-12-22):
 * B1. The asker is told before the interrupt is known to have taken:
 *  1. (refused) The transcript never records the interrupt: the asker's request
 *     is ended and it is told it was interrupted, though its work goes on, and
 *     the end of that work then reaches nobody. Nothing may change: the request
 *     stays in hand, the asker hears nothing, the message waits for the turn's
 *     end, and the asker is then told its work ended.
 *  1b. The same when there is no turn Tars may put an Esc into (a dialog is
 *     up): the asker is told interrupted, or the message is typed into its turn.
 *  2. (the same instant) The turn ends by itself while the Esc is on its way:
 *     the asker is told both that its work ended and that it was interrupted.
 *  2b. The next asker's turn began in that instant, and the Esc cut that one:
 *     nobody tells that asker, and the first is told interrupted.
 *  3. (the send fails) The interrupt took, and the terminal takes no message:
 *     the asker is not told though its turn was cut, or is told twice, or the
 *     orchestrator is answered that its message went in.
 *  4. (two crossing) Two steers read the same interrupt: the asker is told
 *     twice, or the second one ends the request of the first.
 *  5. The watch of interrupted turns reads the interrupt before the route does:
 *     the asker is told its agent "has finished its turn".
 *  6. The interrupt is recorded in its time but read late, after the route gave
 *     up: the same false news. And an Esc of a person, an hour later, is told
 *     as the orchestrator's.
 * B2. A request linked by an older Tars, with no id (no `taskRef`):
 *  7. The steer neither ends it nor tells its asker, and the steer's own request
 *     cannot take the link: its answer goes to the old asker.
 *  8. Not interrupted, it is ended all the same.
 * N3. The work in hand is a delegated task (/run-task):
 *  9. Its place in the agent's queue is never given back, or its task stays
 *     open: every later task waits behind it for ever. Or its follow, reading
 *     the cut after the steer's message went in, puts the agent at rest under
 *     that message, and the task queued behind goes in beside it. Or whoever
 *     follows it is told only `interrupted`, not by whom nor why.
 */

type FakePty = { pid: number; process: string; write: ReturnType<typeof vi.fn>; kill: ReturnType<typeof vi.fn>; resize: ReturnType<typeof vi.fn>; onData: ReturnType<typeof vi.fn>; onExit: ReturnType<typeof vi.fn> };
const spawned = vi.hoisted(() => [] as FakePty[]);
vi.mock('node-pty', () => ({
  spawn: vi.fn((file: string): FakePty => {
    const t: FakePty = { pid: 8000 + spawned.length, process: file, write: vi.fn(), kill: vi.fn(), resize: vi.fn(), onData: vi.fn(), onExit: vi.fn() };
    spawned.push(t);
    return t;
  }),
}));
vi.mock('electron', () => ({ app: { getPath: () => os.tmpdir(), getAppPath: () => process.cwd() }, BrowserWindow: { getAllWindows: () => [] } }));
vi.mock('../../../../electron/utils/broadcast', () => ({ broadcastToAllWindows: vi.fn() }));
vi.mock('../../../../electron/utils/path-builder', () => ({ buildFullPath: vi.fn(() => '/usr/bin') }));
vi.mock('../../../../electron/services/memory-hub', () => ({ needsPromptInjection: () => false, assembleDigest: async () => '', wrapDigestForPrompt: (d: string) => d }));

import { registerAgentRoutes, resetWaitsDigest } from '../../../../electron/services/api-routes/agent-routes';
import { endInterruptedTurnsNow, startAgentWatch, stopAgentWatch } from '../../../../electron/services/agent-watch';
import { emitAgentStatus } from '../../../../electron/services/agent-events';
import { resetLaunches } from '../../../../electron/core/agent-launch';
import { agents, wireDialogProbe } from '../../../../electron/core/agent-manager';
import { ptyProcesses, resetTerminalInput, writeHumanInput, writeProgrammaticInput } from '../../../../electron/core/pty-manager';
import { spawnAgentPty } from '../../../../electron/core/agent-pty';
import { oneTaskQueue } from '../../../../electron/core/one-task';
import { bindTurn, enqueueRequest, requestDelivered } from '../../../../electron/core/task-requests';
import { liveTaskLedger, noteTurn } from '../../../../electron/services/task-ledger';
import { startTaskWatch, stopTaskWatch } from '../../../../electron/services/task-watch';
import { transcriptPath } from '../../../../electron/utils/resume-session';
import type { RouteApp, RouteContext, RouteRequest } from '../../../../electron/services/api-routes/types';
import type { AgentStatus, AppSettings } from '../../../../electron/types';

const project = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'steer-through-')));
const WHY = 'stuck in one turn';
const TOLD = `was interrupted by "LEAD" : ${WHY}`;
let routes: RouteApp & { routes: Array<{ method: string; pattern: string | RegExp; handler: (req: RouteRequest, send: (data: unknown, status?: number) => void, ctx: RouteContext) => unknown }> };
let ctx: RouteContext;
type Answer = { data: Record<string, unknown>; status: number };

function call(url: string, body: Record<string, unknown>, caller: string) {
  const route = routes.routes.find(r => r.method === 'POST' && typeof r.pattern !== 'string' && r.pattern.test(url))!;
  const m = url.match(route.pattern as RegExp)!;
  let got: Answer | undefined;
  const req = { method: 'POST', pathname: url, url: new URL(`http://localhost${url}`), body, raw: { headers: {}, on: () => {} }, res: {}, params: { id: m[1] }, callerAgentId: caller } as unknown as RouteRequest;
  const done = route.handler(req, (data, status = 200) => { if (!got) got = { data: data as Record<string, unknown>, status }; }, ctx);
  return { done: Promise.resolve(done), answer: () => got };
}
const steer = (message = 'STEER-ONE do this instead', reason = WHY) => call('/api/agents/w/dispatch', { message, mode: 'steer', reason }, 'lead');

/** A claude agent at its CLI's prompt, or in a turn. */
function withCli(id: string, extra: Partial<AgentStatus> = {}) {
  const terminal = spawnAgentPty({ binaryName: 'claude', shell: '/bin/bash', args: ['-l'], runsCommand: false, cwd: project, cols: 120, rows: 30, env: { CLAUDE_AGENT_ID: id } }) as unknown as FakePty;
  terminal.process = '2.1.300';
  ptyProcesses.set(`pty-${id}`, terminal as never);
  const agent = {
    id, name: id.toUpperCase(), role: 'worker', status: 'idle', projectPath: project, provider: 'claude', skills: [], output: [], permissionMode: 'bypass',
    lastActivity: new Date().toISOString(), ptyId: `pty-${id}`, ptyCwd: project, currentSessionId: `sess-${id}`, ...extra,
  } as AgentStatus;
  agents.set(id, agent);
  return { agent, terminal };
}
const typedInto = (t: FakePty) => t.write.mock.calls.map(c => String(c[0])).join('').replace(/\x1b\[20[01]~/g, '');
const times = (t: FakePty, what: string) => typedInto(t).split(what).length - 1;
const later = (ms: number) => vi.advanceTimersByTimeAsync(ms);

/** The worker's turn begins on a prompt (UserPromptSubmit), or ends (its Stop). */
function begin(prompt: string) {
  w.agent.status = 'running';
  w.agent.lastTurnStartedAt = new Date().toISOString();
  bindTurn(w.agent, prompt);
  noteTurn(w.agent, { sessionId: w.agent.currentSessionId, text: prompt });
  emitAgentStatus('w');
}
function rest() { w.agent.status = 'idle'; emitAgentStatus('w'); }
/** Claude Code writes the cut turn into its transcript, and sends no hook. */
function recordInterrupt(at = Date.now()) {
  const file = transcriptPath(project, 'sess-w');
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.appendFileSync(file, JSON.stringify({ type: 'user', timestamp: new Date(at).toISOString(), message: { role: 'user', content: [{ type: 'text', text: '[Request interrupted by user]' }] } }) + '\n');
}
/** What the worker's CLI does on an Esc. */
let onEsc: (() => void) | undefined;
/** Another asker's request, typed into the worker's terminal. */
function handedBy(asker: string): string {
  const ref = enqueueRequest(w.agent, asker);
  requestDelivered(w.agent, ref);
  return ref;
}
const envelope = (asker: string, ref: string) => `Message from agent "${asker.toUpperCase()}" ("${asker}"), task ${ref}: go on`;

let w: ReturnType<typeof withCli>;
let c: ReturnType<typeof withCli>;
let x: ReturnType<typeof withCli>;
let ref: string;

beforeEach(async () => {
  resetWaitsDigest(); resetLaunches(); vi.useFakeTimers(); agents.clear(); ptyProcesses.clear(); spawned.length = 0; onEsc = undefined;
  fs.rmSync(transcriptPath(project, 'sess-w'), { force: true });
  const ledgerDir = fs.mkdtempSync(path.join(project, 'ledger-'));
  startTaskWatch(path.join(ledgerDir, 'l.jsonl'), path.join(ledgerDir, 't.jsonl'), path.join(ledgerDir, 'r.jsonl'));
  routes = { routes: [], add(method, pattern, handler) { this.routes.push({ method, pattern, handler }); }, get(p, h) { this.add('GET', p, h); }, post(p, h) { this.add('POST', p, h); }, put(p, h) { this.add('PUT', p, h); }, delete(p, h) { this.add('DELETE', p, h); } } as typeof routes;
  const settings = {} as AppSettings;
  ctx = { mainWindow: null, appSettings: settings, getAppSettings: () => settings, getTelegramBot: () => null, getSlackApp: () => null, slackResponseChannel: null, slackResponseThreadTs: null, handleStatusChangeNotificationCallback: vi.fn(), sendNotificationCallback: vi.fn(), initAgentPtyCallback: vi.fn(async () => 'unused'), agentStatusEmitter: new EventEmitter() } as RouteContext;
  registerAgentRoutes(routes, ctx);
  wireDialogProbe();
  startAgentWatch();
  withCli('lead', { role: 'orchestrator' });
  c = withCli('c'); x = withCli('x'); w = withCli('w');
  w.terminal.write.mockImplementation((data: string) => { if (data === '\x1b') onEsc?.(); });
  // C's work, in hand and in its turn for a while.
  ref = handedBy('c');
  w.agent.workHandedAt = new Date().toISOString();
  await later(10);
  begin(envelope('c', ref));
  await later(5_000);
});

afterEach(async () => {
  rest();
  await later(2_000);
  for (const t of oneTaskQueue.queued('w')) oneTaskQueue.cancel(t.ref);
  oneTaskQueue.runEnded('w');
  stopAgentWatch();
  for (const t of spawned) resetTerminalInput(t as never);
  vi.useRealTimers();
  stopTaskWatch();
});

describe("the asker is told once, and only of an interrupt that took (B1)", () => {
  it('0. interrupted: its request ends, it is told by whom and why, once, and the message goes in and holds the link', async () => {
    onEsc = () => recordInterrupt();
    const s = steer();
    await later(2_000);
    await s.done;
    expect(s.answer()).toMatchObject({ status: 200, data: { success: true, interrupted: true } });
    expect(times(c.terminal, TOLD)).toBe(1);
    expect(times(w.terminal, 'STEER-ONE')).toBe(1);
    expect(w.agent.taskQueue!.map(r => r.requesterAgentId)).toEqual(['lead']);
    expect(w.agent.requestedBy?.agentId).toBe('lead');
  });

  it('1. not on record in time: nothing changed, nobody told; the message waits for the turn, whose end its asker is told', async () => {
    const s = steer();
    await later(3_000);
    expect(times(c.terminal, 'interrupted'), 'told before the interrupt is known').toBe(0);
    expect(w.agent.requestedBy?.taskRef).toBe(ref);
    await later(4_000);
    await s.done;
    expect(s.answer()).toMatchObject({ status: 200, data: { interrupted: false, queued: true } });
    expect(w.agent.requestedBy?.taskRef).toBe(ref);
    expect(typedInto(w.terminal)).not.toContain('STEER-ONE');
    rest();
    await later(3_000);
    expect(times(c.terminal, 'interrupted')).toBe(0);
    expect(times(c.terminal, 'has finished its turn')).toBe(1);
    expect(times(w.terminal, 'STEER-ONE')).toBe(1);
  });

  it('1b. a dialog is up: no Esc, nobody told, the request stays, and nothing is typed into the turn once the dialog closes', async () => {
    w.agent.status = 'waiting'; w.agent.waitingReason = 'permission';
    const s = steer();
    await later(6_000);
    await s.done;
    expect(s.answer()).toMatchObject({ status: 200, data: { interrupted: false } });
    expect(w.terminal.write.mock.calls.some(k => k[0] === '\x1b')).toBe(false);
    expect(times(c.terminal, 'interrupted')).toBe(0);
    expect(w.agent.requestedBy?.taskRef).toBe(ref);
    w.agent.status = 'running'; w.agent.waitingReason = undefined;
    emitAgentStatus('w');
    await later(3_000);
    expect(typedInto(w.terminal), "typed into the asker's turn").not.toContain('STEER-ONE');
  });

  it('2. the turn ends by itself at the same instant: its asker is told its end, and no interrupt', async () => {
    onEsc = () => rest();
    const s = steer();
    await later(7_000);
    await s.done;
    expect(times(c.terminal, 'has finished its turn')).toBe(1);
    expect(times(c.terminal, 'interrupted')).toBe(0);
    expect(times(w.terminal, 'STEER-ONE')).toBe(1);
  });

  it("2b. the next asker's turn began in that instant and is the one cut: that asker is told, the first only its end", async () => {
    const next = handedBy('x');
    onEsc = () => { rest(); begin(envelope('x', next)); setTimeout(() => recordInterrupt(), 50); };
    const s = steer();
    await later(2_000);
    await s.done;
    expect(times(c.terminal, 'has finished its turn')).toBe(1);
    expect(times(c.terminal, 'interrupted')).toBe(0);
    expect(times(x.terminal, TOLD)).toBe(1);
    expect(w.agent.requestedBy?.agentId).toBe('lead');
  });

  it('3. the interrupt took and the terminal takes no message: the asker is told once, the orchestrator that nothing went in', async () => {
    // A person's draft holds what is typed after it, up to the 20 messages a terminal keeps.
    // A person's draft holds what is typed after it, up to the 20 messages a terminal keeps.
    writeHumanInput(w.terminal as never, 'a draft');
    for (let i = 0; i < 20; i++) writeProgrammaticInput(w.terminal as never, `filler ${i}`, true, { agentId: 'w', from: 'Tars', sender: { kind: 'tars' } });
    onEsc = () => recordInterrupt();
    const s = steer();
    await later(2_000);
    await s.done;
    expect(times(c.terminal, TOLD)).toBe(1);
    expect(s.answer(), JSON.stringify(s.answer())).toMatchObject({ status: 409, data: { code: 'not_typed', interrupted: true } });
    expect(w.agent.taskQueue ?? []).toEqual([]);
    expect(w.agent.requestedBy).toBeUndefined();
  });

  it('4. two steers cross: the asker is told once, and both messages are the orchestrator\'s own', async () => {
    onEsc = () => recordInterrupt();
    const a = steer('STEER-ONE first');
    const b = steer('STEER-TWO second', 'and another');
    await later(3_000);
    await Promise.all([a.done, b.done]);
    expect(times(c.terminal, 'was interrupted by "LEAD"')).toBe(1);
    expect(times(c.terminal, 'has finished its turn')).toBe(0);
    expect(w.agent.taskQueue!.map(r => r.requesterAgentId)).toEqual(['lead', 'lead']);
  });

  it('5. the watch of interrupted turns reads it first: told interrupted all the same, never finished, once', async () => {
    onEsc = () => { recordInterrupt(); endInterruptedTurnsNow(); };
    const s = steer();
    await later(2_000);
    await s.done;
    expect(times(c.terminal, TOLD)).toBe(1);
    expect(times(c.terminal, 'has finished its turn')).toBe(0);
  });

  it('6. recorded in its time but read after the route gave up: told interrupted, once', async () => {
    const pressed = Date.now();
    const s = steer();
    await later(6_000);
    await s.done;
    expect(times(c.terminal, 'interrupted')).toBe(0);
    recordInterrupt(pressed + 200);
    endInterruptedTurnsNow();
    await later(2_000);
    expect(times(c.terminal, TOLD)).toBe(1);
    expect(times(c.terminal, 'has finished its turn')).toBe(0);
    expect(times(w.terminal, 'STEER-ONE')).toBe(1);
  });

  it("6b. an Esc a person presses an hour after a steer that did not take is not told as the orchestrator's", async () => {
    const s = steer();
    await later(6_000);
    await s.done;
    await later(3_600_000);
    recordInterrupt();
    endInterruptedTurnsNow();
    await later(2_000);
    expect(times(c.terminal, 'was interrupted by "LEAD"')).toBe(0);
    expect(times(c.terminal, 'has finished its turn')).toBe(1);
  });
});

describe('a request linked with no id, by an older Tars (B2)', () => {
  beforeEach(() => {
    w.agent.taskQueue = [];
    w.agent.requestedBy = { agentId: 'c', ptyId: 'pty-w' };
  });

  it("7. interrupted: it is ended, its asker told once, and the steer's request takes the link", async () => {
    onEsc = () => recordInterrupt();
    const s = steer();
    await later(2_000);
    await s.done;
    expect(times(c.terminal, TOLD)).toBe(1);
    expect(w.agent.requestedBy).toMatchObject({ agentId: 'lead' });
    begin(envelope('lead', w.agent.requestedBy!.taskRef!));
    await later(1_000);
    rest();
    await later(2_000);
    expect(times(c.terminal, 'has finished its turn'), "the steer's end told the old asker").toBe(0);
  });

  it('8. not interrupted: it stays in hand, and its asker is told only the end of its turn', async () => {
    const s = steer();
    await later(6_000);
    await s.done;
    expect(w.agent.requestedBy).toMatchObject({ agentId: 'c' });
    expect(times(c.terminal, 'interrupted')).toBe(0);
    rest();
    await later(2_000);
    expect(times(c.terminal, 'has finished its turn')).toBe(1);
  });
});

describe('a delegated task in hand (N3)', () => {
  it('9. its place is given back, its task ends interrupted by whom and why, and the next task waits for the steer\'s turn', async () => {
    rest();
    await later(2_000);
    w.terminal.write.mockClear(); c.terminal.write.mockClear();
    // A chat's runner hands a task, and another orchestrator queues the next one: a worker may hand neither.
    c.agent.kind = 'chat';
    x.agent.role = 'orchestrator';
    const run = call('/api/agents/w/run-task', { task: 'TASK-A review' }, 'c');
    await later(1_500);
    begin(envelope('c', w.agent.requestedBy!.taskRef!));
    await later(1_500);
    expect(oneTaskQueue.busyRun('w')).toBeTruthy();
    const behind = call('/api/agents/w/run-task', { task: 'TASK-B next', answer: 'started' }, 'x');
    await later(1_000);
    await Promise.resolve();
    expect(behind.answer()?.data).toMatchObject({ queued: true });

    onEsc = () => recordInterrupt();
    const s = steer();
    await later(3_000);
    await s.done;
    await run.done;
    expect(run.answer()?.data, JSON.stringify(run.answer())).toMatchObject({ ok: false, outcome: 'stopped', stopReason: 'interrupted', error: `interrupted by "LEAD": ${WHY}` });
    expect(liveTaskLedger()!.openTaskOf('w')).toBeFalsy();
    expect(times(c.terminal, TOLD)).toBe(1);
    expect(times(w.terminal, 'STEER-ONE')).toBe(1);
    expect(w.agent.status, "at rest under the steer's message").toBe('running');
    expect(typedInto(w.terminal), 'typed beside the steer').not.toContain('TASK-B');

    begin(envelope('lead', w.agent.requestedBy!.taskRef!));
    await later(1_000);
    rest();
    await later(3_000);
    expect(times(w.terminal, 'TASK-B')).toBe(1);
  });
});

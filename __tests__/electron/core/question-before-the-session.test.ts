import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import type { IPty } from 'node-pty';

/**
 * An agent whose CLI asked something before its session takes the tasks sent to it afterwards (2.0.8).
 *
 * Found on a first start: Claude Code asks "Adding a new directory" about a folder handed with --add-dir, before its
 * session starts and with no hook to say so. The arrow and the Enter that answer it go through the agent's terminal
 * like any key, and the draft model read them as keys in the input field: the arrow made it `unknown`, the Enter
 * `pending`, and only a submission settles that. None came, since the agent had no task yet, and every task sent to it
 * waited for good behind "a draft Tars cannot read". The session's own start settles it.
 *
 * How it fails, written before the code (2026-12-16):
 *  1. The question answered, the session started: a task is held for good.
 *  2. The same when the CLI resumed a conversation.
 *  3. What the person typed after the answer, before the start's hook, is taken for nothing: the task goes in behind
 *     it and its Enter sends both. It must wait, the draft untouched, and go in once the person sent it.
 *  4. What they typed AT the question is taken for nothing. Claude Code 2.1.347 keeps it ("To add it, press ↓ to Yes,
 *     then Enter (your text is kept)") and shows it in the field once the session is up: typed there, with or without
 *     an Enter the question refuses, it must hold the task until it is sent or cleared.
 *  5. `compact` and `clear`, which go on in the same field, settle it.
 *  6. The hook lands late, after a `/model` sent at the prompt: the task is typed into the panel that command opened,
 *     and its Enter picks a model.
 *  7. A refused start settles the field: one of a CLI that is not this terminal's, or of a session that was killed.
 *  8. The hook's second post (session-start.sh sends it again when no reply came) drops a draft typed in between.
 *  9. A task held meanwhile is typed under the person's fingers: the pause after the last key holds as before.
 *
 * The real route, agent-manager, writer and draft model; the terminal records what it is given. Red on 2.0.7 for 1,
 * 2 and 9; 3 to 8 are what a wider fix gets wrong, 4 with a settled Enter alone (this fix's own first version).
 */

vi.mock('node-pty', () => ({ spawn: vi.fn() }));
vi.mock('electron', () => ({ app: { getPath: () => '/nowhere', getAppPath: () => process.cwd() }, BrowserWindow: { getAllWindows: () => [] } }));
vi.mock('../../../electron/utils/broadcast', () => ({ broadcastToAllWindows: vi.fn() }));
vi.mock('../../../electron/utils/agents-tick', () => ({ scheduleTick: vi.fn() }));

import { agents } from '../../../electron/core/agent-manager';
import {
  PROGRAMMATIC_SUBMIT_DELAY_MS, TYPING_PAUSE_MS,
  draftOf, ptyProcesses, rememberTerminalOwner, resetTerminalInput, writeHumanInput, writeProgrammaticInput,
} from '../../../electron/core/pty-manager';
import { registerHooksRoutes } from '../../../electron/services/api-routes/hooks-routes';
import type { RouteApp, RouteContext, RouteRequest } from '../../../electron/services/api-routes/types';
import type { AgentStatus } from '../../../electron/types';
import { sid } from '../../fixtures/session-id';

const TASK = 'Run the gate on the branch, then answer.';
const DOWN = '\x1b[B';
/** A pid no process has: never the terminal's own CLI. */
const NESTED = 3_999_999;

type Handler = (req: RouteRequest, send: (payload: unknown) => void) => unknown;
const routes = new Map<string, Handler>();
const add = (pattern: string | RegExp, handler: Handler) => { routes.set(String(pattern), handler); };
registerHooksRoutes({ get: add, post: add, put: add, delete: add, patch: add } as unknown as RouteApp, {
  getAppSettings: () => ({}), handleStatusChangeNotificationCallback: vi.fn(), sendNotificationCallback: vi.fn(),
} as unknown as RouteContext);

let written: string[];
let terminal: IPty;
let agent: AgentStatus;

const typed = () => written.join('');
const keys = (...all: string[]) => all.forEach(key => writeHumanInput(terminal, key));
const types = (text: string) => keys(...text);
/** The person answers the question: down to "Yes", Enter. */
const answersTheQuestion = () => keys(DOWN, '\r');

function post(body: Record<string, unknown>): Record<string, unknown> {
  const answer: Record<string, unknown> = {};
  void routes.get('/api/hooks/status')!({ body: { agent_id: agent.id, ...body }, params: {}, raw: { headers: {} } } as unknown as RouteRequest,
    payload => { Object.assign(answer, payload); });
  return answer;
}
/** The hook of a line the person sent. */
const personSubmitted = (prompt: string) => post({ session_id: sid('own'), status: 'running', event: 'UserPromptSubmit', current_task: prompt });
const sessionStarts = (source: string, over: Record<string, unknown> = {}) => post({ session_id: sid('own'), status: 'idle', source, ...over });

/** A task handed to the agent, as a delegation types it. */
function taskSent(): { written: boolean; held: boolean } {
  const became = { written: false, held: false };
  writeProgrammaticInput(terminal, TASK, true, {
    agentId: agent.id, from: 'Orchestrator', sender: { kind: 'agent', id: 'o', name: 'Orchestrator' },
    onWritten: () => { became.written = true; }, onHeld: () => { became.held = true; },
  });
  return became;
}
const later = (ms: number) => vi.advanceTimersByTimeAsync(ms);
const LONG = 10 * 60_000;

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date('2026-12-16T09:00:00.000Z'));
  written = [];
  terminal = { pid: 4242, write: (data: string) => { written.push(data); } } as unknown as IPty;
  agent = { id: 'a1', name: 'Backend', status: 'idle', provider: 'claude', ptyId: 'pty-a1', output: [], projectPath: '/p', skills: [] } as unknown as AgentStatus;
  agents.set(agent.id, agent);
  ptyProcesses.set('pty-a1', terminal);
  rememberTerminalOwner(terminal, agent.id);
});

afterEach(() => {
  resetTerminalInput(terminal);
  agents.clear();
  ptyProcesses.clear();
  vi.useRealTimers();
});

describe('a question the CLI asked before its session', () => {
  it.each([['1', 'startup'], ['2', 'resume']])('%s. answered, then a session by %s: the task goes in', async (_case, source) => {
    answersTheQuestion();
    expect(sessionStarts(source)).toMatchObject({ registered: true });
    await later(TYPING_PAUSE_MS);

    const task = taskSent();
    await later(PROGRAMMATIC_SUBMIT_DELAY_MS + 100);

    expect(task.written, 'the task waits behind keys that answered a question').toBe(true);
    expect(typed().startsWith(`${DOWN}\r`)).toBe(true);
    expect(typed()).toContain(TASK);
    expect(written.at(-1)).toBe('\r');
  });

  it('3. keeps what was typed after the answer, and the task waits until it is sent', async () => {
    answersTheQuestion();
    types('look at the login first');
    sessionStarts('startup');
    const task = taskSent();
    await later(LONG);

    expect(task).toEqual({ written: false, held: true });
    expect(typed(), 'the draft was touched').toBe(`${DOWN}\rlook at the login first`);
    expect(draftOf(terminal)).toMatchObject({ text: 'look at the login first' });

    keys('\r');
    personSubmitted('look at the login first');
    await later(TYPING_PAUSE_MS + PROGRAMMATIC_SUBMIT_DELAY_MS + 100);
    expect(task.written, 'the draft sent, the task still waits').toBe(true);
    expect(typed()).toMatch(/^\x1b\[B\rlook at the login first\r[^\r]*Message from agent/);
  });

  it.each([
    ['typed, then the answer', ['look at it', DOWN, '\r']],
    ['typed and sent, which the question refuses, then the answer', ['look at it', '\r', DOWN, '\r']],
    ['pasted, then the answer', ['\x1b[200~look at it\x1b[201~', DOWN, '\r']],
    ['typed between two arrows', [DOWN, 'look at it', '\x1b[A', DOWN, '\r']],
  ])('4. holds the task behind words kept from the question: %s', async (_how, typedThere) => {
    keys(...typedThere);
    sessionStarts('startup');
    const task = taskSent();
    await later(LONG);

    expect(task, 'typed behind words the field may hold').toEqual({ written: false, held: true });
    expect(typed()).toBe(typedThere.join(''));

    // Sent by the person, or cleared: the task goes in, after it and never with it.
    keys('\r');
    personSubmitted('look at it');
    await later(TYPING_PAUSE_MS + PROGRAMMATIC_SUBMIT_DELAY_MS + 100);
    expect(task.written).toBe(true);
  });

  it('4. and lets it in once those words are cleared', async () => {
    keys('look at it', DOWN, '\r');
    sessionStarts('startup');
    const task = taskSent();
    await later(TYPING_PAUSE_MS);
    expect(task.written).toBe(false);

    keys('\x03');
    await later(TYPING_PAUSE_MS + PROGRAMMATIC_SUBMIT_DELAY_MS + 100);
    expect(task.written).toBe(true);
  });

  it.each(['compact', 'clear'])('5. is not settled by %s', async (source) => {
    answersTheQuestion();
    sessionStarts(source);
    const task = taskSent();
    await later(LONG);

    expect(task.written).toBe(false);
    expect(draftOf(terminal).state).toBe('pending');
  });

  it('6. leaves a command sent at the prompt before the hook landed, its panel maybe open', async () => {
    answersTheQuestion();
    types('/model');
    keys('\r');
    sessionStarts('startup');
    const task = taskSent();
    await later(LONG);

    expect(task.written, 'typed into the panel /model opened').toBe(false);
  });

  it("7. is not settled by a start that is refused: another CLI's, or a killed session's", async () => {
    agent.lastKilledSessionId = sid('killed');
    answersTheQuestion();
    expect(sessionStarts('startup', { session_id: sid('killed') })).toMatchObject({ stale: true });
    vi.useRealTimers();
    sessionStarts('startup', { session_id: sid('nested'), cli_pid: String(NESTED) });
    // Whose child that pid is, is asked of the process table.
    await vi.waitFor(() => expect(agent.output.join('')).toMatch(/Refused a session/), { timeout: 5_000 });

    expect(draftOf(terminal).state).toBe('pending');
  });

  it('8. keeps a draft typed between the two posts of one start', async () => {
    answersTheQuestion();
    sessionStarts('startup');
    types('wait for');
    sessionStarts('startup');
    const task = taskSent();
    await later(LONG);

    expect(task).toEqual({ written: false, held: true });
    expect(draftOf(terminal)).toMatchObject({ text: 'wait for' });
  });

  it('9. a task already held goes in after the pause, not under the fingers', async () => {
    answersTheQuestion();
    const task = taskSent();
    await later(1_000);
    sessionStarts('startup');
    await later(TYPING_PAUSE_MS - 1_500);
    expect(task.written, 'typed within the pause after the last key').toBe(false);

    await later(1_000 + PROGRAMMATIC_SUBMIT_DELAY_MS);
    expect(task.written).toBe(true);
  });
});

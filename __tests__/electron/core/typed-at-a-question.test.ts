import { describe, it, expect, vi, beforeAll, beforeEach, afterAll, afterEach } from 'vitest';
import * as os from 'node:os';

/**
 * What a person types into a terminal is theirs until they send it, the words typed at a question its CLI asks before
 * its session included: Claude Code keeps those for its field ("your text is kept", 2.1.347 and 2.1.354).
 *
 * How it can fail, written before the code:
 * 1. words typed at that question, sent there (refused) or not, then the answer: the task goes in behind them, in one
 *    line with them; by a start or a resume, whatever the question's last words become once something was typed;
 * 2. the same for a task that already waited, which goes in as soon as the field is back, before the session is told;
 * 3. sent by the person, or cleared, they hold it still;
 * 4. an answer by an arrow, an Enter or a digit, with no word typed, holds the task longer than before;
 * 5. letters typed at a question of a session already begun, which may be its answer, hold what comes next;
 * 6. a session of an earlier launch in that terminal passes for this one's;
 * 7. a word typed there, or its Enter, lets the task in while the question is open;
 * 8. those words sent, the dialog Claude Code draws at the end of that first turn is typed into: the task answers it;
 * 9. or the task, held by it, never goes in once it is answered, or goes in twice;
 * 10. the same dialog, once a key it does not take was pressed: its footer changes, and the task goes in as its answer.
 *
 * The real route, agent-manager, screen reader, writer and draft model. The question is the one recorded with the real
 * Claude Code 2.1.354 at 64 columns, before and after something was typed at it.
 */

type FakePty = {
  onData: (listener: (data: string) => void) => { dispose(): void };
  onExit: () => { dispose(): void };
  emit(data: string): void;
  write: ReturnType<typeof vi.fn>; kill: ReturnType<typeof vi.fn>; resize: ReturnType<typeof vi.fn>; pid: number; process: string;
};
vi.mock('node-pty', () => ({
  spawn: vi.fn(() => {
    const data: Array<(data: string) => void> = [];
    const p: FakePty = {
      onData: (listener) => { data.push(listener); return { dispose() {} }; },
      onExit: () => ({ dispose() {} }),
      emit: (chunk) => { for (const listener of data) listener(chunk); },
      write: vi.fn(), kill: vi.fn(), resize: vi.fn(), pid: 1, process: 'the-cli',
    };
    return p;
  }),
}));
vi.mock('electron', () => ({
  app: { getPath: () => os.tmpdir(), getAppPath: () => process.cwd() }, BrowserWindow: Object.assign(vi.fn(), { getAllWindows: () => [] }),
  Notification: vi.fn(), ipcMain: { handle: vi.fn() },
}));
vi.mock('../../../electron/utils/broadcast', () => ({ broadcastToAllWindows: vi.fn() }));
vi.mock('../../../electron/utils/agents-tick', () => ({ scheduleTick: vi.fn() }));

import { spawnAgentPty } from '../../../electron/core/agent-pty';
import { agents, wireDialogProbe } from '../../../electron/core/agent-manager';
import { noteCliLaunched } from '../../../electron/core/agent-launch';
import { dialogOnScreen } from '../../../electron/core/terminal-mirror';
import {
  PROGRAMMATIC_SUBMIT_DELAY_MS, TYPING_PAUSE_MS, ptyProcesses, rememberTerminalOwner, resetTerminalInput, setCliProbe, setDialogProbe,
  writeHumanInput, writeProgrammaticInput,
} from '../../../electron/core/pty-manager';
import { registerHooksRoutes } from '../../../electron/services/api-routes/hooks-routes';
import type { RouteApp, RouteContext, RouteRequest } from '../../../electron/services/api-routes/types';
import type { AgentStatus } from '../../../electron/types';
import type { IPty } from 'node-pty';
import { sid } from '../../fixtures/session-id';

const TASK = 'Run the gate on the branch, then answer.';
const DOWN = '\x1b[B';
const RULE = '─'.repeat(64);
const ASKS = [RULE, ' Adding a new directory:', ' /home/me/projects/other', " This session hasn't worked here before. Is this a directory",
  ' you created or one you trust?', " Claude Code'll be able to read, edit, and execute files here.", ' Learn more'];
const ASKED = [...ASKS, '   No, start without it', '   Yes, add it', ' enter to confirm · esc to exit'];
const TYPED_AT = [...ASKS, ' ❯ No, start without it', '   Yes, add it', ' To add it, press ↓ to Yes, then Enter (your text is kept) · To',
  ' start without it, press ↓ ↑, then Enter (your text is', ' dropped) · esc to exit'];
const fieldWith = (text: string) => [' ▐▛███▛█   Claude Code v2.1.354', '', RULE, `❯\u00a0${text}`, RULE, '  ⏵⏵ bypass permissions on (shift+tab to cycle)'];
const PERMISSION = ['● Bash(npm run build)', '', RULE, ' Bash command', '', '   npm run build', '', ' Do you want to proceed?', ' ❯ 1. Yes', '   2. No',
  '', ' Esc to cancel · Tab to amend'];

/** What the real Claude Code 2.1.354 drew at the end of a turn, at 64 columns (2026-12-24). */
const OFFER = ['● done', '', '✻ Cogitated for 0s · done 11:03 AM', '', RULE, '  Make auto mode your default permission mode?', '',
  '  Auto mode lets Claude handle permission prompts', '  automatically. Claude checks each tool call for risky',
  '  actions and prompt injection before executing, runs the ones', '  it assesses as lower-risk, and blocks the rest.', '',
  '  ❯ Yes, set auto mode as my default permission mode', '    No, keep manual mode', '', '  enter to confirm · esc to decline'];

/** The same, once letters were typed at it. */
const OFFER_KEYED = [...OFFER.slice(0, -1), '  Not answered yet · ↑/↓ to choose · esc to decline'];

type Handler = (req: RouteRequest, send: (payload: unknown) => void) => unknown;
const routes = new Map<string, Handler>();
const add = (pattern: string | RegExp, handler: Handler) => { routes.set(String(pattern), handler); };
registerHooksRoutes({ get: add, post: add, put: add, delete: add, patch: add } as unknown as RouteApp, {
  getAppSettings: () => ({}), handleStatusChangeNotificationCallback: vi.fn(), sendNotificationCallback: vi.fn(),
} as unknown as RouteContext);

let terminal: IPty;
const fake = () => terminal as unknown as FakePty;
const written = () => fake().write.mock.calls.map((c) => String(c[0])).join('');
const show = (rows: string[]) => fake().emit(`\x1b[2J\x1b[H${rows.join('\r\n')}`);
const keys = (...all: string[]) => all.forEach(key => writeHumanInput(terminal, key));
const later = (ms: number) => vi.advanceTimersByTimeAsync(ms);
const LONG = 10 * 60_000;
/** Time enough for a task nothing holds: the pause after the last key, and the Enter. */
const SOON = TYPING_PAUSE_MS + PROGRAMMATIC_SUBMIT_DELAY_MS + 1_000;

const post = (body: Record<string, unknown>) => {
  void routes.get('/api/hooks/status')!({ body: { agent_id: 'a1', session_id: sid('own'), ...body }, params: {}, raw: { headers: {} } } as unknown as RouteRequest, () => {});
};
const sessionStarts = (source = 'startup') => post({ status: 'idle', source });
const taskSent = () => {
  const became = { written: false };
  writeProgrammaticInput(terminal, TASK, true, {
    agentId: 'a1', from: 'Orchestrator', sender: { kind: 'agent', id: 'o', name: 'Orchestrator' }, onWritten: () => { became.written = true; },
  });
  return became;
};

const hostPlatform = Object.getOwnPropertyDescriptor(process, 'platform')!;
beforeAll(() => {
  if (process.platform === 'win32') Object.defineProperty(process, 'platform', { ...hostPlatform, value: 'linux' });
});
afterAll(() => { Object.defineProperty(process, 'platform', hostPlatform); });
beforeEach(() => {
  vi.useFakeTimers();
  wireDialogProbe();
  terminal = spawnAgentPty({ binaryName: 'claude', shell: '/bin/bash', args: ['-l'], cwd: os.tmpdir(), cols: 64, rows: 30, env: { CLAUDE_AGENT_ID: 'a1' } });
  rememberTerminalOwner(terminal, 'a1');
  ptyProcesses.set('pty-a1', terminal);
  agents.set('a1', {
    id: 'a1', name: 'Backend', status: 'idle', provider: 'claude', projectPath: os.tmpdir(), skills: [], output: [],
    lastActivity: new Date().toISOString(), ptyId: 'pty-a1',
  } as unknown as AgentStatus);
  noteCliLaunched(terminal);
  show(ASKED);
});
afterEach(() => {
  resetTerminalInput(terminal);
  setDialogProbe(null);
  setCliProbe(null);
  agents.clear();
  ptyProcesses.clear();
  vi.useRealTimers();
});

describe('words typed at the question a CLI asks before its session', () => {
  it.each([
    ['sent there, which the question refuses, a start', ['w', 'a', 'i', 't', '\r'], TYPED_AT, 'startup'],
    ['sent there, a resume', ['w', 'a', 'i', 't', '\r'], TYPED_AT, 'resume'],
    ['not sent, its last words the same', ['w', 'a', 'i', 't'], ASKED, 'startup'],
    ['pasted', ['\x1b[200~wait\x1b[201~'], ASKED, 'startup'],
  ])('1. %s: they hold the task until the person sends them', async (_how, typed, then, source) => {
    keys(...typed);
    show(then);
    keys(DOWN, '\r');
    show(fieldWith('wait'));
    sessionStarts(source);
    const task = taskSent();
    await later(LONG);
    expect(task.written, 'typed behind the words').toBe(false);
    expect(written()).not.toContain(TASK);

    keys('\r');
    show(fieldWith(''));
    post({ status: 'running', event: 'UserPromptSubmit', current_task: 'wait' });
    await later(SOON);
    expect(task.written, '3. they were sent').toBe(true);
  });

  it('2. and a task that already waited, the field back before the session is told', async () => {
    const task = taskSent();
    keys('w', 'a', 'i', 't', '\r');
    show(TYPED_AT);
    keys(DOWN, '\r');
    show(fieldWith('wait'));
    await later(LONG);
    sessionStarts();
    await later(LONG);
    expect(task.written).toBe(false);
    expect(written()).not.toContain(TASK);
  });

  it('3. cleared by the person, they hold nothing', async () => {
    keys('w', 'a', 'i', 't', DOWN, '\r');
    show(fieldWith('wait'));
    sessionStarts();
    const task = taskSent();
    await later(SOON);
    expect(task.written).toBe(false);
    keys('\x03');
    show(fieldWith(''));
    await later(SOON);
    expect(task.written).toBe(true);
  });

  it('6. a session of an earlier launch in that terminal is not this one', async () => {
    agents.get('a1')!.sessionRegisteredAt = new Date(Date.now() - 60_000).toISOString();
    keys('w', 'a', 'i', 't', DOWN, '\r');
    show(fieldWith('wait'));
    sessionStarts('resume');
    const task = taskSent();
    await later(LONG);
    expect(task.written).toBe(false);
  });

  it('7. the task waits all the while the question is open', async () => {
    const task = taskSent();
    keys('w', 'a', 'i', 't', '\r');
    show(TYPED_AT);
    await later(LONG);
    expect(written()).toBe('wait\r');
    expect(task.written).toBe(false);
  });
});

describe('the dialog at the end of the first turn, after words typed at the question before it', () => {
  /** The words typed at the start question, sent from the field, and their turn ended on the dialog. */
  const firstTurnEndsOnIt = () => {
    keys('w', 'a', 'i', 't', '\r');
    show(TYPED_AT);
    keys(DOWN, '\r');
    show(fieldWith('wait'));
    sessionStarts();
    keys('\r');
    show(fieldWith(''));
    post({ status: 'running', event: 'UserPromptSubmit', current_task: 'wait' });
    show(OFFER);
    post({ status: 'idle', event: 'Stop' });
  };

  it.each([
    ['an arrow and Enter', [DOWN, '\r']], ['Escape', ['\x1b']], ['Enter', ['\r']], ['a word, then Enter', ['n', 'o', '\r']],
  ])('8, 9. holds the task until the person answers it, then it goes in once: %s', async (_how, answer) => {
    firstTurnEndsOnIt();
    const task = taskSent();
    await later(LONG);
    expect(task.written, 'typed into the dialog').toBe(false);
    expect(written()).not.toContain(TASK);

    keys(...answer);
    show(fieldWith(''));
    await later(SOON);
    expect(task.written, 'left behind').toBe(true);
    await later(LONG);
    expect(written().split(TASK)).toHaveLength(2);
  });
});

describe('the same dialog, once a key it does not take was pressed', () => {
  /** A turn begun and ended with nothing typed before it: the question before it is over, and this dialog is drawn. */
  const turnEndsOnIt = () => {
    keys(DOWN, '\r');
    show(fieldWith(''));
    sessionStarts();
    post({ status: 'running', event: 'UserPromptSubmit', current_task: 'go' });
    expect(dialogOnScreen(terminal), 'the question before it is over').toBe(false);
    show(OFFER);
  };
  const refusedThenOnce = async (task: { written: boolean }) => {
    await later(LONG);
    expect(task.written, 'typed into the dialog').toBe(false);
    expect(written()).not.toContain(TASK);
    keys(DOWN, '\r');
    show(fieldWith(''));
    await later(SOON);
    expect(task.written, 'left behind').toBe(true);
    await later(LONG);
    expect(written().split(TASK)).toHaveLength(2);
  };

  it.each([['the window', 'n'], ['the window, a space', ' ']])('10. a key from %s, the task, then the person says no', async (_how, key) => {
    turnEndsOnIt();
    keys(key);
    show(OFFER_KEYED);
    post({ status: 'idle', event: 'Stop' });
    await refusedThenOnce(taskSent());
  });

  it('10. the first Tars sees of it is that footer', async () => {
    turnEndsOnIt();
    show(OFFER_KEYED);
    post({ status: 'idle', event: 'Stop' });
    await refusedThenOnce(taskSent());
  });
});

describe('an answer with no word typed holds nothing', () => {
  it.each([['an arrow and Enter', [DOWN, '\r']], ['a digit', ['2']], ['Enter', ['\r']]])('4. %s', async (_how, answer) => {
    keys(...answer);
    show(fieldWith(''));
    sessionStarts();
    const task = taskSent();
    await later(PROGRAMMATIC_SUBMIT_DELAY_MS + 1_000);
    expect(task.written).toBe(true);
  });

  it('5. nor letters typed at a permission, the session begun', async () => {
    keys(DOWN, '\r');
    show(fieldWith(''));
    await later(1_000);
    sessionStarts();
    show(PERMISSION);
    keys('y', '\r');
    show(fieldWith(''));
    const task = taskSent();
    await later(PROGRAMMATIC_SUBMIT_DELAY_MS + 1_000);
    expect(task.written).toBe(true);
  });
});

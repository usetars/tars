import { describe, it, expect, vi, beforeAll, beforeEach, afterAll, afterEach } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import * as zlib from 'node:zlib';

/**
 * A question seen open on an agent's screen is open until its CLI takes text again: its own field is back on the screen.
 * One rule for every CLI whose questions Tars reads from the screen (core/terminal-mirror.ts questionOpen), each one
 * giving only what its field looks like.
 *
 * How it can fail, written before the code:
 * 1. a terminal made too short or too narrow for the question, or a question that scrolls, reads as answered: what waits
 *    is typed, or its Enter is;
 * 2. once it is answered, what waited never goes in, or goes in twice;
 * 3. something else is taken for the field: a message of the conversation drawn with the field's mark, a mark in the
 *    text the question shows, a choice that takes text, a form's own text field, a blank screen;
 * 4. a question that opens in a terminal already too short for its title is not seen;
 * 5. the CLI ended, or was launched again in that terminal, and its question holds what comes next for good;
 * 6. the CLI shows something else before its field is back (a list, a screen of its own), and that reads as the end;
 * 7. the field of the real CLI, as recorded, is not known for one, and an answered question holds for good;
 * 8. the agent's status loses what it is asked while the question is out of sight, or keeps it once it is over;
 * 9. the person, or the sender, is told to answer a question that is no longer to be seen, or is told nothing.
 * 10. its terminal takes another size and the CLI draws its screen again, in several goes, the conversation first: what
 *     shows meanwhile, a message under the field's own mark, reads as the field.
 * 11. codex asks something else than an approval (a form of an MCP server, a question of its own with choices or with a
 *     field, a form it cannot display, a request with nothing to fill, a link to open, a check of who approves) and
 *     that is not seen: a message goes in as the answer;
 *     The same for a list codex opens by itself (a plan to start, hooks to trust, another model), whatever its words;
 * 12. such a question is offered to the lead or in the window, for Tars to answer;
 * 13. the words of one in an agent's own answer, or a numbered line the person types in codex's field, hold what waits.
 * Red on the version before: 1, 4, 6, 8, 9, 10 and 11.
 */

type FakePty = {
  onData: (listener: (data: string) => void) => { dispose(): void };
  onExit: () => { dispose(): void };
  emit(data: string): void;
  write: ReturnType<typeof vi.fn>; kill: ReturnType<typeof vi.fn>; resize: ReturnType<typeof vi.fn>; pid: number; process: string;
};
const spawns: FakePty[] = [];
vi.mock('node-pty', () => ({
  spawn: vi.fn(() => {
    const data: Array<(data: string) => void> = [];
    const p: FakePty = {
      onData: (listener) => { data.push(listener); return { dispose() {} }; },
      onExit: () => ({ dispose() {} }),
      emit: (chunk) => { for (const listener of data) listener(chunk); },
      write: vi.fn(), kill: vi.fn(), resize: vi.fn(), pid: 1, process: 'the-cli',
    };
    spawns.push(p);
    return p;
  }),
}));
vi.mock('electron', () => ({
  app: { getPath: () => os.tmpdir() }, BrowserWindow: Object.assign(vi.fn(), { getAllWindows: () => [] }), Notification: vi.fn(),
  ipcMain: { handle: vi.fn() },
}));
vi.mock('../../../electron/utils/broadcast', () => ({ broadcastToAllWindows: vi.fn() }));
vi.mock('../../../electron/utils/agents-tick', () => ({ scheduleTick: vi.fn() }));
vi.mock('../../../electron/services/agent-events', () => ({ emitAgentStatus: vi.fn() }));

import { REDRAW_MS, attachTerminalMirror, codexDialogWhole, dialogOnScreen, questionOutOfSight, resizeTerminalMirror } from '../../../electron/core/terminal-mirror';
import { spawnAgentPty } from '../../../electron/core/agent-pty';
import { agents, wireDialogProbe } from '../../../electron/core/agent-manager';
import { dialogShown, noteCliLaunched, questionAsked } from '../../../electron/core/agent-launch';
import {
  FIELD_PROBE_MS, TYPING_PAUSE_MS, heldDialogWords, ptyProcesses, resetTerminalInput, setCliProbe, setDialogProbe, setHeldDialogAlert,
  writeProgrammaticInput,
} from '../../../electron/core/pty-manager';
import type { AgentStatus } from '../../../electron/types';
import type { IPty } from 'node-pty';

const RULE = '─'.repeat(100);
const HIDE = '\x1b[?25l';
const SHOW = '\x1b[?25h';
const YES = '› 1. Yes, proceed (y)';
const NO = '  3. No, and tell Codex what to do differently (esc)';
const FOOTER = '  Press enter to confirm or esc to cancel';
const CODEX_COMMAND = ['› Please run it', '', '  Would you like to run the following command?', '', '  $ npm run build', '',
  YES, "  2. Yes, and don't ask again for this command in this session (a)", NO, '', FOOTER];
const CODEX_FORM = ['› Please call it', '', '  Field 1/1', '  Allow the probe MCP server to run tool "ping"?',
  '  › 1. Allow                   Run the tool and continue', '    4. Cancel                  Cancel this tool call', '  enter to submit | esc to cancel'];
const CODEX_FIELD = ['› Please run it', '', '• Ran it', '', '› Ask Codex to do anything', '', '  gpt-6 · 98% context left'];

interface Case { what: string; cli: 'claude' | 'codex' | 'agy'; provider: string; asks: string[]; field: string[]; short: string[] }
/** Each CLI's question, its field once answered, and rows its terminal may keep of the question when too short for it. */
const CASES: Case[] = [
  { what: 'codex, a command', cli: 'codex', provider: 'codex', asks: CODEX_COMMAND, field: CODEX_FIELD, short: ['  [… 9 lines]'] },
  { what: "codex, a tool's form", cli: 'codex', provider: 'codex', asks: CODEX_FORM, field: CODEX_FIELD, short: ['  Field 1/1'] },
  {
    what: 'Claude Code, a list no hook reports', cli: 'claude', provider: 'claude',
    asks: ['Select a model', '', '❯ 1. Default', '  2. Another', '', '↑/↓ to navigate · enter to select · esc to cancel'],
    field: ['● Done.', '', RULE, '❯\u00a0Try "fix the build"', RULE, '  ? for shortcuts'], short: ['  2. Another'],
  },
  {
    what: "Claude Code, another session's message", cli: 'claude', provider: 'claude',
    asks: ['A message from another session', '', '❯ Deny, drop it and tell the sender it was declined', '  Deliver this message to Claude', '', '  ctrl+x a to always deliver ›'],
    field: ['● Done.', '', RULE, '❯\u00a0', RULE, '  ? for shortcuts'], short: ['❯ Deny, drop it and tell the sender it was declined'],
  },
  {
    what: 'the Antigravity CLI, a command', cli: 'agy', provider: 'antigravity',
    asks: ['Command', RULE, '', 'Requesting permission for:', '   npm run build', '', 'Run this command?', '> 1. Yes, run command', '  4. No, cancel', '',
      '  ↑/↓ Navigate · tab Amend · ctrl+g edit/expand command', 'esc to cancel          Gemini 4 Hydrogen · low'],
    field: ['  Done.', '', RULE, '> ', RULE, '? for shortcuts          Gemini 4 Hydrogen · low'], short: ['> 1. Yes, run command'],
  },
  {
    what: 'the Antigravity CLI, whether it trusts the folder', cli: 'agy', provider: 'antigravity',
    asks: ['Do you trust the contents of this project?', '> Yes, I trust this folder', '  No, exit', '', '  ↑/↓ Navigate · enter Confirm'],
    field: ['', RULE, '> ', RULE, '? for shortcuts'], short: ['> Yes, I trust this folder'],
  },
  {
    what: 'Claude Code, a question of its own at the end of a turn', cli: 'claude', provider: 'claude',
    asks: ['● done', '', '✻ Brewed for 0s · done 11:03 AM', '', RULE, '  Make auto mode your default permission mode?', '',
      '  Auto mode lets Claude handle permission prompts automatically. Claude checks each tool call for risky actions and',
      '  prompt injection before executing, runs the ones it assesses as lower-risk, and blocks the rest.', '',
      '  ❯ Yes, set auto mode as my default permission mode', '    No, keep manual mode', '', '  enter to confirm · esc to decline'],
    field: ['● done', '', RULE, '❯\u00a0', RULE, '  ? for shortcuts'], short: ['  ❯ Yes, set auto mode as my default permission mode'],
  },
];
const CODEX = CASES[0];
const CLAUDE = CASES[2];
const AGY = CASES[4];

const paste = (text: string) => `\x1b[200~${text}\x1b[201~`;
let terminal: IPty;
const fake = () => terminal as unknown as FakePty;
const written = () => fake().write.mock.calls.map((c) => String(c[0]));
const worker = () => agents.get('w')!;
/** What a CLI draws: over a question codex hides the cursor, in its field it shows it. */
const show = (rows: string[], cursor = true) => fake().emit(`\x1b[2J\x1b[H${rows.join('\r\n')}${cursor ? SHOW : HIDE}`);
const resize = (cols: number, rows: number) => resizeTerminalMirror(terminal, cols, rows);
const send = (text = 'a message') => writeProgrammaticInput(terminal, text, true, { agentId: 'w', from: 'Tars' });

/** An agent at rest on that CLI, its terminal opened as the app opens it. */
function on({ cli, provider }: Pick<Case, 'cli' | 'provider'>): void {
  terminal = spawnAgentPty({ binaryName: cli, shell: '/bin/bash', args: ['-l'], cwd: os.tmpdir(), cols: 120, rows: 30, env: { CLAUDE_AGENT_ID: 'w' } });
  ptyProcesses.set('pty-w', terminal);
  agents.set('w', {
    id: 'w', name: 'Worker', status: 'idle', provider, projectPath: os.tmpdir(), skills: [], output: [],
    lastActivity: new Date().toISOString(), ptyId: 'pty-w',
  } as unknown as AgentStatus);
}

// Whether a CLI still runs is read from the terminal's foreground program, which is darwin and linux's: a Windows host
// reads these as linux (on Windows the CLI is the terminal's own process, and its end is the terminal's).
const hostPlatform = Object.getOwnPropertyDescriptor(process, 'platform')!;
beforeAll(() => {
  if (process.platform === 'win32') Object.defineProperty(process, 'platform', { ...hostPlatform, value: 'linux' });
});
afterAll(() => { Object.defineProperty(process, 'platform', hostPlatform); });
beforeEach(() => { vi.useFakeTimers(); wireDialogProbe(); });
afterEach(() => {
  resetTerminalInput(terminal);
  setDialogProbe(null);
  setCliProbe(null);
  setHeldDialogAlert(null);
  agents.clear();
  ptyProcesses.clear();
  vi.useRealTimers();
});

describe('a question its screen no longer shows', () => {
  it.each(CASES)('1, 2. holds what waits until the field is back, then it goes in once: $what', async (c) => {
    on(c);
    show(c.asks, false);
    expect(send()).toBe('held');
    // The window's own notice takes the room: the terminal keeps three rows, then one, and the CLI draws what fits.
    for (const [rows, cols] of [[3, 120], [1, 120], [3, 20]]) {
      resize(cols, rows);
      await vi.advanceTimersByTimeAsync(20_000);
      show(c.short, false);
      await vi.advanceTimersByTimeAsync(20_000);
      expect(written()).toEqual([]);
    }

    resize(120, 30);
    show(c.field);
    await vi.advanceTimersByTimeAsync(TYPING_PAUSE_MS + 5 * FIELD_PROBE_MS);
    expect(written()).toEqual([paste('a message'), '\r']);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(written()).toHaveLength(2);
  });

  it('1. a message sent once the question is out of sight waits too', async () => {
    on(CODEX);
    show(CODEX.asks, false);
    resize(120, 3);
    show(CODEX.short, false);
    expect(send()).toBe('held');
    await vi.advanceTimersByTimeAsync(60_000);
    expect(written()).toEqual([]);
  });

  it('1. its Enter waits, the question opened once the message was pasted', async () => {
    on(CODEX);
    show(CODEX.field);
    send();
    show(CODEX.asks, false);
    resize(120, 3);
    show(CODEX.short, false);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(written()).toEqual([paste('a message')]);
  });

  it('1. a question whose title scrolled away is open', () => {
    on(CODEX);
    show(CODEX.asks, false);
    expect(dialogOnScreen(terminal)).toBe(true);
    show([...Array.from({ length: 27 }, (_, i) => `    line ${i}`), '  4. No'], false);
    expect(dialogOnScreen(terminal)).toBe(true);
  });
});

describe('what is not the field', () => {
  it.each<[string, Case, string[], boolean]>([
    ['a message of the conversation, codex asking', CODEX, ['', '› Please run it', ''], false],
    ['the marked answer', CODEX, [YES], true],
    ["a form's own text field, codex's cursor in it", CODEX, ['  Field 2/2', '  › type here'], true],
    ["a question's own text field, codex's cursor in it", CODEX, ['  Question 2/3', '', '› type here'], true],
    ['a field with the footer of a form', CODEX, ['› type here', '  enter to submit | esc to cancel'], true],
    ['a list that codex shows', CODEX, ['  Select Model', '', '› 1. gpt-6 (current)', '  2. gpt-6-mini'], false],
    ['a screen of its own', CODEX, ['/ T R A N S C R I P T /', '', '› Please run it', '', '• Ran it', '', ' q to quit'], false],
    ['codex, a blank screen', CODEX, [], true],
    ['Claude Code, a blank screen', CLAUDE, [], true],
    ['a mark in the text of the question', CLAUDE, ['  the notes say:', '>', '  1. Yes', '❯ 2. No'], true],
    ['Claude Code, a choice that takes text', CLAUDE, [RULE, '❯ 3. Type something', RULE], true],
    ['Claude Code, a message of the conversation', CLAUDE, ['', '❯ do it', '', '● Working'], true],
    ['a choice marked', AGY, ['> Yes, I trust this folder', '  No, exit'], true],
    ['the Antigravity CLI, a choice that takes text', AGY, [RULE, '> 3. Other', RULE], true],
  ])('3, 6. %s', (_what, c, rows, cursor) => {
    on(c);
    show(c.asks, false);
    expect(dialogOnScreen(terminal)).toBe(true);
    show(rows, cursor);
    expect(dialogOnScreen(terminal)).toBe(true);
    show(c.field);
    expect(dialogOnScreen(terminal)).toBe(false);
  });

  it('6. with a list in place of the question, nothing is typed and the person is told', async () => {
    on(CODEX);
    show(CODEX.asks, false);
    const told = vi.fn();
    setHeldDialogAlert(told);
    send();
    show(['  Select Model', '', '› 1. gpt-6 (current)', '  2. gpt-6-mini'], false);
    await vi.advanceTimersByTimeAsync(3 * 60_000);
    expect(written()).toEqual([]);
    expect(told).toHaveBeenCalledTimes(1);
    expect(told.mock.calls[0].slice(0, 2)).toEqual(['w', 1]);
  });

  it('codex at its highest effort draws another mark, and that is its field', () => {
    on(CODEX);
    show(CODEX.asks, false);
    dialogOnScreen(terminal);
    show(['• Ran it', '', '» ', '', '  gpt-6 ultra']);
    expect(dialogOnScreen(terminal)).toBe(false);
  });
});

describe('a screen drawn again for a new size', () => {
  /** What the real codex 0.178 showed, one look a second, its terminal going from 56 to 68 columns then to 44. */
  const SEEN = [
    [FOOTER], ['› 1. Yes, proceed (y)'], [],
    ['› 1. Yes, proceed (y)', "  2. Yes, and don't ask again for commands t", '  3. No, and tell Codex what to do different', FOOTER],
  ];
  it('10. codex, a command: nothing it shows meanwhile is its field', async () => {
    on(CODEX);
    show(CODEX.asks, false);
    send();
    for (const [i, rows] of SEEN.entries()) {
      resize(i < 3 ? 68 : 44, 25 + i);
      show(rows, false);
      expect(dialogOnScreen(terminal)).toBe(true);
      await vi.advanceTimersByTimeAsync(1000);
    }
    expect(written()).toEqual([]);
  });

  // codex shows its cursor all along in a form that takes text, so a message of the conversation reads as its field.
  it('10. codex, a form that takes text: the conversation it writes first is not its field', async () => {
    const asks = ['› Please call it', '', '  Field 1/1', '  Which city?', '  › type here', '  enter to submit | esc to cancel'];
    on(CODEX);
    show(CODEX_FORM, false);
    expect(dialogOnScreen(terminal)).toBe(true);
    show(asks);
    send();
    resize(68, 25);
    show(['› Please call it']);
    await vi.advanceTimersByTimeAsync(REDRAW_MS - 1000);
    show(asks);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(written()).toEqual([]);

    show(CODEX_FIELD);
    await vi.advanceTimersByTimeAsync(TYPING_PAUSE_MS + 5 * FIELD_PROBE_MS);
    expect(written()).toEqual([paste('a message'), '\r']);
  });

  it('10. every size it takes counts from the last one, and the same size again is none', () => {
    on(CODEX);
    show(CODEX.asks, false);
    resize(68, 25);
    show(CODEX.field);
    vi.advanceTimersByTime(REDRAW_MS - 1);
    resize(68, 27);
    vi.advanceTimersByTime(REDRAW_MS - 1);
    expect(dialogOnScreen(terminal)).toBe(true);
    resize(68, 27);
    vi.advanceTimersByTime(1);
    expect(dialogOnScreen(terminal)).toBe(false);
  });
});

describe('a question in a terminal already too short for it', () => {
  it.each([
    ['a command', ['  [… 5 lines]', YES]],
    ['a command, refused by the choice marked', ['  [… 5 lines]', NO.replace('  3.', '› 3.')]],
    ["a tool's form", ['  Field 1/1', '  › 1. Allow                   Run the tool and continue']],
    ["a tool's form, on its second choice", ['  › 2. Allow for this session  Run the tool and remember this choice for this session']],
  ])("4. is known by the answer codex marks: %s", (_what, rows) => {
    on(CODEX);
    resize(120, 3);
    show(rows, false);
    expect(dialogOnScreen(terminal)).toBe(true);
    expect(send()).toBe('held');
  });

  it("4. those words above codex's field are only words", () => {
    on(CODEX);
    show(['• It offered:', YES, '', '› ', '', '  ? for shortcuts']);
    expect(dialogOnScreen(terminal)).toBe(false);
  });
});

describe('what codex asks that is no approval', () => {
  // Laid out from codex 0.178's own code: the count first, what is asked, the choices or the field, the keys last.
  const FORMS: Array<[string, string[], boolean, string | undefined]> = [
    ["a server's form, a text", ['  Field 1/1 (1 required unanswered)', '  Server: probe', '', '  Where to?', '', '  City', '', '  › Type your answer', '', '  enter to submit | ⌃d to decline | esc to cancel'], true, 'Field 1/1 Server: probe Where to?'],
    ["a server's form, a choice", ['  Field 1/2', '  Server: probe', '', '  Which size?', '    1. Small', '  › 2. Large', '  enter to submit answer | ←/→ to navigate fields | esc to cancel'], false, 'Field 1/2 Server: probe Which size?'],
    ["a server's request, nothing to fill", ['  Field 1/1', '  Send the report?', '  › 1. Allow   Allow this request and continue', '    2. Deny    Decline this request and continue', '    3. Cancel  Cancel this request', '  enter to submit | esc to cancel'], false, 'Field 1/1 Send the report?'],
    ['a question with choices', ['  Question 1/3 (3 unanswered)', '  Which way?', '', '  › 1. Left   The short one', '    2. Right  The long one', '', '  tab to add notes | enter to submit answer | ←/→ to navigate questions', '  esc to interrupt'], false, 'Question 1/3 Which way?'],
    ['a question with a field', ['  Question 3/3', '  What name?', '', '  › Type your answer (optional)', '', '  enter to submit all | ⌃p / ⌃n change question | esc to interrupt'], true, 'Question 3/3 What name?'],
    ['a form it cannot display', ['  Codex cannot display this form from probe.', '', '  › 1. Accept without optional fields (y)', '    2. Decline and continue (n)', '    3. Cancel this request (esc)', '', '  Press enter to confirm or esc to cancel'], false, undefined],
    ['a link a server asks to open', ['  Action required', '  Server: probe', '', '  Review the details to continue.', '', '  Link:', '  https://probe.example/42', '', '  › 1. Open link', '    2. Back', '', '  tab / ↑ ↓ move · enter select · esc close'], false, undefined],
    ['that link opened', ['  Finish in Browser', '', '  › 1. I finished', '    2. Back', '', '  tab / ↑ ↓ move · enter select · esc close'], false, undefined],
    ['a check of who approves', ['  Release the build', '', '  › 1. Verify and approve (y)', '    2. Cancel this request (esc)', '', '  Press enter to confirm or esc to cancel'], false, undefined],
    ['a plan to start', ['  Implement this plan?', '', '› 1. Yes, implement this plan  Switch to Default and start coding', '  2. No, stay in Plan mode      Continue planning with the model', '', '  Press enter to confirm or esc to go back'], false, undefined],
    ['another model it offers by itself', ['  Approaching rate limits', '', '› 1. Switch to gpt-6-mini', '  2. Keep current model', '', '  Press enter to confirm or esc to go back'], false, undefined],
    ['hooks to trust', ['  Hooks need review', '', '  1. Review hooks', '› 2. Trust all and continue', "  3. Continue without trusting (hooks won't run)"], false, undefined],
    ['the way to sign in', ['  Sign in with ChatGPT to use Codex as part of your paid plan', '', '> 1. Sign in with ChatGPT', '  2. Sign in with Device Code', '  3. Use an OpenAI API key', '', '  Press enter to continue'], false, undefined],
    ['a form it cannot display, a field of it required', ['  Codex cannot display this form from probe.', '', '  › 1. Decline and continue (n)', '    2. Cancel this request (esc)', '', '  Press enter to confirm or esc to cancel'], false, undefined],
  ];

  it.each(FORMS)('11, 12. holds what waits until the field is back, and is left to the person: %s', async (_what, rows, cursor, title) => {
    on(CODEX);
    show(['› Please call it', '', ...rows], cursor);
    expect(send()).toBe('held');
    expect(questionAsked(terminal)).toBe(title);
    expect(codexDialogWhole(terminal)).toBeUndefined();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(written()).toEqual([]);
    show(CODEX_FIELD);
    await vi.advanceTimersByTimeAsync(TYPING_PAUSE_MS + 5 * FIELD_PROBE_MS);
    expect(written()).toEqual([paste('a message'), '\r']);
  });

  it.each([
    'Yes, grant these permissions for this turn', 'Yes, grant these permissions for this session',
    'Allow   Allow this request and continue', 'Deny    Decline this request and continue',
    'Accept without optional fields (y)', 'Decline and continue (n)', 'Verify and approve (y)', 'Open link', 'Open sign-in URL',
    'Install on ChatGPT', 'I finished', 'I already signed in', 'I already Installed it', 'Yes, implement this plan', 'Trust all and continue', 'Trust and continue',
  ])('11. in a terminal too short for more than the answer marked, its cursor still read as shown: %s', (answer) => {
    on(CODEX);
    resize(120, 3);
    show(['  [… 7 lines]', `› 1. ${answer}`]);
    expect(send()).toBe('held');
  });

  it.each<[string, string[]]>([
    ['its count alone', ['• The form reads:', '  Field 1/1', '  Which city?']],
    ['its count and its keys', ['• The form reads:', ...FORMS[0][1]]],
    ['a question, whole', ['• It asked:', ...FORMS[3][1]]],
    ['a request, nothing to fill', ['• It asked:', ...FORMS[2][1]]],
    ['a link to open', ['• It asked:', ...FORMS[6][1]]],
  ])("13. in an agent's answer, codex's field under it, holds nothing: %s", async (_what, rows) => {
    on(CODEX);
    show([...rows, '', '› Ask Codex to do anything', '', '  gpt-6 · 98% context left']);
    expect(dialogOnScreen(terminal)).toBe(false);
    send();
    await vi.advanceTimersByTimeAsync(TYPING_PAUSE_MS + 5 * FIELD_PROBE_MS);
    expect(written()).toEqual([paste('a message'), '\r']);
  });

  it("13. a message of the person's that begins with a number, in the conversation above codex's field, is no choice", () => {
    on(CODEX);
    const said = ['› 1. fix the build', '  2. run it again', '', '• Done.', ''];
    show([...said, '› Ask Codex to do anything', '', '  gpt-6 · 98% context left']);
    expect(dialogOnScreen(terminal)).toBe(false);
    // Drawn again, the conversation first, its cursor hidden meanwhile: over once the field is back.
    show(said, false);
    dialogOnScreen(terminal);
    show([...said, '› Ask Codex to do anything', '', '  gpt-6 · 98% context left']);
    expect(dialogOnScreen(terminal)).toBe(false);
  });

  it("13. a numbered line typed in codex's field is no choice", () => {
    on(CODEX);
    show(['• Done.', '', '› 1. fix the build', '  2. run it again', '', '  gpt-6 · 98% context left']);
    expect(dialogOnScreen(terminal)).toBe(false);
  });

  it('13. its count at the end of a screen without its keys is no question', () => {
    on(CODEX);
    show(['• The form reads:', '  Field 1/1', '  Which city?']);
    expect(dialogOnScreen(terminal)).toBe(false);
  });
});

describe('the CLI ended', () => {
  it('5. its question ends with it', () => {
    on(CODEX);
    show(CODEX.asks, false);
    resize(120, 3);
    show(CODEX.short, false);
    expect(dialogShown(worker(), terminal)).toBe(true);
    // Back at the shell the CLI was typed into.
    fake().process = 'bash';
    show(['bash-3.2$ ']);
    expect(dialogShown(worker(), terminal)).toBe(false);
    expect(questionAsked(terminal)).toBeUndefined();
  });

  it('5. another launched in that terminal starts with none', () => {
    on(CODEX);
    show(CODEX.asks, false);
    expect(dialogShown(worker(), terminal)).toBe(true);
    noteCliLaunched(terminal);
    show(['  loading']);
    expect(dialogShown(worker(), terminal)).toBe(false);
  });
});

describe('the field of the real Claude Code, as recorded', () => {
  it.each(['claude-fullscreen-long-turn', 'claude-inline-session', 'claude-inline-boot'])('7. ends a question: %s', (name) => {
    const file = path.join(__dirname, '../../fixtures/terminal-streams', `${name}.jsonl.gz`);
    const [head, ...steps] = zlib.gunzipSync(fs.readFileSync(file)).toString('utf8').trim().split('\n').map((l) => JSON.parse(l));
    const listeners: Array<(data: string) => void> = [];
    const pty = { onData: (l: (data: string) => void) => { listeners.push(l); return { dispose() {} }; }, onExit: () => ({ dispose() {} }) } as unknown as IPty;
    const emit = (data: string) => { for (const l of listeners) l(data); };
    attachTerminalMirror(pty, { cols: head.start[0], rows: head.start[1], watchRepaint: false, label: 'claude', cli: 'claude' });
    emit(`\x1b[2J\x1b[H${CLAUDE.asks.join('\r\n')}`);
    expect(dialogOnScreen(pty)).toBe(true);
    emit('\x1b[2J\x1b[H');
    expect(dialogOnScreen(pty)).toBe(true);
    const decoder = new TextDecoder('utf-8');
    const over = steps.some((step: { o?: string; r?: [number, number] }) => {
      if (step.r) {
        resizeTerminalMirror(pty, ...step.r);
        // The clock stands still here, and a screen drawn again for a new size proves nothing for a while.
        vi.advanceTimersByTime(REDRAW_MS);
      }
      if (step.o !== undefined) emit(decoder.decode(Buffer.from(step.o, 'base64'), { stream: true }));
      return !dialogOnScreen(pty);
    });
    expect(over).toBe(true);
  });
});

describe('what is said of it', () => {
  it.each([{ ...CODEX, title: 'Would you like to run the following command? $ npm run build' }, { ...AGY, title: 'Run this command? npm run build' }])(
    '8. the agent keeps what it is asked until the field is back: $what', ({ title, ...c }) => {
      on(c);
      show(c.asks, false);
      expect(questionAsked(terminal)).toBe(title);
      resize(120, 3);
      show(c.short, false);
      expect(questionAsked(terminal)).toBe(title);
      resize(120, 30);
      show(c.field);
      vi.advanceTimersByTime(REDRAW_MS);
      expect(questionAsked(terminal)).toBeUndefined();
    });

  it('9. the person is told whether the question is still to be seen', () => {
    on(CODEX);
    show(CODEX.asks, false);
    dialogOnScreen(terminal);
    expect(questionOutOfSight(terminal)).toBe(false);
    show(CODEX.short, false);
    expect(questionOutOfSight(terminal)).toBe(true);
    show(CODEX.field);
    expect(questionOutOfSight(terminal)).toBe(false);

    expect(heldDialogWords(1, 2 * 60_000, false)).toBe('A message has been waiting for 2 minutes behind a question this agent asks. Open the agent and answer it: the message goes in right after.');
    const unseen = heldDialogWords(2, 60_000, true);
    expect(unseen).toContain('2 messages have been waiting for 1 minute behind a question this agent asked.');
    expect(unseen).toContain('cannot tell that it is over');
    expect(unseen).toContain("the messages go in once the agent's input field shows");
  });
});

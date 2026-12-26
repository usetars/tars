import { describe, it, expect, vi, afterEach } from 'vitest';
import * as os from 'node:os';

/**
 * A dialog on the screen, before the hook that says so has reached Tars.
 *
 * Measured in the in-app proof of this PR (real claude 2.1.280, fullscreen):
 * the PermissionRequest hook came 3 to 648 ms after the dialog was drawn. A
 * message typed in that window goes into the dialog, and its Enter answers it.
 * Both dialogs measured end on a footer that says "Esc to cancel":
 * "Enter to select · ↑/↓ to navigate · Esc to cancel" (AskUserQuestion) and
 * " Esc to cancel · Tab to amend" (a Bash permission). A turn that runs ends on
 * "esc to interrupt".
 *
 * How it fails, written before the code (2026-09-24):
 * 1. A dialog drawn before its hook arrives is typed into.
 * 2. The words of the footer, drawn with cursor moves between them rather than
 *    spaces, are not recognised.
 * 3. A false alarm holds messages for nothing: "Esc to cancel" said in the
 *    conversation, above the input box, or a running turn's footer.
 * 4. (2026-11-27) The dialog in which claude 2.1.332 holds another session's
 *    message, in bypass, is typed into: it ends on no "Esc to cancel", and an
 *    Enter denies or delivers the message. Nor its words said in conversation.
 * 5. (2.1.0) The footers' letters change from a version to the next, and no dialog is seen any more. Nor the other way
 *    round: a turn that runs, whose last row says nearly the same words on two other CLIs, is taken for a dialog, and
 *    what the person types in the field meanwhile is followed by nobody.
 * 6. (B2, 2026-12-18) Claude Code's question which account to continue a conversation on ("This session belongs to
 *    another account", footer "enter to confirm · esc to exit"), drawn when a session begun on another account is
 *    resumed, is typed into: the Esc that opens a bracketed paste picks "Exit Claude Code", and the CLI quits. Nor is
 *    it told from the other dialogs, so a task waits 15 minutes for a turn no one will begin.
 * 7. (2.1.2) A dialog whose footer names another key than those known so far is typed into: Claude Code 2.1.354 ends a
 *    turn on one of its own, "enter to confirm · esc to decline". Whatever Esc does there, an Enter answers it. Nor the
 *    other way round: the same words said in the conversation, or typed in the field, are no dialog.
 * 8. (2.1.2) The same dialog once a key it does not take was pressed: Claude Code 2.1.354 then writes another footer,
 *    "Not answered yet · ↑/↓ to choose · esc to decline", or, at the question which folder to add, how to answer and
 *    "esc to exit". It is open all the same. Nor the other way round: those words in an answer, or in the field.
 * The screen is only ever a reason to hold, never a reason to type: a dialog
 * whose hook said so stays a dialog whatever the screen shows.
 */

const { navigatorBefore } = vi.hoisted(() => ({
  navigatorBefore: Object.getOwnPropertyDescriptor(globalThis, 'navigator'),
}));
void navigatorBefore;

type FakePty = {
  onData: (listener: (data: string) => void) => { dispose(): void };
  onExit: (listener: (event: { exitCode: number }) => void) => { dispose(): void };
  emit(data: string): void;
  write: ReturnType<typeof vi.fn>; kill: ReturnType<typeof vi.fn>; resize: ReturnType<typeof vi.fn>; pid: number; process: string;
};
function fakePty(): FakePty {
  const data: Array<(data: string) => void> = [];
  return {
    onData: listener => { data.push(listener); return { dispose() {} }; },
    onExit: () => ({ dispose() {} }),
    emit: chunk => { for (const listener of data) listener(chunk); },
    write: vi.fn(), kill: vi.fn(), resize: vi.fn(), pid: 1, process: '2.1.280',
  };
}
const spawns: FakePty[] = [];
vi.mock('node-pty', () => ({ spawn: vi.fn(() => { const p = fakePty(); spawns.push(p); return p; }) }));
const ipcHandlers = vi.hoisted(() => new Map<string, (...args: unknown[]) => unknown>());
vi.mock('electron', () => ({
  app: { getPath: () => os.tmpdir() }, BrowserWindow: Object.assign(vi.fn(), { getAllWindows: () => [] }), Notification: vi.fn(),
  ipcMain: { handle: (channel: string, handler: (...args: unknown[]) => unknown) => { ipcHandlers.set(channel, handler); } },
}));
vi.mock('../../../electron/utils/broadcast', () => ({ broadcastToAllWindows: vi.fn() }));
vi.mock('../../../electron/utils/agents-tick', () => ({ scheduleTick: vi.fn() }));
vi.mock('../../../electron/services/agent-events', () => ({ emitAgentStatus: vi.fn() }));

import { accountQuestionOnScreen, askQuestionOnScreen, attachTerminalMirror, dialogOnScreen } from '../../../electron/core/terminal-mirror';
import { spawnAgentPty } from '../../../electron/core/agent-pty';
import { agents, wireDialogProbe } from '../../../electron/core/agent-manager';
import { ptyProcesses, writeProgrammaticInput, resetTerminalInput } from '../../../electron/core/pty-manager';
import type { AgentStatus } from '../../../electron/types';
import type { IPty } from 'node-pty';

/** A 120x30 screen whose bottom rows are `rows`, the rest blank. */
function screen(rows: string[]): string {
  return '\x1b[2J\x1b[H' + rows.join('\r\n');
}
function mirrored(rows: string[]): IPty {
  const p = fakePty();
  attachTerminalMirror(p as never, { cols: 120, rows: 30, watchRepaint: false, label: 't' });
  p.emit(screen(rows));
  return p as never;
}

afterEach(() => { agents.clear(); ptyProcesses.clear(); });

describe('a dialog on the screen', () => {
  it('1. is seen in an AskUserQuestion and a permission, from their footers', () => {
    expect(dialogOnScreen(mirrored([
      ' ☐ Cleanup', 'Delete the build folder?', '❯ 1. Yes, delete it', '  2. No, keep it',
      '─'.repeat(100), '  4. Chat about this', 'Enter to select · ↑/↓ to navigate · Esc to cancel',
    ]))).toBe(true);
    expect(dialogOnScreen(mirrored([
      'Bash command', 'Do you want to proceed?', '❯ 1. Yes', '  4. No', ' Esc to cancel · Tab to amend',
    ]))).toBe(true);
  });

  it('2. is seen when the footer is drawn with cursor moves instead of spaces', () => {
    expect(dialogOnScreen(mirrored(['Do you want to proceed?', '❯ 1. Yes', ' Esc\x1b[1Cto\x1b[1Ccancel\x1b[3C·\x1b[1CTab\x1b[1Cto\x1b[1Camend']))).toBe(true);
  });

  // 2.1.0: the last rows the real Claude Code draws, on the test VM (2026-12-16). 2.1.346 and 2.1.347 write them in
  // small letters and another order than 2.1.306 did. Read with their capital alone, a dialog was seen only once its
  // hook had come, and a message typed meanwhile answered it.
  it.each([
    ['2.1.306', 'a command or a file', ['3. Yes, and switch to auto mode', '4. No', 'Esc to cancel · Tab to amend'], false],
    ['2.1.306', 'a question of its own', ['4. Chat about this', 'Enter to select · ↑/↓ to navigate · Esc to cancel'], true],
    ['2.1.306', 'its model picker', ['◐ Medium effort (default) ←/→ to adjust', 'Enter to set as default · s to use this session only · Esc to cancel'], false],
    ['2.1.347', 'a command or a file', ['3. Yes, and switch to auto mode', '4. No', 'tab to amend · esc to cancel'], false],
    ['2.1.347', 'a question of its own', ['3. Type something else', '↑/↓ to navigate · enter to select · esc to cancel'], true],
    ['2.1.347', 'the warning of its bypass mode', ['❯ No, exit', '  Yes, I accept', 'enter to confirm · esc to cancel'], false],
    ['2.1.347', 'its model picker', ['◐ Medium effort (default) ←/→ to adjust', '↑/↓ to navigate · s to use this session only · enter to save · esc to cancel'], false],
    ['2.1.347', 'its model picker, 58 columns wide', ['◐ Medium effort (default) ←/→ to adjust', 's to use this session only · enter to save · esc to', 'cancel'], false],
    ['2.1.347', 'its question, its footer cut by a narrow terminal', ['3. Type something else', '↑/↓ to navigate · enter to', 'select · esc to cancel'], true],
    ['2.1.347', 'its permissions panel', ['❯ Add a new rule…', '↓ to navigate · ←/→ to switch · / to search · esc to close'], false],
    ['2.1.347', 'its config panel', ['↓ 12 more', '↓ to navigate · ↑ to switch tabs · esc to go back'], false],
  ])('5. on Claude Code %s, %s is seen, and its own question alone is taken for one', (_version, _what, rows, question) => {
    expect(dialogOnScreen(mirrored(rows))).toBe(true);
    expect(askQuestionOnScreen(mirrored(rows))).toBe(question);
  });

  // The rows of the first are what the real Claude Code 2.1.354 drew on the test VM (2026-12-24).
  it.each([
    ['its own question at the end of a turn', ['  ❯ Yes, set auto mode as my default permission mode', '    No, keep manual mode', '  enter to confirm · esc to decline']],
    ['the same, its footer cut by a narrow terminal', ['    No, keep manual mode', '  enter to confirm · esc to', '  decline']],
    ['a footer whose word is not known yet', ['  ❯ Yes', '    No', '  enter to confirm · esc to postpone']],
    ['the same, with capitals', ['  ❯ Yes', '    No', '  Enter to confirm · Esc to postpone']],
  ])('7. is seen from "enter to confirm", whatever Esc does: %s', (_what, rows) => {
    expect(dialogOnScreen(mirrored(rows))).toBe(true);
    expect(askQuestionOnScreen(mirrored(rows))).toBe(false);
    expect(accountQuestionOnScreen(mirrored(rows))).toBe(false);
  });

  it.each([
    ['said in the conversation', ['● It ends on: enter to confirm · esc to decline', '', '─'.repeat(100), '❯ ', '─'.repeat(100), '  ? for shortcuts']],
    ['one half of it alone', ['● Press enter to confirm the order', '', '> ', '  esc to interrupt']],
    ['another hint before it', ['● Working', '', '> ', '  shift+tab to cycle · esc to interrupt']],
  ])('7. is not seen in the same words when they are no footer: %s', (_what, rows) => {
    expect(dialogOnScreen(mirrored(rows))).toBe(false);
  });

  // What the real Claude Code 2.1.354 drew on the test VM (2026-12-24) once letters were typed at it, 64 columns wide.
  const NOT_ANSWERED = '  Not answered yet · ↑/↓ to choose · esc to decline';
  it.each([
    ['its own question at the end of a turn', ['  ❯ Yes, set auto mode as my default permission mode', '    No, keep manual mode', NOT_ANSWERED]],
    ['the same, its footer cut by a narrow terminal', ['    No, keep manual mode', '  Not answered yet · ↑/↓ to choose', '  · esc to decline']],
    ['the same, another key named at its end', ['  ❯ Yes', '    No', '  Not answered yet · ↑/↓ to choose · esc to postpone']],
    ['the folder to add', ['   Yes, add it', ' To add it, press ↓ to Yes, then Enter (your text is kept) · To', ' start without it, press ↓ ↑, then Enter (your text is', ' dropped) · esc to exit']],
  ])('8. is seen once a key it does not take was pressed: %s', (_what, rows) => {
    expect(dialogOnScreen(mirrored(rows))).toBe(true);
    expect(askQuestionOnScreen(mirrored(rows))).toBe(false);
  });

  it.each([
    ['said in the conversation', ['● It then ends on:', NOT_ANSWERED, '', '─'.repeat(100), '❯ ', '─'.repeat(100), '  ? for shortcuts']],
    ['in the middle of an answer, the last thing on the screen', ['● Its footer reads "Not answered yet · ↑/↓ to choose · esc to decline" until you choose.']],
    ['the other one, in the middle of an answer', ['● It says (your text is dropped) · esc to exit, then waits.']],
    ['typed in the field', ['● Done.', '─'.repeat(100), '❯ Not answered yet · ↑/↓ to choose', '─'.repeat(100), '  ? for shortcuts']],
  ])('8. is not seen in the same words when they are no footer: %s', (_what, rows) => {
    expect(dialogOnScreen(mirrored(rows))).toBe(false);
  });

  it.each([
    ['Claude Code', '  ⏵⏵ auto mode on (shift+tab to cycle) · esc to interrupt'],
    ['the Antigravity CLI', `esc to cancel${' '.repeat(60)}Gemini 4 Hydrogen · low`],
    ['Qwen Code', '⠋ Working on it (esc to cancel, 4s)'],
  ])('3. 5. is not seen in a turn that runs on %s, where a person types into the field', (_cli, last) => {
    expect(dialogOnScreen(mirrored(['● Working', '', '> ', last]))).toBe(false);
  });

  // Claude Code 2.1.332 holds a post from another session behind a dialog of its own in bypass (cli-inbound-channels
  // bench, 2026-11-27). It ends on no "Esc to cancel": its three bottom rows are its two options and a footer, and
  // Enter on it denies or delivers the post. An orchestrator keeps that channel, so Tars can meet the dialog there.
  // These are the bytes claude drew, the rows' starts moved by cursor sequences; its dash is written \u2014, so the
  // source holds none.
  const HELD_PEER_TAIL = ' Deliver by default: /config → Messaging → Messages from your other sessions\x1b[39m\x1b[K\r\x1b[1B'
    + ' \x1b[38;5;153m❯\x1b[39m \x1b[38;5;153mDeny \u2014 drop it and tell the sender it was declined\r\x1b[1B\x1b[39m'
    + '   Deliver this message to Claude\x1b[K\r\x1b[1C\x1b[1B\x1b[1mctrl+x a to always deliver ›\x1b[22m\x1b[K';

  it('4. is seen in the dialog that holds another session\'s message, which says no "Esc to cancel"', () => {
    const p = fakePty();
    attachTerminalMirror(p as never, { cols: 160, rows: 48, watchRepaint: false, label: 't' });
    p.emit('\x1b[2J\x1b[44;1H' + HELD_PEER_TAIL);
    expect(dialogOnScreen(p as never)).toBe(true);
    expect(dialogOnScreen(mirrored([
      ' Held message from another session', ' Message body (this is what will be delivered):', ' INBOX-MID posted while a tool runs',
      ' ❯ Deny \u2014 drop it and tell the sender it was declined', '   Deliver this message to Claude', ' ctrl+x a to always deliver ›',
    ]))).toBe(true);
  });

  it('4. is not seen when the same words are only said in the conversation', () => {
    expect(dialogOnScreen(mirrored([
      'It offered: Deliver this message to Claude, or ctrl+x a to always deliver.', '', '', '─'.repeat(100), '❯ ', '─'.repeat(100), '  ? for shortcuts',
    ]))).toBe(false);
  });

  // The rows the owner's agents showed on 2026-12-18 (claude 2.1.352), read in their terminals' kept output.
  const ACCOUNT_QUESTION = [
    ' This session belongs to another account', ' Started as old@example.com · Logged in as new@example.com', '',
    ' ❯ 1. Copy to new@example.com and continue', '   2. Continue, and don\'t ask again for this pair of accounts',
    '   3. Exit Claude Code', '', ' enter to confirm · esc to exit',
  ];

  it('6. is seen in the question which account to continue on, and told from every other dialog', () => {
    expect(dialogOnScreen(mirrored(ACCOUNT_QUESTION))).toBe(true);
    expect(accountQuestionOnScreen(mirrored(ACCOUNT_QUESTION))).toBe(true);
    expect(askQuestionOnScreen(mirrored(ACCOUNT_QUESTION))).toBe(false);
    expect(accountQuestionOnScreen(mirrored(['Delete the build folder?', '❯ 1. Yes, delete it', '↑/↓ to navigate · enter to select · esc to cancel']))).toBe(false);
  });

  it('6. is not seen when its words are only said in the conversation', () => {
    const said = ['It said: This session belongs to another account.', 'enter to confirm · esc to exit, it offered.', '', '─'.repeat(100), '❯ ', '─'.repeat(100), '  ? for shortcuts'];
    expect(dialogOnScreen(mirrored(said))).toBe(false);
    expect(accountQuestionOnScreen(mirrored(said))).toBe(false);
  });

  it('3. is not seen in a running turn, nor in the conversation above the input box', () => {
    expect(dialogOnScreen(mirrored(['⏺ Running the suite', '✳ Cogitating… (esc to interrupt)', '─'.repeat(100), '❯ ', '─'.repeat(100), '  ? for shortcuts']))).toBe(false);
    expect(dialogOnScreen(mirrored([
      'It said: Esc to cancel', 'and then it closed.', '', '', '─'.repeat(100), '❯ ', '─'.repeat(100), '  ? for shortcuts',
    ]))).toBe(false);
  });

  it.each(['Enter to select · ↑/↓ to navigate · Esc to cancel', '↑/↓ to navigate · enter to select · esc to cancel', 'tab to amend · esc to cancel', 'enter to confirm · esc to exit', 'enter to confirm · esc to decline', 'Not answered yet · ↑/↓ to choose · esc to decline'])('1. 5. 6. 7. 8. holds a message for an agent whose screen shows a dialog its hook has not reported yet: %s', (footer) => {
    wireDialogProbe();
    const terminal = spawnAgentPty({
      binaryName: 'claude', shell: '/bin/bash', args: ['-l'], cwd: os.tmpdir(), cols: 120, rows: 30, env: { CLAUDE_AGENT_ID: 'racer' },
    });
    ptyProcesses.set('pty-racer', terminal);
    agents.set('racer', {
      id: 'racer', name: 'Racer', status: 'running', provider: 'claude', projectPath: os.tmpdir(), skills: [], output: [],
      lastActivity: new Date().toISOString(), ptyId: 'pty-racer',
    } as AgentStatus);
    spawns.at(-1)!.emit(screen(['Delete the build folder?', '❯ 1. Yes, delete it', footer]));

    const outcome = writeProgrammaticInput(terminal, 'a room post', true, { agentId: 'racer', from: 'JeanBrasse' });

    expect(outcome).toBe('held');
    expect((terminal as unknown as FakePty).write).not.toHaveBeenCalled();
    resetTerminalInput(terminal);
  });
});

describe('send now, in front of a dialog the status has not caught up with', () => {
  // #169's sendNow sends Esc to a busy claude. In a dialog an Esc is "No":
  // measured with claude 2.1.280 in #174's proof, it rejected the tool use.
  // The status can still say running for 1 to 648 ms after the dialog is drawn.
  it('sends no Esc when the screen shows a dialog while the status still says running', async () => {
    wireDialogProbe();
    const terminal = spawnAgentPty({
      binaryName: 'claude', shell: '/bin/bash', args: ['-l'], cwd: os.tmpdir(), cols: 120, rows: 30, env: { CLAUDE_AGENT_ID: 'sn' },
    });
    ptyProcesses.set('pty-sn', terminal);
    agents.set('sn', {
      id: 'sn', name: 'SN', status: 'running', provider: 'claude', projectPath: '/sn-project', skills: [], output: [],
      lastActivity: new Date().toISOString(), ptyId: 'pty-sn',
    } as AgentStatus);
    spawns.at(-1)!.emit(screen(['Do you want to proceed?', '❯ 1. Yes', ' Esc to cancel · Tab to amend']));
    const { registerBusHandlers } = await import('../../../electron/handlers/bus-handlers');
    registerBusHandlers();

    const result = await ipcHandlers.get('bus:sendNow')!(null, { roomId: 'project:/sn-project', agentId: 'sn', text: 'NOT-INTO-THE-DIALOG' }) as { success: boolean; interrupted: boolean; error?: string };

    expect(result.success, result.error).toBe(true);
    expect(result.interrupted).toBe(false);
    const written = (terminal as unknown as FakePty).write.mock.calls.map(c => String(c[0])).join('');
    expect(written).not.toContain('\x1b');
    expect(written).not.toContain('NOT-INTO-THE-DIALOG');
    resetTerminalInput(terminal);
  }, 20_000);
});

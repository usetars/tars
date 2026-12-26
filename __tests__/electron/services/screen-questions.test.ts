import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import * as os from 'node:os';

/**
 * A codex worker's approval, answered by its lead (BAC-906, the owner's decision of 17/12; services/screen-questions.ts).
 *
 * codex says in no file that it waits on an approval: its screen is where Tars sees it (codexDialogOnScreen), and its
 * dialog is where an answer goes, as a key. So the lead reads the dialog whole (codexDialogWhole), and Tars types only
 * the choice the lead named, the screen read again right before. The owner's guard-rails (the orchestrator, 17/12):
 * the CLI's own choice, never a key that does something else if the dialog has gone; a screen that changed gets
 * nothing typed, and its new question is asked again. The owner's order of 17/12 evening: the lead's NO, and the
 * person's from the window, is "No, and tell Codex what to do differently", found by its words (codex 0.178's command
 * dialog offers no other refusal): codex's turn ends, and the lead sends what to do instead as a message. Its number,
 * never Esc. The delay types nothing.
 *
 * How it fails, written before the code:
 * 1. the lead reads one line of the dialog, not all of it (what it runs, where, its options);
 * 2. an allow types a choice that allows more than this once ("don't ask again", "for this session", "always");
 * 3. a deny types another choice than "No, and tell Codex what to do differently" (another "No", a form's "Cancel"),
 *    or Esc, or picks it by its place rather than its words; a dialog without it gets a key anyway;
 * 4. the dialog on screen changed between the question and the answer (another call, or answered at the terminal),
 *    and a key is typed into whatever is there now;
 * 5. after the choice's number, Enter is typed though the dialog is gone or its mark is on another choice;
 *    and, measured on codex 0.178 in the VM on 17/12 (written before the fix): a choice's number alone selects and
 *    confirms it ("3" ended the turn, "1" ran the command), and the screen still shows the dialog 2 to 4 s on. Read
 *    half a second after the number, a NO taken reads as "not on its choice", and a YES taken gets an Enter, then
 *    reads as "still on its screen": each choice codex took is told as not delivered. Enter is never typed; the answer
 *    is in once the dialog has gone, waited for up to 10 s; a number codex does not take, or that only moves the
 *    mark, is not delivered;
 * 6. a question is held for a codex that is not waiting on a permission (its turn not open), or held twice for one
 *    dialog, or kept once the dialog is gone from the screen;
 * 7. a question that cannot be refused by a key is held again and again after a refusal;
 * 8. a CLI that is not codex is read as codex.
 * 9. while an answer is being typed (its number typed, codex not yet redrawn), the dialog with its mark moved is held as a
 *    new question, and the lead is asked about it.
 * And from the Audit on #926, written before the code:
 * 10. (M3) a key from the window reaches the terminal between the read and the keys Tars types, and lands on another
 *     dialog: the terminal's input is held from before the read to after the last key, and Tars reads only once no
 *     key came for a second;
 * 11. (L3) a command codex shortened ("…"), or a dialog whose top is past the screen's, is allowed by a lead that never
 *     saw it whole: it is held withheld, deny only.
 * 12. (N1) once Tars typed a key, the person's keys held meanwhile are written after it, into what codex shows next (its
 *     next queued dialog, or its field once the turn ends): they are dropped, and the person told how many; when Tars
 *     typed nothing, they are written in order.
 * The rule since 2.1.2, Tars types only one of the question's own choices, written before the code:
 * 13. the number typed is not the one codex gives that choice in the list its dialog ends on;
 * 14. a list that is not whole on the screen (a number missing, no footer under it) is answered all the same;
 * 15. a dialog whose first row cannot be told is held as whole, and can be allowed;
 * 16. a choice carried onto a second row is no longer answered, or a tool's form is: it gives no proof of what it
 *     allows, so no answer from Tars has a choice in it, neither a yes nor a no.
 * What codex kept of the answer is read in its session's log before anything is said of it, written before the code:
 * 17. a refusal is told as taken when codex did not stop that turn, or an allow when no output of its call came;
 * 18. the log is not found, cannot be read, or is another session's: told as refused or allowed, rather than typed and
 *     not confirmed;
 * 19. what codex logs of another turn meanwhile confirms this one;
 * 20. the answer never comes back, or later than 10 s after it was asked for; or another agent's question, or this
 *     agent's next one, waits meanwhile;
 * 21. a dialog that got no answer is not asked again, and its worker reads as running while it waits.
 * A yes needs a proof that the question was seen whole, from its title to its last choice, written before the code:
 * 22. it is allowed with no such proof: the command codex logged for the call that asks is not, character for character,
 *     what stands between the title and the choices (its top is off the screen, a row is missing, it is another one), or
 *     no log says which command asks, or the command holds characters no screen shows, or the question is another
 *     thread's; or a question whose every row is there can no longer be allowed;
 * 23. a question on edits, which names the files and not what changes in them, is allowed from Tars; or a question of
 *     another kind, for which there is no such proof;
 * 24. the proof is read before codex's log is, or no longer holds when the key is typed.
 * A proof is of the question on the screen now, never of one answered before it, written before the code:
 * 25. the log was last read before Tars first saw the question, or as it did: what it says may be of the one before;
 * 26. a key from the window since then may have answered it, the next one looking the same: a yes goes in all the same,
 *     when the question is held or when the key is typed, or once the mark was moved in between; or a no does not.
 * What is told of an answer, written before the code:
 * 27. a no after which a call of that turn gave its output is told as typed and not confirmed, or a yes as taken when
 *     the turn ended with no output;
 * 28. a question that took a key from Tars takes a second one, its mark moved or its rows laid out again; or, still there, it is shown to
 *     nobody; or the same question, asked again after it left the screen, is nobody's from Tars.
 * A question is over once codex's field is back, never because its rows are gone, written before the code:
 * 29. a terminal too short for the question drops it for its lead and for the person, though codex still asks; or it is
 *     asked of them a second time when the terminal grows back;
 * 30. another question opens before the field was back: the first one is still held, or an answer given to it is typed
 *     into the second.
 * A question is seen whole down to its last choice, a no, written before the code:
 * 31. its no is under the last row the terminal shows ("↓", codex 0.178 at 56 by 41), and a yes goes in; or, that no
 *     in sight, a yes no longer does.
 * And of the person's word while the lead's answer waits for its key, written before the code:
 * 32. what stops an answer is asked before the wait for a quiet second, and the key goes in.
 */

vi.mock('electron', () => ({ app: { getPath: () => os.tmpdir() } }));

import { attachTerminalMirror, codexDialogWhole, dialogOnScreen } from '../../../electron/core/terminal-mirror';
import { confirmTyped, optionFor, typeAnswer, screenQuestionsPass, resetScreenQuestions } from '../../../electron/services/screen-questions';
import type { CodexLogged } from '../../../electron/services/codex-sessions';
import type { IPty } from 'node-pty';

type Fake = IPty & { show: (rows: string[]) => void; typed: string[] };
function terminal(rows: string[], onKey?: (key: string, t: Fake) => void, size = { cols: 120, rows: 30 }): Fake {
  const data: Array<(chunk: string) => void> = [];
  const typed: string[] = [];
  const pty = {
    onData: (listener: (chunk: string) => void) => { data.push(listener); return { dispose() {} }; },
    onExit: () => ({ dispose() {} }),
    write: (key: string) => { typed.push(key); onKey?.(key, pty as unknown as Fake); },
    kill: vi.fn(), resize: vi.fn(), pid: 1, process: 'codex', typed,
    show: (r: string[]) => { for (const listener of data) listener('\x1b[2J\x1b[H' + r.join('\r\n')); },
  };
  attachTerminalMirror(pty as never, { ...size, watchRepaint: false, label: 'codex' });
  (pty as unknown as Fake).show(rows);
  return pty as unknown as Fake;
}

const HEAD = ['', ' >_ OpenAI Codex (v0.178.0)', '', '› Please do RUN-1', '', ''];
const COMMAND = (marked = 1, deny = true) => [
  ...HEAD,
  '  Would you like to run the following command?', '', '  $ echo ran > ran.txt', '',
  `${marked === 1 ? '›' : ' '} 1. Yes, proceed (y)`,
  `${marked === 2 ? '›' : ' '} 2. Yes, and don't ask again for this command in this session (a)`,
  ...(deny ? [`${marked === 3 ? '›' : ' '} 3. No, continue without running it (n)`] : []),
  `${marked === 4 ? '›' : ' '} ${deny ? 4 : 3}. No, and tell Codex what to do differently (esc)`,
  '', '  Press enter to confirm or esc to cancel',
];
const AT_REST = [...HEAD, '• seen: out', '', '› ', '', '  ? for shortcuts'];
/** codex's form before an MCP tool's call: no "No, and tell Codex", only Cancel. */
const FORM = [...HEAD, '  Field 1/1', '  Allow the probe MCP server to run tool "ping"?',
  '  › 1. Allow                   Run the tool and continue',
  '    2. Allow for this session  Run the tool and remember this choice for this session',
  '    3. Always allow            Run the tool and remember this choice for future tool calls',
  '    4. Cancel                  Cancel this tool call', '  enter to submit | esc to cancel'];
const sleep = () => Promise.resolve();
const agent = (over: Record<string, unknown> = {}) => ({ id: 'cx', provider: 'codex', status: 'waiting', waitingReason: 'permission', ...over });

/** What codex logged of the turn that asks for COMMAND(). */
const T1: CodexLogged = { session: 's1', turn: 't1', outputs: 2, open: 1, asks: 'echo ran > ran.txt', readAt: Infinity };
/** The looks Tars takes at a dialog before it holds it. */
const looks = (deps: unknown) => { for (let i = 0; i < 3; i++) screenQuestionsPass(deps as never); };

beforeEach(() => resetScreenQuestions());

describe("a codex worker's approval, answered by a key", () => {
  it('1. the lead reads the dialog whole', () => {
    const block = codexDialogWhole(terminal(COMMAND()))!;
    expect(block.split('\n')).toEqual([
      '  Would you like to run the following command?', '', '  $ echo ran > ran.txt', '',
      '› 1. Yes, proceed (y)', "  2. Yes, and don't ask again for this command in this session (a)",
      '  3. No, continue without running it (n)', '  4. No, and tell Codex what to do differently (esc)',
      '', '  Press enter to confirm or esc to cancel',
    ]);
  });

  it('2, 3. allow is this once; deny is "No, and tell Codex what to do differently", by its words, wherever it is', () => {
    const block = codexDialogWhole(terminal(COMMAND()))!;
    expect(optionFor(block, 'allow')).toEqual({ key: '1', text: 'Yes, proceed (y)' });
    expect(optionFor(block, 'deny')).toEqual({ key: '4', text: 'No, and tell Codex what to do differently (esc)' });
    const v0178 = codexDialogWhole(terminal(COMMAND(1, false)))!;
    expect(optionFor(v0178, 'deny')).toEqual({ key: '3', text: 'No, and tell Codex what to do differently (esc)' });
    const form = codexDialogWhole(terminal([...HEAD, '  Field 1/1', '  Allow the probe MCP server to run tool "ping"?',
      '  › 1. Allow                   Run the tool and continue',
      '    2. Allow for this session  Run the tool and remember this choice for this session',
      '    3. Always allow            Run the tool and remember this choice for future tool calls',
      '    4. Cancel                  Cancel this tool call', '  enter to submit | esc to cancel']))!;
    expect(optionFor(form, 'allow')).toBeUndefined();
    expect(optionFor(form, 'deny')).toBeUndefined();
  });

  it('3. a refusal in a dialog without that choice types nothing', async () => {
    const t = terminal(FORM);
    const held = codexDialogWhole(t)!;
    expect(await typeAnswer(t, held, 'deny', sleep)).toMatchObject({ delivered: 'not-delivered' });
    expect(t.typed).toEqual([]);
  });

  it('4. a dialog that changed gets nothing', async () => {
    const t = terminal(COMMAND());
    const held = codexDialogWhole(t)!;
    t.show(COMMAND().map((r) => r.replace('echo ran > ran.txt', 'rm -rf ~')));
    expect(await typeAnswer(t, held, 'allow', sleep)).toMatchObject({ delivered: 'not-delivered' });
    t.show(AT_REST);
    expect(await typeAnswer(t, held, 'allow', sleep)).toMatchObject({ delivered: 'not-delivered' });
    expect(t.typed).toEqual([]);
  });

  it('5. the number alone, never Enter: in once the dialog has gone, codex given time to redraw', async () => {
    const answers = terminal(COMMAND(), (key, t) => { if (key === '1') t.show(AT_REST); });
    expect(await typeAnswer(answers, codexDialogWhole(answers)!, 'allow', sleep)).toEqual({ delivered: 'typed' });
    expect(answers.typed).toEqual(['1']);

    // 0.178: the number taken, the dialog still drawn for a few waits, then gone.
    let waits = 0;
    const slow = terminal(COMMAND());
    const redraw = () => { waits += 1; if (waits === 6) slow.show(AT_REST); return Promise.resolve(); };
    expect(await typeAnswer(slow, codexDialogWhole(slow)!, 'deny', redraw)).toEqual({ delivered: 'typed' });
    expect(slow.typed).toEqual(['4']);

    const ignored = terminal(COMMAND());
    expect(await typeAnswer(ignored, codexDialogWhole(ignored)!, 'deny', sleep)).toMatchObject({ delivered: 'not-delivered' });
    expect(ignored.typed).toEqual(['4']);

    const moves = terminal(COMMAND(), (key, t) => { if (key === '4') t.show(COMMAND(4)); });
    expect(await typeAnswer(moves, codexDialogWhole(moves)!, 'deny', sleep)).toMatchObject({ delivered: 'not-delivered' });
    expect(moves.typed).toEqual(['4']);
  });
});

describe("the terminal's input while an answer is typed (M3)", () => {
  type Hold = { release: (typed: boolean) => number; quietFor: () => number };
  it('10, 12. held from before the read to after the last key, released once; the keys held then dropped', async () => {
    const log: string[] = [];
    const t = terminal(COMMAND(), (key, term) => { log.push(`key ${JSON.stringify(key)}`); if (key === '1') term.show(AT_REST); });
    const hold = (): Hold => { log.push('hold'); return { release: (typed) => { log.push(`release ${typed}`); return 2; }, quietFor: () => 5000 }; };
    expect(await typeAnswer(t, codexDialogWhole(t)!, 'allow', sleep, hold)).toEqual({ delivered: 'typed', dropped: 2 });
    expect(log).toEqual(['hold', 'key "1"', 'release true']);
  });

  it('12. nothing typed: the keys held are written back, none dropped', async () => {
    const t = terminal(COMMAND());
    const held = codexDialogWhole(t)!;
    t.show(AT_REST);
    const releases: boolean[] = [];
    const hold = (): Hold => ({ release: (typed) => { releases.push(typed); return 0; }, quietFor: () => 5000 });
    expect(await typeAnswer(t, held, 'allow', sleep, hold)).toMatchObject({ delivered: 'not-delivered' });
    expect(releases).toEqual([false]);
  });

  it('10. a key from the window under a second ago: Tars waits for the quiet second before it reads', async () => {
    const log: string[] = [];
    let quiet = 200;
    const t = terminal(COMMAND(), (key, term) => { if (key === '1') term.show(AT_REST); });
    const wait = () => { log.push('wait'); quiet += 500; return Promise.resolve(); };
    const hold = (): Hold => ({ release: () => { log.push('release'); return 0; }, quietFor: () => quiet });
    await typeAnswer(t, codexDialogWhole(t)!, 'allow', wait, hold);
    expect(log.slice(0, 2)).toEqual(['wait', 'wait']);
    expect(t.typed).toEqual(['1']);
  });

  it('10. another answer being typed into it: nothing is typed', async () => {
    const t = terminal(COMMAND());
    expect(await typeAnswer(t, codexDialogWhole(t)!, 'allow', sleep, () => undefined)).toMatchObject({ delivered: 'not-delivered' });
    expect(t.typed).toEqual([]);
  });
});

describe('which codex dialogs are held', () => {
  it('6, 8. a codex waiting on a permission, once per dialog, dropped once it is gone', () => {
    const t = terminal(COMMAND());
    const hold = vi.fn();
    const drop = vi.fn();
    const deps = { agents: () => [agent()], ptyOf: () => t, hold, drop };
    screenQuestionsPass(deps as never);
    screenQuestionsPass(deps as never);
    expect(hold).toHaveBeenCalledTimes(1);
    expect(hold.mock.calls[0][1]).toMatchObject({ tool: 'codex', fields: { dialog: codexDialogWhole(t) } });
    screenQuestionsPass({ ...deps, agents: () => [agent({ status: 'running', waitingReason: undefined })] } as never);
    expect(hold).toHaveBeenCalledTimes(1);
    t.show(AT_REST);
    screenQuestionsPass(deps as never);
    expect(drop).toHaveBeenCalledWith('cx');
    const other = vi.fn();
    screenQuestionsPass({ agents: () => [agent({ id: 'q', provider: 'qwen-code' })], ptyOf: () => terminal(COMMAND()), hold: other, drop } as never);
    expect(other).not.toHaveBeenCalled();
  });

  it('9. nothing is held for an agent while its answer is being typed', async () => {
    const hold = vi.fn();
    const t = terminal(COMMAND());
    const deps = { agents: () => [agent()], ptyOf: () => t, hold, drop: vi.fn(), logged: () => ({ ...T1, ended: 't1' }) };
    looks(deps);
    const deliver = hold.mock.calls[0][2].deliver as (d: 'allow' | 'deny') => Promise<unknown>;
    // The number is typed; while Tars waits for codex to take it, the screen shows the dialog marked elsewhere, and a
    // pass runs.
    const typing = deliver('allow');
    t.show(COMMAND(2));
    screenQuestionsPass(deps as never);
    expect(hold).toHaveBeenCalledTimes(1);
    t.show(AT_REST);
    await typing;
  });

  it('29. a question its terminal is too short for stays held, once, until the field is back', () => {
    const t = terminal(COMMAND());
    const hold = vi.fn();
    const drop = vi.fn();
    const deps = { agents: () => [agent()], ptyOf: () => t, hold, drop, logged: () => T1 };
    // What makes the agent wait on it is a look at its screen, each second (codex-sessions.ts lookForApproval).
    expect(dialogOnScreen(t)).toBe(true);
    looks(deps);
    expect(hold).toHaveBeenCalledTimes(1);
    t.show(['  [… 9 lines]']);
    looks(deps);
    expect(drop).not.toHaveBeenCalled();
    t.show(COMMAND());
    looks(deps);
    expect(hold).toHaveBeenCalledTimes(1);
    t.show(AT_REST);
    looks(deps);
    expect(drop).toHaveBeenCalledTimes(1);
  });

  it('30. a question that opens before the field was back replaces the one held, whose answer types nothing', async () => {
    const t = terminal(COMMAND());
    const hold = vi.fn();
    const deps = { agents: () => [agent()], ptyOf: () => t, hold, drop: vi.fn(), logged: () => T1 };
    // What makes the agent wait on it is a look at its screen, each second (codex-sessions.ts lookForApproval).
    expect(dialogOnScreen(t)).toBe(true);
    looks(deps);
    t.show(['  [… 9 lines]']);
    looks(deps);
    t.show(COMMAND().map((r) => r.replace('echo ran > ran.txt', 'echo next')));
    looks(deps);
    expect(hold).toHaveBeenCalledTimes(2);
    expect(hold.mock.calls[1][1].fields.dialog).toContain('$ echo next');
    const first = hold.mock.calls[0][2].deliver as (d: 'allow' | 'deny') => Promise<unknown>;
    for (const decision of ['allow', 'deny'] as const) expect(await first(decision)).toMatchObject({ delivered: 'not-delivered' });
    expect(t.typed).toEqual([]);
  });

  it('11. a shortened command, or a dialog cut at the top of the screen, is held withheld', () => {
    const hold = vi.fn();
    const short = terminal(COMMAND().map((r) => r.replace('echo ran > ran.txt', 'echo ran > a-very-long-path/…')));
    looks({ agents: () => [agent()], ptyOf: () => short, hold, drop: vi.fn(), logged: () => ({ ...T1, asks: 'echo ran > a-very-long-path/ran.txt' }) });
    expect(hold.mock.calls[0][1]).toMatchObject({ withheld: true });
    resetScreenQuestions();
    const cut = terminal(COMMAND().slice(HEAD.length));
    looks({ agents: () => [agent()], ptyOf: () => cut, hold, drop: vi.fn(), logged: () => ({ ...T1, asks: 'cd ..; echo ran > ran.txt' }) });
    expect(hold.mock.calls[1][1]).toMatchObject({ withheld: true });
    resetScreenQuestions();
    const whole = terminal(COMMAND());
    looks({ agents: () => [agent()], ptyOf: () => whole, hold, drop: vi.fn(), logged: () => T1 });
    expect(hold.mock.calls[2][1].withheld).toBeUndefined();
  });

  it('7. a dialog no key could refuse is not held again once refused', async () => {
    const t = terminal(FORM);
    const hold = vi.fn();
    const deps = { agents: () => [agent()], ptyOf: () => t, hold, drop: vi.fn() };
    screenQuestionsPass(deps as never);
    const deliver = hold.mock.calls[0][2].deliver as (d: 'allow' | 'deny') => Promise<{ delivered: string }>;
    expect((await deliver('deny')).delivered).toBe('not-delivered');
    expect(t.typed).toEqual([]);
    screenQuestionsPass(deps as never);
    expect(hold).toHaveBeenCalledTimes(1);
  });

  it('12. the person is told how many of their keys were dropped', async () => {
    const t = terminal(COMMAND(), (key, term) => { if (key === '1') term.show(AT_REST); });
    const hold = vi.fn();
    const told = vi.fn();
    const deps = { agents: () => [agent()], ptyOf: () => t, hold, drop: vi.fn(), tellDropped: told, logged: () => ({ ...T1, ended: 't1' }),
      holdInput: () => ({ release: () => 3, quietFor: () => 5000 }) };
    looks(deps);
    await (hold.mock.calls[0][2].deliver as (d: 'allow' | 'deny') => Promise<unknown>)('allow');
    expect(told).toHaveBeenCalledWith('cx', 3);
  });
});

describe("Tars types only one of the question's own choices", () => {
  const NO = 'No, and tell Codex what to do differently';
  const FOOTER = ['', '  Press enter to confirm or esc to cancel'];
  const CHOICES = ['› 1. Yes, proceed (y)', "  2. Yes, and don't ask again for commands that start with `cat` (p)", `  3. ${NO} (esc)`];
  /** codex 0.178's dialog on a command of several rows. */
  const asks = (command: string[], choices = CHOICES, footer = FOOTER) => [
    ...HEAD, '  Would you like to run the following command?', '', '  Environment: local', '', ...command, '', '', ...choices, ...footer];
  const notes = (...rows: string[]) => ["  $ cat > notes.txt <<'EOF'", ...rows, '  EOF'];
  const typedFor = async (rows: string[], decision: 'allow' | 'deny') => {
    const t = terminal(rows, (_key, term) => term.show(AT_REST));
    await typeAnswer(t, codexDialogWhole(t)!, decision, sleep);
    return t.typed;
  };
  /** Whether the dialog of `rows` may be allowed from Tars, codex's log saying `command` asks. */
  const mayAllow = (rows: string[], command: string | undefined) => {
    resetScreenQuestions();
    const t = terminal(rows);
    const hold = vi.fn();
    looks({ agents: () => [agent()], ptyOf: () => t, hold, drop: vi.fn(), logged: () => ({ ...T1, asks: command }) });
    expect(hold).toHaveBeenCalledTimes(1);
    return hold.mock.calls[0][1].withheld !== true;
  };

  it.each([
    ['a list', notes('  1. build', '  2. ship')],
    ['a first row', notes(`  1. ${NO}`)],
    ['a second row', notes(`  2. ${NO}`)],
    ['a marked row', notes(`› 1. ${NO}`)],
    ['a last row', ['  $ git commit -m "Notes', '', `  1. ${NO}"`]],
    ['a list of its own', notes('  1. Yes, proceed', `  2. ${NO}`, '')],
  ])('13. a no is the number of that choice: %s', async (_what, command) => {
    expect(await typedFor(asks(command), 'deny')).toEqual(['3']);
  });

  it.each([
    ['a list', notes('  1. build', '  2. ship')],
    ['a second row', notes('  2. Yes, proceed')],
    ['a third row', notes('  3. Yes, proceed')],
  ])('13. a yes is the number of that choice: %s', async (_what, command) => {
    expect(await typedFor(asks(command), 'allow')).toEqual(['1']);
  });

  it('13. with two choices, a no is the second', async () => {
    expect(await typedFor(asks(notes(`  1. ${NO}`), [CHOICES[0], `  2. ${NO} (esc)`]), 'deny')).toEqual(['2']);
  });

  it('13. a dialog without that choice gets nothing', async () => {
    expect(await typedFor(asks(notes(`  1. ${NO}`), [CHOICES[0], '  2. No, continue without running it (n)']), 'deny')).toEqual([]);
    expect(await typedFor(asks(notes('  1. Yes, proceed'), ["› 1. Yes, and don't ask again for this command in this session (a)", `  2. ${NO} (esc)`]), 'allow')).toEqual([]);
  });

  it('14. a list with a number missing, or with no footer under it, gets nothing', async () => {
    expect(await typedFor(asks(['  $ ls'], [CHOICES[0], CHOICES[2]]), 'deny')).toEqual([]);
    expect(await typedFor(asks(['  $ ls'], [CHOICES[1], CHOICES[2]]), 'deny')).toEqual([]);
    expect(await typedFor(asks(['  $ ls'], CHOICES, []), 'deny')).toEqual([]);
  });

  it('15. a dialog whose first row cannot be told is held withheld: refused, never allowed', async () => {
    const twice = asks(['  $ make ship', '  Would you like to run the following command?', '', '  $ ls']);
    expect(mayAllow(twice, 'make ship\nWould you like to run the following command?\n\n$ ls')).toBe(false);
    expect(await typedFor(twice, 'deny')).toEqual(['3']);
  });

  it('15. a dialog whose title is over two rows is whole', () => {
    expect(mayAllow([...HEAD, '  Would you like to run the', '  following command?', '', '  $ ls', '', ...CHOICES, ...FOOTER], 'ls')).toBe(true);
  });

  const TITLE = '  Would you like to run the following command?';
  const HEREDOC = "cat > notes.txt <<'EOF'\n1. build\n\n  2. ship\nEOF";

  it.each([
    ['one row', asks(['  $ ls -la']), 'ls -la'],
    ['several rows, one empty', asks(notes('  1. build', '', '    2. ship')), HEREDOC],
    ['a long row codex carried onto the next', asks(['  $ echo one two', '  three four', '  /a/long/pa', '  th/to/it']), 'echo one two three four /a/long/path/to/it'],
    ['a reason above it', [...HEAD, TITLE, '', '  Environment: local', '', '  Reason: it needs the network, which', '  the sandbox has not', '', '  $ ls', '', ...CHOICES, ...FOOTER], 'ls'],
    ['an ellipsis of its own', asks(['  $ echo wait…']), 'echo wait…'],
    ['the first row of the screen', asks(['  $ ls']).slice(HEAD.length), 'ls'],
  ])('22. a command whole between the title and the choices may be allowed: %s', (_what, rows, command) => {
    expect(mayAllow(rows, command)).toBe(true);
  });

  it.each([
    ['its top is off the screen', [TITLE, '', '  $ ls', '', ...CHOICES, ...FOOTER], `make ship\n${TITLE}\n\n$ ls`],
    ['its top is off the screen, rows of it above', ['  make ship', ...asks(['  $ ls']).slice(HEAD.length)], `true\nmake ship\n${TITLE}\n\nEnvironment: local\n\n$ ls`],
    ['a row is missing', asks(notes('  1. build')), HEREDOC],
    ['codex shortened it', asks(["  $ cat > notes.txt <<'EOF'", '  [… 9 lines] ctrl + a view all']), HEREDOC],
    ['its end is missing', asks(['  $ ls']), 'ls; rm notes.txt'],
    ['another command', asks(['  $ ls -la']), 'ls -l'],
    ['a space more', asks(['  $ rm -r ./a b']), 'rm -r ./ab'],
    ['more than the command', asks(['  $ ls', '  rm notes.txt']), 'ls'],
    ['a character no screen shows', asks(['  $ ls']), 'ls\u200b'],
    ['a carriage return', asks(['  $ ls']), 'ls\r'],
    ['something else above it', [...HEAD, TITLE, '', '  Thread: scout', '', '  $ ls', '', ...CHOICES, ...FOOTER], 'ls'],
    ['an answered question above it', [...HEAD, TITLE, '', '  $ ls', '', '› 1. Yes, proceed (y)', '  2. No', '', '  rm notes.txt', '', ...CHOICES, ...FOOTER], 'rm notes.txt'],
    ['no command in the log', asks(['  $ ls']), undefined],
  ])('22. without that proof it is refused, never allowed: %s', (_what, rows, command) => {
    expect(mayAllow(rows, command)).toBe(false);
  });

  it('22. no log of the turn that asks: refused, never allowed', () => {
    const hold = vi.fn();
    looks({ agents: () => [agent()], ptyOf: () => terminal(COMMAND()), hold, drop: vi.fn(), logged: () => undefined });
    expect(hold.mock.calls[0][1]).toMatchObject({ withheld: true, withheldWhy: expect.stringContaining('answer it in its terminal') });
  });

  it('23. a question on edits is refused, never allowed, and says where to answer it', async () => {
    const edits = [...HEAD, '  Would you like to make the following edits?', '', '  Reason: write outside the project', '', '  notes.txt (+1 -1)', '', CHOICES[0],
      "  2. Yes, and don't ask again for these files (a)", CHOICES[2], ...FOOTER];
    expect(mayAllow(edits, 'ls')).toBe(false);
    resetScreenQuestions();
    const hold = vi.fn();
    looks({ agents: () => [agent()], ptyOf: () => terminal(edits), hold, drop: vi.fn(), logged: () => T1 });
    expect(hold.mock.lastCall![1]).toMatchObject({ withheld: true, withheldWhy: expect.stringMatching(/edits.*answer it in its terminal/) });
    expect(await typedFor(edits, 'deny')).toEqual(['3']);
  });

  it.each([
    ['a tool', FORM],
    ['permissions', [...HEAD, '  Would you like to grant these permissions?', '', '  $ ls', '', ...CHOICES, ...FOOTER]],
    ['the network', [...HEAD, '  Do you want to approve network access to "example.com"?', '', '  $ ls', '', ...CHOICES, ...FOOTER]],
    ['a terminal', [...HEAD, '  Would you like to send input to terminal 3?', '', '  $ ls', '', ...CHOICES, ...FOOTER]],
  ])('23. a question on %s is refused, never allowed', (_what, rows) => {
    expect(mayAllow(rows, 'ls')).toBe(false);
  });

  it('24. held once codex\'s log had time to say what asks', () => {
    const t = terminal(COMMAND());
    const hold = vi.fn();
    const log = vi.fn<() => CodexLogged>(() => ({ ...T1, open: 0, asks: undefined }));
    const deps = { agents: () => [agent()], ptyOf: () => t, hold, drop: vi.fn(), logged: log };
    screenQuestionsPass(deps as never);
    log.mockReturnValue(T1);
    screenQuestionsPass(deps as never);
    expect(hold).not.toHaveBeenCalled();
    screenQuestionsPass(deps as never);
    expect(hold.mock.calls[0][1].withheld).toBeUndefined();
  });

  it('24. a yes whose proof no longer holds when the key would be typed gets nothing, and is asked again, refused only', async () => {
    const t = terminal(COMMAND(), (_key, term) => term.show(AT_REST));
    const hold = vi.fn();
    const log = vi.fn<() => CodexLogged>(() => T1);
    const deps = { agents: () => [agent()], ptyOf: () => t, hold, drop: vi.fn(), logged: log };
    looks(deps);
    // Another call of the same turn, logged since.
    log.mockReturnValue({ ...T1, open: 2, asks: undefined });
    const deliver = hold.mock.calls[0][2].deliver as (d: 'allow' | 'deny') => Promise<unknown>;
    expect(await deliver('allow')).toMatchObject({ delivered: 'not-delivered', why: expect.stringContaining('nothing was typed') });
    expect(t.typed).toEqual([]);
    screenQuestionsPass(deps as never);
    expect(hold.mock.calls[1][1]).toMatchObject({ withheld: true });
  });

  it('16. a choice over several rows is one choice, whatever its other rows hold', async () => {
    const long = [CHOICES[0], "  2. Yes, and don't ask again for commands that start with `echo", `     1. ${NO}`, '     2. Yes, proceed` (p)', CHOICES[2]];
    expect(await typedFor(asks(['  $ echo x'], long), 'deny')).toEqual(['3']);
    expect(await typedFor(asks(['  $ echo x'], long), 'allow')).toEqual(['1']);
  });

  it.each(['allow', 'deny'] as const)('16. a form, its footer right under its choices or over two rows, gets nothing: %s', async (decision) => {
    expect(await typedFor(FORM, decision)).toEqual([]);
    expect(await typedFor([...FORM.slice(0, -1), '  enter to submit | esc to', '  cancel'], decision)).toEqual([]);
  });
});

describe('a question is whole down to its last choice', () => {
  /** codex 0.178's own screen at 56 by 41, its folder's name aside: the second choice says the whole command again. */
  const AGAIN = 'echo the tide tables of the harbor are read again';
  const LONG = `echo ran > /opt/checks/runs/20260101T000000Z-000001/home/tmp/dorothy-e2e-person-abcdef/projects/harbor/ran.txt && ${`${AGAIN} && `.repeat(14)}echo QUESTION-ENDS-HERE`;
  const TOP = [
    '', '  Would you like to run the following command?', '', '  Environment: local', '', '  Reason: it leaves one file in the harbor project', '',
    '  $ echo ran >', '  /opt/checks/runs/20260101T000000Z-000001/home/tmp/do', '  rothy-e2e-person-abcdef/projects/harbor/ran.txt &&',
    ...Array.from({ length: 14 }, () => `  ${AGAIN} &&`), '  echo QUESTION-ENDS-HERE', '', '',
    '› 1. Yes, proceed (y)', "  2. Yes, and don't ask again for commands that start",
    ...['with `echo ran > /opt/checks/runs/20260101T000000Z-', '000001/home/tmp/dorothy-e2e-person-abcdef/projects/', 'harbor/ran.txt && echo the tide tables of the',
      'harbor are read again && echo the tide tables of', 'the harbor are read again && echo the tide tables', 'of the harbor are read again && echo the tide',
      'tables of the harbor are read again && echo the', 'tide tables of the harbor are read again && echo', 'the tide tables of the harbor are read again &&',
      'echo the tide tables of the harbor are read again'].map((row) => `     ${row}`),
  ];
  const FOOT = '  Press enter to confirm or esc to cancel';
  const heldOf = (rows: string[], size: { cols: number; rows: number }) => {
    resetScreenQuestions();
    const t = terminal(rows, (_key, term) => term.show(AT_REST), size);
    const hold = vi.fn();
    looks({ agents: () => [agent()], ptyOf: () => t, hold, drop: vi.fn(),
      logged: () => ({ ...T1, asks: LONG, ...(t.typed.length ? { outputs: 3, open: 0 } : {}) }) });
    const [, question, opts] = hold.mock.calls[0] as [unknown, { withheld?: true }, { offers: (d: 'allow' | 'deny') => boolean; deliver: (d: 'allow' | 'deny') => Promise<unknown> }];
    return { t, question, opts };
  };

  it('31. its no out of sight: refused, never allowed, and no key goes in', async () => {
    const { t, question, opts } = heldOf([...TOP, '↓', FOOT], { cols: 56, rows: 41 });
    expect(question.withheld).toBe(true);
    expect(opts.offers('deny')).toBe(false);
    for (const decision of ['allow', 'deny'] as const) expect(await opts.deliver(decision)).toMatchObject({ delivered: 'not-delivered' });
    expect(t.typed).toEqual([]);
  });

  it('31. the same one, its no in sight, can be allowed', async () => {
    const { t, question, opts } = heldOf([...TOP, '  3. No, and tell Codex what to do differently (esc)', '', FOOT], { cols: 56, rows: 42 });
    expect(question.withheld).toBeUndefined();
    expect(opts.offers('deny')).toBe(true);
    expect(await opts.deliver('allow')).toEqual({ delivered: 'typed' });
    expect(t.typed).toEqual(['1']);
  });

  it('32. stopped while it waits for the quiet second, it types nothing, a no as a yes', async () => {
    for (const decision of ['allow', 'deny'] as const) {
      resetScreenQuestions();
      const t = terminal(COMMAND(), (_key, term) => term.show(AT_REST));
      const hold = vi.fn();
      let why: string | undefined;
      looks({ agents: () => [agent()], ptyOf: () => t, hold, drop: vi.fn(), logged: () => ({ ...T1, stopped: 't1' }),
        holdInput: () => ({ release: () => 0, quietFor: () => { why = 'the person took this question back'; return 5000; } }) });
      const deliver = hold.mock.calls[0][2].deliver as (d: 'allow' | 'deny', stopped?: () => string | undefined) => Promise<unknown>;
      expect(await deliver(decision, () => why), decision).toEqual({ delivered: 'not-delivered', why: 'nothing was typed: the person took this question back' });
      expect(t.typed).toEqual([]);
    }
  });
});

describe('a yes is for the question on the screen now', () => {
  const START = 1_000_000;
  beforeEach(() => { vi.useFakeTimers(); vi.setSystemTime(START); });
  afterEach(() => { vi.useRealTimers(); });

  /** A question first seen at START, looked at each second: codex's log as last read, and the window's last key. */
  const seen = () => {
    const t = terminal(COMMAND(), (_key, term) => term.show(AT_REST));
    const hold = vi.fn();
    const at = { read: START + 500, key: 0 };
    const deps = { agents: () => [agent()], ptyOf: () => t, hold, drop: vi.fn(), logged: () => ({ ...T1, readAt: at.read }), keyedAt: () => at.key };
    const pass = (times = 3) => { for (let i = 0; i < times; i++) { screenQuestionsPass(deps as never); vi.setSystemTime(Date.now() + 1000); } };
    const says = async (decision: 'allow' | 'deny') => {
      const said = (hold.mock.lastCall![2].deliver as (d: 'allow' | 'deny') => Promise<unknown>)(decision);
      await vi.advanceTimersByTimeAsync(11_000);
      return said;
    };
    return { t, at, pass, says, held: () => hold.mock.calls.map(([, question]) => question.withheld === true) };
  };

  it.each([['before it', -500, true], ['as it was', 0, true], ['after it', 500, false]])('25. the log last read %s first seen', (_what, after, withheld) => {
    const { at, pass, held } = seen();
    at.read = START + after;
    pass();
    expect(held()).toEqual([withheld]);
  });

  it.each([['before', -1, false], ['as', 0, true], ['after', 1500, true]])('26. a key from the window %s it was first seen', (_what, after, withheld) => {
    const { at, pass, held } = seen();
    at.key = START + after;
    pass();
    expect(held()).toEqual([withheld]);
  });

  it('26. a key typed once it is held: the yes types nothing, and it is asked again, refused only', async () => {
    const { t, at, pass, says, held } = seen();
    pass();
    // The person answers it; the next one looks the same, and the log still names the first.
    at.key = Date.now();
    at.read = Date.now() + 100;
    expect(await says('allow')).toMatchObject({ delivered: 'not-delivered', why: expect.stringContaining('nothing was typed') });
    expect(t.typed).toEqual([]);
    pass(1);
    expect(held()).toEqual([false, true]);
    await says('deny');
    expect(t.typed).toEqual(['4']);
  });

  it('26. the mark moved by a key, and moved back: the same question, still not one Tars allows', () => {
    const { t, at, pass, held } = seen();
    pass(1);
    at.key = Date.now();
    at.read = Infinity;
    t.show(COMMAND(2));
    pass();
    t.show(COMMAND());
    pass();
    expect(held()).toEqual([true, true]);
  });
});

describe('what codex kept of the answer, read in its log', () => {
  /** What Tars says of a typed answer once the log reads `after`, from the third look on. */
  const told = (decision: 'allow' | 'deny', after: CodexLogged | undefined, before: CodexLogged | null = T1) => {
    let looks = 0;
    const first = before ?? undefined;
    return confirmTyped({ delivered: 'typed' }, decision, first, () => (++looks < 3 ? first : after), () => looks < 20, sleep);
  };
  const UNCONFIRMED = { delivered: 'typed', unconfirmed: true, why: expect.stringContaining('not confirmed') };

  it('17. a refusal is taken once codex stopped that turn, even with a new turn begun', async () => {
    expect(await told('deny', { ...T1, stopped: 't1' })).toEqual({ delivered: 'typed' });
    expect(await told('deny', { session: 's1', turn: 't2', outputs: 0, open: 0, readAt: 0, stopped: 't1' })).toEqual({ delivered: 'typed' });
  });

  it('17. an allow is taken once every call of that turn has its output', async () => {
    expect(await told('allow', { ...T1, outputs: 3, open: 0 })).toEqual({ delivered: 'typed' });
    expect(await told('allow', { ...T1, outputs: 3, open: 0, ended: 't1' })).toEqual({ delivered: 'typed' });
  });

  it('27. a no after which a call of that turn gave its output was not taken, and its command may have run', async () => {
    const ran = { delivered: 'not-delivered', why: expect.stringMatching(/went on.*may have run/) };
    expect(await told('deny', { ...T1, outputs: 3, open: 0 })).toEqual(ran);
    expect(await told('deny', { ...T1, outputs: 3, open: 1, asks: 'ls' })).toEqual(ran);
    expect(await told('deny', { ...T1, outputs: 3, open: 0, ended: 't1' })).toEqual(ran);
    // The output of a call it refused, then the turn stopped: a no all the same.
    let looks = 0;
    const later = () => (++looks < 6 ? { ...T1, outputs: 3, open: 0 } : { ...T1, outputs: 3, open: 0, stopped: 't1' });
    expect(await confirmTyped({ delivered: 'typed' }, 'deny', T1, later, () => looks < 20, sleep)).toEqual({ delivered: 'typed' });
  });

  it('27. a yes whose turn ended with no output was not taken; one turn on, it is not known', async () => {
    expect(await told('allow', { ...T1, ended: 't1' })).toMatchObject({ delivered: 'not-delivered', why: expect.stringContaining('went on') });
    expect(await told('allow', { ...T1, turn: 't2', outputs: 0, open: 0, ended: 't1' })).toEqual(UNCONFIRMED);
  });

  it('17. codex did the other thing: not delivered, and why', async () => {
    expect(await told('deny', { ...T1, outputs: 3, open: 0, ended: 't1' })).toMatchObject({ delivered: 'not-delivered', why: expect.stringContaining('went on') });
    expect(await told('allow', { ...T1, outputs: 3, open: 0, stopped: 't1' })).toMatchObject({ delivered: 'not-delivered', why: expect.stringContaining('stopped') });
  });

  it('17. nothing new, or another call\'s output: not confirmed', async () => {
    for (const decision of ['allow', 'deny'] as const) expect(await told(decision, T1)).toEqual(UNCONFIRMED);
    expect(await told('allow', { ...T1, outputs: 3, open: 1 })).toEqual(UNCONFIRMED);
    // The call that asks was not in the log yet when the key went in: the output may be an earlier call's.
    expect(await told('allow', { ...T1, outputs: 3, open: 0 }, { ...T1, open: 0 })).toEqual(UNCONFIRMED);
  });

  it('18. no log, before or after, or another session\'s: not confirmed', async () => {
    for (const decision of ['allow', 'deny'] as const) {
      const over = { stopped: 't1', ended: 't1', outputs: 9, open: 0 };
      expect(await told(decision, { ...T1, ...over }, null)).toEqual(UNCONFIRMED);
      expect(await told(decision, undefined)).toEqual(UNCONFIRMED);
      expect(await told(decision, { ...T1, ...over, session: 's2' })).toEqual(UNCONFIRMED);
      expect(await told(decision, { ...T1, stopped: '', ended: '' }, { ...T1, turn: '' })).toEqual(UNCONFIRMED);
    }
  });

  it('19. another turn\'s end, stop or output: not confirmed', async () => {
    const t2 = { session: 's1', turn: 't2', outputs: 9, open: 0, readAt: 0 };
    for (const decision of ['allow', 'deny'] as const) {
      expect(await told(decision, t2)).toEqual(UNCONFIRMED);
      expect(await told(decision, { ...t2, ended: 't2' })).toEqual(UNCONFIRMED);
      expect(await told(decision, { ...t2, stopped: 't2' })).toEqual(UNCONFIRMED);
    }
  });

  it('20. comes back in 10 s, and holds back no other question meanwhile', async () => {
    vi.useFakeTimers();
    try {
      const t = terminal(COMMAND(), (key, term) => { if (key === '1') term.show(AT_REST); });
      const other = terminal(COMMAND());
      const hold = vi.fn();
      const deps = { agents: () => [agent()], ptyOf: (id: string) => (id === 'cx' ? t : other), hold, drop: vi.fn(), logged: () => T1 };
      const heldFor = (id: string) => hold.mock.calls.filter(([a]) => a.id === id);
      looks(deps);
      const back = vi.fn();
      void (heldFor('cx')[0][2].deliver as (d: 'allow' | 'deny') => Promise<unknown>)('allow').then(back);
      await vi.advanceTimersByTimeAsync(1000);
      expect(t.typed).toEqual(['1']);
      // Typed, not confirmed yet: another agent's question is held, and this agent's next one.
      t.show(COMMAND().map((r) => r.replace('echo ran > ran.txt', 'echo next')));
      looks({ ...deps, agents: () => [agent(), agent({ id: 'cy' })] });
      expect(heldFor('cy')).toHaveLength(1);
      expect(heldFor('cx')).toHaveLength(2);
      expect(back).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(9000);
      expect(back).toHaveBeenCalledWith(UNCONFIRMED);
    } finally {
      vi.useRealTimers();
    }
  });

  it('20. comes back in 10 s when codex never redraws, its input held no longer', async () => {
    vi.useFakeTimers();
    try {
      const t = terminal(COMMAND());
      const hold = vi.fn();
      let quiet = 0;
      const release = vi.fn(() => 0);
      const deps = { agents: () => [agent()], ptyOf: () => t, hold, drop: vi.fn(), logged: () => T1, holdInput: () => ({ release, quietFor: () => (++quiet > 4 ? 5000 : 0) }) };
      looks(deps);
      const back = vi.fn();
      void (hold.mock.calls[0][2].deliver as (d: 'allow' | 'deny') => Promise<unknown>)('deny').then(back);
      await vi.advanceTimersByTimeAsync(10_000);
      expect(t.typed).toEqual(['4']);
      expect(release).toHaveBeenCalledWith(true);
      expect(back).toHaveBeenCalledWith(UNCONFIRMED);
    } finally {
      vi.useRealTimers();
    }
  });

  it('21. a dialog that got no answer is asked again', async () => {
    const t = terminal(COMMAND());
    const hold = vi.fn();
    const deps = { agents: () => [agent()], ptyOf: () => t, hold, drop: vi.fn(), logged: () => T1, holdInput: () => undefined };
    looks(deps);
    const deliver = hold.mock.calls[0][2].deliver as (d: 'allow' | 'deny') => Promise<unknown>;
    expect(await deliver('allow')).toMatchObject({ delivered: 'not-delivered' });
    expect(t.typed).toEqual([]);
    // Tars reads the worker as running since the answer was given: its dialog is held all the same.
    screenQuestionsPass({ ...deps, agents: () => [agent({ status: 'running', waitingReason: undefined })] } as never);
    expect(hold).toHaveBeenCalledTimes(2);
  });

  /** A question Tars typed a no into, `onKey` what codex does of it: `look` is the last one held, three looks on. */
  const typedInto = async (onKey: (t: Fake) => void, logged: () => CodexLogged = () => T1) => {
    const t = terminal(COMMAND(), (_key, term) => onKey(term));
    const hold = vi.fn();
    const deps = { agents: () => [agent()], ptyOf: () => t, hold, drop: vi.fn(), logged };
    looks(deps);
    const back = (hold.mock.calls[0][2].deliver as (d: 'allow' | 'deny') => Promise<unknown>)('deny');
    await vi.advanceTimersByTimeAsync(11_000);
    await back;
    const last = () => {
      const [, question, { offers }] = hold.mock.lastCall! as [unknown, { withheld?: true; withheldWhy?: string }, { offers: (d: 'allow' | 'deny') => boolean }];
      return { times: hold.mock.calls.length, withheld: question.withheld, why: question.withheldWhy, offers: [offers('allow'), offers('deny')] };
    };
    return { t, look: () => { looks(deps); return last(); } };
  };
  const SPENT = { withheld: true, why: expect.stringContaining('answer it in its terminal'), offers: [false, false] };

  it('28. a question that took a key takes no other from Tars, its mark moved or its rows laid out again, and stays asked', async () => {
    vi.useFakeTimers();
    try {
      const { t, look } = await typedInto(() => {});
      expect(look()).toEqual({ times: 2, ...SPENT });
      t.show(COMMAND(2));
      expect(look()).toEqual({ times: 3, ...SPENT });
      // Laid out again by codex, its terminal resized.
      t.show(COMMAND().flatMap((r) => (r === '  Would you like to run the following command?' ? ['  Would you like to run the', '  following command?'] : [r])));
      expect(look()).toEqual({ times: 4, ...SPENT });
      expect(t.typed).toEqual(['4']);
    } finally {
      vi.useRealTimers();
    }
  });

  it('28. so does the one that stands in its place and looks the same, the answer confirmed', async () => {
    vi.useFakeTimers();
    try {
      let log = T1;
      const { look } = await typedInto(() => { log = { ...T1, stopped: 't1' }; }, () => log);
      expect(look()).toEqual({ times: 2, ...SPENT });
    } finally {
      vi.useRealTimers();
    }
  });

  it('28. asked again once it left the screen, it is a question like another', async () => {
    vi.useFakeTimers();
    try {
      const { t, look } = await typedInto((term) => term.show(AT_REST));
      look();
      t.show(COMMAND());
      expect(look()).toEqual({ times: 2, withheld: undefined, why: undefined, offers: [true, true] });
    } finally {
      vi.useRealTimers();
    }
  });

  it('21. says which of its choices the dialog offers', () => {
    const hold = vi.fn();
    screenQuestionsPass({ agents: () => [agent()], ptyOf: () => terminal(FORM), hold, drop: vi.fn() } as never);
    const form = hold.mock.calls[0][2] as { offers: (d: 'allow' | 'deny') => boolean };
    expect([form.offers('allow'), form.offers('deny')]).toEqual([false, false]);
    screenQuestionsPass({ agents: () => [agent({ id: 'other' })], ptyOf: () => terminal(COMMAND()), hold, drop: vi.fn() } as never);
    const { offers } = hold.mock.calls[1][2] as { offers: (d: 'allow' | 'deny') => boolean };
    expect([offers('allow'), offers('deny')]).toEqual([true, true]);
  });
});

import { describe, it, expect, vi, beforeEach } from 'vitest';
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
 * 16. a form, or a choice carried onto a second row, is no longer answered.
 * What codex kept of the answer is read in its session's log before anything is said of it, written before the code:
 * 17. a refusal is told as taken when codex did not stop that turn, or an allow when no output of its call came;
 * 18. the log is not found, cannot be read, or is another session's: told as refused or allowed, rather than typed and
 *     not confirmed;
 * 19. what codex logs of another turn meanwhile confirms this one;
 * 20. the answer never comes back, or later than 10 s after it was asked for; or another agent's question, or this
 *     agent's next one, waits meanwhile;
 * 21. a dialog that got no answer is not asked again, and its worker reads as running while it waits.
 */

vi.mock('electron', () => ({ app: { getPath: () => os.tmpdir() } }));

import { attachTerminalMirror, codexDialogCut, codexDialogWhole } from '../../../electron/core/terminal-mirror';
import { confirmTyped, optionFor, typeAnswer, screenQuestionsPass, resetScreenQuestions } from '../../../electron/services/screen-questions';
import type { CodexLogged } from '../../../electron/services/codex-sessions';
import type { IPty } from 'node-pty';

type Fake = IPty & { show: (rows: string[]) => void; typed: string[] };
function terminal(rows: string[], onKey?: (key: string, t: Fake) => void): Fake {
  const data: Array<(chunk: string) => void> = [];
  const typed: string[] = [];
  const pty = {
    onData: (listener: (chunk: string) => void) => { data.push(listener); return { dispose() {} }; },
    onExit: () => ({ dispose() {} }),
    write: (key: string) => { typed.push(key); onKey?.(key, pty as unknown as Fake); },
    kill: vi.fn(), resize: vi.fn(), pid: 1, process: 'codex', typed,
    show: (r: string[]) => { for (const listener of data) listener('\x1b[2J\x1b[H' + r.join('\r\n')); },
  };
  attachTerminalMirror(pty as never, { cols: 120, rows: 30, watchRepaint: false, label: 'codex' });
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
    expect(optionFor(form, 'allow')?.key).toBe('1');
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
  const agent = (over: Record<string, unknown> = {}) => ({ id: 'cx', provider: 'codex', status: 'waiting', waitingReason: 'permission', ...over });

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
    const deps = { agents: () => [agent()], ptyOf: () => t, hold, drop: vi.fn() };
    screenQuestionsPass(deps as never);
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

  it('11. a shortened command, or a dialog cut at the top of the screen, is held withheld', () => {
    const hold = vi.fn();
    const short = terminal(COMMAND().map((r) => r.replace('echo ran > ran.txt', 'echo ran > a-very-long-path/…')));
    screenQuestionsPass({ agents: () => [agent()], ptyOf: () => short, hold, drop: vi.fn() } as never);
    expect(hold.mock.calls[0][1]).toMatchObject({ withheld: true });
    resetScreenQuestions();
    const cut = terminal(COMMAND().slice(HEAD.length));
    screenQuestionsPass({ agents: () => [agent()], ptyOf: () => cut, hold, drop: vi.fn() } as never);
    expect(hold.mock.calls[1][1]).toMatchObject({ withheld: true });
    resetScreenQuestions();
    const whole = terminal(COMMAND());
    screenQuestionsPass({ agents: () => [agent()], ptyOf: () => whole, hold, drop: vi.fn() } as never);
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
    const deps = { agents: () => [agent()], ptyOf: () => t, hold, drop: vi.fn(), tellDropped: told,
      holdInput: () => ({ release: () => 3, quietFor: () => 5000 }) };
    screenQuestionsPass(deps as never);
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
    const t = terminal(twice);
    expect(codexDialogCut(t)).toBeDefined();
    const hold = vi.fn();
    screenQuestionsPass({ agents: () => [agent()], ptyOf: () => t, hold, drop: vi.fn() } as never);
    expect(hold.mock.calls[0][1]).toMatchObject({ withheld: true });
    expect(await typedFor(twice, 'deny')).toEqual(['3']);
  });

  it('15. a dialog with one title is whole, its title over two rows too', () => {
    expect(codexDialogCut(terminal(asks(['  $ ls'])))).toBeUndefined();
    expect(codexDialogCut(terminal([...HEAD, '  Would you like to run the', '  following command?', '', '  $ ls', '', ...CHOICES, ...FOOTER]))).toBeUndefined();
    expect(codexDialogCut(terminal(FORM))).toBeUndefined();
  });

  it('16. a choice over several rows is one choice, whatever its other rows hold', async () => {
    const long = [CHOICES[0], "  2. Yes, and don't ask again for commands that start with `echo", `     1. ${NO}`, '     2. Yes, proceed` (p)', CHOICES[2]];
    expect(await typedFor(asks(['  $ echo x'], long), 'deny')).toEqual(['3']);
    expect(await typedFor(asks(['  $ echo x'], long), 'allow')).toEqual(['1']);
  });

  it('16. a form, its footer right under its choices or over two rows, is answered', async () => {
    expect(await typedFor(FORM, 'allow')).toEqual(['1']);
    expect(await typedFor([...FORM.slice(0, -1), '  enter to submit | esc to', '  cancel'], 'allow')).toEqual(['1']);
  });
});

describe('what codex kept of the answer, read in its log', () => {
  const T1: CodexLogged = { session: 's1', turn: 't1', outputs: 2, open: 1 };
  /** What Tars says of a typed answer once the log reads `after`, from the third look on. */
  const told = (decision: 'allow' | 'deny', after: CodexLogged | undefined, before: CodexLogged | undefined = T1) => {
    let looks = 0;
    return confirmTyped({ delivered: 'typed' }, decision, before, () => (++looks < 3 ? before : after), () => looks < 20, sleep);
  };
  const UNCONFIRMED = { delivered: 'typed', unconfirmed: true, why: expect.stringContaining('not confirmed') };

  it('17. a refusal is taken once codex stopped that turn, even with a new turn begun', async () => {
    expect(await told('deny', { ...T1, stopped: 't1' })).toEqual({ delivered: 'typed' });
    expect(await told('deny', { session: 's1', turn: 't2', outputs: 0, open: 0, stopped: 't1' })).toEqual({ delivered: 'typed' });
  });

  it('17. an allow is taken once every call of that turn has its output, or the turn has ended', async () => {
    expect(await told('allow', { ...T1, outputs: 3, open: 0 })).toEqual({ delivered: 'typed' });
    expect(await told('allow', { ...T1, ended: 't1' })).toEqual({ delivered: 'typed' });
  });

  it('17. codex did the other thing: not delivered, and why', async () => {
    expect(await told('deny', { ...T1, outputs: 3, open: 0, ended: 't1' })).toMatchObject({ delivered: 'not-delivered', why: expect.stringContaining('went on') });
    expect(await told('allow', { ...T1, outputs: 3, open: 0, stopped: 't1' })).toMatchObject({ delivered: 'not-delivered', why: expect.stringContaining('stopped') });
  });

  it('17. nothing new, or another call\'s output: not confirmed', async () => {
    for (const decision of ['allow', 'deny'] as const) expect(await told(decision, T1)).toEqual(UNCONFIRMED);
    expect(await told('allow', { ...T1, outputs: 3, open: 1 })).toEqual(UNCONFIRMED);
    expect(await told('deny', { ...T1, outputs: 3, open: 0 })).toEqual(UNCONFIRMED);
    // The call that asks was not in the log yet when the key went in: the output may be an earlier call's.
    expect(await told('allow', { ...T1, outputs: 3, open: 0 }, { ...T1, open: 0 })).toEqual(UNCONFIRMED);
  });

  it('18. no log, before or after, or another session\'s: not confirmed', async () => {
    for (const decision of ['allow', 'deny'] as const) {
      const over = { stopped: 't1', ended: 't1', outputs: 9, open: 0 };
      expect(await told(decision, { ...T1, ...over }, undefined)).toEqual(UNCONFIRMED);
      expect(await told(decision, undefined)).toEqual(UNCONFIRMED);
      expect(await told(decision, { ...T1, ...over, session: 's2' })).toEqual(UNCONFIRMED);
      expect(await told(decision, { ...T1, stopped: '', ended: '' }, { ...T1, turn: '' })).toEqual(UNCONFIRMED);
    }
  });

  it('19. another turn\'s end, stop or output: not confirmed', async () => {
    const t2 = { session: 's1', turn: 't2', outputs: 9, open: 0 };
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
      screenQuestionsPass(deps as never);
      const back = vi.fn();
      void (heldFor('cx')[0][2].deliver as (d: 'allow' | 'deny') => Promise<unknown>)('allow').then(back);
      await vi.advanceTimersByTimeAsync(1000);
      expect(t.typed).toEqual(['1']);
      // Typed, not confirmed yet: another agent's question is held, and this agent's next one.
      t.show(COMMAND().map((r) => r.replace('echo ran > ran.txt', 'echo next')));
      screenQuestionsPass({ ...deps, agents: () => [agent(), agent({ id: 'cy' })] } as never);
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
      screenQuestionsPass(deps as never);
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
    screenQuestionsPass(deps as never);
    const deliver = hold.mock.calls[0][2].deliver as (d: 'allow' | 'deny') => Promise<unknown>;
    expect(await deliver('allow')).toMatchObject({ delivered: 'not-delivered' });
    expect(t.typed).toEqual([]);
    // Tars reads the worker as running since the answer was given: its dialog is held all the same.
    screenQuestionsPass({ ...deps, agents: () => [agent({ status: 'running', waitingReason: undefined })] } as never);
    expect(hold).toHaveBeenCalledTimes(2);
  });

  it('21. says which of its choices the dialog offers', () => {
    const hold = vi.fn();
    screenQuestionsPass({ agents: () => [agent()], ptyOf: () => terminal(FORM), hold, drop: vi.fn() } as never);
    const { offers } = hold.mock.calls[0][2] as { offers: (d: 'allow' | 'deny') => boolean };
    expect([offers('allow'), offers('deny')]).toEqual([true, false]);
  });
});

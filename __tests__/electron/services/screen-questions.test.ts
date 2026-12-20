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
 * And for grok's permission card (BAC-914, measured on grok 2.0.21 on 17/12), written before the code:
 * 13. grok's card is answered with the numbered "Yes" (3) for this once and "No, reject" (4) for a refusal: never
 *     choice 2 ("for this session") nor the unnumbered always-approve mode;
 * 14. a grok card that changed, or is held with its path shortened, gets nothing typed (a shortened card is held
 *     withheld, deny only); the digit alone is typed, never Enter, and the answer is in once the card has gone;
 * 15. only a grok agent waiting on a permission has its card held, with refuseAtDelay set; another CLI is not read.
 * 16. a second grok card with the same block after a new permission_prompt notification is skipped as the first one,
 *     leaving the worker waiting without a held question or its timer.
 */

vi.mock('electron', () => ({ app: { getPath: () => os.tmpdir() } }));

import { attachTerminalMirror, codexDialogWhole, grokDialogCut, grokDialogWhole } from '../../../electron/core/terminal-mirror';
import { optionFor, typeAnswer, screenQuestionsPass, resetScreenQuestions } from '../../../electron/services/screen-questions';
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

const GROK_CARD = [
  '  ┃',
  '  ┃  ›  Allow Edit to /Users/demo/Tars-sandbox/grok-mesures/m5/essai.txt?',
  '  ┃',
  '  ┃  2 (○) Yes, allow edits in m5/ and memory for this session',
  '  ┃  3 (●) Yes',
  '  ┃  4 (○) No, reject (type to add feedback)',
  "  ┃    (○) Yes, and don't ask again for anything (always-approve mode)",
  '  ┃',
  '',
  '  2/4:select  │  Tab:next option  │  Ctrl+c:cancel  │  Esc:scrollback                                        [unified]',
];
const GROK_CARD_52 = [
  '  ┃',
  '  ┃  ›  Allow Edit to /Users/demo/Ta…/essai.txt?',
  '  ┃',
  '  ┃  2 (○) Yes, allow edits in m5d/ and memory',
  '  ┃        for this session',
  '  ┃  3 (●) Yes',
  '  ┃  4 (○) No, reject (type to add feedback)',
  "  ┃    (○) Yes, and don't ask again for",
  '  ┃        anything (always-approve mode)',
  '  ┃',
  '',
  '  2/4:select  │  Tab:next option         [unified]',
];
const GROK_AT_REST = ['', '  ◆ Running Write `/Users/demo/Tars-sandbox/grok-mesures/m5/essai.txt`', '', '  Worked for 8.2s', '', '  › ', ''];

function grokTerminal(rows: string[], cols = 120, onKey?: (key: string, t: Fake) => void): Fake {
  const data: Array<(chunk: string) => void> = [];
  const typed: string[] = [];
  const pty = {
    onData: (listener: (chunk: string) => void) => { data.push(listener); return { dispose() {} }; },
    onExit: () => ({ dispose() {} }),
    write: (key: string) => { typed.push(key); onKey?.(key, pty as unknown as Fake); },
    kill: vi.fn(), resize: vi.fn(), pid: 2, process: 'grok', typed,
    show: (r: string[]) => { for (const listener of data) listener('\x1b[2J\x1b[H' + [...Array.from({ length: 40 - r.length }, () => ''), ...r].join('\r\n')); },
  };
  attachTerminalMirror(pty as never, { cols, rows: 40, watchRepaint: false, label: 'grok' });
  (pty as unknown as Fake).show(rows);
  return pty as unknown as Fake;
}

describe("a grok worker's permission card, answered by a key", () => {
  it('13. allow is the numbered "Yes" (3), deny "No, reject" (4), never choice 2 nor always-approve', () => {
    const whole = grokDialogWhole(grokTerminal(GROK_CARD))!;
    expect(optionFor(whole, 'allow')).toEqual({ key: '3', text: 'Yes' });
    expect(optionFor(whole, 'deny')).toEqual({ key: '4', text: 'No, reject (type to add feedback)' });
    const short = grokDialogWhole(grokTerminal(GROK_CARD_52, 52))!;
    expect(grokDialogCut(grokTerminal(GROK_CARD_52, 52))).toMatch(/shortened/);
    expect(optionFor(short, 'allow')).toEqual({ key: '3', text: 'Yes' });
    expect(optionFor(short, 'deny')).toEqual({ key: '4', text: 'No, reject (type to add feedback)' });
  });

  it('14. a card that changed gets nothing', async () => {
    const t = grokTerminal(GROK_CARD);
    const held = grokDialogWhole(t)!;
    t.show(GROK_CARD.map(row => row.replace('essai.txt', 'autre.txt')));
    expect(await typeAnswer(t, held, 'allow', sleep, undefined, 'grok')).toMatchObject({ delivered: 'not-delivered' });
    t.show(GROK_AT_REST);
    expect(await typeAnswer(t, held, 'allow', sleep, undefined, 'grok')).toMatchObject({ delivered: 'not-delivered' });
    expect(t.typed).toEqual([]);
  });

  it('14. the digit alone, never Enter: in once the card has gone', async () => {
    const yes = grokTerminal(GROK_CARD, 120, (key, t) => { if (key === '3') t.show(GROK_AT_REST); });
    expect(await typeAnswer(yes, grokDialogWhole(yes)!, 'allow', sleep, undefined, 'grok')).toEqual({ delivered: 'typed' });
    expect(yes.typed).toEqual(['3']);
    const no = grokTerminal(GROK_CARD, 120, (key, t) => { if (key === '4') t.show(GROK_AT_REST); });
    expect(await typeAnswer(no, grokDialogWhole(no)!, 'deny', sleep, undefined, 'grok')).toEqual({ delivered: 'typed' });
    expect(no.typed).toEqual(['4']);
    const ignored = grokTerminal(GROK_CARD);
    expect(await typeAnswer(ignored, grokDialogWhole(ignored)!, 'deny', sleep, undefined, 'grok')).toMatchObject({ delivered: 'not-delivered' });
    expect(ignored.typed).toEqual(['4']);
  });

  it('15. a grok waiting on a permission has its card held, with refuseAtDelay, once, dropped when gone', () => {
    const agent = (over: Record<string, unknown> = {}) => ({ id: 'gr', provider: 'grok', status: 'waiting', waitingReason: 'permission', ...over });
    const t = grokTerminal(GROK_CARD);
    const hold = vi.fn();
    const drop = vi.fn();
    const deps = { agents: () => [agent()], ptyOf: () => t, hold, drop };
    screenQuestionsPass(deps as never);
    screenQuestionsPass(deps as never);
    expect(hold).toHaveBeenCalledTimes(1);
    expect(hold.mock.calls[0][1]).toMatchObject({ tool: 'grok', fields: { dialog: grokDialogWhole(t) } });
    expect(hold.mock.calls[0][2]).toMatchObject({ cli: 'grok', answerVia: 'typed', refuseAtDelay: true });
    screenQuestionsPass({ ...deps, agents: () => [agent({ status: 'running', waitingReason: undefined })] } as never);
    expect(hold).toHaveBeenCalledTimes(1);
    t.show(GROK_AT_REST);
    screenQuestionsPass(deps as never);
    expect(drop).toHaveBeenCalledWith('gr');
    const other = vi.fn();
    screenQuestionsPass({ agents: () => [agent({ id: 'q', provider: 'qwen-code' })], ptyOf: () => grokTerminal(GROK_CARD), hold: other, drop } as never);
    expect(other).not.toHaveBeenCalled();
  });

  it('16. a second grok card with the same block is held again after a new prompt notification', () => {
    const hold = vi.fn();
    const t = grokTerminal(GROK_CARD);
    let epoch = 0;
    const deps = {
      agents: () => [{ id: 'gr', provider: 'grok', status: 'waiting', waitingReason: 'permission' }],
      ptyOf: () => t, promptEpoch: () => epoch, hold, drop: vi.fn(),
    };
    screenQuestionsPass(deps as never);
    epoch += 1;
    screenQuestionsPass(deps as never);
    expect(hold).toHaveBeenCalledTimes(2);
    expect(hold.mock.calls[0][1].toolUseId).not.toBe(hold.mock.calls[1][1].toolUseId);
  });

  it('14. a shortened grok card is held withheld, deny only', () => {
    const hold = vi.fn();
    screenQuestionsPass({
      agents: () => [{ id: 'gr', provider: 'grok', status: 'waiting', waitingReason: 'permission' }],
      ptyOf: () => grokTerminal(GROK_CARD_52, 52), hold, drop: vi.fn(),
    } as never);
    expect(hold.mock.calls[0][1]).toMatchObject({ tool: 'grok', withheld: true });
  });

  it('9. nothing is held for grok while its answer is being typed', async () => {
    const hold = vi.fn();
    const t = grokTerminal(GROK_CARD);
    const deps = { agents: () => [{ id: 'gr', provider: 'grok', status: 'waiting', waitingReason: 'permission' }], ptyOf: () => t, hold, drop: vi.fn() };
    screenQuestionsPass(deps as never);
    const deliver = hold.mock.calls[0][2].deliver as (d: 'allow' | 'deny') => Promise<unknown>;
    const typing = deliver('allow');
    t.show(GROK_CARD.map(row => row.replace('(●) Yes', '(○) Yes').replace('(○) No, reject', '(●) No, reject')));
    screenQuestionsPass(deps as never);
    expect(hold).toHaveBeenCalledTimes(1);
    t.show(GROK_AT_REST);
    await typing;
  });
});

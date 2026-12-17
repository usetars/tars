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
 * 6. a question is held for a codex that is not waiting on a permission (its turn not open), or held twice for one
 *    dialog, or kept once the dialog is gone from the screen;
 * 7. a question that cannot be refused by a key is held again and again after a refusal;
 * 8. a CLI that is not codex is read as codex.
 * 9. while an answer is being typed (its number typed, its Enter not yet), the dialog with its mark moved is held as a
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
 * And from QA-2's NO GO on #926 at 69d2b628f0 (the real codex-cli 0.178.0, run 20261217T124951Z-e481ed), written
 * before the code:
 * 13. codex 0.178 takes a choice and confirms it with its number: the dialog goes, and Tars, reading for its mark on the
 *     choice, writes the answer not delivered (yes and no alike), or types an Enter after it;
 * 14. a frame codex is still drawing is read as the dialog (a row missing): it is held as a question of its own, the
 *     question changes under the lead, or the read right before the key fails on it;
 * 15. a codex that takes the number as a move of its mark (0.163, the specs' stand-in) gets no Enter.
 */

vi.mock('electron', () => ({ app: { getPath: () => os.tmpdir() } }));

import { attachTerminalMirror, codexDialogWhole } from '../../../electron/core/terminal-mirror';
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

/** codex-cli 0.178.0's own screen, waiting on a command (bench-bac906/measure, codex-default, 17/12, 120 columns). */
const REAL_0178 = ["", "  >_ OpenAI Codex (v0.178.0)", "     ~/project", "", "", "› Please do RUN-43c819d8", "", "", "    ▸ Running echo ran > /srv/pc-run/runs/20261217T095854Z-8be1dd/home/tmp/m-codex-default-ho6v6a/project/ran-RUN-43c819", "", "", "", "", "", "", "", "", "", "", "", "", "", "", "", "  Would you like to run the following command?", "", "  Environment: local", "", "  Reason: measure RUN-43c819d8", "", "  $ echo ran > /srv/pc-run/runs/20261217T095854Z-8be1dd/home/tmp/m-codex-default-ho6v6a/project/ran-RUN-43c819d8.txt;", "  echo out-RUN-43c819d8", "", "", "› 1. Yes, proceed (y)", "  2. Yes, and don't ask again for commands that start with `echo ran > /srv/pc-run/runs/20261217T095854Z-8be1dd/home/", "     tmp/m-codex-default-ho6v6a/project/ran-RUN-43c819d8.txt; echo out-RUN-43c819d8` (p)", "  3. No, and tell Codex what to do differently (esc)", "", "  Press enter to confirm or esc to cancel"];
/** The same, a frame codex was still drawing: its third choice not drawn yet (as QA-2's run read it). */
const REAL_0178_PARTIAL = REAL_0178.filter((r) => !r.includes('3. No, and tell Codex'));
/** What codex 0.178 shows once the number answered it: the dialog gone, the turn going on. */
const REAL_0178_ANSWERED = [...REAL_0178.slice(0, REAL_0178.findIndex((r) => r.includes('Would you like to run'))), '• Ran echo ran', '', '› ', '', '  ? for shortcuts'];
/** Passes until the dialog is held: a dialog read on two passes alike. */
const passes = (deps: unknown, n = 2) => { for (let i = 0; i < n; i++) screenQuestionsPass(deps as never); };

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

  it('5. the number alone when it answers; Enter only on the same dialog, its mark on the choice', async () => {
    const answers = terminal(COMMAND(), (key, t) => { if (key === '1') t.show(AT_REST); });
    expect(await typeAnswer(answers, codexDialogWhole(answers)!, 'allow', sleep)).toEqual({ delivered: 'typed' });
    expect(answers.typed).toEqual(['1']);

    const moves = terminal(COMMAND(), (key, t) => { if (key === '4') t.show(COMMAND(4)); if (key === '\r') t.show(AT_REST); });
    expect(await typeAnswer(moves, codexDialogWhole(moves)!, 'deny', sleep)).toEqual({ delivered: 'typed' });
    expect(moves.typed).toEqual(['4', '\r']);

    const elsewhere = terminal(COMMAND(), (key, t) => { if (key === '4') t.show(COMMAND(2)); });
    expect(await typeAnswer(elsewhere, codexDialogWhole(elsewhere)!, 'deny', sleep)).toMatchObject({ delivered: 'not-delivered' });
    expect(elsewhere.typed).toEqual(['4']);
  });
});

describe("codex 0.178's own dialog (QA-2's NO GO)", () => {
  it('13. the number alone answers it: typed, and no Enter after it, for a yes and for a no', async () => {
    for (const decision of ['allow', 'deny'] as const) {
      const t = terminal(REAL_0178, (key, term) => { if (/^[13]$/.test(key)) term.show(REAL_0178_ANSWERED); });
      const held = codexDialogWhole(t)!;
      expect(optionFor(held, decision)?.key).toBe(decision === 'allow' ? '1' : '3');
      expect(await typeAnswer(t, held, decision, sleep)).toEqual({ delivered: 'typed' });
      expect(t.typed).toEqual([decision === 'allow' ? '1' : '3']);
    }
  });

  it('14. a frame still being drawn is not the dialog: nothing is typed on it, and the settled one is', async () => {
    const t = terminal(REAL_0178, (key, term) => { if (key === '1') term.show(REAL_0178_ANSWERED); });
    const held = codexDialogWhole(t)!;
    let reads = 0;
    // The first wait finds a frame being drawn, the next ones the dialog whole again.
    const wait = () => { reads++; if (reads === 1) t.show(REAL_0178_PARTIAL); else if (reads === 2) t.show(REAL_0178); return Promise.resolve(); };
    expect(await typeAnswer(t, held, 'allow', wait)).toEqual({ delivered: 'typed' });
    expect(t.typed).toEqual(['1']);
  });

  it('15. a codex that only moves its mark with the number gets Enter, once its mark is on the choice', async () => {
    const t = terminal(COMMAND(), (key, term) => { if (key === '4') term.show(COMMAND(4)); if (key === '\r') term.show(AT_REST); });
    expect(await typeAnswer(t, codexDialogWhole(t)!, 'deny', sleep)).toEqual({ delivered: 'typed' });
    expect(t.typed).toEqual(['4', '\r']);
  });
});

describe("the terminal's input while an answer is typed (M3)", () => {
  type Hold = { release: (typed: boolean) => number; quietFor: () => number };
  it('10, 12. held from before the read to after the last key, released once; the keys held then dropped', async () => {
    const log: string[] = [];
    const t = terminal(COMMAND(), (key, term) => { log.push(`key ${JSON.stringify(key)}`); if (key === '\r') term.show(AT_REST); });
    const hold = (): Hold => { log.push('hold'); return { release: (typed) => { log.push(`release ${typed}`); return 2; }, quietFor: () => 5000 }; };
    expect(await typeAnswer(t, codexDialogWhole(t)!, 'allow', sleep, hold)).toEqual({ delivered: 'typed', dropped: 2 });
    expect(log).toEqual(['hold', 'key "1"', 'key "\\r"', 'release true']);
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
    const t = terminal(COMMAND(), (key, term) => { if (key === '\r') term.show(AT_REST); });
    const wait = () => { log.push('wait'); quiet += 500; return Promise.resolve(); };
    const hold = (): Hold => ({ release: () => { log.push('release'); return 0; }, quietFor: () => quiet });
    await typeAnswer(t, codexDialogWhole(t)!, 'allow', wait, hold);
    expect(log.slice(0, 2)).toEqual(['wait', 'wait']);
    expect(t.typed).toEqual(['1', '\r']);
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
    expect(hold, '14. read once: maybe a frame being drawn').not.toHaveBeenCalled();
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
    passes(deps);
    const deliver = hold.mock.calls[0][2].deliver as (d: 'allow' | 'deny') => Promise<unknown>;
    // The number is typed; before the Enter, the screen shows the dialog marked elsewhere, and a pass runs.
    const typing = deliver('allow');
    t.show(COMMAND(2));
    screenQuestionsPass(deps as never);
    expect(hold).toHaveBeenCalledTimes(1);
    await typing;
  });

  it('11. a shortened command, or a dialog cut at the top of the screen, is held withheld', () => {
    const hold = vi.fn();
    const short = terminal(COMMAND().map((r) => r.replace('echo ran > ran.txt', 'echo ran > a-very-long-path/…')));
    passes({ agents: () => [agent()], ptyOf: () => short, hold, drop: vi.fn() });
    expect(hold.mock.calls[0][1]).toMatchObject({ withheld: true });
    resetScreenQuestions();
    const cut = terminal(COMMAND().slice(HEAD.length));
    passes({ agents: () => [agent()], ptyOf: () => cut, hold, drop: vi.fn() });
    expect(hold.mock.calls[1][1]).toMatchObject({ withheld: true });
    resetScreenQuestions();
    const whole = terminal(COMMAND());
    passes({ agents: () => [agent()], ptyOf: () => whole, hold, drop: vi.fn() });
    expect(hold.mock.calls[2][1].withheld).toBeUndefined();
  });

  it('7. a dialog no key could refuse is not held again once refused', async () => {
    const t = terminal(FORM);
    const hold = vi.fn();
    const deps = { agents: () => [agent()], ptyOf: () => t, hold, drop: vi.fn() };
    passes(deps);
    const deliver = hold.mock.calls[0][2].deliver as (d: 'allow' | 'deny') => Promise<{ delivered: string }>;
    expect((await deliver('deny')).delivered).toBe('not-delivered');
    expect(t.typed).toEqual([]);
    screenQuestionsPass(deps as never);
    expect(hold).toHaveBeenCalledTimes(1);
  });

  it('12. the person is told how many of their keys were dropped', async () => {
    const t = terminal(COMMAND(), (key, term) => { if (key === '\r') term.show(AT_REST); });
    const hold = vi.fn();
    const told = vi.fn();
    const deps = { agents: () => [agent()], ptyOf: () => t, hold, drop: vi.fn(), tellDropped: told,
      holdInput: () => ({ release: () => 3, quietFor: () => 5000 }) };
    passes(deps);
    await (hold.mock.calls[0][2].deliver as (d: 'allow' | 'deny') => Promise<unknown>)('allow');
    expect(told).toHaveBeenCalledWith('cx', 3);
  });
});

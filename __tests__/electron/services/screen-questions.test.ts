import { describe, it, expect, vi, beforeEach } from 'vitest';
import * as os from 'node:os';

/**
 * A codex worker's approval, answered by its lead (BAC-906, the owner's decision of 17/12; services/screen-questions.ts).
 *
 * codex says in no file that it waits on an approval: its screen is where Tars sees it (codexDialogOnScreen), and its
 * dialog is where an answer goes, as a key. So the lead reads the dialog whole (codexDialogWhole), and Tars types only
 * the choice the lead named, the screen read again right before. The owner's guard-rails (the orchestrator, 17/12):
 * the CLI's own choice, never a key that does something else if the dialog has gone, never the choice that ends the
 * turn (codex's "No, and tell Codex what to do differently", its Esc); a screen that changed gets nothing typed, and
 * its new question is asked again.
 *
 * How it fails, written before the code:
 * 1. the lead reads one line of the dialog, not all of it (what it runs, where, its options);
 * 2. an allow types a choice that allows more than this once ("don't ask again", "for this session", "always");
 * 3. a deny types the choice that ends codex's turn, or Esc; with no other way to refuse, something is typed anyway;
 * 4. the dialog on screen changed between the question and the answer (another call, or answered at the terminal),
 *    and a key is typed into whatever is there now;
 * 5. after the choice's number, Enter is typed though the dialog is gone or its mark is on another choice;
 * 6. a question is held for a codex that is not waiting on a permission (its turn not open), or held twice for one
 *    dialog, or kept once the dialog is gone from the screen;
 * 7. a question that cannot be refused by a key is held again and again after the delay refused it;
 * 8. a CLI that is not codex is read as codex.
 * 9. while an answer is being typed (its number typed, its Enter not yet), the dialog with its mark moved is held as a
 *    new question, and the lead is asked about it.
 * And from the Audit on #926, written before the code:
 * 10. (M3) a key from the window reaches the terminal between the read and the keys Tars types, and lands on another
 *     dialog: the terminal's input is held from before the read to after the last key, and Tars reads only once no
 *     key came for a second;
 * 11. (L3) a command codex shortened ("…"), or a dialog whose top is past the screen's, is allowed by a lead that never
 *     saw it whole: it is held withheld, deny only.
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

  it('2, 3. allow is this once; deny goes on without it, never the choice that ends the turn', () => {
    const block = codexDialogWhole(terminal(COMMAND()))!;
    expect(optionFor(block, 'allow')).toEqual({ key: '1', text: 'Yes, proceed (y)' });
    expect(optionFor(block, 'deny')).toEqual({ key: '3', text: 'No, continue without running it (n)' });
    const noSafeDeny = codexDialogWhole(terminal(COMMAND(1, false)))!;
    expect(optionFor(noSafeDeny, 'deny')).toBeUndefined();
    const form = codexDialogWhole(terminal([...HEAD, '  Field 1/1', '  Allow the probe MCP server to run tool "ping"?',
      '  › 1. Allow                   Run the tool and continue',
      '    2. Allow for this session  Run the tool and remember this choice for this session',
      '    3. Always allow            Run the tool and remember this choice for future tool calls',
      '    4. Cancel                  Cancel this tool call', '  enter to submit | esc to cancel']))!;
    expect(optionFor(form, 'allow')?.key).toBe('1');
    expect(optionFor(form, 'deny')?.key).toBe('4');
  });

  it('3. a refusal with no safe choice types nothing', async () => {
    const t = terminal(COMMAND(1, false));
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

    const moves = terminal(COMMAND(), (key, t) => { if (key === '3') t.show(COMMAND(3)); if (key === '\r') t.show(AT_REST); });
    expect(await typeAnswer(moves, codexDialogWhole(moves)!, 'deny', sleep)).toEqual({ delivered: 'typed' });
    expect(moves.typed).toEqual(['3', '\r']);

    const elsewhere = terminal(COMMAND(), (key, t) => { if (key === '3') t.show(COMMAND(2)); });
    expect(await typeAnswer(elsewhere, codexDialogWhole(elsewhere)!, 'deny', sleep)).toMatchObject({ delivered: 'not-delivered' });
    expect(elsewhere.typed).toEqual(['3']);
  });
});

describe("the terminal's input while an answer is typed (M3)", () => {
  type Hold = { release: () => void; quietFor: () => number };
  it('10. held from before the read to after the last key, and released once', async () => {
    const log: string[] = [];
    const t = terminal(COMMAND(), (key, term) => { log.push(`key ${JSON.stringify(key)}`); if (key === '\r') term.show(AT_REST); });
    const hold = (): Hold => { log.push('hold'); return { release: () => log.push('release'), quietFor: () => 5000 }; };
    expect(await typeAnswer(t, codexDialogWhole(t)!, 'allow', sleep, hold)).toEqual({ delivered: 'typed' });
    expect(log).toEqual(['hold', 'key "1"', 'key "\\r"', 'release']);
  });

  it('10. a key from the window under a second ago: Tars waits for the quiet second before it reads', async () => {
    const log: string[] = [];
    let quiet = 200;
    const t = terminal(COMMAND(), (key, term) => { if (key === '\r') term.show(AT_REST); });
    const wait = () => { log.push('wait'); quiet += 500; return Promise.resolve(); };
    const hold = (): Hold => ({ release: () => log.push('release'), quietFor: () => quiet });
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
    const t = terminal(COMMAND(1, false));
    const hold = vi.fn();
    const deps = { agents: () => [agent()], ptyOf: () => t, hold, drop: vi.fn() };
    screenQuestionsPass(deps as never);
    const deliver = hold.mock.calls[0][2].deliver as (d: 'allow' | 'deny') => Promise<{ delivered: string }>;
    expect((await deliver('deny')).delivered).toBe('not-delivered');
    screenQuestionsPass(deps as never);
    expect(hold).toHaveBeenCalledTimes(1);
  });
});

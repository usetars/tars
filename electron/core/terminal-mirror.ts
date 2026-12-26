import type { IPty } from 'node-pty';
import type { Terminal } from 'xterm-headless';
import type { SerializeAddon } from 'xterm-addon-serialize';

/**
 * xterm-headless 5.3 and its serialize addon tell Node from a browser by
 * `typeof navigator`, and Node has had a `navigator` since 21: Electron 43's
 * main process runs Node 24.18 and has one. Taken for a browser, both read a
 * browser global while they load, `window` in the terminal and `document` in
 * the addon, and throw. Measured on Node 22: `ReferenceError: window is not
 * defined`, then `document is not defined`. Those two reads are guarded by that
 * one test and nothing else in either bundle reads a browser global.
 *
 * So the two modules are loaded with `navigator` out of sight, and it is put
 * back, with the very descriptor it had, before anything else runs. And if
 * they cannot be loaded at all, the app starts without mirrors rather than not
 * at all: every panel then replays agent.output, as it did before them.
 */
function loadAsNode(): { Terminal: typeof Terminal; SerializeAddon: typeof SerializeAddon } | undefined {
  const navigator = Object.getOwnPropertyDescriptor(globalThis, 'navigator');
  const hidden = navigator?.configurable === true && delete (globalThis as { navigator?: unknown }).navigator;
  try {
    /* eslint-disable @typescript-eslint/no-require-imports */
    return {
      Terminal: (require('xterm-headless') as typeof import('xterm-headless')).Terminal,
      SerializeAddon: (require('xterm-addon-serialize') as typeof import('xterm-addon-serialize')).SerializeAddon,
    };
    /* eslint-enable @typescript-eslint/no-require-imports */
  } catch (err) {
    console.error('[terminal-mirror] xterm-headless could not be loaded: panels replay the kept output instead', err);
    return undefined;
  } finally {
    if (hidden && navigator) Object.defineProperty(globalThis, 'navigator', navigator);
  }
}

const xterm = loadAsNode();

/**
 * A headless copy of every agent terminal, fed each byte its PTY emits, so a
 * panel that comes back is handed the screen itself.
 *
 * The panels used to be rebuilt from `agent.output`, the last 400 to 600 chunks
 * of the stream. Claude Code in fullscreen paints its frame once and then sends
 * only the cells that change: a spinner tick is a cursor move and one digit.
 * After about three minutes of a turn with no input, the kept chunks held no
 * frame at all, only those changes, and a panel mounted then (back from
 * another page, or from another project's tab) showed the timer and the spinner
 * line on a blank screen. Measured by the Audit on 2026-09-23 in a sandbox with
 * the real Claude Code 2.1.280, four minutes into a turn: 856 visible
 * characters in the panel before leaving the Dashboard, 37 after coming back.
 * Nothing healed it but a change of size, and a panel that comes back at the
 * size it left sends the program no SIGWINCH.
 *
 * So the screen is kept rather than the stream. This is the same emulator as
 * the renderer's, xterm 5.3, with the Dashboard's line handling
 * (`convertEol`), so what it holds is what a panel that never unmounted would
 * show: both screens with the alternate one active or not, the cursor, the
 * modes a replay depends on, and the last MIRROR_SCROLLBACK lines of history.
 * It works for every CLI and sends the program nothing.
 *
 * One per PTY, not per agent. A PTY that replaces another is a new terminal,
 * and what the old one left behind, an alternate screen that was never left or
 * a mouse request that was never withdrawn, is not part of the new one.
 */

/** Lines of history kept above the screen, which a panel that comes back is
 *  handed: 2,500, JeanBrasse's choice of 05/10 for the main process (the panel's own
 *  xterm keeps 5,000, #313). It kept 1,000. */
export const MIRROR_SCROLLBACK = 2500;

/**
 * The parts of xterm 5.3 a snapshot needs and the public API does not give.
 * The versions are pinned exactly in package.json, and the serialize addon of
 * the same release reads xterm's internals the same way: an upgrade that moves
 * any of these fails the mirror's tests rather than the screen.
 *
 * - `writeSync`: parse a chunk now. `write` queues it for a later task, and a
 *   snapshot taken in between would miss chunks the panel has already been
 *   sent, which the RIS at the head of the snapshot then wipes from the panel.
 * - the mouse encoding and the hidden cursor: the addon writes the tracking
 *   protocol but neither of these, and the wheel is only forwarded to a CLI
 *   that asked for SGR reports (passWheelToProgram, src/lib/terminal.ts).
 * - the scroll region and origin mode, which the addon leaves out too.
 * - the alternate screen's lines, for resizeTerminalMirror.
 */
interface XtermInternals {
  writeSync(data: string): void;
  coreMouseService: { activeEncoding: string };
  coreService: { isCursorHidden: boolean; decPrivateModes: { origin: boolean } };
  buffer: { scrollTop: number; scrollBottom: number };
  buffers: {
    alt: {
      lines: { length: number; get(index: number): { length: number; resize(cols: number, fill: unknown): boolean } | undefined };
      getNullCell(): unknown;
    };
  };
}

interface Mirror {
  term: Terminal;
  core: XtermInternals;
  serializer: SerializeAddon;
  repaint?: RepaintWatch;
  /** The CLI this terminal runs (its binary, `codex`, `agy`, `claude`...), or undefined when nobody said: a dialog of
   *  one CLI is looked for in that CLI's terminal alone (codexDialogOnScreen, agyDialogOnScreen). */
  cli?: string;
  /** The question seen open here, by which CLI's reader, until that CLI's own field shows that it is over (questionOpen). */
  asked?: Question;
  /** When this terminal last took another size (REDRAW_MS). */
  resizedAt?: number;
  /** The last snapshot, until the next write or resize. A full mirror
   *  serializes on the main process in about 24 ms at rest at 2,500 lines (100
   *  to 230 ms at 5,000 under load, the Audit's gate of #319), and agent:get asks
   *  for it on every call, the Kanban and the tray included: an agent at rest
   *  writes nothing, and its snapshot is not made again. */
  snapshot?: string;
}

const mirrors = new WeakMap<IPty, Mirror>();

/**
 * Keep a mirror of `pty` from its first byte.
 *
 * Called by spawnAgentPty, the one function that starts an agent's terminal,
 * right after the spawn: its data listener is registered before any caller's,
 * so the mirror has parsed a chunk before that chunk is broadcast to a panel.
 * A snapshot therefore always contains everything a panel was sent before the
 * reply that carries it.
 *
 * `watchRepaint` turns on the left-fullscreen watch below, for the CLIs whose
 * rendering it was measured on.
 */
export function attachTerminalMirror(
  pty: IPty,
  opts: { cols: number; rows: number; watchRepaint: boolean; label: string; cli?: string },
): void {
  if (!xterm) return;
  const term = new xterm.Terminal({
    cols: opts.cols,
    rows: opts.rows,
    scrollback: MIRROR_SCROLLBACK,
    convertEol: true,
    allowProposedApi: true,
    // writeSync warns once that it is deprecated; errors still show.
    logLevel: 'error',
  });
  const serializer = new xterm.SerializeAddon();
  term.loadAddon(serializer);
  const mirror: Mirror = {
    term,
    core: (term as unknown as { _core: XtermInternals })._core,
    serializer,
    repaint: opts.watchRepaint ? new RepaintWatch(term, opts.label) : undefined,
    cli: opts.cli,
  };
  mirrors.set(pty, mirror);

  pty.onData(data => {
    if (mirrors.get(pty) !== mirror) return;
    try {
      mirror.snapshot = undefined;
      mirror.core.writeSync(data);
      mirror.repaint?.endChunk();
    } catch (err) {
      // node-pty calls its data listeners in a loop with nothing around them,
      // so a throw here would cost the chunk to every listener after this one:
      // the panel and agent.output. Without its mirror the agent's panels fall
      // back to replaying agent.output, which is what they did before.
      console.error(`[terminal-mirror] ${opts.label}: dropped after a parse failure`, err);
      forget(pty, mirror);
    }
  });
  pty.onExit(() => forget(pty, mirror));
}

function forget(pty: IPty, mirror: Mirror): void {
  if (mirrors.get(pty) === mirror) mirrors.delete(pty);
  mirror.term.dispose();
}

/**
 * Follow the PTY to its new size. Called wherever the PTY is resized: a
 * program repaints for the size it is told, and a mirror at another size
 * would lay that repaint out differently from the panel.
 */
export function resizeTerminalMirror(pty: IPty | undefined, cols: number, rows: number): void {
  const mirror = pty && mirrors.get(pty);
  if (!mirror || !isTerminalSize(cols, rows)) return;
  // Read before the rows go: a question may no longer fit in the new size, and is as open as before.
  questionOpen(pty);
  if (cols !== mirror.term.cols || rows !== mirror.term.rows) mirror.resizedAt = Date.now();
  mirror.snapshot = undefined;
  mirror.term.resize(cols, rows);
  // xterm reflows the normal screen into the new width, and leaves each line
  // of the alternate one at its old length, drawn only up to the edge. The
  // serialize addon writes those hidden cells too, so the fresh terminal
  // wrapped them onto the next row and every row below moved down. Measured on
  // a recording that shrinks a real Claude Code from 110 to 36 columns: 7
  // cells in 162 matched. Cut here, as xterm cuts the normal screen, and a
  // line that grows back again grows back blank until the program repaints it,
  // which it does for the resize that caused it.
  const alt = mirror.core.buffers.alt;
  for (let index = 0; index < alt.lines.length; index++) {
    const line = alt.lines.get(index);
    if (line && line.length > cols) line.resize(cols, alt.getNullCell());
  }
}

/**
 * The screen of `pty` as one chunk to write into a fresh terminal, or
 * undefined when it has no mirror.
 *
 * It opens with RIS because a panel is not always fresh when it writes this:
 * the Dashboard subscribes to live output before it asks for the screen, and
 * the tray terminal replays 400 ms after subscribing, so a chunk can land
 * first. Everything such a chunk did is already in the mirror, and wiped here
 * rather than drawn twice.
 */
export function terminalSnapshot(pty: IPty | undefined): string | undefined {
  const mirror = pty && mirrors.get(pty);
  if (!mirror) return undefined;
  if (mirror.snapshot !== undefined) return mirror.snapshot;
  const { term, core, serializer } = mirror;
  let screen = '\x1bc' + serializer.serialize();
  // The addon ends the normal screen on the program's current colours and
  // starts the alternate one as if from the defaults, so the alternate
  // screen's first cells took the colour the normal one ended on: a table's
  // borders drawn yellow, in a recording of the real Claude Code. No cell can
  // hold an escape, so the first switch in the text is the addon's own.
  if (term.buffer.active.type === 'alternate') {
    screen = screen.replace('\x1b[?1049h\x1b[H', '\x1b[0m\x1b[?1049h\x1b[H');
  }

  const encoding = core.coreMouseService.activeEncoding;
  if (encoding === 'SGR') screen += '\x1b[?1006h';
  else if (encoding === 'SGR_PIXELS') screen += '\x1b[?1016h';
  // Both ways: RIS in xterm 5.3 leaves a hidden cursor hidden.
  screen += core.coreService.isCursorHidden ? '\x1b[?25l' : '\x1b[?25h';

  // A scroll region, which the addon leaves out, and which homes the cursor.
  const { scrollTop, scrollBottom } = core.buffer;
  if (scrollTop !== 0 || scrollBottom !== term.rows - 1) {
    screen += `\x1b[${scrollTop + 1};${scrollBottom + 1}r`;
  }
  // The cursor, put back absolutely and last. The addon moves it back relative
  // to where its own writing stopped, and after a row written to its last
  // column xterm waits to wrap, so that move landed a column short; origin
  // mode, which it writes after the cursor, sends it to the region's first
  // line. A cursor that was itself waiting to wrap comes back on the last
  // column: no move reaches past it.
  const buffer = term.buffer.active;
  const row = buffer.cursorY - (core.coreService.decPrivateModes.origin ? scrollTop : 0);
  screen += `\x1b[${row + 1};${Math.min(buffer.cursorX, term.cols - 1) + 1}H`;
  mirror.snapshot = screen;
  return screen;
}

/** The last rows of claude's held-message dialog: its second option, or its footer (dialogOnScreen). */
const HELD_PEER_MESSAGE = /^(?:❯\s*)?Deliver\s+this\s+message\s+to\b|\bto\s+always\s+deliver\b/;

/**
 * Whether the last rows of a screen end on the footer of one of Claude Code's dialogs: "Esc to cancel", and, since a
 * version between 2.1.306 and 2.1.346, the same in small letters and another order: "tab to amend · esc to cancel" under
 * a permission, "↑/↓ to navigate · enter to select · esc to cancel" under its own question, `esc to close` or `esc to go
 * back` under its panels (measured on 2.1.346 and 2.1.347, 2026-12-16). In small letters, only beside another hint of
 * the same footer: the words alone end the last row of a turn that runs on the Antigravity CLI ("esc to cancel", then
 * the model), and Qwen Code writes "(esc to cancel, 4s)" in one; a person's keys typed then go into the field, where the
 * draft model must follow them. Read in Claude's terminal alone: Qwen Code's own question ends on "4. No, suggest
 * changes (esc)" and its spinner on "(esc can cancel, 4s)", neither Claude's footer (measured 2026-12-20). `footer` is
 * those rows joined: in a narrow terminal claude cuts a footer between words. "enter to confirm ·" before Esc is a
 * dialog's whatever Esc does there ("esc to decline", 2.1.354, 2026-12-24): the Enter that ends a message answers it.
 * After a key it does not take, the same dialog, open still, ends on "Not answered yet · ↑/↓ to choose · esc to decline",
 * and the question which folder to add on "(your text is dropped) · esc to exit" (2.1.354, the same day). Read as the
 * last words of the screen: said in an answer, others follow them.
 */
function claudeDialogFooter(footer: string): boolean {
  return /\bEsc\s+to\s+cancel\b/.test(footer) || /·\s*esc\s+to\s+(?:cancel|close|go\s+back)\b|\besc\s+to\s+cancel\s*·/.test(footer)
    || /\benter\s+to\s+confirm\s*·\s*esc\s+to\s+[a-z]/i.test(footer)
    || /(?:\bnot\s+answered\s+yet\s*·.*·\s*esc\s+to\s+[a-z ]+|·\s*esc\s+to\s+(?:decline|exit))$/i.test(footer);
}

/**
 * The footer of Claude Code's question which account to continue a conversation on (claude 2.1.352, B2, 2026-12-18),
 * drawn when a session begun on another account than the one signed in is resumed: "enter to confirm · esc to exit".
 * Its Esc picks "Exit Claude Code", and the Esc that opens a bracketed paste is one: a message typed there ends the CLI.
 */
const ACCOUNT_QUESTION_FOOTER = /\benter\s+to\s+confirm\s*·\s*esc\s+to\s+exit\b/i;
/** Its title, a row of its own. */
const ACCOUNT_QUESTION_TITLE = /^\s*This session belongs to another account\s*$/;

/**
 * True when the screen of `pty` ends on a dialog's footer: "Esc to cancel" in
 * one of its last three non-blank rows, or the footer of the Antigravity CLI's
 * pickers (AGY_PICKER_FOOTER), or one of its permission questions
 * (agyDialogOnScreen). Both dialogs measured with claude
 * 2.1.280 end on it: "Enter to select · ↑/↓ to navigate · Esc to cancel" (an
 * AskUserQuestion) and " Esc to cancel · Tab to amend" (a permission), and
 * 2.1.347 writes them in small letters (claudeDialogFooter); so do
 * its pickers, which read keys the same way. A running turn ends on "esc to
 * interrupt", and the input box on its own footer, so a sentence in the
 * conversation above is never among those rows. Read from the cells, where a
 * word drawn by a cursor move after the one before it still has its space.
 *
 * Only ever a reason to hold a message (the PermissionRequest hook came 3 to
 * 648 ms after the dialog was drawn, in this PR's in-app proof), never a
 * reason to type: a dialog the hook reported stays one whatever this says.
 *
 * One dialog ends on no such footer: the one in which claude 2.1.332, in
 * bypass, holds a message another session sent it, which no hook reports. Its
 * last rows are its options and a footer, "❯ Deny ... / Deliver this message
 * to Claude / ctrl+x a to always deliver ›", and an Enter typed there denies
 * or delivers that message. A worker refuses such messages and never shows it;
 * an orchestrator keeps the channel, and can. Both the footer and that dialog
 * belong to Claude's terminal alone: a codex agent at rest quotes them on the
 * last row of its answer, where they are only words.
 *
 * And true from then on, whatever the screen shows, until that CLI's own field
 * is back on it (questionOpen).
 */
export function dialogOnScreen(pty: IPty | undefined): boolean {
  return questionOpen(pty) !== undefined;
}

/** A question on a CLI's screen: whose, and what it asks when its title can be read. */
interface Question { cli: 'claude' | 'codex' | 'agy'; title?: string }

/** The question the rows of the screen show now. */
function questionSeen(pty: IPty | undefined): Question | undefined {
  const rows = bottomRows(pty);
  if (!rows) return undefined;
  const codex = codexDialogOnScreen(pty);
  if (codex !== undefined) return { cli: 'codex', title: codex };
  const agy = agyDialogOnScreen(pty);
  if (agy !== undefined) return { cli: 'agy', title: agy };
  if (runs(pty, 'claude') && (claudeDialogFooter(joined(rows)) || rows.some(row => HELD_PEER_MESSAGE.test(row)))) return { cli: 'claude' };
  if (runs(pty, 'agy') && rows.some(row => AGY_PICKER_FOOTER.test(row))) return { cli: 'agy' };
  const form = codexFormShown(pty);
  if (form !== undefined) return { cli: 'codex', title: form };
  // What codex keeps of a question its terminal is too short for: the answer it marks, its title cut or gone.
  if (codexAnswerMarked(pty)) return { cli: 'codex', title: mirrors.get(pty!)?.asked?.title };
  return undefined;
}

/**
 * The question open in the terminal of `pty`: one rule for every CLI whose questions are read from the screen. A
 * question seen open is over only on a proof, that CLI's own field back on the screen (FIELD_BACK), and never because
 * its rows are gone: a terminal made too short or too narrow for it, or a long one that scrolls, hides it, and an Enter
 * would answer it all the same. In doubt it is open: Tars types nothing, and what waits is told of (heldDialogWords).
 * A screen being drawn again for a new size proves nothing (REDRAW_MS).
 */
function questionOpen(pty: IPty | undefined): Question | undefined {
  const mirror = pty && mirrors.get(pty);
  if (!mirror) return undefined;
  const seen = questionSeen(pty);
  if (seen) mirror.asked = seen;
  else if (mirror.asked && !redrawing(mirror) && FIELD_BACK[mirror.asked.cli](mirror)) mirror.asked = undefined;
  return mirror.asked;
}

/**
 * How long a CLI may take to draw its screen again for a new size. codex clears it and writes the conversation first, its
 * messages under the field's own mark, and the question after: 1 to 4 s measured with codex 0.178 on 2026-12-24.
 */
export const REDRAW_MS = 5000;
function redrawing(mirror: Mirror): boolean {
  return mirror.resizedAt !== undefined && Date.now() - mirror.resizedAt < REDRAW_MS;
}

/** What the open question asks, as last read while it could be: codex's and agy's, for their agent's status. */
export function openQuestionTitle(pty: IPty | undefined): string | undefined {
  return questionOpen(pty)?.title;
}

/** Whether a question is open of which the screen shows nothing now: Tars cannot say that it is over. */
export function questionOutOfSight(pty: IPty | undefined): boolean {
  return questionOpen(pty) !== undefined && questionSeen(pty) === undefined;
}

/** The CLI of that terminal has ended, or another is launched in it: the question it had open ended with it. */
export function forgetQuestion(terminal: object | undefined): void {
  const mirror = terminal && mirrors.get(terminal as IPty);
  if (mirror) mirror.asked = undefined;
}

/** An option of any of these questions, the marked one or not. */
const NUMBERED_OPTION = /^(?:[❯>›]\s*)?\d+\.\s/;

/**
 * Claude Code's field and the Antigravity CLI's: their mark on a row of its own between two rules, as every recording of
 * the real Claude Code draws it (`terminal-streams`), or alone near the bottom, nothing typed in it, where the rules are
 * out of the screen. Never with an option under it: a question's own rows may hold a mark, and its options come last.
 */
function fieldUnderRule(mirror: Mirror): boolean {
  const rows = screenLines(mirror.term).map(line => line.trim().replace(/^│\s*|\s*│$/g, ''));
  const rule = (row: string | undefined) => /─{4,}/.test(row ?? '');
  return rows.some((row, at) => {
    if (!/^[❯>](?:\s|$)/.test(row) || NUMBERED_OPTION.test(row)) return false;
    const below = rows.slice(at + 1).filter(Boolean);
    if (below.some(under => NUMBERED_OPTION.test(under))) return false;
    return (rule(rows[at - 1]) && below.some(rule)) || (row.length === 1 && below.length <= 3);
  });
}

/**
 * Whether the screen of `pty` shows Claude Code's own field with nothing in it, whatever Tars saw typed. Its last mark is
 * between two rules, on the field's only row, its caret right after: drawn in reverse video, as every recording has it,
 * or the terminal's own. Then every cell is blank, or it is the hint Claude draws in an empty field: its first letter
 * under that caret, every other one dim. A text is not dim, and one still dictated has its caret behind it. All else is
 * a doubt, and false: another grey, a field on two rows, a menu, another view, a screen being drawn again.
 */
export function claudeFieldEmpty(pty: IPty | undefined): boolean {
  const mirror = pty && mirrors.get(pty);
  if (!mirror || !runs(pty, 'claude') || redrawing(mirror)) return false;
  const buffer = mirror.term.buffer.active;
  const row = (y: number) => buffer.getLine(y)?.translateToString(true) ?? '';
  let at = buffer.viewportY + mirror.term.rows - 1;
  while (at > buffer.viewportY && !/^[❯>](?:\s|$)/.test(row(at))) at--;
  if (at === buffer.viewportY || !/─{4,}/.test(row(at - 1)) || !/─{4,}/.test(row(at + 1))) return false;
  const cells = Array.from({ length: mirror.term.cols - 2 }, (_, x) => buffer.getLine(at)?.getCell(x + 2));
  const caret = cells.findIndex(cell => cell?.isInverse());
  if (caret > 0 || (caret < 0 && (buffer.baseY + buffer.cursorY !== at || buffer.cursorX !== 2))) return false;
  const drawn = cells.filter(cell => cell?.getChars().trim());
  return !drawn.length || (caret === 0 && drawn.length > 1 && drawn[0] === cells[0] && drawn.slice(1).every(cell => cell?.isDim()));
}

/** By what each CLI's screen proves that its question is over: it takes text again. */
const FIELD_BACK: Record<Question['cli'], (mirror: Mirror) => boolean> = {
  claude: fieldUnderRule,
  agy: fieldUnderRule,
  // codex's field is the last row its mark begins, and codex shows the cursor in it; over a question it hides the
  // cursor (0.178, its own code), which tells the field from a message of the conversation, drawn with the same mark.
  // A form that takes text draws that same field, cursor included, under its own count ("Field 1/2", "Question 1/3").
  codex: (mirror) => {
    if (mirror.core.coreService.isCursorHidden) return false;
    const rows = screenLines(mirror.term).map(line => line.trim());
    const at = lastRow(rows, row => /^[›»]/.test(row));
    if (at < 0 || NUMBERED_OPTION.test(rows[at])) return false;
    if (rows.slice(0, at).some(row => /^(?:Field|Question) \d+\/\d+\b/.test(row))) return false;
    const below = rows.slice(at + 1).filter(Boolean);
    return below.length <= 3 && !below.some(row => /\besc\s+to\s+cancel\b/i.test(row) || CODEX_DIALOG_ANSWER.test(row));
  },
};

/**
 * Whether the terminal of `pty` may run `cli`: it does, or nobody said which CLI it runs. A dialog of one CLI is never
 * looked for in another's terminal: on 2026-12-17 codex's approval dialog, quoted in a note to an orchestrator that runs
 * claude, read as codex's own and held every message to it for half an hour (quoted-dialog-holds-nothing.test.ts).
 */
function runs(pty: IPty | undefined, cli: string): boolean {
  const own = pty ? mirrors.get(pty)?.cli : undefined;
  return own === undefined || own === cli;
}

/** Those rows as one line, read from top to bottom. */
function joined(rows: string[]): string {
  return [...rows].reverse().join(' ');
}

/** The last three non-blank rows of the screen, bottom first. */
function bottomRows(pty: IPty | undefined): string[] | undefined {
  const mirror = pty && mirrors.get(pty);
  if (!mirror) return undefined;
  const buffer = mirror.term.buffer.active;
  const rows: string[] = [];
  for (let y = buffer.viewportY + mirror.term.rows - 1; y >= buffer.viewportY && rows.length < 3; y--) {
    const text = buffer.getLine(y)?.translateToString(true).trim() ?? '';
    if (text) rows.push(text);
  }
  return rows;
}

/**
 * True when the screen ends on AskUserQuestion's own dialog, and on no other: its footer "Enter to select · ↑/↓ to
 * navigate · Esc to cancel" in one of the last three non-blank rows, with no permission's "Tab to amend" and no
 * held-message dialog among them. What binds the owner's answer to that question (services/owner-answers.ts, the
 * Audit's M1 on #884): dialogOnScreen says a dialog shows, this says which.
 */
export function askQuestionOnScreen(pty: IPty | undefined): boolean {
  const rows = bottomRows(pty);
  if (!rows) return false;
  const footer = joined(rows);
  if (/\btab\s+to\s+amend\b/i.test(footer) || (runs(pty, 'claude') && rows.some(row => HELD_PEER_MESSAGE.test(row)))) return false;
  return runs(pty, 'claude') && /\benter\s+to\s+select\b/i.test(footer) && claudeDialogFooter(footer);
}

/**
 * True when the screen shows Claude Code's question which account to continue the conversation on: its footer among
 * the last rows (dialogOnScreen) and its title on a row of its own. Nothing Tars types goes into it, and a task that
 * waits on it is told why at once rather than after its turn's wait (api-routes/agent-routes.ts runInTerminal).
 */
export function accountQuestionOnScreen(pty: IPty | undefined): boolean {
  const rows = bottomRows(pty);
  if (!rows || !runs(pty, 'claude') || !ACCOUNT_QUESTION_FOOTER.test(joined(rows))) return false;
  return (screenText(pty) ?? '').split('\n').some((row) => ACCOUNT_QUESTION_TITLE.test(row));
}

/** The text of the screen as shown now, its visible rows only, or undefined for a terminal with no mirror. */
export function screenText(pty: IPty | undefined): string | undefined {
  const mirror = pty && mirrors.get(pty);
  if (!mirror) return undefined;
  const buffer = mirror.term.buffer.active;
  const rows: string[] = [];
  for (let y = buffer.viewportY; y < buffer.viewportY + mirror.term.rows; y++) rows.push(buffer.getLine(y)?.translateToString(true) ?? '');
  return rows.join('\n');
}

/**
 * Whether Kilo's TUI has taken the terminal: its input box and its footer are on the screen. Kilo 7.9.0 draws over
 * the shell for about four seconds (measured 2026-12-20: bracket-paste at 1.5 s, "Ask anything" and the footer at
 * 4.0 s), and a task typed before that is run by the shell, not by Kilo (kilo-real-1).
 *
 * Undefined when the terminal has no mirror, or its mirror belongs to another CLI: the caller then keeps its old rule
 * rather than holding every message for the whole boot window, or reading another CLI's screen for Kilo's markers.
 */
export function kiloTuiReady(pty: IPty | undefined): boolean | undefined {
  const mirror = pty && mirrors.get(pty);
  if (!mirror || !runs(pty, 'kilo')) return undefined;
  const screen = screenText(pty) ?? '';
  return /\bask\s+anything\b/i.test(screen) && /\btab\s+agents\b/i.test(screen);
}

/**
 * The footer of the Antigravity CLI's pickers (agy 1.5.27, measured): `↑/↓ Navigate · enter Select` under its sign-in
 * picker, where an Enter picks Google OAuth, `enter Confirm` under its first-run colour scheme, and `enter Toggle` under
 * its Terms of Service, where an Enter ticks or unticks the box that lets Google use the user's data. Each is the
 * user's to answer: nothing Tars would type goes in while one is drawn. Its model and effort may follow on the same row.
 */
const AGY_PICKER_FOOTER = /^↑\/↓ Navigate · enter (?:Select|Confirm|Toggle)\b/;

/** The footer under agy's permission questions: the same arrows as its pickers, and no `enter` named. */
const AGY_QUESTION_FOOTER = /^↑\/↓ Navigate · (?!enter\b)/;
/** One of their answers, the marked one first by default. */
const AGY_ANSWER = /^(?:>\s*)?\d+\.\s/;

/**
 * The Antigravity CLI's permission question on the screen of `pty`, as one line (what it asks, and about what), or
 * undefined. agy asks in normal mode before a file it creates and before a command, and fires no hook for it: the
 * screen is where Tars sees it (services/agy-dialogs.ts), and where a writer must not type, since an Enter answers
 * "Yes" (dialogOnScreen).
 *
 * Read by its shape, the one both questions measured on agy 1.5.32 have (2026-12-16, signed in): a title that ends on
 * "?", numbered answers from "1. Yes" to a "No", a footer that starts `↑/↓ Navigate ·`, and `esc to cancel` under it as
 * the last row but for its own end. A turn that runs ends on that last row too, with its field above and not the footer.
 * Above the title, under a rule: the file, with how many lines change, or "Requesting permission for:" and the command.
 * A row the terminal wrapped is read with the next one, as codex's is.
 */
export function agyDialogOnScreen(pty: IPty | undefined): string | undefined {
  const mirror = pty && mirrors.get(pty);
  if (!mirror || !runs(pty, 'agy')) return undefined;
  const rows = screenLines(mirror.term).map(line => line.trim());
  while (rows.length > 0 && !rows[rows.length - 1]) rows.pop();
  // The last row, which a narrow terminal may leave its model on a row of its own under.
  const cancel = lastRow(rows, row => /^esc to cancel\b/.test(row));
  if (cancel < 0 || rows.length - cancel > 2) return undefined;
  let at = cancel - 1;
  while (at >= 0 && !rows[at]) at--;
  // The footer, which agy may lay out over two rows itself.
  if (at >= 1 && !AGY_QUESTION_FOOTER.test(rows[at]) && AGY_QUESTION_FOOTER.test(rows[at - 1])) at--;
  if (at < 0 || !AGY_QUESTION_FOOTER.test(rows[at])) return undefined;
  do at--; while (at >= 0 && !rows[at]);
  const last = at;
  while (at >= 0 && rows[at] && !/^(?:>\s*)?1\.\s/.test(rows[at])) at--;
  const answers = rows.slice(Math.max(at, 0), last + 1).filter(row => AGY_ANSWER.test(row)).map(row => row.replace(AGY_ANSWER, ''));
  if (at < 1 || !/^Yes\b/.test(answers[0] ?? '') || !answers.some(answer => /^No\b/.test(answer))) return undefined;
  const title = rows[at - 1];
  if (!/\?$/.test(title)) return undefined;
  const above = rows.slice(0, at - 1);
  const rule = lastRow(above, row => /^─{10,}$/.test(row));
  const first = rule < 0 ? -1 : above.findIndex((row, i) => i > rule && !!row);
  // A command agy laid out over several rows itself is read to the blank row that ends it.
  const end = above.indexOf('', first);
  const subject = first < 0 ? ''
    : above[first] === 'Requesting permission for:' ? above.slice(first + 1, end < 0 ? undefined : end).join(' ')
      : above[first].replace(/\s+[+-]\d+(?:\s+[+-]\d+)?$/, '');
  return subject ? `${title} ${subject}` : title;
}

function lastRow(rows: string[], is: (row: string) => boolean): number {
  for (let i = rows.length - 1; i >= 0; i--) if (is(rows[i])) return i;
  return -1;
}

/** The screen's rows, a row the terminal wrapped onto the next joined to it. */
function screenLines(term: Terminal): string[] {
  const buffer = term.buffer.active;
  const lines: string[] = [];
  for (let y = buffer.viewportY; y < buffer.viewportY + term.rows; y++) {
    const line = buffer.getLine(y);
    const text = line?.translateToString(false) ?? '';
    if (line?.isWrapped && lines.length > 0) lines[lines.length - 1] += text;
    else lines.push(text);
  }
  return lines;
}

/**
 * codex's approval dialogs, by their titles (codex-cli 0.163.0's own strings), and the form it draws before each
 * call of an MCP server's tool in normal mode (measured: `Allow the probe MCP server to run tool "ping"?`).
 */
const CODEX_DIALOG_TITLES = [
  /Would you like to run the following command\?/,
  /Would you like to make the following edits\?/,
  /Would you like to grant these permissions\?/,
  /Do you want to approve network access to\b/,
  /Would you like to send input to terminal\b/,
  /\bMCP server to run tool ".*"\?/,
];
/** And one of its answers under the title: a sentence in the conversation is not a dialog. */
const CODEX_DIALOG_ANSWER = /\b(?:Yes, proceed|Yes, just this once|Yes, and don't ask again|No, and tell Codex what to do differently|No, continue without|Run the tool and continue|Cancel this tool call)\b/;
/**
 * The answers of its other questions that allow, open or start something: they tell one by the answer it marks where the
 * cursor does not (codexAnswerMarked; codex says only once that it hides it), and never make one the lead's.
 */
const CODEX_ANSWER_NEVER_TYPED = new RegExp(`\\b(?:${[
  'Run the tool and remember', '(?:Allow|Decline|Cancel) this request', 'Yes, grant', 'Accept without optional fields', 'Decline and continue',
  'Open link', 'Open sign-in URL', 'Install on ChatGPT', 'I finished', 'I already signed in', 'I already installed it',
  'Verify and approve', 'Yes, implement this plan', 'Trust all and continue', 'Trust and continue',
].join('|')})\\b`, 'i');
/** One of its options, numbered, the selected one marked: never what the dialog asks about. */
const CODEX_DIALOG_OPTION = /^(?:[›>]\s*)?\d+\.\s/;

/**
 * codex's approval dialog on the screen of `pty`, as one line (its title and what it asks about), or undefined.
 * codex asks before a command, an edit, a permission, network access or an MCP tool's call in normal mode, and
 * says so in no file: the screen is where Tars sees it (services/codex-sessions.ts), and where a writer must not
 * type, since an Enter answers it (dialogOnScreen).
 */
export function codexDialogOnScreen(pty: IPty | undefined): string | undefined {
  return codexDialogRead(pty)?.line;
}

/**
 * codex's approval dialog whole, as the screen shows it: every row from its title to its last row (the options and the
 * keys it names), each trimmed at its end, or undefined. What a worker's lead reads and decides (BAC-906), and what is
 * read again right before Tars types an answer into it: the same rows, or nothing is typed (services/screen-questions.ts).
 */
export function codexDialogWhole(pty: IPty | undefined): string | undefined {
  return codexDialogRead(pty)?.block;
}

/**
 * Whether the last row codex marks is an answer of one of its questions. In a terminal too short for a question codex
 * cuts its title ("[… 4 lines]") and keeps the marked answer in sight. Quoted in the conversation, those words have
 * codex's own field under them, whose mark comes last.
 */
function codexAnswerMarked(pty: IPty | undefined): boolean {
  const mirror = pty && mirrors.get(pty);
  if (!mirror || !runs(pty, 'codex')) return false;
  const rows = screenLines(mirror.term).map(line => line.trim());
  // Its sign-in menu alone marks with ">", which also begins a quote: with a number after it, no other row.
  const at = lastRow(rows, row => /^(?:[›»]|>\s+\d+\.\s)/.test(row));
  if (at < 0 || !CODEX_DIALOG_OPTION.test(rows[at])) return false;
  // A list of codex 0.178 that marks a numbered choice hides the cursor, which codex shows in its own field: whatever the
  // list says, an Enter picks from it (a plan to start, hooks to trust, another model, a link to open).
  if (mirror.core.coreService.isCursorHidden) return true;
  const answer = rows.slice(at).join(' ');
  return CODEX_DIALOG_ANSWER.test(answer) || CODEX_ANSWER_NEVER_TYPED.test(answer);
}

/**
 * codex's own question ("Question 1/3") or a form of an MCP server ("Field 1/2"), by its count and what it asks, or
 * undefined: the count, and under it the keys of that form as the last rows of the screen (codex 0.178's own code).
 * Quoted in the conversation, codex's own field is under them. Only ever a reason to type nothing: no approval, it is
 * the person's to answer, and codexDialogRead never gives it to the lead or to the window.
 */
function codexFormShown(pty: IPty | undefined): string | undefined {
  const mirror = pty && mirrors.get(pty);
  if (!mirror || !runs(pty, 'codex')) return undefined;
  const rows = screenLines(mirror.term).map(line => line.trim()).filter(Boolean);
  const count = /^(?:Field|Question) \d+\/\d+\b/;
  const at = lastRow(rows, row => count.test(row));
  const keys = lastRow(rows, row => /\bto submit\b|\besc to cancel\b/.test(row));
  if (at < 0 || keys <= at || keys < rows.length - 3 || rows.slice(keys + 1).some(row => /^[›»]/.test(row))) return undefined;
  // What it asks: what is above its choices or its field, two rows at most ("Server: probe", then the server's words).
  const asked = rows.slice(at + 1, keys);
  const answers = asked.findIndex(row => /^[›»]/.test(row) || CODEX_DIALOG_OPTION.test(row));
  return [count.exec(rows[at])![0], ...asked.slice(0, answers < 0 ? 2 : Math.min(answers, 2))].join(' ');
}

function codexDialogRead(pty: IPty | undefined): { line: string; block: string } | undefined {
  const mirror = pty && mirrors.get(pty);
  if (!mirror || !runs(pty, 'codex')) return undefined;
  const buffer = mirror.term.buffer.active;
  // A row the terminal wrapped onto the next is read with it, as textOf does: in a terminal narrower than the
  // dialog (a worker's column in the orchestrator layout, about 52), its title runs over two rows (train 2b).
  const lines: string[] = [];
  for (let y = buffer.viewportY; y < buffer.viewportY + mirror.term.rows; y++) {
    const line = buffer.getLine(y);
    const text = line?.translateToString(false) ?? '';
    if (line?.isWrapped && lines.length > 0) lines[lines.length - 1] += text;
    else lines.push(text);
  }
  const rows = lines.map(line => line.trim());
  // Anchored at the bottom, as the other dialogs are: codex draws its options, then its footer ("enter to submit |
  // esc to cancel", "Press enter to confirm or esc to cancel"), as the last rows of its screen. A dialog quoted in the
  // conversation has codex's own field under it (2026-12-17).
  const tail = rows.filter(Boolean).slice(-3);
  if (!tail.some(row => CODEX_DIALOG_OPTION.test(row) || CODEX_DIALOG_ANSWER.test(row) || /\besc\s+to\s+cancel\b/i.test(row))) return undefined;
  // A title codex laid out itself over the next rows (up to three), ending on the row it is read to.
  const titleAt = (at: number): { title: string; end: number } | undefined => {
    let title = '';
    for (let end = at; end < Math.min(rows.length, at + 3) && rows[end]; end++) {
      title = title ? `${title} ${rows[end]}` : rows[end];
      if (CODEX_DIALOG_TITLES.some(re => re.test(title))) return { title, end };
    }
    return undefined;
  };
  // The lowest title with an answer under it: a title quoted higher up, in the conversation, is not the dialog.
  for (let at = rows.length - 1; at >= 0; at--) {
    const found = titleAt(at);
    if (!found) continue;
    const below = rows.slice(found.end + 1);
    if (!below.some(row => CODEX_DIALOG_ANSWER.test(row))) continue;
    const title = found.title.replace(/^[^A-Za-z]+/, '');
    // What it asks about lies between the title and its first option: below that, a row is an option or the end
    // of one, carried onto a row of its own in a terminal narrower than the dialog.
    const options = below.findIndex(row => CODEX_DIALOG_OPTION.test(row) || CODEX_DIALOG_ANSWER.test(row));
    const subject = below.slice(0, options).find(row =>
      row && !/^(?:Environment|Reason):/i.test(row) && !/\b(?:enter|esc)\b/i.test(row));
    let last = below.length - 1;
    while (last >= 0 && !below[last]) last--;
    const block = lines.slice(at, found.end + 1 + last + 1).map(row => row.trimEnd()).join('\n');
    return { line: subject ? `${title} ${subject.replace(/^[│|]\s*/, '')}` : title, block };
  }
  return undefined;
}

/**
 * The text a terminal shows, one entry per row, for reading rather than
 * drawing: the normal screen's history and screen, then the alternate screen
 * while it is the one shown. A row wrapped onto the next is joined to it, the
 * blanks at a row's end are dropped, and so are empty rows.
 *
 * Read from the cells, so a space a program drew as a cursor move is there,
 * and a row it rewrote after a carriage return (a spinner, a countdown) is the
 * row as it ended. The Logs page split the raw stream on line breaks instead,
 * and Claude Code, which draws with cursor moves, read as one run of glued
 * words (JeanBrasse, 2026-10-01). Claude Code 2.1.286 draws on the alternate screen
 * by default, where the normal one stays empty.
 */
function textOf(term: Terminal): string[] {
  const rows: string[] = [];
  const read = (buffer: Terminal['buffer']['normal']) => {
    for (let y = 0; y < buffer.length; y++) {
      const line = buffer.getLine(y);
      if (!line) continue;
      const text = line.translateToString(true);
      if (line.isWrapped && rows.length > 0) rows[rows.length - 1] += text;
      else rows.push(text);
    }
  };
  read(term.buffer.normal);
  if (term.buffer.active.type === 'alternate') read(term.buffer.alternate);
  return rows.map(row => row.trimEnd()).filter(row => row.trim().length > 0);
}

/** The text of `pty`'s screen and history (see textOf), or undefined when it has no mirror. */
export function terminalText(pty: IPty | undefined): string[] | undefined {
  const mirror = pty && mirrors.get(pty);
  return mirror ? textOf(mirror.term) : undefined;
}

/**
 * The text the kept output of a terminal that is gone would show, replayed
 * into a fresh headless one of that size (see textOf), or undefined when
 * xterm-headless could not be loaded. 97 ms for the 43 agents of a real fleet,
 * 4300 chunks, measured on 2026-10-01.
 */
export function replayText(chunks: readonly string[], size: { cols: number; rows: number }): string[] | undefined {
  if (!xterm || !isTerminalSize(size.cols, size.rows)) return undefined;
  const term = new xterm.Terminal({
    cols: size.cols,
    rows: size.rows,
    scrollback: MIRROR_SCROLLBACK,
    convertEol: true,
    allowProposedApi: true,
    logLevel: 'error',
  });
  try {
    const core = (term as unknown as { _core: XtermInternals })._core;
    for (const chunk of chunks) core.writeSync(chunk);
    return textOf(term);
  } finally {
    term.dispose();
  }
}

/**
 * True when the program in `pty` repaints inline on an alternate screen it
 * never left. See RepaintWatch.
 */
export function leftFullscreenIn(pty: IPty | undefined): boolean {
  const mirror = pty && mirrors.get(pty);
  return mirror?.repaint?.leftFullscreen ?? false;
}

/** Chunks the watch looks back over before it decides anything. */
export const REPAINT_WINDOW = 8;
/** Relative moves in that window, with no absolute one, that make it inline. */
export const INLINE_MOVES = 4;

/**
 * Notice a CLI that left fullscreen without telling its terminal.
 *
 * Claude Code 2.1.280 was seen on 2026-09-22 drawing inline in the middle of a
 * session that had started fullscreen, twice among seventeen sessions, and
 * without sending `?1049l` or withdrawing its mouse request. Every panel still
 * held the alternate screen, which keeps no history, and still forwarded the
 * wheel as reports the inline CLI ignores: the wheel did nothing at all. The
 * trigger is upstream and unknown (QA's report of that night); what the
 * terminal can do is say so, and let a panel stop forwarding the wheel and
 * offer the history or a restart.
 *
 * The two renderers draw differently, measured by QA on whole streams of the
 * real 2.1.280. Fullscreen positions absolutely, `CSI row;col H`, 208 to 898
 * times per recording, and never moves the cursor up or back: zero `CSI A`
 * and zero `CSI D` in five recordings and two sandbox agents. Inline repaints
 * by moving back up over what it drew, `CSI A` and `CSI D`, and positions
 * absolutely at most twice. A terminal on its alternate screen that receives
 * the second kind is the state the wheel died in.
 *
 * Decided over a window of chunks rather than one sequence, with no absolute
 * move anywhere in it, so a fullscreen program that climbs with `CSI A` and
 * then homes the cursor in the next chunk is not taken for inline. Sticky:
 * once flagged it stays until absolute repaints come back with no relative
 * ones, the screen is switched (a program asking for the alternate screen is
 * a fullscreen program), the terminal is back on its normal screen (`?1049l`,
 * RIS), or the PTY is replaced, since this belongs to the mirror of one PTY.
 */
class RepaintWatch {
  leftFullscreen = false;
  private window: Array<{ absolute: number; relative: number }> = [];
  private absolute = 0;
  private relative = 0;

  constructor(private readonly term: Terminal, private readonly label: string) {
    const parser = term.parser;
    const absolute = () => { this.absolute++; return false; };
    const relative = () => { this.relative++; return false; };
    // `false` everywhere: xterm still performs what it is told, this only counts.
    parser.registerCsiHandler({ final: 'H' }, absolute);
    parser.registerCsiHandler({ final: 'f' }, absolute);
    parser.registerCsiHandler({ final: 'd' }, absolute);
    parser.registerCsiHandler({ final: 'A' }, relative);
    parser.registerCsiHandler({ final: 'D' }, relative);
    const screenSwitch = (params: (number | number[])[]) => {
      if (params.some(p => p === 47 || p === 1047 || p === 1049)) this.reset();
      return false;
    };
    parser.registerCsiHandler({ prefix: '?', final: 'h' }, screenSwitch);
    parser.registerCsiHandler({ prefix: '?', final: 'l' }, screenSwitch);
    // RIS needs nothing of its own: it puts xterm back on the normal screen,
    // and endChunk resets on that.
  }

  private reset(): void {
    this.window = [];
    this.absolute = 0;
    this.relative = 0;
    this.leftFullscreen = false;
  }

  /** After each chunk has been parsed. */
  endChunk(): void {
    if (this.term.buffer.active.type !== 'alternate') {
      this.reset();
      return;
    }
    this.window.push({ absolute: this.absolute, relative: this.relative });
    this.absolute = 0;
    this.relative = 0;
    if (this.window.length > REPAINT_WINDOW) this.window.shift();
    if (this.window.length < REPAINT_WINDOW) return;

    let absolute = 0;
    let relative = 0;
    for (const chunk of this.window) {
      absolute += chunk.absolute;
      relative += chunk.relative;
    }
    const was = this.leftFullscreen;
    if (absolute === 0 && relative >= INLINE_MOVES) this.leftFullscreen = true;
    else if (absolute > 0 && relative === 0) this.leftFullscreen = false;
    if (this.leftFullscreen !== was) {
      console.warn(this.leftFullscreen
        ? `[terminal-mirror] ${this.label}: repaints inline on an alternate screen it never left`
        : `[terminal-mirror] ${this.label}: repaints fullscreen again`);
    }
  }
}

function isTerminalSize(cols: number, rows: number): boolean {
  return Number.isInteger(cols) && Number.isInteger(rows) && cols > 0 && rows > 0;
}

/**
 * The size each agent's panel last asked for, by agent id.
 *
 * A PTY created before its panel had sized itself kept the size it was spawned
 * with, 120x30 or 120x40: the panel's resize had arrived while the agent had
 * no PTY and was dropped, and a panel only sends its size again when that size
 * changes. Measured by the Audit: a panel at 179x41 in front of a PTY still at
 * 120x30, so Claude drew 120 columns into it and the wheel's coordinates were
 * off. Remembered here whether or not a PTY exists, and read by spawnAgentPty
 * for every new one.
 *
 * Kept for the life of the app and never pruned: one entry per agent a panel
 * has shown, and a new PTY for a deleted agent is never asked for.
 */
const panelSizes = new Map<string, { cols: number; rows: number }>();

export function rememberPanelSize(agentId: string, cols: number, rows: number): boolean {
  if (!isTerminalSize(cols, rows)) return false;
  panelSizes.set(agentId, { cols, rows });
  return true;
}

export function panelSizeOf(agentId: string | undefined): { cols: number; rows: number } | undefined {
  return agentId ? panelSizes.get(agentId) : undefined;
}

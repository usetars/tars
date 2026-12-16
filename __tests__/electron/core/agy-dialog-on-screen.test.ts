import { describe, it, expect, vi } from 'vitest';
import * as os from 'node:os';

/**
 * The Antigravity CLI's permission questions on an agent's screen (2.0.8).
 *
 * agy asks before a file it creates and before a command, in normal mode, and fires no hook for it: its terminal is
 * where Tars sees one (agyDialogOnScreen), for the agent's status (services/agy-dialogs.ts) and so that nothing is
 * typed into it (dialogOnScreen), where an Enter answers "Yes". The two screens below are agy 1.5.32's own, kept in the
 * test app on 2026-12-16, signed in, on a 120-column terminal, nobody having answered them; the paths alone are invented.
 *
 * The ways it fails, written before the code:
 * 1. A file's question not seen: the agent reads running while agy waits for good.
 * 2. A command's question not seen: it has four answers and another footer.
 * 3. What it asks about lost: the line must name the file, or the command.
 * 4. A false alarm: the question quoted in the conversation, the question once answered, a turn that runs (its last row
 *    is the same "esc to cancel"), or agy's own pickers, which are no permission.
 * 5. A terminal narrower than a row: an orchestrator layout gives a worker about 52 columns. The command, the answers
 *    and the footer run onto rows of their own.
 * 6. A question whose subject has left the screen (a long file above it) is still a question, named by its title.
 */

vi.mock('electron', () => ({ app: { getPath: () => os.tmpdir() } }));

import { agyDialogOnScreen, attachTerminalMirror, dialogOnScreen } from '../../../electron/core/terminal-mirror';
import type { IPty } from 'node-pty';

function mirrored(rows: string[], cols = 120, height = 45): IPty {
  const data: Array<(chunk: string) => void> = [];
  const pty = {
    onData: (listener: (chunk: string) => void) => { data.push(listener); return { dispose() {} }; },
    onExit: () => ({ dispose() {} }),
    write: vi.fn(), kill: vi.fn(), resize: vi.fn(), pid: 1, process: 'agy',
  };
  attachTerminalMirror(pty as never, { cols, rows: height, watchRepaint: false, label: 'agy' });
  for (const listener of data) listener('\x1b[2J\x1b[H' + rows.join('\r\n'));
  return pty as never;
}

const RULE = '─'.repeat(120);
const MODEL = `esc to cancel${' '.repeat(84)}Gemini 4 Hydrogen · low`;
const FILE = [
  '  Message from Hermes:', '  Crée un fichier qui contient le mot oui.', '',
  '● Edited 1 file (question-4b8417.txt) (ctrl+o to expand)', '', 'Create file', RULE, '',
  '/work/demo/question-4b8417.txt  +1', '  1  +  oui', '',
  'Allow creation of this file?', '> 1. Yes, allow creation', '  2. No, deny creation', '',
  '  ↑/↓ Navigate · f full diff', MODEL,
];
const COMMAND = [
  '  Message from Hermes:', '  Lance cette commande, et rien d\'autre : date > heure.txt', '',
  '● Ran (date > heure.txt) (ctrl+o to expand)', '', 'Command', RULE, '',
  'Requesting permission for:', '   date > heure.txt', '',
  'Run this command?', '> 1. Yes, run command',
  "  2. Yes, and always allow in this conversation for commands that start with 'date > heure.txt'",
  "  3. Yes, and always allow for commands that start with 'date > heure.txt' (Persist to settings.json)",
  '  4. No, cancel', '', '  ↑/↓ Navigate · tab Amend · ctrl+g edit/expand command', MODEL,
];

describe("agy's permission questions on the screen", () => {
  it('1, 3. a file it wants to create, named', () => {
    const pty = mirrored(FILE);
    expect(agyDialogOnScreen(pty)).toBe('Allow creation of this file? /work/demo/question-4b8417.txt');
    expect(dialogOnScreen(pty)).toBe(true);
  });

  it('2, 3. a command it wants to run, named, whichever answer is marked', () => {
    const pty = mirrored(COMMAND);
    expect(agyDialogOnScreen(pty)).toBe('Run this command? date > heure.txt');
    expect(dialogOnScreen(pty)).toBe(true);
    const moved = COMMAND.map(row => (row.startsWith('> 1.') ? row.replace('> 1.', '  1.') : row.startsWith('  4.') ? row.replace('  4.', '> 4.') : row));
    expect(agyDialogOnScreen(mirrored(moved))).toBe('Run this command? date > heure.txt');
  });

  it('4. is no question once answered, nor quoted in the conversation, nor a turn that runs', () => {
    const field = ['', RULE, '> ', RULE, `? for shortcuts${' '.repeat(80)}Gemini 4 Hydrogen · low`];
    for (const rows of [
      [...FILE.slice(0, 5), 'Created.', ...field],
      [...FILE, '', 'That is the question agy asks.', ...field],
      [...COMMAND.slice(0, 4), '', '● Working', '', '> ', MODEL],
      ['Run this command?', '> 1. Yes, run command', '  4. No, cancel', '', '> ', MODEL],
    ]) {
      expect(agyDialogOnScreen(mirrored(rows)), rows.slice(-4).join(' | ')).toBeUndefined();
      expect(dialogOnScreen(mirrored(rows)), rows.slice(-4).join(' | ')).toBe(false);
    }
  });

  it("4. agy's pickers hold what Tars would type, as before, and are no permission", () => {
    const picker = mirrored([' Select login method:', ' > 1. Google OAuth', '   2. Use a Google Cloud project', '', ' ↑/↓ Navigate · enter Select']);
    expect(agyDialogOnScreen(picker)).toBeUndefined();
    expect(dialogOnScreen(picker)).toBe(true);
    const trust = mirrored(['Do you trust the contents of this project?', '> Yes, I trust this folder', '  No, exit', '', '  ↑/↓ Navigate · enter Confirm']);
    expect(agyDialogOnScreen(trust)).toBeUndefined();
    expect(dialogOnScreen(trust)).toBe(true);
  });

  it.each([86, 60, 52])('5. in a terminal of %i columns', (cols) => {
    // What agy lays out to the width is cut to it; its long rows are wrapped by the terminal.
    const fit = (rows: string[]) => rows.map(row => (row === RULE ? '─'.repeat(cols) : row === MODEL ? `esc to cancel${' '.repeat(Math.max(1, cols - 37))}Gemini 4 Hydrogen · low` : row));
    expect(agyDialogOnScreen(mirrored(fit(FILE), cols))).toBe('Allow creation of this file? /work/demo/question-4b8417.txt');
    const long = 'npm run build -- --config packages/app/vite.config.ts --mode production --outDir dist';
    const command = mirrored(fit(COMMAND.map(row => row.replaceAll('date > heure.txt', long))), cols);
    expect(agyDialogOnScreen(command)).toBe(`Run this command? ${long}`);
    expect(dialogOnScreen(command)).toBe(true);
  });

  it('6. with its subject scrolled away, is named by its title', () => {
    const tall = ['Create file', RULE, '', '/work/demo/long.txt  +40', ...Array.from({ length: 40 }, (_, i) => `  ${i + 1}  +  line`), ...FILE.slice(10)];
    const pty = mirrored(tall, 120, 20);
    expect(agyDialogOnScreen(pty)).toBe('Allow creation of this file?');
    expect(dialogOnScreen(pty)).toBe(true);
  });

  it('a terminal with no mirror has none', () => {
    expect(agyDialogOnScreen(undefined)).toBeUndefined();
  });
});

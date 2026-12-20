import { describe, it, expect, vi } from 'vitest';
import * as os from 'node:os';

/**
 * grok's permission card on an agent's screen (BAC-914; grok 2.0.21, measured on 17/12 in the test sandbox).
 *
 * grok fires no hook Tars can answer from: its card waits on the screen (services/grok-dialogs.ts), and a digit typed
 * into its terminal answers it. The rows below are the measured card at 120 columns and at 52 columns (replayed from
 * the benchmark's raw terminal stream): the title, the numbered choices 2, 3 and 4, the unnumbered always-approve row,
 * and the footer. At 52 columns grok shortens the path with an ellipsis and wraps choice 2 and the always-approve row
 * onto continuation rows that carry its bar and no choice marker.
 *
 * How it fails, written before the code:
 * 1. the measured 120-column card is not seen, or its title is read as an option;
 * 2. the 52-column card is not seen because its wrapped continuation rows break the option scan;
 * 3. a shortened path or a card cut at the top of the screen is not flagged cut, so a lead could allow what it never
 *    saw whole;
 * 4. another CLI's terminal is read as grok, or a terminal without a mirror;
 * 5. a card answered, or quoted in the conversation without its footer and choices, is still taken for a live card.
 */

vi.mock('electron', () => ({ app: { getPath: () => os.tmpdir() } }));

import {
  attachTerminalMirror, dialogOnScreen, grokDialogCut, grokDialogOnScreen, grokDialogWhole,
} from '../../../electron/core/terminal-mirror';
import type { IPty } from 'node-pty';

function mirrored(rows: string[], cols = 120, label = 'grok'): IPty {
  const data: Array<(chunk: string) => void> = [];
  const pty = {
    onData: (listener: (chunk: string) => void) => { data.push(listener); return { dispose() {} }; },
    onExit: () => ({ dispose() {} }),
    write: vi.fn(), kill: vi.fn(), resize: vi.fn(), pid: 1, process: label,
  };
  attachTerminalMirror(pty as never, { cols, rows: 40, watchRepaint: false, label, cli: label });
  for (const listener of data) listener('\x1b[2J\x1b[H' + rows.join('\r\n'));
  return pty as never;
}

/** The measured card at 120 columns (m5, 17/12), the rows grok drew in a 40-row terminal. */
const CARD_120 = [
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
/** The measured card at 52 columns (m5d, 17/12): the path shortened, choice 2 and always-approve wrapped by grok. */
const CARD_52 = [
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
const atBottom = (card: string[]) => [...Array.from({ length: 40 - card.length }, () => ''), ...card];

describe("grok's permission card on the screen", () => {
  it('1. the measured 120-column card is seen, named by its title, and its whole block is the card', () => {
    const pty = mirrored(atBottom(CARD_120));
    expect(grokDialogOnScreen(pty)).toBe('Allow Edit to /Users/demo/Tars-sandbox/grok-mesures/m5/essai.txt?');
    expect(dialogOnScreen(pty)).toBe(true);
    expect(grokDialogWhole(pty)!.split('\n')).toEqual(CARD_120.slice(1));
    expect(grokDialogCut(pty)).toBeUndefined();
  });

  it('2, 3. the measured 52-column card is seen, and its shortened path marks it cut', () => {
    const pty = mirrored(atBottom(CARD_52), 52);
    expect(grokDialogOnScreen(pty)).toBe('Allow Edit to /Users/demo/Ta…/essai.txt?');
    expect(dialogOnScreen(pty)).toBe(true);
    expect(grokDialogWhole(pty)!.split('\n')).toEqual(CARD_52.slice(1));
    expect(grokDialogCut(pty)).toMatch(/shortened/);
  });

  it('3. a card that starts on the top row is cut: its top may be past the screen', () => {
    const top = [...CARD_120.slice(1), '', ...Array.from({ length: 25 }, () => '')];
    expect(grokDialogCut(mirrored(top))).toMatch(/top of the screen/);
  });

  it('4. another CLI\'s terminal, and a terminal with no mirror, are never read as grok', () => {
    expect(grokDialogOnScreen(mirrored(atBottom(CARD_120), 120, 'codex'))).toBeUndefined();
    expect(grokDialogOnScreen(undefined)).toBeUndefined();
  });

  it('5. a card answered, quoted without its choices, or without a safe refusal, is no card', () => {
    const answered = [
      '  ◆ Running Write `/Users/demo/Tars-sandbox/grok-mesures/m5/essai.txt`',
      '', '  Worked for 8.2s', '', '  › ', '',
    ];
    expect(grokDialogOnScreen(mirrored(atBottom(answered)))).toBeUndefined();
    expect(dialogOnScreen(mirrored(atBottom(answered)))).toBe(false);
    const quoted = ['  The card says:', ...CARD_120.slice(1, -1)];
    expect(grokDialogOnScreen(mirrored(atBottom(quoted)))).toBeUndefined();
    const noRefusal = CARD_120.filter(row => !row.includes('4 (○)'));
    expect(grokDialogOnScreen(mirrored(atBottom(noRefusal)))).toBeUndefined();
  });
});

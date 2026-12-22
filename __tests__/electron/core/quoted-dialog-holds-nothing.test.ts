import { describe, it, expect, vi } from 'vitest';
import * as os from 'node:os';

/**
 * A dialog quoted in a conversation is not a dialog (2.1.0).
 *
 * On 2026-12-17, from 10:54Z to 11:25Z, Tars held every message sent to the orchestrator, 13 in all, while its field
 * was empty and no dialog was open: its senders were told "That agent's CLI shows a dialog", a Ctrl+C changed nothing,
 * and the end of its terminal dropped all 13. The orchestrator runs claude. At 10:54:02Z it had been sent a note that
 * quoted codex 0.178's approval dialog word for word, its title on one row and its options on the next:
 *   Would you like to run the following command? / Environment: local / Reason: … / $ <commande> /
 *   › 1. Yes, proceed (y) / 2. Yes, and don't ask again for commands that start with … (p) / 3. No, and tell Codex …
 * codexDialogOnScreen read the whole visible screen, of any CLI's terminal, and took a title with an answer under it
 * for codex's dialog. The agent was at rest, so nothing scrolled the quote away: dialogOnScreen said a dialog showed,
 * agentTakesTyping refused every write with `dialog`, and the writer held them all.
 *
 * How it fails, written before the code:
 *  Q1. A claude agent whose screen shows codex's dialog quoted in its conversation, its field empty below, reads as
 *      showing a dialog: every message to it is held.
 *  Q2. A codex agent whose conversation quotes its own dialog, its field under it, reads as showing one.
 *  Q3. The same for agy's permission question quoted in a claude agent's conversation.
 *  Q4. codex's real dialogs, and agy's, are no longer seen in their own terminals: an Enter typed into one answers it.
 *
 * Added with BAC-909 (2.1.1), written before the code:
 *  Q5. A codex agent at rest whose last answer row quotes "Deliver this message to Claude" reads as showing a dialog:
 *      every message to it is held. Claude's held-message dialog is Claude's alone.
 *  Q6. The same when that row quotes "to always deliver" or "Esc to cancel": Claude's dialog footer is Claude's alone.
 *  Q7. agy's permission question drawn as the last rows of another CLI's terminal is taken for agy's dialog: every
 *      message to that other CLI is held. The agy gate must bite.
 *
 * Added after the Audit and QA of #998, written before the fix:
 *  Q8. A codex agent at rest whose last rows quote Claude's AskUserQuestion footer reads as asking it: askQuestionOnScreen
 *      takes it for Claude's own question. The footer must be Claude's terminal's alone.
 */

vi.mock('electron', () => ({ app: { getPath: () => os.tmpdir() } }));

import { attachTerminalMirror, codexDialogOnScreen, agyDialogOnScreen, askQuestionOnScreen, dialogOnScreen } from '../../../electron/core/terminal-mirror';
import type { IPty } from 'node-pty';

function mirrored(rows: string[], cli: string): IPty {
  const data: Array<(chunk: string) => void> = [];
  const pty = {
    onData: (listener: (chunk: string) => void) => { data.push(listener); return { dispose() {} }; },
    onExit: () => ({ dispose() {} }),
    write: vi.fn(), kill: vi.fn(), resize: vi.fn(), pid: 1, process: cli,
  };
  attachTerminalMirror(pty as never, { cols: 120, rows: 30, watchRepaint: false, label: cli, cli } as never);
  for (const listener of data) listener('\x1b[2J\x1b[H' + rows.join('\r\n'));
  return pty as never;
}

/** The orchestrator's screen at rest after the note (its text from the session's transcript, 10:54:02Z), its field empty. */
const CLAUDE_QUOTING_CODEX = [
  ' ▐▛███▜▌   Claude Code v2.1.347',
  '',
  '> Message from agent "Tars-Backend": [Note for information]',
  '  CODEX 0.178 : en mode normal, quand une commande sort du bac à sable, il dessine ce dialogue :',
  '    Would you like to run the following command? / Environment: local / Reason: … / $ <commande> /',
  '    › 1. Yes, proceed (y) / 2. Yes, and don\'t ask again for commands that start with … (p) / 3. No, and tell Codex what to do',
  '  differently (esc)',
  '  Ce que ça veut dire pour #926 :',
  '',
  '⏺ Bien reçu, je le note pour la ligne 7.',
  '',
  '────────────────────────────────────────────────────────────────────────────────────────────────────────────────────────',
  '❯ ',
  '────────────────────────────────────────────────────────────────────────────────────────────────────────────────────────',
  '  ⏵⏵ bypass permissions on (shift+tab to cycle)',
];

/** A codex agent at rest whose conversation quotes its own dialog, its field below. */
const CODEX_QUOTING_ITSELF = [
  ' >_ OpenAI Codex (v0.178.0)',
  '',
  '› Explain what you will show when a command leaves the sandbox.',
  '',
  '• I will show this dialog:',
  '  Would you like to run the following command?',
  '  › 1. Yes, proceed (y)',
  '    3. No, and tell Codex what to do differently (esc)',
  '  and wait for your answer.',
  '',
  '› Ask Codex to do anything',
  '',
  '  100% context left · ? for shortcuts',
];

/** codex 0.178's own dialog before a command outside its sandbox, at the bottom of its screen. */
const CODEX_COMMAND = [
  ' >_ OpenAI Codex (v0.178.0)',
  '',
  '› Run the tests.',
  '',
  '  Would you like to run the following command?',
  '',
  '  Environment: local',
  '  Reason: the tests write outside the workspace',
  '',
  '  $ npm test',
  '',
  '› 1. Yes, proceed (y)',
  '  2. Yes, and don\'t ask again for commands that start with `npm test` (p)',
  '  3. No, and tell Codex what to do differently (esc)',
  '',
  '  Press enter to confirm or esc to cancel',
];

/** A codex terminal at rest whose last answer row quotes one of Claude's held-message phrases. */
const CODEX_QUOTING = (quote: string) => [
  ' >_ OpenAI Codex (v0.178.0)',
  '',
  '› Explain what you will show.',
  '',
  quote,
  '',
  '› Ask Codex to do anything',
  '',
  '  100% context left · ? for shortcuts',
];

/** agy 1.5.32's question before a command (measured 2026-12-16), and the same quoted in a claude agent's conversation. */
const AGY_QUESTION = [
  '──────────────────────────────────────────',
  'Requesting permission for:',
  'npm test',
  '',
  'Allow this command to run?',
  '> 1. Yes',
  '  2. Yes, and always allow npm test',
  '  3. No',
  '↑/↓ Navigate · 1-3 Select',
  'esc to cancel',
];
const CLAUDE_QUOTING_AGY = [
  ' ▐▛███▜▌   Claude Code v2.1.347',
  '',
  '> Message from agent "Tars-Backend": agy draws this:',
  ...AGY_QUESTION.map(row => `  ${row}`),
  '',
  '⏺ Noted.',
  '',
  '────────────────────────────────────────────────────────────────────────────────────────────────────────────────────────',
  '❯ ',
  '────────────────────────────────────────────────────────────────────────────────────────────────────────────────────────',
  '  ⏵⏵ bypass permissions on (shift+tab to cycle)',
];

describe('a dialog quoted in a conversation holds nothing', () => {
  it('Q1: a claude agent showing codex\'s dialog quoted, its field empty, shows no dialog', () => {
    const pty = mirrored(CLAUDE_QUOTING_CODEX, 'claude');
    expect(codexDialogOnScreen(pty)).toBeUndefined();
    expect(dialogOnScreen(pty)).toBe(false);
  });

  it('Q2: a codex agent whose conversation quotes its dialog, its field under it, shows none', () => {
    const pty = mirrored(CODEX_QUOTING_ITSELF, 'codex');
    expect(codexDialogOnScreen(pty)).toBeUndefined();
    expect(dialogOnScreen(pty)).toBe(false);
  });

  it('Q3: agy\'s question quoted in a claude agent\'s conversation is none', () => {
    const pty = mirrored(CLAUDE_QUOTING_AGY, 'claude');
    expect(agyDialogOnScreen(pty)).toBeUndefined();
    expect(dialogOnScreen(pty)).toBe(false);
  });

  it('Q4: codex\'s dialog and agy\'s question in their own terminals are still seen', () => {
    const codex = mirrored(CODEX_COMMAND, 'codex');
    expect(codexDialogOnScreen(codex)).toBe('Would you like to run the following command? $ npm test');
    expect(dialogOnScreen(codex)).toBe(true);
    const agy = mirrored(AGY_QUESTION, 'agy');
    expect(agyDialogOnScreen(agy)).toBe('Allow this command to run? npm test');
    expect(dialogOnScreen(agy)).toBe(true);
  });

  it('Q5: a codex agent at rest quoting "Deliver this message to" shows no dialog', () => {
    const pty = mirrored(CODEX_QUOTING('Deliver this message to Claude'), 'codex');
    expect(dialogOnScreen(pty)).toBe(false);
  });

  it('Q6: a codex agent at rest quoting "to always deliver" or "Esc to cancel" shows no dialog', () => {
    expect(dialogOnScreen(mirrored(CODEX_QUOTING('ctrl+x a to always deliver ›'), 'codex'))).toBe(false);
    expect(dialogOnScreen(mirrored(CODEX_QUOTING('Esc to cancel'), 'codex'))).toBe(false);
  });

  it('Q7: agy\'s question as the bottom rows of another CLI\'s terminal shows no dialog', () => {
    const pty = mirrored(AGY_QUESTION, 'codex');
    expect(agyDialogOnScreen(pty)).toBeUndefined();
    expect(dialogOnScreen(pty)).toBe(false);
  });

  it('Q8: a codex agent at rest quoting Claude\'s AskUserQuestion footer is no question of Claude\'s', () => {
    const codex = mirrored(CODEX_QUOTING('Enter to select · ↑/↓ to navigate · Esc to cancel'), 'codex');
    expect(askQuestionOnScreen(codex)).toBe(false);
    const claude = mirrored([
      ' ▐▛███▜▌   Claude Code v2.1.347',
      '',
      '☐ Which colour?',
      '  1. Blue',
      '  2. Green',
      'Enter to select · ↑/↓ to navigate · Esc to cancel',
    ], 'claude');
    expect(askQuestionOnScreen(claude)).toBe(true);
  });
});

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import type { IPty } from 'node-pty';

/**
 * What a CLI is owed goes in with the first message, whoever types it (BAC-1054).
 *
 * A codex agent started with no task (Start, autostart, a wake, a restart) is owed its role, its team, its rules and its
 * project's memory (oweToFirstMessage). Only a message Tars typed carried them: one a person typed in the window goes
 * through writeHumanInput, which gave nothing, so an agent its owner talked to never learned who it was. The same for
 * every CLI with no SessionStart hook Tars can speak through: opencode, kilo, pi, grok, gemini, amp, agy, qwen.
 *
 * The ways it fails, written before the code:
 *  F1. A message a person types goes out without what the CLI is owed.
 *  F2. It is given twice: with the next message, typed by the person or by Tars; or again after one of Tars's took it.
 *  F3. It goes in as the person's words, or before them, or in a turn of its own: it must follow them, under Tars's
 *      line, before their one Enter.
 *  F4. The Enter goes out in the same burst as the paste: a CLI reads it as a newline, and nothing is sent.
 *  F5. A key typed in that delay is sent with the message, or lost, or goes out of order.
 *  F6. A slash command, a `!` command, a lone Enter, a menu's answer (arrows and Enter, "1" and Enter) or the Enter that
 *      picks a file or a skill in the list under `@src` takes it, breaks, or uses it up.
 *  F7. A long paste, whose text the draft model does not follow, goes out without it.
 *  F8. The caret was moved back into the text: it lands in the middle of the person's sentence.
 *  F9. The CLI has exited: the shell under it is typed the whole text, line by line.
 *  F10. The text and its Enter come in one piece (a panel's own message), or two lines do: the Enter is lost, or the
 *       second line goes with the first.
 *  F11. A dialog opens in the delay: the Enter answers it.
 *  F12. A message of Tars's that waits for the field goes in between the text and its Enter, or never goes.
 *  F14. (the Audit's P2 on #1014, before its fix) a long paste taken back with the keyboard still counts as a message:
 *       the Enter that follows sends the text alone, in a turn nobody asked for.
 *  F15. (the same) a sentence that ends on a price ("it costs $5") is taken for a skill being picked, and goes without it.
 *  F13. A terminal owed nothing is written anything else than the keys.
 */

vi.mock('node-pty', () => ({ spawn: vi.fn() }));
vi.mock('electron', () => ({ BrowserWindow: { getAllWindows: () => [] } }));
vi.mock('../../../electron/utils/broadcast', () => ({ broadcastToAllWindows: vi.fn() }));

import {
  PROGRAMMATIC_SUBMIT_DELAY_MS, TYPING_PAUSE_MS, oweToFirstMessage, rememberTerminalOwner, resetTerminalInput, setCliProbe, setDialogProbe, writeHumanInput, writeProgrammaticInput,
} from '../../../electron/core/pty-manager';

const OWED = '[Tars: you are agent "Ada" (id a-1), worker of project /p.]\n\n## Your role\nYou keep the parser.';
const LINE = 'Message from Tars: ';

let written: string[] = [];
let pty: IPty;

beforeEach(() => {
  vi.useFakeTimers();
  written = [];
  pty = { write: (data: string) => { written.push(data); } } as unknown as IPty;
  rememberTerminalOwner(pty, 'a-1');
  oweToFirstMessage(pty, OWED);
});

afterEach(() => {
  resetTerminalInput(pty);
  setCliProbe(null);
  setDialogProbe(null);
  vi.useRealTimers();
});

const types = (text: string) => { for (const ch of text) writeHumanInput(pty, ch); };
const pastes = (text: string) => writeHumanInput(pty, `\x1b[200~${text}\x1b[201~`);
const settle = () => vi.advanceTimersByTime(PROGRAMMATIC_SUBMIT_DELAY_MS);
const later = () => vi.advanceTimersByTime(TYPING_PAUSE_MS * 4 + PROGRAMMATIC_SUBMIT_DELAY_MS + 5000);
/** What the CLI was sent, one entry a submission, the paste markers out: a CR inside a paste is a line of it. */
const sent = () => {
  const out: string[] = [];
  let field = '';
  let paste = false;
  for (const piece of written.join('').split(/(\x1b\[20[01]~|\r)/)) {
    if (piece === '\x1b[200~') paste = true;
    else if (piece === '\x1b[201~') paste = false;
    else if (piece === '\r' && !paste) { out.push(field); field = ''; } else field += piece;
  }
  return { out, field };
};
const times = (text: string) => text.split('You keep the parser.').length - 1;

describe('the first message a person types into a CLI that is owed its start', () => {
  it('F1, F3. carries it after their words, under Tars\'s line, before their one Enter', () => {
    types('bonjour');
    writeHumanInput(pty, '\r');
    settle();
    expect(sent().out).toEqual([`bonjour\n\n${LINE}\n${OWED}`]);
    expect(sent().field).toBe('');
  });

  it('F2. carries it once: not the next one typed, nor the next of Tars\'s', () => {
    types('one'); writeHumanInput(pty, '\r'); settle();
    types('two'); writeHumanInput(pty, '\r'); later();
    writeProgrammaticInput(pty, 'three', true, { agentId: 'a-1', from: 'Lead', sender: { kind: 'agent', id: 'lead', name: 'Lead' } }); later();
    expect(sent().out).toHaveLength(3);
    expect(sent().out[1]).toBe('two');
    expect(times(written.join(''))).toBe(1);
  });

  it('F2. nothing more after a message of Tars\'s took it', () => {
    writeProgrammaticInput(pty, 'a task', true, { agentId: 'a-1', from: 'Lead', sender: { kind: 'agent', id: 'lead', name: 'Lead' } }); later();
    types('and this'); writeHumanInput(pty, '\r'); later();
    expect(sent().out[1]).toBe('and this');
    expect(times(written.join(''))).toBe(1);
  });

  it('F4, F5. its Enter trails the paste, and the keys typed meanwhile come after it, in order', () => {
    types('bonjour');
    writeHumanInput(pty, '\r');
    types('next');
    expect(sent().out).toEqual([]);
    vi.advanceTimersByTime(PROGRAMMATIC_SUBMIT_DELAY_MS - 1);
    expect(sent().out).toEqual([]);
    vi.advanceTimersByTime(1);
    expect(sent().out).toHaveLength(1);
    expect(sent().out[0]).not.toContain('next');
    expect(sent().field).toBe('next');
  });

  it.each([
    ['a slash command', ['/', 'm', 'o', 'd', 'e', 'l', '\r']],
    ['a slash command with words', [...'/rename the parser', '\r']],
    ['a shell command', [...'!git status', '\r']],
    ['a lone Enter', ['\r']],
    ['arrows in a menu', ['\x1b[B', '\r']],
    ['a digit in a menu', ['1', '\r']],
    ['a file picked in the list', [...'read @src/ma', '\r']],
    ['a skill picked in the list', [...'$pars', '\r']],
  ])('F6. %s goes out as it was typed, and the message after it carries it', (_name, keys) => {
    for (const k of keys) writeHumanInput(pty, k);
    settle();
    expect(written.join('')).toBe(keys.join(''));
    types('bonjour'); writeHumanInput(pty, '\r'); settle();
    expect(times(written.join(''))).toBe(1);
    expect(sent().out.at(-1)).toContain(`bonjour\n\n${LINE}`);
  });

  it('F6. the Enter that sends a message whose end was picked in the list carries it', () => {
    types('read @src/ma'); writeHumanInput(pty, '\r'); writeHumanInput(pty, '\r'); settle();
    expect(times(written.join(''))).toBe(1);
  });

  it('F6. a path at the start is no command', () => {
    types('/p/src/main.ts fails'); writeHumanInput(pty, '\r'); settle();
    expect(times(sent().out[0])).toBe(1);
  });

  it('F7. a long paste carries it', () => {
    const brief = Array.from({ length: 60 }, (_, i) => `line ${i} of the brief, long enough to fold`).join('\r');
    pastes(brief); writeHumanInput(pty, '\r'); settle();
    expect(sent().out).toHaveLength(1);
    expect(sent().out[0].startsWith('line 0')).toBe(true);
    expect(times(sent().out[0])).toBe(1);
  });

  it('F7. a long paste that is a command does not', () => {
    pastes(`/review ${'x'.repeat(2000)}`); writeHumanInput(pty, '\r'); settle();
    expect(times(written.join(''))).toBe(0);
  });

  it.each([['Backspace', '\x7f'], ['Delete', '\x1b[3~'], ['Ctrl+U', '\x15'], ['Ctrl+W', '\x17']])('F14. a long paste taken back with %s is no message, and the next one carries it', (_name, key) => {
    pastes('a line of a brief that folds. '.repeat(60)); writeHumanInput(pty, key); writeHumanInput(pty, '\r'); settle();
    expect(times(written.join(''))).toBe(0);
    types('bonjour'); writeHumanInput(pty, '\r'); settle();
    expect(times(written.join(''))).toBe(1);
    expect(sent().out.at(-1)).toContain(`bonjour\n\n${LINE}`);
  });

  it('F14. what is typed after it was taken back is a message', () => {
    pastes('a line of a brief that folds. '.repeat(60)); writeHumanInput(pty, '\x7f'); types('bonjour'); writeHumanInput(pty, '\r'); settle();
    expect(times(written.join(''))).toBe(1);
  });

  it('F14. a long command that was edited is still a command', () => {
    pastes(`/review ${'x'.repeat(2000)}`); writeHumanInput(pty, '\x7f'); types('now'); writeHumanInput(pty, '\r'); settle();
    expect(times(written.join(''))).toBe(0);
  });

  it('F15. a sentence that ends on a price carries it', () => {
    types('it costs $5'); writeHumanInput(pty, '\r'); settle();
    expect(times(sent().out[0])).toBe(1);
  });

  it('F8. the caret goes back to the end first, over the characters a person sees', () => {
    types('go 👩‍💻é!');
    for (let i = 0; i < 3; i++) writeHumanInput(pty, '\x1b[D');
    written = [];
    writeHumanInput(pty, '\r'); settle();
    const stream = written.join('');
    expect(stream.slice(0, stream.indexOf('\x1b[200~'))).toMatch(/^(\x1b\[C)+$/);
    expect(times(stream)).toBe(1);
  });

  it('F9. a shell whose CLI has exited is typed only the keys', () => {
    setCliProbe(() => false);
    types('git status'); writeHumanInput(pty, '\r'); later();
    expect(written.join('')).toBe('git status\r');
  });

  it('F10. text and Enter in one piece, and the line after it, keep their order', () => {
    writeHumanInput(pty, 'first\rsecond\r');
    later();
    expect(sent().out).toHaveLength(2);
    expect(sent().out[0]).toBe(`first\n\n${LINE}\n${OWED}`);
    expect(sent().out[1]).toBe('second');
  });

  it('F11. a dialog that opens in the delay is not answered by the Enter', () => {
    let open = false;
    setDialogProbe(() => open);
    types('bonjour'); writeHumanInput(pty, '\r');
    open = true;
    later();
    expect(sent().out).toEqual([]);
    open = false;
    later();
    expect(sent().out).toHaveLength(1);
  });

  it('F12. a message of Tars\'s waits for that Enter, then goes in alone', () => {
    types('bonjour');
    writeProgrammaticInput(pty, 'a note', true, { agentId: 'a-1', from: 'Tars', sender: { kind: 'tars' } });
    writeHumanInput(pty, '\r');
    later();
    expect(sent().out).toHaveLength(2);
    expect(sent().out[0]).toBe(`bonjour\n\n${LINE}\n${OWED}`);
    expect(sent().out[1]).toBe(`${LINE}\na note`);
  });

  it('F13. a CLI owed nothing gets the keys and nothing else, at once', () => {
    oweToFirstMessage(pty, '');
    types('bonjour'); writeHumanInput(pty, '\r');
    expect(written.join('')).toBe('bonjour\r');
  });
});

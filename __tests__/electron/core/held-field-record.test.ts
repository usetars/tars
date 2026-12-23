import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import type { IPty } from 'node-pty';

/**
 * What held a message is said while it waits, and can be known afterwards (BAC-1149).
 *
 * How it can fail, written before the code:
 *  1. The reason given is not the one that holds: typing, a text left there, a field Tars cannot follow, Tars's own
 *     writing of another message, or a turn that may hide a dialog.
 *  2. A free field, or a terminal nobody touched, is given a reason.
 *  3. A wait leaves no record, or several; or a message that never waited leaves one.
 *  4. The record holds the text, or any part of it.
 *  5. Its start, its end, its reasons, its number of messages or the length of the text are wrong. A length is given for
 *     a text Tars lost track of.
 *  6. What ended it is wrong: the text sent, cleared, erased, a prompt submitted, the pause alone, the messages taken
 *     back, the terminal's end.
 *  7. A recorder that throws stops the message.
 */

vi.mock('node-pty', () => ({ spawn: vi.fn() }));
vi.mock('electron', () => ({ BrowserWindow: { getAllWindows: () => [] } }));
vi.mock('../../../electron/utils/broadcast', () => ({ broadcastToAllWindows: vi.fn() }));

import {
  DIALOG_HOLD_ALERT_MS, FIELD_PROBE_MS, TYPING_PAUSE_MS, heldBy, noteSubmitted, rememberTerminalOwner, resetTerminalInput,
  setDialogProbe, setFieldProbe, setHeldDialogAlert, setHeldWaitRecorder, setRestOnlyProbe, terminalExited, withdrawWaiting,
  writeHumanInput, writeProgrammaticInput, type HeldWait,
} from '../../../electron/core/pty-manager';

const DRAFT = 'my secret draft';
let written: string[];
let pty: IPty;
let waits: HeldWait[];

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date('2026-12-23T12:00:00Z'));
  written = [];
  waits = [];
  pty = { write: (data: string) => { written.push(data); } } as unknown as IPty;
  rememberTerminalOwner(pty, 'a-1');
  setFieldProbe(() => undefined);
  setHeldWaitRecorder(wait => { waits.push(wait); });
});

afterEach(() => {
  setHeldWaitRecorder(null);
  setHeldDialogAlert(null);
  setDialogProbe(null);
  setRestOnlyProbe(null);
  setFieldProbe(null);
  resetTerminalInput(pty);
  vi.useRealTimers();
});

const types = (text: string) => { for (const key of text) writeHumanInput(pty, key); };
const send = (text: string, taskRef?: string) => writeProgrammaticInput(pty, text, true, { agentId: 'a-1', from: 'Lead', taskRef });
const settle = () => vi.advanceTimersByTime(TYPING_PAUSE_MS * 3);

describe('why a message is held', () => {
  it('1. somebody types, then a text is left there', () => {
    types('abc');
    send('one');
    expect(heldBy(pty)).toBe('typing');
    vi.advanceTimersByTime(TYPING_PAUSE_MS);
    expect(heldBy(pty)).toBe('draft');
  });

  it('1. a key Tars cannot follow, or a command that may have opened a panel', () => {
    writeHumanInput(pty, '\x1b[A');
    vi.advanceTimersByTime(TYPING_PAUSE_MS);
    expect(heldBy(pty)).toBe('unsure');
    writeHumanInput(pty, '\x03');
    types('/model\r');
    vi.advanceTimersByTime(TYPING_PAUSE_MS);
    expect(heldBy(pty)).toBe('unsure');
  });

  it('1. Tars is typing another message in', () => {
    expect(send('one')).toBe('written');
    expect(send('two')).toBe('held');
    expect(heldBy(pty)).toBe('writing');
  });

  it('1. a turn that may hide a dialog, whatever the field holds', () => {
    types('abc');
    setRestOnlyProbe(() => true);
    expect(heldBy(pty)).toBe('turn');
  });

  it('2. nothing holds a free field, nor a terminal nobody touched', () => {
    expect(heldBy(pty)).toBeUndefined();
    types('a');
    writeHumanInput(pty, '\x7f');
    vi.advanceTimersByTime(TYPING_PAUSE_MS);
    expect(heldBy(pty)).toBeUndefined();
  });
});

describe('the record of a wait', () => {
  it('3, 4, 5, 6. one for a wait, with its reasons, its times and the length of the text, never the text', () => {
    setHeldDialogAlert(() => undefined);
    types(DRAFT);
    vi.advanceTimersByTime(1_000);
    send('one');
    send('two');
    vi.advanceTimersByTime(DIALOG_HOLD_ALERT_MS * 2);
    expect(waits).toEqual([]);
    const clearedAt = Date.now();
    writeHumanInput(pty, '\x03');
    settle();
    expect(waits).toEqual([{
      agentId: 'a-1', since: Date.parse('2026-12-23T12:00:01Z'), until: clearedAt + TYPING_PAUSE_MS,
      by: ['typing', 'draft'], messages: 2, fieldChars: DRAFT.length, end: 'cleared', told: true,
    }]);
    expect(JSON.stringify(waits)).not.toContain('secret');
  });

  it('3. none for a message that goes straight in', () => {
    send('one');
    send('two');
    settle();
    expect(waits).toEqual([]);
  });

  it('5. gives no length for a text Tars lost track of', () => {
    types(DRAFT);
    writeHumanInput(pty, '\x1b[A');
    send('one');
    settle();
    writeHumanInput(pty, '\x03');
    settle();
    expect(waits).toMatchObject([{ by: ['typing', 'unsure'], fieldChars: null, end: 'cleared', told: false }]);
  });

  it.each([
    ['sent', () => writeHumanInput(pty, '\r')],
    ['cleared', () => writeHumanInput(pty, '\x03')],
    ['erased', () => { for (let i = 0; i < DRAFT.length; i++) writeHumanInput(pty, '\x7f'); }],
  ])('6. the text was %s', (end, act) => {
    types(DRAFT);
    send('one');
    settle();
    act();
    // Left and right again in the empty field: they are not what freed it.
    writeHumanInput(pty, '\x1b[D');
    settle();
    expect(waits.map(wait => wait.end)).toEqual([end]);
  });

  it('6. a prompt was submitted, for a text Tars lost track of', () => {
    types(DRAFT);
    writeHumanInput(pty, '\x1b[A');
    send('one');
    settle();
    writeHumanInput(pty, '\r');
    noteSubmitted(pty);
    settle();
    expect(waits.map(wait => wait.end)).toEqual(['submitted']);
  });

  it('6. the pause alone, when no text was ever there', () => {
    writeHumanInput(pty, '\x1b[D');
    send('one');
    settle();
    expect(waits).toMatchObject([{ by: ['typing'], fieldChars: 0, end: 'pause' }]);
  });

  it('6. the messages were taken back, or the terminal ended', () => {
    types(DRAFT);
    send('one', 't-1');
    settle();
    withdrawWaiting(pty, 't-1');
    expect(waits.map(wait => wait.end)).toEqual(['withdrawn']);
    send('two');
    vi.advanceTimersByTime(FIELD_PROBE_MS);
    terminalExited(pty);
    expect(waits.map(wait => wait.end)).toEqual(['withdrawn', 'terminal-ended']);
  });

  it('7. a recorder that throws stops nothing', () => {
    setHeldWaitRecorder(() => { throw new Error('no disk'); });
    types('a');
    send('one');
    writeHumanInput(pty, '\x03');
    settle();
    expect(written.some(piece => piece.includes('one'))).toBe(true);
    expect(written.at(-1)).toBe('\r');
  });
});

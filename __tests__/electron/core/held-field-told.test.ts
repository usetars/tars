import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import type { IPty } from 'node-pty';

/**
 * A message held by what a terminal's field holds: the person is told once, and their draft is left whole (BAC-1149).
 *
 * The CLI is a stand-in with a field of its own: what is really in it is known here, whatever Tars's draft model says.
 *
 * How it can fail, written before the fix:
 *  1. A draft holds messages and nobody tells the person.
 *  2. They are told more than once for one wait, or told while they type.
 *  3. The next wait's own alert never comes, or comes with the first one's time.
 *  4. The messages are taken back (their request was cancelled), and the next wait inherits the time of theirs.
 *  5. A real draft is written into, or submitted, by Tars.
 *  6. Emptying the field does not let everything in, in order, at the typing pause.
 *  7. A dialog's alert says the field holds the message, or the field's says a dialog does.
 *
 * On the code before the fix: 1, 2, 3, 4 and 7 red; 5 and 6 (the wait as it was measured, five messages through a turn
 * the CLI opened by itself) green, and they stay so.
 */

vi.mock('node-pty', () => ({ spawn: vi.fn() }));
vi.mock('electron', () => ({ BrowserWindow: { getAllWindows: () => [] } }));
vi.mock('../../../electron/utils/broadcast', () => ({ broadcastToAllWindows: vi.fn() }));

import {
  DIALOG_HOLD_ALERT_MS, FIELD_PROBE_MS, PROGRAMMATIC_SUBMIT_DELAY_MS, TYPING_PAUSE_MS, noteSubmitted, rememberTerminalOwner,
  resetTerminalInput, setDialogProbe, setFieldProbe, setHeldDialogAlert, withdrawWaiting, writeHumanInput, writeProgrammaticInput,
} from '../../../electron/core/pty-manager';

/** The stand-in: a field, and what it was sent. */
class FakeClaude {
  field = '';
  submitted: string[] = [];

  readonly pty = { write: (data: string) => { this.read(data); } } as unknown as IPty;

  private read(data: string): void {
    // A paste is text, whatever it holds.
    const paste = /^\x1b\[200~([\s\S]*?)\x1b\[201~/.exec(data);
    if (paste) { this.field += paste[1]; this.read(data.slice(paste[0].length)); return; }
    if (!data) return;
    // A mouse report moves the caret, and writes nothing.
    const mouse = /^\x1b\[<[\d;]*[Mm]/.exec(data);
    if (mouse) { this.read(data.slice(mouse[0].length)); return; }
    const key = data[0];
    if (key === '\r') {
      if (this.field) this.submitted.push(this.field);
      this.field = '';
    } else if (key === '\x03') this.field = '';
    else if (key === '\x7f') this.field = this.field.slice(0, -1);
    else if (key >= ' ') this.field += key;
    this.read(data.slice(1));
  }
}

const DRAFT = 'a draft left there';
let cli: FakeClaude;
let dialog: boolean;
let alert: ReturnType<typeof vi.fn>;

beforeEach(() => {
  vi.useFakeTimers();
  cli = new FakeClaude();
  dialog = false;
  alert = vi.fn();
  rememberTerminalOwner(cli.pty, 'a-1');
  setDialogProbe(() => dialog);
  // No local command ran: nothing but the keys speaks of the field.
  setFieldProbe(() => undefined);
  setHeldDialogAlert(alert);
});

afterEach(() => {
  setHeldDialogAlert(null);
  setDialogProbe(null);
  setFieldProbe(null);
  resetTerminalInput(cli.pty);
  vi.useRealTimers();
});

const types = (text: string) => { for (const key of text) writeHumanInput(cli.pty, key); };
const send = (text: string, taskRef?: string) => writeProgrammaticInput(cli.pty, text, true, { agentId: 'a-1', from: 'Lead', taskRef });
const settle = () => vi.advanceTimersByTime(TYPING_PAUSE_MS * 2 + PROGRAMMATIC_SUBMIT_DELAY_MS * 10);

describe('messages held by what the field holds', () => {
  it('1, 2. tells the person once when a draft they left holds messages', () => {
    types(DRAFT);
    send('one');
    send('two');
    vi.advanceTimersByTime(DIALOG_HOLD_ALERT_MS - 1);
    expect(alert).not.toHaveBeenCalled();
    vi.advanceTimersByTime(FIELD_PROBE_MS * 2);
    expect(alert).toHaveBeenCalledTimes(1);
    expect(alert).toHaveBeenCalledWith('a-1', 2, expect.any(Number), 'draft');
    vi.advanceTimersByTime(DIALOG_HOLD_ALERT_MS * 5);
    expect(alert).toHaveBeenCalledTimes(1);
    expect(cli.field).toBe(DRAFT);
  });

  it('1. says it cannot tell when the draft is one the keys lost track of', () => {
    types(DRAFT);
    writeHumanInput(cli.pty, '\x1b[<0;9;2M');
    send('one');
    vi.advanceTimersByTime(DIALOG_HOLD_ALERT_MS + FIELD_PROBE_MS * 2);
    expect(alert).toHaveBeenCalledTimes(1);
    expect(alert).toHaveBeenCalledWith('a-1', 1, expect.any(Number), 'unsure');
  });

  it('2. says nothing to somebody who types, however long, and tells them once they have left it', () => {
    send('zero');
    settle();
    types('a');
    send('one');
    for (let typed = 0; typed < DIALOG_HOLD_ALERT_MS * 2; typed += 10_000) {
      vi.advanceTimersByTime(10_000);
      types('a');
    }
    expect(alert).not.toHaveBeenCalled();
    vi.advanceTimersByTime(DIALOG_HOLD_ALERT_MS + FIELD_PROBE_MS * 2);
    expect(alert).toHaveBeenCalledTimes(1);
  });

  it('3. gives the next wait its own time and its own alert', () => {
    for (const nth of [1, 2]) {
      types(DRAFT);
      send(`wait ${nth}`);
      vi.advanceTimersByTime(DIALOG_HOLD_ALERT_MS - FIELD_PROBE_MS);
      expect(alert).toHaveBeenCalledTimes(nth - 1);
      vi.advanceTimersByTime(FIELD_PROBE_MS * 3);
      expect(alert).toHaveBeenCalledTimes(nth);
      expect(alert.mock.calls[nth - 1][2]).toBeLessThan(DIALOG_HOLD_ALERT_MS + FIELD_PROBE_MS * 3);
      writeHumanInput(cli.pty, '\x03');
      settle();
      expect(cli.submitted).toHaveLength(nth);
    }
  });

  it('4. forgets the time of messages that were taken back', () => {
    types(DRAFT);
    send('one', 't-1');
    vi.advanceTimersByTime(DIALOG_HOLD_ALERT_MS - FIELD_PROBE_MS * 5);
    expect(withdrawWaiting(cli.pty, 't-1')).toBe(1);
    vi.advanceTimersByTime(DIALOG_HOLD_ALERT_MS);
    send('two');
    vi.advanceTimersByTime(DIALOG_HOLD_ALERT_MS - FIELD_PROBE_MS);
    expect(alert).not.toHaveBeenCalled();
    vi.advanceTimersByTime(FIELD_PROBE_MS * 3);
    expect(alert).toHaveBeenCalledTimes(1);
  });

  it('5, 6. leaves a real draft whole through a turn the CLI opened, then lets everything in, in order, once it is cleared', () => {
    types(DRAFT);
    for (const text of ['one', 'two', 'three', 'four']) send(text);
    settle();
    // A prompt the CLI submits by itself, as a scheduled task does: the hook is the same, the field is not touched.
    noteSubmitted(cli.pty);
    send('five');
    vi.advanceTimersByTime(30 * 60_000);
    expect(cli.submitted).toEqual([]);
    expect(cli.field).toBe(DRAFT);

    writeHumanInput(cli.pty, '\x03');
    vi.advanceTimersByTime(TYPING_PAUSE_MS - 1);
    expect(cli.submitted).toEqual([]);
    settle();
    expect(cli.submitted.map(text => /one|two|three|four|five/.exec(text)?.[0])).toEqual(['one', 'two', 'three', 'four', 'five']);
  });

  it('7. names the dialog while one is open, and the draft that holds the message once it is answered', () => {
    types(DRAFT);
    dialog = true;
    send('one');
    vi.advanceTimersByTime(DIALOG_HOLD_ALERT_MS + FIELD_PROBE_MS);
    expect(alert.mock.calls.map(call => call[3])).toEqual([undefined]);
    dialog = false;
    vi.advanceTimersByTime(DIALOG_HOLD_ALERT_MS + FIELD_PROBE_MS * 3);
    expect(alert.mock.calls.map(call => call[3])).toEqual([undefined, 'draft']);
  });
});

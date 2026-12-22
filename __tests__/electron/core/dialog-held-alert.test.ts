import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import type { IPty } from 'node-pty';

/**
 * A message Tars has pasted, whose Enter is held behind a dialog, must not wait in silence for hours (BAC-1092).
 *
 * How it fails, written before the code:
 * 1. A dialog opens in the 300 ms delay and stays open: Tars never tells the person after DIALOG_HOLD_ALERT_MS.
 * 2. The alert repeats on every FIELD_PROBE_MS while the dialog stays open.
 * 3. A message queued before its paste, behind an open dialog, is not alerted, or is counted wrong.
 * 4. A dialog that closes before the limit alerts anyway.
 * 5. Once the held message goes in, a later dialog-held message is not alerted again.
 */

vi.mock('node-pty', () => ({ spawn: vi.fn() }));
vi.mock('electron', () => ({ BrowserWindow: { getAllWindows: () => [] } }));
vi.mock('../../../electron/utils/broadcast', () => ({ broadcastToAllWindows: vi.fn() }));

import {
  DIALOG_HOLD_ALERT_MS, FIELD_PROBE_MS, PROGRAMMATIC_SUBMIT_DELAY_MS,
  rememberTerminalOwner, resetTerminalInput, setDialogProbe, setHeldDialogAlert, writeProgrammaticInput,
} from '../../../electron/core/pty-manager';

let written: string[];
let pty: IPty;
let open: boolean;
let alert: ReturnType<typeof vi.fn>;

beforeEach(() => {
  vi.useFakeTimers();
  written = [];
  open = false;
  alert = vi.fn();
  pty = { write: (data: string) => { written.push(data); } } as unknown as IPty;
  rememberTerminalOwner(pty, 'a-1');
  setDialogProbe(() => open);
  setHeldDialogAlert(alert);
});

afterEach(() => {
  setHeldDialogAlert(null);
  setDialogProbe(null);
  resetTerminalInput(pty);
  vi.useRealTimers();
});

describe('a message held behind a dialog', () => {
  it('1, 2. alerts once when a pasted message waits past the limit', () => {
    writeProgrammaticInput(pty, 'note', true, { agentId: 'a-1', from: 'Tars' });
    open = true;
    vi.advanceTimersByTime(PROGRAMMATIC_SUBMIT_DELAY_MS);
    vi.advanceTimersByTime(DIALOG_HOLD_ALERT_MS - 1);
    expect(alert).not.toHaveBeenCalled();
    vi.advanceTimersByTime(1);
    expect(alert).toHaveBeenCalledTimes(1);
    expect(alert).toHaveBeenCalledWith('a-1', 1, DIALOG_HOLD_ALERT_MS);
    vi.advanceTimersByTime(FIELD_PROBE_MS * 10);
    expect(alert).toHaveBeenCalledTimes(1);
  });

  it('3. alerts for messages queued behind a dialog, counting them all', () => {
    open = true;
    writeProgrammaticInput(pty, 'one', true, { agentId: 'a-1', from: 'Tars' });
    writeProgrammaticInput(pty, 'two', true, { agentId: 'a-1', from: 'Tars' });
    vi.advanceTimersByTime(DIALOG_HOLD_ALERT_MS);
    expect(alert).toHaveBeenCalledTimes(1);
    expect(alert).toHaveBeenCalledWith('a-1', 2, DIALOG_HOLD_ALERT_MS);
  });

  it('4. a dialog that closes before the limit does not alert, and the message goes in', () => {
    writeProgrammaticInput(pty, 'note', true, { agentId: 'a-1', from: 'Tars' });
    open = true;
    vi.advanceTimersByTime(PROGRAMMATIC_SUBMIT_DELAY_MS + DIALOG_HOLD_ALERT_MS - FIELD_PROBE_MS);
    open = false;
    vi.advanceTimersByTime(FIELD_PROBE_MS + PROGRAMMATIC_SUBMIT_DELAY_MS);
    expect(alert).not.toHaveBeenCalled();
    expect(written.at(-1)).toBe('\r');
  });

  it('5. after the held message goes in, a later dialog-held message alerts again', () => {
    writeProgrammaticInput(pty, 'first', true, { agentId: 'a-1', from: 'Tars' });
    open = true;
    vi.advanceTimersByTime(PROGRAMMATIC_SUBMIT_DELAY_MS + DIALOG_HOLD_ALERT_MS);
    expect(alert).toHaveBeenCalledTimes(1);
    open = false;
    vi.advanceTimersByTime(FIELD_PROBE_MS + PROGRAMMATIC_SUBMIT_DELAY_MS);
    open = true;
    writeProgrammaticInput(pty, 'second', true, { agentId: 'a-1', from: 'Tars' });
    vi.advanceTimersByTime(PROGRAMMATIC_SUBMIT_DELAY_MS + DIALOG_HOLD_ALERT_MS);
    expect(alert).toHaveBeenCalledTimes(2);
  });
});

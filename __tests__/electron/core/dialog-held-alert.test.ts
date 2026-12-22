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
 * 6. (the Audit's F1 on #1033) The dialog closes but a draft still holds the message, or the queue is dropped because
 *    the CLI stopped: the next dialog inherits the first one's time, and alerts at once with a wrong number of minutes,
 *    or never alerts.
 * 7. The E2E delay (DOROTHY_DIALOG_HOLD_ALERT_MS) is read outside DOROTHY_E2E, or takes a value that is no delay.
 */

vi.mock('node-pty', () => ({ spawn: vi.fn() }));
vi.mock('electron', () => ({ BrowserWindow: { getAllWindows: () => [] } }));
vi.mock('../../../electron/utils/broadcast', () => ({ broadcastToAllWindows: vi.fn() }));

import {
  DIALOG_HOLD_ALERT_MS, FIELD_PROBE_MS, PROGRAMMATIC_SUBMIT_DELAY_MS, dialogHoldAlertMs, writeHumanInput,
  rememberTerminalOwner, resetTerminalInput, setDialogProbe, setFieldProbe, setHeldDialogAlert, writeProgrammaticInput,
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
  setFieldProbe(null);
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

  it('6. a dialog that closes over a draft gives the next one its own time, and its own alert', () => {
    // As main.ts sets it: with it, a message behind a draft is looked at again every FIELD_PROBE_MS.
    setFieldProbe(() => undefined);
    writeHumanInput(pty, 'half a sentence');
    open = true;
    writeProgrammaticInput(pty, 'note', true, { agentId: 'a-1', from: 'Tars' });
    vi.advanceTimersByTime(DIALOG_HOLD_ALERT_MS);
    expect(alert).toHaveBeenCalledTimes(1);
    // Answered: the draft holds the message now, and no Enter goes.
    open = false;
    vi.advanceTimersByTime(FIELD_PROBE_MS * 60);
    expect(written).not.toContain('\r');
    // Another dialog, much later.
    open = true;
    vi.advanceTimersByTime(FIELD_PROBE_MS * 2);
    expect(alert).toHaveBeenCalledTimes(1);
    vi.advanceTimersByTime(DIALOG_HOLD_ALERT_MS);
    expect(alert).toHaveBeenCalledTimes(2);
    const [, , heldMs] = alert.mock.calls[1] as [string, number, number];
    expect(heldMs).toBeLessThan(DIALOG_HOLD_ALERT_MS + FIELD_PROBE_MS * 2);
  });

  it('7. the E2E delay is read under DOROTHY_E2E only, and never below 200 ms', () => {
    const ms = (value: string | undefined, e2e = '1') => dialogHoldAlertMs({ DOROTHY_E2E: e2e, DOROTHY_DIALOG_HOLD_ALERT_MS: value });
    expect(ms('1000')).toBe(1000);
    for (const bad of [undefined, '', ' ', '199', 'soon', '-1', 'Infinity']) expect(ms(bad)).toBe(DIALOG_HOLD_ALERT_MS);
    expect(ms('1000', '0')).toBe(DIALOG_HOLD_ALERT_MS);
  });
});

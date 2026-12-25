import { describe, it, expect, vi } from 'vitest';

/**
 * The terminal's input held while Tars types a lead's answer into a CLI's dialog (BAC-906, the Audit's M3 on #926;
 * core/pty-manager.ts holdForAnswer, services/screen-questions.ts).
 *
 * Every key a person types into an agent's terminal comes through writeHumanInput, and a key typed while a dialog is
 * open goes straight to the dialog. A key landing between Tars's read of the dialog and the keys it types could answer
 * that dialog and let codex draw another, into which Tars's key would then go. How it fails, written before the code:
 * 1. a key from the window is written while the answer is typed, a dialog open or not;
 * 2. a held key is lost, or written out of order, or before the hold ends;
 * 3. two answers hold one terminal at once;
 * 4. the time since the window's last key counts the keys held, so that a person typing on keeps Tars waiting for ever;
 * 5. a raw write to the terminal by its id (pty:write) passes the hold.
 * And from the Audit's N1 on #926, written before the code:
 * 6. once Tars typed a key, the keys held are written after it, into what the CLI shows next (codex's next queued
 *    dialog, where a held "1" says yes to a command nobody saw, or its field once the turn ended): they are dropped,
 *    and how many is returned, for the person to be told. When Tars typed nothing, they are written in order (2).
 * And when the person last answered at the terminal (windowKeyAt), written before the code:
 * 7. a key, a click or a raw write from the window is not counted, a dialog open or not; or a report of the terminal's
 *    own (focus, the wheel, a reply) is, or a key still held is.
 */

vi.mock('node-pty', () => ({ spawn: vi.fn() }));
vi.mock('electron', () => ({ app: { getPath: () => '/nowhere', getAppPath: () => process.cwd() }, BrowserWindow: { getAllWindows: () => [] } }));
vi.mock('../../../electron/utils/broadcast', () => ({ broadcastToAllWindows: vi.fn() }));
vi.mock('../../../electron/utils/agents-tick', () => ({ scheduleTick: vi.fn() }));

import { holdForAnswer, writeHumanInput, writeWindowRaw, rememberTerminalOwner, resetTerminalInput, setDialogProbe, windowKeyAt } from '../../../electron/core/pty-manager';

function fake(): { pty: never; written: string[] } {
  const written: string[] = [];
  const pty = { write: (d: string) => { written.push(d); }, onData: () => ({ dispose() {} }), onExit: () => ({ dispose() {} }), pid: 7, process: 'codex' };
  return { pty: pty as never, written };
}

describe('while an answer is typed', () => {
  it('1, 2. the window\'s keys are held, then written in order once the answer is done', () => {
    const { pty, written } = fake();
    const hold = holdForAnswer(pty)!;
    expect(hold).toBeDefined();
    writeHumanInput(pty, 'a');
    writeHumanInput(pty, '\r');
    expect(written).toEqual([]);
    expect(hold.release(false)).toBe(0);
    expect(written.join('')).toBe('a\r');
    writeHumanInput(pty, 'b');
    expect(written.join('')).toBe('a\rb');
    resetTerminalInput(pty);
  });

  it('3. one answer at a time', () => {
    const { pty } = fake();
    const hold = holdForAnswer(pty)!;
    expect(holdForAnswer(pty)).toBeUndefined();
    hold.release(false);
    expect(holdForAnswer(pty)).toBeDefined();
    resetTerminalInput(pty);
  });

  it('4. the quiet time counts only the keys written, never the ones held', () => {
    vi.useFakeTimers();
    try {
      const { pty } = fake();
      vi.setSystemTime(10_000);
      writeHumanInput(pty, 'x');
      vi.setSystemTime(10_300);
      const hold = holdForAnswer(pty)!;
      expect(hold.quietFor()).toBe(300);
      vi.setSystemTime(11_000);
      writeHumanInput(pty, 'y');
      expect(hold.quietFor()).toBe(1000);
      hold.release(false);
      resetTerminalInput(pty);
    } finally {
      vi.useRealTimers();
    }
  });

  it('5. a raw write by the terminal\'s id waits for the answer too', () => {
    const { pty, written } = fake();
    const hold = holdForAnswer(pty)!;
    writeWindowRaw(pty, 'raw');
    expect(written).toEqual([]);
    hold.release(false);
    expect(written.join('')).toContain('raw');
    resetTerminalInput(pty);
  });

  it('6. once Tars typed, the keys held are dropped and counted, never written; the terminal is free again', () => {
    const { pty, written } = fake();
    const hold = holdForAnswer(pty)!;
    writeHumanInput(pty, '1');
    writeWindowRaw(pty, 'x');
    writeHumanInput(pty, '\r');
    expect(hold.release(true)).toBe(3);
    expect(written).toEqual([]);
    writeHumanInput(pty, 'b');
    expect(written.join('')).toBe('b');
    resetTerminalInput(pty);
  });
});

describe('when the window last typed into a terminal', () => {
  it.each([['no dialog', false], ['a dialog open', true]])('7. a key, a click, a raw write, and no report: %s', (_what, open) => {
    vi.useFakeTimers();
    setDialogProbe(() => open);
    try {
      const { pty } = fake();
      if (open) rememberTerminalOwner(pty, 'cx');
      expect(windowKeyAt(pty)).toBe(0);
      const at = (time: number, write: () => void) => { vi.setSystemTime(time); write(); return windowKeyAt(pty); };
      expect(at(1_000, () => writeHumanInput(pty, '1'))).toBe(1_000);
      expect(at(2_000, () => writeHumanInput(pty, '\x1b[B'))).toBe(2_000);
      expect(at(3_000, () => writeHumanInput(pty, '\x1b[<0;12;20M'))).toBe(3_000);
      expect(at(4_000, () => writeWindowRaw(pty, '1'))).toBe(4_000);
      for (const report of ['\x1b[I', '\x1b[O', '\x1b[<64;12;20M', '\x1b[12;20R']) expect(at(5_000, () => writeHumanInput(pty, report))).toBe(4_000);
      const hold = holdForAnswer(pty)!;
      expect(at(6_000, () => writeHumanInput(pty, '1'))).toBe(4_000);
      expect(at(7_000, () => { hold.release(false); })).toBe(7_000);
      resetTerminalInput(pty);
    } finally {
      setDialogProbe(null);
      vi.useRealTimers();
    }
  });
});

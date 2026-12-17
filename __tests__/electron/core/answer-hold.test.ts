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
 */

vi.mock('node-pty', () => ({ spawn: vi.fn() }));
vi.mock('electron', () => ({ app: { getPath: () => '/nowhere', getAppPath: () => process.cwd() }, BrowserWindow: { getAllWindows: () => [] } }));
vi.mock('../../../electron/utils/broadcast', () => ({ broadcastToAllWindows: vi.fn() }));
vi.mock('../../../electron/utils/agents-tick', () => ({ scheduleTick: vi.fn() }));

import { holdForAnswer, writeHumanInput, writeWindowRaw, resetTerminalInput } from '../../../electron/core/pty-manager';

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
    hold.release();
    expect(written.join('')).toBe('a\r');
    writeHumanInput(pty, 'b');
    expect(written.join('')).toBe('a\rb');
    resetTerminalInput(pty);
  });

  it('3. one answer at a time', () => {
    const { pty } = fake();
    const hold = holdForAnswer(pty)!;
    expect(holdForAnswer(pty)).toBeUndefined();
    hold.release();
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
      hold.release();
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
    hold.release();
    expect(written.join('')).toContain('raw');
    resetTerminalInput(pty);
  });
});

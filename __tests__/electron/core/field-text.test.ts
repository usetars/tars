import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { IPty } from 'node-pty';

/**
 * What the window is told of the text left in an agent's field (electron/core/field-text.ts), so that Stop can ask before
 * it is lost (8.49 and 8.50 of design/b/projects.pen). How it fails, written before the code:
 * 1. Text typed and not sent is not told; or it is still told once sent, or taken out.
 * 2. A field Tars cannot follow is said to hold text, or to hold none.
 * 3. The window is told at each key; or not at all, until something else of the agent changes.
 * 4. The text itself goes out, and not only that there is some.
 * 5. A field proved empty by a command that finished is still said to be unsure, while the message that waited goes in.
 */

vi.mock('node-pty', () => ({ spawn: vi.fn() }));
vi.mock('electron', () => ({ BrowserWindow: { getAllWindows: () => [] } }));
vi.mock('../../../electron/utils/broadcast', () => ({ broadcastToAllWindows: () => undefined }));

import { fieldTextIn, onFieldText } from '../../../electron/core/field-text';
import { noteSubmitted, rememberTerminalOwner, resetTerminalInput, setFieldProbe, TYPING_PAUSE_MS, writeHumanInput, writeProgrammaticInput } from '../../../electron/core/pty-manager';

const UP = '\x1b[A';
let pty: IPty;
let told: number;
let stop: () => void;
const types = (text: string) => { for (const key of text) writeHumanInput(pty, key); };

beforeEach(() => {
  vi.useFakeTimers();
  pty = { write: () => undefined } as unknown as IPty;
  told = 0;
  stop = onFieldText(() => { told += 1; });
});
afterEach(() => {
  stop();
  setFieldProbe(null);
  resetTerminalInput(pty);
  vi.useRealTimers();
});

describe('the text left in a field', () => {
  it('is told until it is sent, or taken out (1, 4)', () => {
    expect(fieldTextIn(pty)).toBeUndefined();
    types('half a thought');
    expect(fieldTextIn(pty)).toBe('text');
    types('\r');
    expect(fieldTextIn(pty)).toBeUndefined();
    types('ab\x7f\x7f');
    expect(fieldTextIn(pty)).toBeUndefined();
    types('again\x03');
    expect(fieldTextIn(pty)).toBeUndefined();
  });

  it('is unsure after a key Tars cannot follow, until a submission is seen (2)', () => {
    writeHumanInput(pty, UP);
    expect(fieldTextIn(pty)).toBe('unsure');
    types('\r');
    expect(fieldTextIn(pty), 'the Enter may have done something else').toBe('unsure');
    noteSubmitted(pty);
    expect(fieldTextIn(pty)).toBeUndefined();
  });

  it('is news when it changes, and not at each key (3)', () => {
    types('half');
    expect(told).toBe(1);
    writeHumanInput(pty, UP);
    expect(told).toBe(2);
    noteSubmitted(pty);
    types('\r');
    noteSubmitted(pty);
    expect(told).toBe(3);
  });

  it('is told no more once a command that finished proved the field empty (5)', () => {
    rememberTerminalOwner(pty, 'worker');
    types('/model\r');
    writeHumanInput(pty, '\x1b[B');
    types('\r');
    expect(fieldTextIn(pty)).toBe('unsure');
    vi.advanceTimersByTime(TYPING_PAUSE_MS);
    setFieldProbe(() => Date.now());
    writeProgrammaticInput(pty, 'a message', true, { agentId: 'worker', from: 'Lead' });
    expect(fieldTextIn(pty), 'before its Enter goes').toBeUndefined();
  });

  it('is nothing with no terminal', () => {
    expect(fieldTextIn(undefined)).toBeUndefined();
  });
});

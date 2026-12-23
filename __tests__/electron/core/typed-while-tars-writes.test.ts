import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import type { IPty } from 'node-pty';

/**
 * A word and its Enter typed while Tars writes a message into the same terminal are sent (BAC-1162).
 *
 * Tars holds the keys typed while it writes, then gives them back. It gave them back in one go, and Codex tells a paste
 * without markers by its speed: for 120 ms after the last character it handled, it takes Enter for a new line. A short
 * word and Enter typed meanwhile stayed in its field 20 times out of 20 (Codex 0.178.0, measured on 23/12). It also
 * needs about half a second to read 1,485 bare characters, and counts its 120 ms from there: an Enter written up to
 * 630 ms after them stayed too.
 *
 * The terminal below applies that rule. The ways it fails, written before the code:
 *  F1.  A word and Enter typed while Tars writes: the Enter becomes a new line, and the word stays in the field.
 *  F2.  Two words and two Enters: they go as one message, or the second stays.
 *  F3.  A paste of the person's: its own line ends are taken for Enters and cut out of it, or it is not sent.
 *  F4.  An Enter alone is lost, written twice, or waits for nothing.
 *  F5.  A question opens while the Enter waits: the Enter, or the word behind it, answers it. Or the Enter never goes.
 *  F6.  A long text: the Enter leaves before Codex has read it.
 *  F7.  At rest, a key waits, or what is written changes.
 *  F8.  The word is given back, and the Enter typed just after it: it lands in the same window.
 *  F9.  The keys typed while an Enter waits go before it, twice, or never; or another message of Tars's goes between.
 *  F10. Option+Enter, which is a new line, is cut into an Esc and an Enter.
 *  F11. The terminal exits while an Enter waits: Tars throws, or writes into it.
 *  F12. The word is given back with no Enter behind it: the keys that follow wait, for no reason.
 *  F13. An Esc or a Ctrl-C waits by itself, or passes before the keys typed before it.
 *
 * And the one call the window has to send a text and its Enter (writeHumanLine), which wrote both in one piece:
 *  L1.  The Enter goes in the same burst: the text stays in the field, at rest as while Tars writes.
 *  L2.  A question is open: the text answers it.
 *  L3.  The text carries a control character, or a line end, that acts as a key.
 *  L4.  The keys typed before its Enter is written go into the text.
 *  L5.  An empty text sends what the person left in the field.
 */

vi.mock('node-pty', () => ({ spawn: vi.fn() }));
vi.mock('electron', () => ({ BrowserWindow: { getAllWindows: () => [] } }));
vi.mock('../../../electron/utils/broadcast', () => ({ broadcastToAllWindows: vi.fn() }));

import {
  FIELD_PROBE_MS, PROGRAMMATIC_SUBMIT_DELAY_MS, TYPING_PAUSE_MS,
  draftOf, oweToFirstMessage, rememberTerminalOwner, resetTerminalInput, setDialogProbe, terminalExited,
  writeHumanInput, writeHumanLine, writeProgrammaticInput,
} from '../../../electron/core/pty-manager';

/** Codex 0.178.0: `PASTE_ENTER_SUPPRESS_WINDOW`, the pace it takes for a paste, and the time it needs to read a bare character. */
const SUPPRESS_MS = 120;
const BURST_GAP_MS = 8;
const READ_MS = 0.35;

/** A terminal whose CLI reads as Codex does. `log` is what it was written, `sent` its messages, `answers` what its question took. */
function codex() {
  const log: Array<{ at: number; data: string }> = [];
  const sent: string[] = [];
  const answers: string[] = [];
  let field = '';
  let readUntil = 0;
  let lastChar = -Infinity;
  let newlineUntil = -Infinity;
  let dead = false;
  const state = { question: false };
  const write = (data: string) => {
    if (dead) throw new Error('EIO: terminal gone');
    const now = Date.now();
    log.push({ at: now, data });
    if (state.question) { answers.push(data); return; }
    for (const piece of data.split(/(\x1b\[200~[\s\S]*?\x1b\[201~|\x1b\[[A-D]|\x1b\r|\r|\x03|\x1b|[\s\S])/).filter(Boolean)) {
      const read = Math.max(now, readUntil);
      if (piece.startsWith('\x1b[200~')) { field += piece.slice(6, -6).replace(/\r\n?/g, '\n'); newlineUntil = -Infinity; }
      else if (piece === '\x1b\r') field += '\n';
      else if (piece === '\r') {
        if (read < newlineUntil) { field += '\n'; newlineUntil = read + SUPPRESS_MS; }
        else if (field) { sent.push(field); field = ''; }
      } else if (piece === '\x03') field = '';
      else if (piece === '\x7f') field = field.slice(0, -1);
      else if (!piece.startsWith('\x1b')) {
        field += piece;
        readUntil = read + READ_MS;
        if (now - lastChar <= BURST_GAP_MS) newlineUntil = readUntil + SUPPRESS_MS;
        lastChar = now;
      }
    }
  };
  return {
    pty: { write } as unknown as IPty, log, sent, answers, state,
    get field() { return field; },
    get bytes() { return log.map(w => w.data).join(''); },
    kill() { dead = true; },
  };
}

const NOTE = '[Tars] Tars-QA (worker) has completed: the suite is green.';
const NOTE2 = '[Tars] Tars-Audit (worker) has completed: nothing to fix.';
const PASTED = `\x1b[200~${NOTE}\x1b[201~`;
const FROM_TARS = { agentId: 'cx' };

let cli: ReturnType<typeof codex>;
const wait = (ms: number) => vi.advanceTimersByTime(ms);
const key = (data: string) => writeHumanInput(cli.pty, data);
/** As a person types: one key every 25 ms, the pace of the measure. */
const types = (text: string) => { for (const ch of text) { key(ch); wait(25); } };
const notice = (text = NOTE) => writeProgrammaticInput(cli.pty, text, true, FROM_TARS);
/** Long after everything went in, and past the pause a message of Tars's waits out. */
const later = () => wait(TYPING_PAUSE_MS * 3);
/** What was written after Tars's message and its Enter. */
const afterNote = () => cli.bytes.slice(cli.bytes.indexOf(PASTED) + PASTED.length + 1);

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date('2026-12-23T18:00:00.000Z'));
  cli = codex();
  rememberTerminalOwner(cli.pty, 'cx');
  setDialogProbe(() => cli.state.question);
});

afterEach(() => {
  setDialogProbe(null);
  resetTerminalInput(cli.pty);
  vi.useRealTimers();
});

describe('the terminal of these cases reads as Codex was measured to', () => {
  it('keeps a word and its Enter written in one go, and sends them 300 ms apart', () => {
    cli.pty.write('oui11'); cli.pty.write('\r');
    expect(cli.sent).toEqual([]);
    wait(500); cli.pty.write('\r');
    expect(cli.sent).toEqual(['oui11\n']);
    wait(500); cli.pty.write('non22'); wait(300); cli.pty.write('\r');
    expect(cli.sent[1]).toBe('non22');
  });

  it('keeps 1,485 bare characters whose Enter comes 591 ms after, sends them at 649 ms, and in markers at once', () => {
    const text = 'x'.repeat(1485);
    cli.pty.write(text); wait(591); cli.pty.write('\r');
    expect(cli.sent).toEqual([]);
    wait(2000); cli.pty.write('\r'); wait(2000); cli.sent.length = 0;
    cli.pty.write(text); wait(649); cli.pty.write('\r');
    expect(cli.sent).toEqual([text]);
    wait(2000); cli.pty.write(`\x1b[200~${text}\x1b[201~`); cli.pty.write('\r');
    expect(cli.sent).toEqual([text, text]);
  });
});

describe('keys typed while Tars writes a message', () => {
  it('F1. a word and Enter are sent, after Tars\'s message and apart from it', () => {
    notice(); wait(20);
    types('oui11'); key('\r');
    later();
    expect(cli.sent).toEqual([NOTE, 'oui11']);
    expect(cli.field).toBe('');
    expect(afterNote()).toBe('oui11\r');
    expect(draftOf(cli.pty)).toMatchObject({ text: '', state: 'known' });
  });

  it('F1. wherever in Tars\'s write they fall', () => {
    for (let start = 0; start <= 160; start += 10) {
      cli.sent.length = 0;
      notice(); wait(start);
      types('oui11'); key('\r');
      later();
      expect(cli.sent, `typed ${start} ms after Tars began`).toEqual([NOTE, 'oui11']);
    }
  });

  it('F2. two words and two Enters are two messages, in order', () => {
    notice(); wait(20);
    for (const ch of 'oui11\rnon22\r') { key(ch); wait(15); }
    later();
    expect(cli.sent).toEqual([NOTE, 'oui11', 'non22']);
    expect(afterNote()).toBe('oui11\rnon22\r');
  });

  it('F3. a paste and Enter: whole, its own line ends left in it, and sent', () => {
    const paste = '\x1b[200~first line\rsecond line\x1b[201~';
    notice(); wait(50);
    key(paste); wait(100); key('\r');
    later();
    expect(cli.sent).toEqual([NOTE, 'first line\nsecond line']);
    expect(cli.log.filter(w => w.data === paste)).toHaveLength(1);
  });

  it('F4. an Enter alone goes once, right behind Tars\'s own, with no delay added', () => {
    notice(); wait(50);
    key('\r');
    wait(PROGRAMMATIC_SUBMIT_DELAY_MS - 50);
    expect(afterNote()).toBe('\r');
    later();
    expect(afterNote()).toBe('\r');
    expect(cli.sent).toEqual([NOTE]);
  });

  it('F5. a question that opens while the Enter waits takes neither it nor the word behind it, and both go once it is answered', () => {
    notice(); wait(20);
    for (const ch of 'oui11\rnon22\r') { key(ch); wait(15); }
    wait(PROGRAMMATIC_SUBMIT_DELAY_MS - 200 + 100);      // Tars's Enter is written, the first word given back
    expect(cli.sent).toEqual([NOTE]);
    cli.state.question = true;
    wait(FIELD_PROBE_MS * 5);
    expect(cli.answers).toEqual([]);
    key('2');                                            // the person answers it
    expect(cli.answers).toEqual(['2']);
    cli.state.question = false;
    later();
    expect(cli.answers).toEqual(['2']);
    expect(cli.sent).toEqual([NOTE, 'oui11', 'non22']);
  });

  it('F6. a long text without markers is sent, however long Codex takes to read it', () => {
    for (const length of [200, 1485, 6000]) {
      cli.sent.length = 0;
      const text = 'x'.repeat(length);
      notice(); wait(30);
      key(text); wait(500); key('\r');
      later();
      expect(cli.sent.map(s => s.length), `${length} characters`).toEqual([NOTE.length, length]);
    }
  });

  it('F6. so is one that comes with its Enter, in one piece or a character at a time', () => {
    notice(); wait(30);
    key('x'.repeat(1485) + '\r');
    later();
    notice(); wait(30);
    for (const ch of 'y'.repeat(1485) + '\r') key(ch);
    later();
    expect(cli.sent).toEqual([NOTE, 'x'.repeat(1485), NOTE, 'y'.repeat(1485)]);
  });

  it('F8. the word given back, an Enter typed just after it is sent too', () => {
    for (const after of [0, 5, 60, 119, 250]) {
      cli.sent.length = 0;
      notice(); wait(200);
      for (const ch of 'oui11') { key(ch); wait(20); }  // the last one falls right when Tars gives them back
      wait(after); key('\r');
      later();
      expect(cli.sent, `Enter ${after} ms after`).toEqual([NOTE, 'oui11']);
    }
  });

  it('F9. what is typed while an Enter waits comes after it, and Tars\'s next message after that', () => {
    notice(); wait(20);
    types('oui11'); key('\r');
    wait(200);                                           // the word is given back, its Enter waits
    expect(notice(NOTE2)).toBe('held');
    types('et puis'); key('\x7f'); wait(400); key('\r');
    later();
    expect(cli.sent).toEqual([NOTE, 'oui11', 'et pui', NOTE2]);
    expect(cli.bytes).toBe(`${PASTED}\roui11\ret puis\x7f\r\x1b[200~${NOTE2}\x1b[201~\r`);
  });

  it('F9. whatever is typed, and whenever: every key once, in order, and every line sent as it was typed', () => {
    let seed = 1162;
    const random = (n: number) => { seed = (seed * 1103515245 + 12345) % 2147483648; return seed % n; };
    for (let round = 0; round < 200; round++) {
      cli.log.length = 0; cli.sent.length = 0;
      const lines = Array.from({ length: 1 + random(4) }, (_, i) => 'abcdefghij'.slice(0, 2 + random(8)) + i);
      notice(); wait(random(320));
      for (const ch of lines.join('\r') + '\r') { key(ch); wait(20 + random(60)); }
      later();
      expect(cli.sent, `round ${round}`).toEqual([NOTE, ...lines]);
      expect(cli.log.map(w => w.data).join('').replace(PASTED + '\r', ''), `round ${round}`).toBe(lines.join('\r') + '\r');
    }
  });

  it('F10. Option+Enter stays a new line, in one piece', () => {
    notice(); wait(20);
    types('un'); key('\x1b\r'); wait(25); types('deux'); key('\r');
    later();
    expect(cli.sent).toEqual([NOTE, 'un\ndeux']);
    expect(cli.log.some(w => w.data === '\x1b\r')).toBe(true);
  });

  it('F11. a terminal that ends while an Enter waits is written nothing more', () => {
    notice(); wait(20);
    types('oui11'); key('\r');
    wait(200);
    const before = cli.log.length;
    terminalExited(cli.pty);
    cli.kill();
    expect(() => later()).not.toThrow();
    expect(cli.log).toHaveLength(before);
  });

  it('F11. so is one that dies under the write', () => {
    notice(); wait(20);
    types('oui11'); key('\r');
    wait(200);
    const before = cli.log.length;
    cli.kill();
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    expect(() => later()).not.toThrow();
    warn.mockRestore();
    expect(cli.log).toHaveLength(before);
  });

  it('F12. a word given back with no Enter leaves the field to the person at once', () => {
    notice(); wait(120);
    types('oui');
    wait(PROGRAMMATIC_SUBMIT_DELAY_MS);
    expect(afterNote()).toBe('oui');
    key('!');
    expect(afterNote()).toBe('oui!');
    later(); key('\r');
    expect(cli.sent).toEqual([NOTE, 'oui!']);
  });

  it('F13. an Esc and a Ctrl-C go in their turn, with no delay of their own', () => {
    notice(); wait(20);
    types('oui'); key('\x03'); key('\x1b');
    wait(PROGRAMMATIC_SUBMIT_DELAY_MS);
    expect(afterNote()).toBe('oui\x03\x1b');
  });
});

describe('at rest', () => {
  it('F7. every key is written as it comes, Enter included', () => {
    const start = Date.now();
    key('o'); key('u'); key('i'); key('\r');
    expect(cli.log).toEqual(['o', 'u', 'i', '\r'].map(data => ({ at: start, data })));
  });

  it('F7. a piece that holds its own Enter is written as it is', () => {
    key('oui\r');
    expect(cli.log.map(w => w.data)).toEqual(['oui\r']);
  });

  it('F7. again once a word given back has been read', () => {
    notice(); wait(20);
    types('oui11'); key('\r');
    later();
    cli.log.length = 0;
    types('non22');
    const at = Date.now(); key('\r');
    expect(cli.log.at(-1)).toEqual({ at, data: '\r' });
  });
});

describe('a text the window sends with its Enter', () => {
  const LINE = 'use this skill: release-notes';

  it('L1. at rest: the text at once, its Enter apart, and it is sent', () => {
    expect(writeHumanLine(cli.pty, LINE)).toBe('typed');
    expect(cli.bytes).toBe(LINE);
    later();
    expect(cli.bytes).toBe(LINE + '\r');
    expect(cli.sent).toEqual([LINE]);
    expect(draftOf(cli.pty)).toMatchObject({ text: '', state: 'known' });
  });

  it('L1. while Tars writes: after its message, and sent', () => {
    notice(); wait(100);
    expect(writeHumanLine(cli.pty, LINE)).toBe('typed');
    later();
    expect(cli.sent).toEqual([NOTE, LINE]);
  });

  it('L1. two in a row are two messages', () => {
    writeHumanLine(cli.pty, LINE);
    writeHumanLine(cli.pty, '/add-dir /srv/harbor');
    later();
    expect(cli.sent).toEqual([LINE, '/add-dir /srv/harbor']);
  });

  it('L1. a long one waits for as long as it takes to be read', () => {
    const long = '/add-dir /' + 'd'.repeat(3000);
    writeHumanLine(cli.pty, long);
    later();
    expect(cli.sent).toEqual([long]);
  });

  it('L2. nothing is typed into an open question', () => {
    cli.state.question = true;
    expect(writeHumanLine(cli.pty, LINE)).toBe('question');
    cli.state.question = false;
    later();
    expect(cli.log).toEqual([]);
  });

  it('L2. a question that opens before its Enter does not take it', () => {
    writeHumanLine(cli.pty, LINE);
    wait(100);
    cli.state.question = true;
    wait(FIELD_PROBE_MS * 4);
    expect(cli.answers).toEqual([]);
    cli.state.question = false;
    later();
    expect(cli.sent).toEqual([LINE]);
  });

  it('L3. a control character or a line end in it is not a key', () => {
    writeHumanLine(cli.pty, '/add-dir /srv/a\rb\x03c\x1b[A\nd\te');
    later();
    expect(cli.bytes).toBe('/add-dir /srv/abc[A d e\r');
  });

  it('L4. what is typed before its Enter is written comes after it', () => {
    writeHumanLine(cli.pty, LINE);
    wait(100);
    types('oui'); wait(1000); key('\r');
    later();
    expect(cli.sent).toEqual([LINE, 'oui']);
  });

  it('L5. an empty one types nothing, not even Enter', () => {
    types('brouillon');
    cli.log.length = 0;
    expect(writeHumanLine(cli.pty, ' \n')).toBe('empty');
    later();
    expect(cli.log).toEqual([]);
  });

  it('carries what its CLI is owed, in the same message', () => {
    oweToFirstMessage(cli.pty, 'You keep the parser.');
    writeHumanLine(cli.pty, LINE);
    later();
    expect(cli.sent).toHaveLength(1);
    expect(cli.sent[0].startsWith(LINE)).toBe(true);
    expect(cli.sent[0]).toContain('You keep the parser.');
  });
});

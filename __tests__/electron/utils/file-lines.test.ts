import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { atOnce } from '../../../electron/core/breath';
import { fileLines, LINES_CHUNK_BYTES } from '../../../electron/utils/file-lines';

/**
 * The lines of a file, read a piece at a time (BAC-1241).
 *
 * How it fails, written before the code:
 * 1. A line that lies across two pieces is given in two, or a letter of several bytes cut there is lost.
 * 2. A line longer than several pieces is lost.
 * 3. The last line, with no line break yet, is given as an ended one, or is not given at all.
 * 4. Where a line ends in the file is wrong, so what was written before a moment is taken for what came after.
 * 5. What is written past the end asked for is given.
 * 6. A file that became shorter meanwhile is waited for without end.
 * 7. It does not stop between two pieces, so nothing else can run.
 */

let dir: string;
let file: string;
beforeEach(() => { dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tars-file-lines-')); file = path.join(dir, 'f.jsonl'); });
afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

type Got = { text: string; end: number; ended: boolean };
function read(to?: number, between?: () => void): { got: Got[]; stops: number } {
  const got: Got[] = [];
  let stops = 0;
  const fd = fs.openSync(file, 'r');
  try {
    const work = fileLines(fd, to ?? fs.fstatSync(fd).size, (line, end, ended) => got.push({ text: line.toString('utf-8'), end, ended }));
    while (!work.next().done) { stops++; between?.(); }
  } finally {
    fs.closeSync(fd);
  }
  return { got, stops };
}

describe('the lines of a file, a piece at a time', () => {
  it('1. a line and a letter across two pieces are whole', () => {
    const first = 'a'.repeat(LINES_CHUNK_BYTES - 3);
    fs.writeFileSync(file, `${first}\n\u00e9\u00e9\u00e9\nend\n`);
    expect(read().got.map(l => l.text)).toEqual([first, '\u00e9\u00e9\u00e9', 'end']);
  });

  it('2. a line longer than several pieces is whole', () => {
    const long = 'x'.repeat(LINES_CHUNK_BYTES * 3 + 7);
    fs.writeFileSync(file, `one\n${long}\ntwo\n`);
    expect(read().got.map(l => l.text.length)).toEqual([3, long.length, 3]);
  });

  it('3 and 4. each line says where it ends, and whether it has', () => {
    fs.writeFileSync(file, 'one\n\ntwo\nhalf');
    expect(read().got).toEqual([
      { text: 'one', end: 4, ended: true }, { text: '', end: 5, ended: true },
      { text: 'two', end: 9, ended: true }, { text: 'half', end: 13, ended: false },
    ]);
  });

  it('5. nothing past the end asked for', () => {
    fs.writeFileSync(file, 'one\ntwo\nthree\n');
    expect(read(8).got.map(l => l.text)).toEqual(['one', 'two']);
  });

  it('6. a file that became shorter ends where it ends', () => {
    fs.writeFileSync(file, 'one\n');
    expect(read(1_000_000).got.map(l => l.text)).toEqual(['one']);
  });

  it('7. it stops between two lines, and gives the same in one go', () => {
    fs.writeFileSync(file, 'one\ntwo\nthree\n');
    const { got, stops } = read();
    expect(stops).toBeGreaterThanOrEqual(got.length - 1);
    const all: string[] = [];
    const fd = fs.openSync(file, 'r');
    try { atOnce(fileLines(fd, 14, line => all.push(line.toString()))); } finally { fs.closeSync(fd); }
    expect(all).toEqual(got.map(l => l.text));
  });
});

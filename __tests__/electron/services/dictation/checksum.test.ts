import { createHash } from 'node:crypto';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { FileSum, sumOfFile } from '../../../../electron/services/dictation/checksum';

/**
 * The sha256 of a model's file (electron/services/dictation/checksum.ts), counted as its bytes come: the ones a download
 * writes, or the ones already on the disk.
 *
 * How it fails, written before the code:
 * K1. The running hash differs from the hash of the whole at some cut: an empty piece, one byte, a piece that ends the
 *     file.
 * K2. A file changed on the disk, same length, still matches.
 * K3. An empty file is taken for a file of some size.
 * K4. One byte more or one byte less than the catalog's size is taken.
 * K5. The catalog's hash is lowered, or a prefix of it is taken.
 * K6. A link at the file's name is followed; a file longer than the catalog says is read to its end; what is not a file
 *     (a folder, a pipe) is read, or waited on.
 * K7. A file that cannot be read throws, instead of an answer the caller can say.
 * K8. The reading goes on after it was told to stop.
 */

const sha = (b: Buffer) => createHash('sha256').update(b).digest('hex');
const BYTES = Buffer.from(Array.from({ length: 5000 }, (_, i) => (i * 7) % 251));
const FILE = { size: BYTES.length, sha256: sha(BYTES) };

let dir: string;
let file: string;
beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tars-dictation-sum-'));
  file = path.join(dir, 'encoder.onnx');
});
afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));
const never = new AbortController().signal;
const matches = async (at = file) => (await sumOfFile(at, FILE.size, never))?.matches(FILE) ?? null;

describe('a model file\'s sha256', () => {
  it('K1. is the whole\'s, wherever it is cut', () => {
    for (const cuts of [[0], [1], [4999], [5000], [0, 0, 1, 1, 2500, 5000], [2048, 4096]]) {
      const sum = new FileSum();
      let from = 0;
      for (const cut of [...cuts, BYTES.length]) { sum.add(BYTES.subarray(from, cut)); from = cut; }
      expect(sum.matches(FILE), cuts.join()).toBe(true);
    }
  });

  it('K2. is read from the disk', async () => {
    fs.writeFileSync(file, BYTES);
    expect(await matches()).toBe(true);
    const changed = Buffer.from(BYTES);
    changed[2500] ^= 1;
    fs.writeFileSync(file, changed);
    expect(await matches()).toBe(false);
  });

  it('K3, K4. an empty file, one byte less and one byte more do not match', async () => {
    fs.writeFileSync(file, '');
    expect(await matches()).toBe(false);
    fs.writeFileSync(file, BYTES.subarray(1));
    expect(await matches()).toBe(false);
    fs.writeFileSync(file, Buffer.concat([BYTES, Buffer.from('x')]));
    expect(await matches()).not.toBe(true);
    // The right hash with the wrong size: the size is a part of the answer.
    const sum = new FileSum();
    sum.add(BYTES);
    expect(sum.matches({ ...FILE, size: FILE.size + 1 })).toBe(false);
  });

  it('K5. the catalog\'s hash is taken as it is written', () => {
    const sum = new FileSum();
    sum.add(BYTES);
    expect(sum.matches({ ...FILE, sha256: FILE.sha256.toUpperCase() })).toBe(false);
    expect(sum.matches({ ...FILE, sha256: FILE.sha256.slice(0, 60) })).toBe(false);
    expect(sum.matches(FILE), 'and it can be asked again').toBe(true);
  });

  it('K6. follows no link, reads no folder, and stops past the size', async () => {
    const real = path.join(dir, 'real');
    fs.writeFileSync(real, BYTES);
    let linked = true;
    try { fs.symlinkSync(real, file); } catch { linked = false; }
    if (linked) expect(await matches()).toBeNull();
    fs.mkdirSync(path.join(dir, 'folder'));
    expect(await matches(path.join(dir, 'folder'))).toBeNull();
    fs.writeFileSync(path.join(dir, 'long'), Buffer.alloc(FILE.size + 1));
    expect(await sumOfFile(path.join(dir, 'long'), FILE.size, never)).toBeNull();
  });

  it('K7. a file that is not there is an answer', async () => {
    expect(await matches(path.join(dir, 'none'))).toBeNull();
  });

  it('K8. stops when told', async () => {
    fs.writeFileSync(file, BYTES);
    await expect(sumOfFile(file, FILE.size, AbortSignal.abort())).rejects.toThrow();
  });
});

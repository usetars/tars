import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { clearToWrite, jsonObject, readKeptFile } from '../../../electron/utils/kept-file';
import { WINDOWS_ONLY, cutInTheMiddle, empty, heldByAnotherProgram, interruptedWrite, onWindows, refuseToRead } from '../../setup/unread-files';

/**
 * A file Tars keeps, read (utils/kept-file.ts): absent, read, or unreadable. Only an absent one lets Tars start afresh.
 *
 * Every way it can fail, written before the code (2026-12-26):
 *  K1. A file whose rights are refused, or that another program holds, reads as absent or as empty.
 *  K2. A file cut in the middle, or of 0 byte, reads as absent or as empty.
 *  K3. A file that is not there reads as unreadable, and a new install never writes its first one.
 *  K4. The temporary name of a write that was stopped is taken for the file, or keeps it from being read.
 *  K5. A write goes over a file whose bytes nobody could read, so nobody could set them aside.
 *  K6. A write goes over a damaged file with no copy of it, or the copy is not its exact bytes.
 *  K7. A copy that cannot be made does not stop the write.
 *  K8. What is said of the failure quotes the file.
 *  K9. A file in a folder that is no folder, so that is not there, reads as unreadable.
 */

let dir: string;
let file: string;
const CONTENTS = JSON.stringify({ kept: 'invented-value-41', list: ['one', 'two'] });
const read = () => readKeptFile(file, jsonObject);

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kept-file-'));
  file = path.join(dir, 'state.json');
  vi.spyOn(console, 'error').mockImplementation(() => {});
});
afterEach(() => {
  vi.restoreAllMocks();
  fs.rmSync(dir, { recursive: true, force: true });
});

describe('a file Tars keeps', () => {
  it('K3. is absent only when it is not there', () => {
    expect(read()).toEqual({ is: 'absent' });
    expect(() => clearToWrite(file, read())).not.toThrow();
  });

  it('K9. is absent when a file stands where its folder would be', () => {
    fs.writeFileSync(path.join(dir, 'no-folder'), '');
    expect(readKeptFile(path.join(dir, 'no-folder', 'state.json'), jsonObject)).toEqual({ is: 'absent' });
  });

  it('is read whole', () => {
    fs.writeFileSync(file, CONTENTS);
    expect(read()).toEqual({ is: 'read', value: JSON.parse(CONTENTS) });
    expect(() => clearToWrite(file, read())).not.toThrow();
    expect(fs.readdirSync(dir)).toEqual(['state.json']);
  });

  it('K1, K5. (a) is unreadable while its rights are refused, no write may go over it, and it reads once they are back', () => {
    fs.writeFileSync(file, CONTENTS);
    const giveBack = refuseToRead(file);
    try {
      expect(read()).toMatchObject({ is: 'unreadable' });
      expect(read()).not.toHaveProperty('bytes');
      expect(() => clearToWrite(file, read())).toThrow(/cannot read state\.json/);
      expect(fs.readdirSync(dir)).toEqual(['state.json']);
    } finally {
      giveBack();
    }
    expect(read()).toEqual({ is: 'read', value: JSON.parse(CONTENTS) });
  });

  it.each([['b', 'cut in the middle', cutInTheMiddle], ['c', 'of 0 byte', empty]] as const)('K2, K6. (%s) %s is unreadable, and copied byte for byte before a write', (_letter, _how, damage) => {
    fs.writeFileSync(file, CONTENTS);
    const bytes = damage(file);
    const found = read();
    expect(found).toMatchObject({ is: 'unreadable', why: 'not valid JSON' });
    clearToWrite(file, found);
    const copies = fs.readdirSync(dir).filter(n => n.startsWith('state.json.unreadable-'));
    expect(copies).toHaveLength(1);
    expect(fs.readFileSync(path.join(dir, copies[0])).equals(bytes)).toBe(true);
    // The same damage read again is the same copy.
    clearToWrite(file, read());
    expect(fs.readdirSync(dir).filter(n => n.startsWith('state.json.unreadable-'))).toEqual(copies);
  });

  it('K7. a copy that cannot be made stops the write', () => {
    fs.writeFileSync(file, CONTENTS);
    cutInTheMiddle(file);
    // A file where the copy's folder goes: no folder can be made there, on any system.
    const taken = path.join(dir, 'taken');
    fs.writeFileSync(taken, '');
    expect(() => clearToWrite(file, read(), path.join(taken, 'state.json'))).toThrow();
  });

  it('K4. (d) the temporary name of a stopped write is neither the file nor in its way', () => {
    interruptedWrite(file, CONTENTS);
    expect(read()).toEqual({ is: 'absent' });
    fs.writeFileSync(file, CONTENTS);
    interruptedWrite(file, CONTENTS.replace('41', '42'));
    expect(read()).toEqual({ is: 'read', value: JSON.parse(CONTENTS) });
  });

  it('K8. says why and never what is in it', () => {
    fs.writeFileSync(file, 'invented-secret-77 {');
    const found = read();
    expect(JSON.stringify({ ...found, bytes: undefined })).not.toContain('invented-secret');
    clearToWrite(file, found);
    expect(JSON.stringify(vi.mocked(console.error).mock.calls)).not.toContain('invented-secret');
  });

  it('a list, a word or null is not the object a file must hold', () => {
    for (const text of ['[]', '"x"', 'null', '3']) {
      fs.writeFileSync(file, text);
      expect(read(), text).toMatchObject({ is: 'unreadable' });
    }
  });

  it.runIf(onWindows)(`${WINDOWS_ONLY}K1, K5. (e) is unreadable while another program holds it open`, async () => {
    fs.writeFileSync(file, CONTENTS);
    const letGo = await heldByAnotherProgram(file);
    try {
      expect(read()).toMatchObject({ is: 'unreadable' });
      expect(() => clearToWrite(file, read())).toThrow(/cannot read state\.json/);
    } finally {
      await letGo();
    }
    expect(read()).toEqual({ is: 'read', value: JSON.parse(CONTENTS) });
  }, 60_000);
});

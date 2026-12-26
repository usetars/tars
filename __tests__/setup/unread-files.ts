import * as fs from 'node:fs';
import { holdUnreadable, makeUnreadable } from './file-access';

/**
 * The five ways a file of Tars's cannot be read, made on real files, each one proven before the test goes on.
 *
 * A test that believes a file unreadable while it reads (a run as root, or as a Windows administrator, goes past the
 * rights) would pass and prove nothing. So each helper here reads the file first, as the app would, and throws when
 * the read works: the test is red then, never skipped and never green.
 */

function reads(file: string): boolean {
  try {
    fs.readFileSync(file);
    return true;
  } catch {
    return false;
  }
}

function parses(file: string): boolean {
  try {
    JSON.parse(fs.readFileSync(file, 'utf8'));
    return true;
  } catch {
    return false;
  }
}

/** (a) This account may not read `file`, until the function returned is called. */
export function refuseToRead(file: string): () => void {
  const giveBack = makeUnreadable(file, 0o600);
  if (reads(file)) {
    giveBack();
    throw new Error(`${file} still reads with its rights taken away: this test proves nothing here (root, or an administrator?)`);
  }
  return () => {
    giveBack();
    if (!reads(file)) throw new Error(`${file} does not read once its rights are given back`);
  };
}

/** (b) `file` cut in the middle, as a crash or a full disk leaves it: its bytes now. */
export function cutInTheMiddle(file: string): Buffer {
  const whole = fs.readFileSync(file);
  const half = whole.subarray(0, Math.floor(whole.length / 2));
  fs.writeFileSync(file, half);
  if (half.length === 0 || parses(file)) throw new Error(`${file} still parses once cut: this test proves nothing`);
  return half;
}

/** (c) `file` emptied: there, and 0 byte long. */
export function empty(file: string): Buffer {
  fs.writeFileSync(file, '');
  if (fs.statSync(file).size !== 0 || parses(file)) throw new Error(`${file} is not empty: this test proves nothing`);
  return Buffer.alloc(0);
}

/** (d) What a write stopped before its rename leaves: half of the new contents under the temporary name. */
export function interruptedWrite(file: string, contents: string): string {
  const tmp = `${file}.tmp`;
  fs.writeFileSync(tmp, contents.slice(0, Math.floor(contents.length / 2)));
  if (parses(tmp)) throw new Error(`${tmp} parses: this test proves nothing`);
  return tmp;
}

/** (e) Windows only: another program holds `file` open and shares nothing, until the function returned is called. */
export async function heldByAnotherProgram(file: string): Promise<() => Promise<void>> {
  if (process.platform !== 'win32') throw new Error('Windows only');
  const letGo = await holdUnreadable(file, 0o600);
  if (reads(file)) {
    await letGo();
    throw new Error(`${file} still reads while another program holds it: this test proves nothing`);
  }
  return letGo;
}

/** What marks, in a test's name and in the run's output, the ones only Windows can play. */
export const WINDOWS_ONLY = '[Windows only] ';
export const onWindows = process.platform === 'win32';

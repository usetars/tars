import * as fs from 'fs';
import * as path from 'path';
import { setAsideCopy } from './set-aside';
import { describeSecretFileError } from './secret-file';

/**
 * A file Tars keeps and writes again whole, read. One rule for every one of them: a read answers absent, read or
 * unreadable, and only an absent file lets Tars start afresh. An unreadable one is never written over by an empty file
 * or by a new install's values.
 *
 * Unreadable is two things, told apart by `bytes`:
 * - without them, nobody could read it (its rights refused, another program holding it): nothing is written over it,
 *   and it is read again later;
 * - with them, it was read and holds nothing Tars can use (cut in the middle, empty): it may be written over once those
 *   very bytes are set aside (clearToWrite).
 */
export type KeptFile<T> =
  | { is: 'absent' }
  | { is: 'read'; value: T }
  | { is: 'unreadable'; why: string; bytes?: Buffer };

/** `parse` throws for contents that are not the file's own. */
export function readKeptFile<T>(file: string, parse: (text: string) => T): KeptFile<T> {
  let bytes: Buffer;
  try {
    bytes = fs.readFileSync(file);
  } catch (err) {
    // ENOTDIR: a file stands where its folder would be, so it is not there either.
    if (['ENOENT', 'ENOTDIR'].includes((err as NodeJS.ErrnoException)?.code ?? '')) return { is: 'absent' };
    return { is: 'unreadable', why: describeSecretFileError(err) };
  }
  try {
    return { is: 'read', value: parse(bytes.toString('utf8')) };
  } catch (err) {
    return { is: 'unreadable', why: describeSecretFileError(err), bytes };
  }
}

/** The parse of a file that holds one JSON object. */
export function jsonObject(text: string): Record<string, unknown> {
  const parsed: unknown = JSON.parse(text);
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new SyntaxError('no object');
  return parsed as Record<string, unknown>;
}

/** A write refused because the file it would replace could not be read. `code`: the reason, as the system gave it. */
export class FileNotReadError extends Error {
  readonly code: string;
  constructor(file: string, why: string) {
    super(`Tars cannot read ${path.basename(file)} (${why}), so it wrote nothing over it`);
    this.name = 'FileNotReadError';
    this.code = why;
  }
}

/**
 * Called with what was just read of `file`, right before writing it whole. Returns when the write loses nothing: the
 * file is absent, it was read, or its damaged bytes are now in a copy beside `copyOf` (`file` itself, unless its folder
 * is no place for a copy). Throws otherwise, and the caller writes nothing.
 */
export function clearToWrite(file: string, found: KeptFile<unknown>, copyOf: string = file): void {
  if (found.is !== 'unreadable') return;
  if (!found.bytes) throw new FileNotReadError(file, found.why);
  fs.mkdirSync(path.dirname(copyOf), { recursive: true, mode: 0o700 });
  const copy = setAsideCopy(copyOf, found.bytes);
  console.error(`[kept-file] ${path.basename(file)} is damaged (${found.why}): kept as ${copy} before it is written again`);
}

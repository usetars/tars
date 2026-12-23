import { createHash } from 'crypto';
import * as fs from 'fs';

/** What the catalog says of a file. */
export interface Expected { readonly size: number; readonly sha256: string }

/** A file's sha256 and length, counted as its bytes come. */
export class FileSum {
  private readonly hash = createHash('sha256');
  private hex: string | undefined;
  bytes = 0;

  add(chunk: Uint8Array): void {
    this.hash.update(chunk);
    this.bytes += chunk.length;
  }

  /** Whether what came is that file, whole. Nothing is added after it was asked. */
  matches({ size, sha256 }: Expected): boolean {
    if (this.bytes !== size) return false;
    this.hex ??= this.hash.digest('hex');
    return this.hex === sha256;
  }
}

/** Opens nothing through a link, and does not wait on a pipe. Windows has neither flag: there, what was looked at first. */
export const NO_FOLLOW = (fs.constants.O_NOFOLLOW ?? 0) | (fs.constants.O_NONBLOCK ?? 0);

const PIECE = 1024 * 1024;

/** The sum of an open file as it is on the disk, or null when it is longer than `size`. */
export async function sumOfHandle(handle: fs.promises.FileHandle, size: number, signal: AbortSignal): Promise<FileSum | null> {
  if ((await handle.stat()).size > size) return null;
  const sum = new FileSum();
  const piece = Buffer.allocUnsafe(Math.min(PIECE, size + 1));
  for (;;) {
    signal.throwIfAborted();
    const { bytesRead } = await handle.read(piece, 0, piece.length, sum.bytes);
    if (bytesRead === 0) return sum;
    sum.add(piece.subarray(0, bytesRead));
    if (sum.bytes > size) return null;
  }
}

/** The sum of the file there, or null: none, a link, no plain file, longer than `size`, or not to be read. */
export async function sumOfFile(file: string, size: number, signal: AbortSignal): Promise<FileSum | null> {
  signal.throwIfAborted();
  let handle: fs.promises.FileHandle | undefined;
  try {
    if (!(await fs.promises.lstat(file)).isFile()) return null;
    handle = await fs.promises.open(file, fs.constants.O_RDONLY | NO_FOLLOW);
    return (await handle.stat()).isFile() ? await sumOfHandle(handle, size, signal) : null;
  } catch {
    signal.throwIfAborted();
    return null;
  } finally {
    await handle?.close();
  }
}

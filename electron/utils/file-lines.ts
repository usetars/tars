import * as fs from 'fs';

const NEWLINE = 0x0a;
/** Read at once: a few milliseconds of a slow disk. */
export const LINES_CHUNK_BYTES = 512 * 1024;

/**
 * The lines of an open file, from its start to `to`, read a piece at a time and stopping after each line, for
 * core/breath.ts to share with the rest of Tars (inSlices) or not (atOnce). `end` is where the next line begins, and
 * `ended` is false for a last line with no line break yet. The line's bytes are its own only until the call returns.
 */
export function* fileLines(fd: number, to: number, onLine: (line: Buffer, end: number, ended: boolean) => void): Generator<void, void> {
  const chunk = Buffer.allocUnsafe(Math.max(1, Math.min(LINES_CHUNK_BYTES, to)));
  // The pieces of a line not ended yet, copied: the next reading overwrites the chunk.
  let parts: Buffer[] = [];
  let at = 0;
  while (at < to) {
    const read = fs.readSync(fd, chunk, 0, Math.min(chunk.length, to - at), at);
    if (read <= 0) break;
    const data = chunk.subarray(0, read);
    let start = 0;
    for (let nl = data.indexOf(NEWLINE); nl !== -1; nl = data.indexOf(NEWLINE, start)) {
      const piece = data.subarray(start, nl);
      onLine(parts.length ? Buffer.concat([...parts, piece]) : piece, at + nl + 1, true);
      parts = [];
      start = nl + 1;
      yield;
    }
    if (start < read) parts.push(Buffer.from(data.subarray(start)));
    at += read;
    yield;
  }
  if (parts.length) onLine(Buffer.concat(parts), at, false);
}

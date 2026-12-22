import * as fs from 'fs';

/**
 * The text of a user's config read as an agent is launched, on the main process: null when the file is absent, an error
 * for anything else that is not a regular file Tars can read. Opened without blocking and checked on its descriptor: a
 * plain read of a pipe in the file's place would hold the window until something wrote to it.
 */
export function readRegularText(file: string): string | null {
  let fd: number;
  try {
    fd = fs.openSync(file, fs.constants.O_RDONLY | (fs.constants.O_NONBLOCK ?? 0));
  } catch (err) {
    if (['ENOENT', 'ENOTDIR'].includes((err as NodeJS.ErrnoException).code ?? '')) return null;
    throw err;
  }
  try {
    if (!fs.fstatSync(fd).isFile()) throw new Error(`${file} is not a regular file`);
    return fs.readFileSync(fd, 'utf-8');
  } finally {
    fs.closeSync(fd);
  }
}

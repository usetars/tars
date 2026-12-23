import * as fs from 'fs';
import * as path from 'path';

/**
 * A file as it was, set aside beside it before anything is written over it: one rule and one name for every store that
 * keeps its file (agents.json since 2.1.2). Not for the stores that move a broken file aside and carry on with a fresh
 * one (agent-inbox.ts, settings-secrets.ts).
 *
 * - `bytes` exactly as read, at 0600, under `<file name>.<why>-<ISO time, ':' and '.' as '-'>` beside `file`: why it is
 *   kept (`unreadable`, or the change made to it: `before-cli`) and the time, never a word of the content.
 * - Never over what holds that name, nor through a link planted there, dangling or not: the exclusive create refuses
 *   both, and the name takes `-2`, `-3`.
 * - The same bytes already set aside are that copy, at any time: the same broken file read again, or at the next
 *   launch, is kept once. Only a regular file of this name counts; a link there could change under it.
 *
 * Answers the copy's whole path. Throws what the folder or the write throws, for the caller to say.
 */
export function setAsideCopy(file: string, bytes: Buffer, why: 'unreadable' | 'before-cli' = 'unreadable'): string {
  const dir = path.dirname(file);
  const prefix = `${path.basename(file)}.${why}-`;
  for (const name of fs.readdirSync(dir)) {
    if (name.startsWith(prefix) && holds(path.join(dir, name), bytes)) return path.join(dir, name);
  }
  const base = `${file}.${why}-${new Date().toISOString().replace(/[:.]/g, '-')}`;
  for (let n = 1; ; n += 1) {
    const copy = n === 1 ? base : `${base}-${n}`;
    let fd: number;
    try {
      fd = fs.openSync(copy, 'wx', 0o600);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'EEXIST') throw err;
      continue;
    }
    try {
      fs.writeFileSync(fd, bytes);
    } catch (err) {
      fs.closeSync(fd);
      fs.rmSync(copy, { force: true }); // The piece just made here, on a full disk: never taken for the copy.
      throw err;
    }
    fs.closeSync(fd);
    return copy;
  }
}

/** Whether this entry is a regular file holding exactly these bytes. One it cannot read is not: a new copy is made. */
function holds(entry: string, bytes: Buffer): boolean {
  try {
    const stat = fs.lstatSync(entry);
    return stat.isFile() && stat.size === bytes.length && fs.readFileSync(entry).equals(bytes);
  } catch {
    return false;
  }
}

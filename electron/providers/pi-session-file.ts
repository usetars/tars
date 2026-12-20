import * as fs from 'fs';
import * as path from 'path';

/**
 * Where a pi agent's sessions are, and which file is one of them. Here, below the providers and the resume rule
 * (utils/resume-session.ts), which both read it; services/pi-sessions.ts, which follows the files, re-exports it.
 *
 * Each pi agent is handed a session folder of its own (PI_CODING_AGENT_SESSION_DIR), in which pi writes one JSONL
 * file per session, its header first: `{"type":"session","id":"<uuid>",...}`. The file's name is pi's business; the
 * header says whose session it is.
 */

/** The session folder of one pi agent, in Tars's data folder. */
export function piSessionDir(dataDir: string, agentId: string): string {
  if (!/^[A-Za-z0-9._-]+$/.test(agentId) || agentId === '.' || agentId === '..') throw new Error(`not an agent id: ${agentId}`);
  return path.join(dataDir, 'pi', 'sessions', agentId);
}

/** The first 64 KiB of a file, split into lines: a header is one short line. */
function headLines(file: string): string[] {
  const fd = fs.openSync(file, 'r');
  try {
    const buffer = Buffer.alloc(64 * 1024);
    const read = fs.readSync(fd, buffer, 0, buffer.length, 0);
    return buffer.subarray(0, read).toString('utf8').split('\n');
  } finally {
    fs.closeSync(fd);
  }
}

/**
 * The id of the session whose header is in a file's first 64 KiB, or undefined. Pi writes its header first; omp
 * writes a fixed 256-byte title slot first, then the header.
 */
export function sessionHeaderIdOf(file: string): string | undefined {
  for (const line of headLines(file)) {
    try {
      const entry = JSON.parse(line) as { type?: unknown; id?: unknown };
      if (entry?.type === 'session' && typeof entry.id === 'string' && entry.id) return entry.id;
    } catch {
      // Not a line of the session: a title slot or a partial line is skipped.
    }
  }
  return undefined;
}

/** The session file in `dir` whose header names `sessionId`, or undefined: none there, or the folder unreadable. */
export function piSessionFileOf(dir: string, sessionId: string): string | undefined {
  let names: string[];
  try {
    names = fs.readdirSync(dir).filter(n => n.endsWith('.jsonl')).sort();
  } catch {
    return undefined;
  }
  for (const name of names) {
    const file = path.join(dir, name);
    try {
      if (!fs.lstatSync(file).isFile()) continue;
      if (sessionHeaderIdOf(file) === sessionId) return file;
    } catch {
      // Not a session file of pi's: skipped.
    }
  }
  return undefined;
}

/** The session folder of one omp agent, in Tars's data folder (`--session-dir`). */
export function ompSessionDir(dataDir: string, agentId: string): string {
  if (!/^[A-Za-z0-9._-]+$/.test(agentId) || agentId === '.' || agentId === '..') throw new Error(`not an agent id: ${agentId}`);
  return path.join(dataDir, 'omp', 'sessions', agentId);
}

/** The omp session file in `dir` whose header names `sessionId`, or undefined: none there, or the folder unreadable. */
export function ompSessionFileOf(dir: string, sessionId: string): string | undefined {
  let names: string[];
  try {
    names = fs.readdirSync(dir).filter(n => n.endsWith('.jsonl')).sort();
  } catch {
    return undefined;
  }
  for (const name of names) {
    const file = path.join(dir, name);
    try {
      if (!fs.lstatSync(file).isFile()) continue;
      if (sessionHeaderIdOf(file) === sessionId) return file;
    } catch {
      // Not a session file of omp's: skipped.
    }
  }
  return undefined;
}

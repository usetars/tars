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

/** The first line of a file, read from its first 64 KiB: a header is one short line. */
export function firstLine(file: string): string {
  const fd = fs.openSync(file, 'r');
  try {
    const buffer = Buffer.alloc(64 * 1024);
    const read = fs.readSync(fd, buffer, 0, buffer.length, 0);
    return buffer.subarray(0, read).toString('utf8').split('\n', 1)[0];
  } finally {
    fs.closeSync(fd);
  }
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
      const header = JSON.parse(firstLine(file)) as { type?: unknown; id?: unknown };
      if (header?.type === 'session' && header.id === sessionId) return file;
    } catch {
      // Not a session file of pi's: skipped.
    }
  }
  return undefined;
}

/** Whether the folder a session of pi's ran in is gone: pi asks what to do before it opens such a one. */
export function piSessionFolderGone(file: string): boolean {
  try {
    const { cwd } = JSON.parse(firstLine(file)) as { cwd?: unknown };
    return typeof cwd === 'string' && !!cwd && !fs.existsSync(cwd);
  } catch {
    return false;
  }
}

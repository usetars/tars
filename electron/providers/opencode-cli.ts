import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { createHash } from 'crypto';
import Database from 'better-sqlite3';

/**
 * Where opencode keeps its sessions, and how Tars names them: below the providers and the services, so the resume
 * check (utils/resume-session.ts), the provider and the session reader (services/opencode-sessions.ts) share it.
 * Measured on opencode 1.19.6 (20/11/2026): one SQLite database, `$XDG_DATA_HOME/opencode/opencode.db`, else
 * `~/.local/share/opencode/opencode.db`; a session is a `session` row, `ses_` and base62, with its `directory`.
 */

/**
 * The line opencode's prompt begins with when the agent has skills (opencode-provider.ts writes it), and its pattern at a
 * text's start: the same for every agent with the same skills, so the session reader reads past it (services/
 * opencode-sessions.ts, the Audit's M2 on #613).
 */
export function opencodeSkillsLine(skills: readonly string[]): string {
  return `[IMPORTANT: Use these skills for this session: ${skills.join(', ')}. Invoke them with /<skill-name> when relevant to the task.]`;
}
export const OPENCODE_SKILLS_LINE = String.raw`\[IMPORTANT: Use these skills for this session: [^\]
]*\]`;

/** A session id as opencode writes it: the only form that reaches a command line. */
export const OPENCODE_SESSION_ID = /^ses_[A-Za-z0-9]{8,64}$/;

/** How long a read waits on opencode's database while a writer holds it: a moment, never the driver's 5 s on the main thread. */
export const OPENCODE_LOCK_WAIT_MS = 50;

/** opencode's database, under its data folder (`name`: another build of opencode keeps its own). */
export function opencodeDbPath(env: NodeJS.ProcessEnv = process.env, homeDir = os.homedir(), name = 'opencode'): string {
  const data = env.XDG_DATA_HOME?.trim() || path.join(homeDir, '.local', 'share');
  return path.join(data, name, `${name}.db`);
}

/**
 * The UUID Tars knows an opencode session by: the hook routes take a UUID and nothing else (hooks-routes.ts,
 * SESSION_ID_SHAPE), and opencode's ids are not one. Made from the id, the same every time (a version 8 UUID of its
 * SHA-256). Null for anything but an opencode id.
 */
export function opencodeUuidOf(sessionId: string): string | null {
  if (!OPENCODE_SESSION_ID.test(sessionId)) return null;
  const h = createHash('sha256').update(`opencode-session:${sessionId}`).digest('hex');
  const variant = ((parseInt(h[16], 16) & 0x3) | 0x8).toString(16);
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-8${h.slice(13, 16)}-${variant}${h.slice(17, 20)}-${h.slice(20, 32)}`;
}

/**
 * What a launch says of its session: the one it resumes (`--session '<id>'`), or the one it forks (`--session '<id>'
 * --fork`: a restart's, which opencode 1.19.6 goes on with under a new id, measured), and the prompt it starts on
 * (`--prompt '<text>'`), unquoted as the shell would. From the line typed into a terminal (quoted words), or the
 * arguments a terminal runs (an exec launch, every terminal on Windows), each its own word.
 */
export interface OpencodeLaunchFrom { resume?: string; forkOf?: string; prompt?: string }

export function opencodeLaunchOf(line: string | readonly string[] | undefined): OpencodeLaunchFrom {
  const out: OpencodeLaunchFrom = {};
  let session: string | undefined;
  let fork = false;
  // A shell's `-c '<line>'` holds the whole line in one word: read as a line.
  if (Array.isArray(line) && !['--session', '--fork', '--prompt'].some((flag) => line.includes(flag))) return opencodeLaunchOf(line.join(' '));
  if (Array.isArray(line)) {
    const at = line.indexOf('--session');
    session = at >= 0 ? line[at + 1] : undefined;
    fork = line.includes('--fork');
    const p = line.indexOf('--prompt');
    if (p >= 0 && typeof line[p + 1] === 'string') out.prompt = line[p + 1];
  } else {
    const text = typeof line === 'string' ? line : '';
    // Flags come before the prompt: a task that mentions `--session` is prompt text, never a flag of the launch.
    const promptAt = text.indexOf("--prompt '");
    const flags = promptAt >= 0 ? text.slice(0, promptAt) : text;
    const m = /--session '?(ses_[A-Za-z0-9]+)'?( --fork)?/.exec(flags);
    session = m?.[1];
    fork = !!m?.[2];
    const p = /--prompt '((?:[^']|'\\'')*)'/.exec(text);
    if (p) out.prompt = p[1].replace(/'\\''/g, "'");
  }
  if (session && OPENCODE_SESSION_ID.test(session)) {
    if (fork) out.forkOf = session;
    else out.resume = session;
  }
  return out;
}

/** The session a launch line resumes (`--session '<id>'` without `--fork`), or undefined. */
export function opencodeSessionOfCommand(line: string | readonly string[] | undefined): string | undefined {
  return opencodeLaunchOf(line).resume;
}

const realOf = (p: string): string => { try { return fs.realpathSync(p); } catch { return path.resolve(p); } };
const sameDir = (a: string, b: string): boolean => {
  const ra = realOf(a);
  const rb = realOf(b);
  return process.platform === 'win32' || process.platform === 'darwin' ? ra.toLowerCase() === rb.toLowerCase() : ra === rb;
};

/**
 * opencode's id of the session Tars knows by `uuid`, when the database still has it in one of `folders`; null
 * otherwise, and when the database cannot be read. Opened read only: opencode may be writing it.
 */
export function opencodeSessionOf(uuid: string, folders: string[], dbPath = opencodeDbPath()): string | null {
  if (!fs.existsSync(dbPath)) return null;
  let db: Database.Database | undefined;
  try {
    db = new Database(dbPath, { readonly: true, fileMustExist: true, timeout: OPENCODE_LOCK_WAIT_MS });
    const rows = db.prepare('SELECT id, directory FROM session').all() as Array<{ id: unknown; directory: unknown }>;
    for (const row of rows) {
      if (typeof row.id !== 'string' || typeof row.directory !== 'string') continue;
      if (opencodeUuidOf(row.id) === uuid && folders.some((f) => sameDir(f, row.directory as string))) return row.id;
    }
    return null;
  } catch {
    return null;
  } finally {
    db?.close();
  }
}

/** What a database says of a session: at rest with nothing under it at work, something at work, or no answer. */
export type SessionRest = 'quiet' | 'working' | 'unknown';

/** Past this many sessions under one, the answer is that there is none, not a long read on the main thread. */
const SESSIONS_READ = 500;

/**
 * Whether opencode's session `sessionId` can be left and taken up again with nothing lost (services/agent-sleep.ts):
 * the database has it, its last message is an ended one, and so is the last one of every session under it (its
 * subagents', `parent_id`), which no process shows. A message ended is an assistant's with an `error`, or completed on
 * another `finish` than `tool-calls`, a step whose turn goes on. Kilo is a fork of opencode, with a database of its own:
 * read the same way, and one laid out otherwise answers `unknown`, as one that cannot be read. Opened read only.
 */
export function sessionRestOf(sessionId: string, dbPath: string): SessionRest {
  if (!fs.existsSync(dbPath)) return 'unknown';
  let db: Database.Database | undefined;
  try {
    db = new Database(dbPath, { readonly: true, fileMustExist: true, timeout: OPENCODE_LOCK_WAIT_MS });
    if (!db.prepare('SELECT id FROM session WHERE id = ?').get(sessionId)) return 'unknown';
    const under = db.prepare('SELECT id FROM session WHERE parent_id = ?');
    const last = db.prepare('SELECT data FROM message WHERE session_id = ? ORDER BY time_created DESC, id DESC LIMIT 1');
    const ids = [sessionId];
    for (let i = 0; i < ids.length; i++) {
      if (ids.length > SESSIONS_READ) return 'unknown';
      if (!endedOn((last.get(ids[i]) as { data: string } | undefined)?.data)) return 'working';
      ids.push(...(under.all(ids[i]) as Array<{ id: string }>).map((row) => row.id));
    }
    return 'quiet';
  } catch {
    return 'unknown';
  } finally {
    db?.close();
  }
}

/** Whether a session whose last message is this one has nothing going on. A session with no message has yet to begin. */
function endedOn(data: string | undefined): boolean {
  if (!data) return false;
  const message = JSON.parse(data) as { role?: string; error?: unknown; finish?: string; time?: { completed?: number } };
  if (message.role !== 'assistant') return false;
  return !!message.error || (!!message.time?.completed && message.finish !== 'tool-calls');
}

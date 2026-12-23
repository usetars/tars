import Database from 'better-sqlite3';
import { OPENCODE_LOCK_WAIT_MS } from '../providers/opencode-cli';

/**
 * The database OpenCode keeps its sessions in, and Kilo its own, a fork of it: the sessions, and what was said in one, by
 * pages, the same rows whatever tables they come from.
 *
 * Its tables are taken from what the file holds, never from a version number: OpenCode 1 writes `session`, `message` and
 * `part` (measured on 1.19.6; Kilo's public code has the same), OpenCode 2 `session_v2`, `session_message` and
 * `session_part` (read in the public code of 2.0.0 and 2.6.7, not measured). One file may hold both: a session is then
 * given once, from OpenCode 2's tables, and one that is only in the others from there.
 *
 * Read only. The driver has no asynchronous call: a caller asks for one page at a time, and lets the main process go on
 * between two. A store its program left closed is opened too, which makes its empty `-wal` and `-shm` beside it, as
 * opencode-sessions.ts does.
 */

export interface StoredSession {
  id: string;
  folder: string;
  title: string | null;
  /** The session a subagent's was made from. */
  parent: string | null;
  /** Epoch ms of its last change. */
  at: number;
}

export interface StoredMessage {
  id: string;
  role: 'user' | 'assistant';
  /** Epoch ms. */
  at: number;
  /** Its words, one for each text: no tool call, no thought, nothing the program added. */
  texts: string[];
  /** The message's own record, as its program wrote it: tokens, model, how it ended. */
  data: Record<string, unknown>;
}

/** `next`: what the following page is asked with; null after the last. */
export interface Page<T> { rows: T[]; next: string | null }

export interface SessionStore {
  /** The last made first. */
  sessions(after: string | null, limit: number): Page<StoredSession>;
  session(id: string): StoredSession | null;
  /** The oldest first; a message with no word of its own is given with no text. */
  messages(sessionId: string, after: string | null, limit: number): Page<StoredMessage>;
  close(): void;
}

type Tables = 'v1' | 'v2';
const SESSIONS: Record<Tables, string> = { v1: 'session', v2: 'session_v2' };

const objectOf = (data: unknown): Record<string, unknown> => {
  try {
    const o: unknown = typeof data === 'string' ? JSON.parse(data) : null;
    return o && typeof o === 'object' && !Array.isArray(o) ? o as Record<string, unknown> : {};
  } catch { return {}; }
};
const textOf = (part: unknown): string[] => {
  const p = part as { type?: unknown; text?: unknown; synthetic?: unknown; ignored?: unknown } | null;
  return p && p.type === 'text' && typeof p.text === 'string' && p.text.trim() && !p.synthetic && !p.ignored ? [p.text] : [];
};

/** Opens the database at `file`; throws when it is not there, is no database, or holds no table of sessions. */
export function openSessionStore(file: string): SessionStore {
  const db = new Database(file, { readonly: true, fileMustExist: true, timeout: OPENCODE_LOCK_WAIT_MS });
  try {
    const names = new Set((db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all() as Array<{ name: string }>).map(t => t.name));
    const has: Tables[] = [
      ...(names.has('session_v2') && names.has('session_message') ? ['v2' as const] : []),
      ...(names.has('session') && names.has('message') && names.has('part') ? ['v1' as const] : []),
    ];
    if (!has.length) throw new Error('This database has no table of sessions that Tars knows.');
    const separateParts = names.has('session_part');

    interface Row { n: number; id: string; directory: string; title: string | null; parent_id: string | null; time_updated: number }
    const COLUMNS = 'rowid AS n, id, directory, title, parent_id, time_updated';
    const given = (r: Row): StoredSession => ({ id: r.id, folder: r.directory, title: r.title || null, parent: r.parent_id || null, at: Number(r.time_updated) || 0 });
    const reads = has.map(v => ({
      v,
      page: db.prepare(`SELECT ${COLUMNS} FROM ${SESSIONS[v]} WHERE rowid < ?${v === 'v1' && has.includes('v2') ? ' AND id NOT IN (SELECT id FROM session_v2)' : ''} ORDER BY rowid DESC LIMIT ?`),
      one: db.prepare(`SELECT ${COLUMNS} FROM ${SESSIONS[v]} WHERE id = ?`),
    }));

    const sessions: SessionStore['sessions'] = (after, limit) => {
      const [from, below] = after ? after.split(':') : [has[0], ''];
      for (let i = Math.max(0, has.indexOf(from as Tables)); i < reads.length; i++) {
        const { v, page } = reads[i];
        const rows = page.all(v === from && below ? Number(below) : Number.MAX_SAFE_INTEGER, limit) as Row[];
        const next = rows.length === limit ? `${v}:${rows[rows.length - 1].n}` : i + 1 < reads.length ? `${reads[i + 1].v}:` : null;
        if (rows.length || !next) return { next, rows: rows.map(given) };
      }
      return { rows: [], next: null };
    };
    const session: SessionStore['session'] = id => {
      for (const { one } of reads) { const r = one.get(id) as Row | undefined; if (r) return given(r); }
      return null;
    };

    // ---- OpenCode 1: a message, then its parts ----
    const one = has.includes('v1') ? {
      messages: db.prepare('SELECT id, time_created AS at, data FROM message WHERE session_id = ? AND (time_created, id) > (?, ?) ORDER BY time_created, id LIMIT ?'),
      // A tool's output can be long: it is left in the database.
      texts: db.prepare("SELECT data FROM part WHERE message_id = ? AND json_valid(data) AND json_extract(data, '$.type') = 'text' ORDER BY id"),
    } : null;
    const oneMessages: SessionStore['messages'] = (sessionId, after, limit) => {
      if (!one) return { rows: [], next: null };
      const cut = after?.indexOf(':') ?? -1;
      const rows = one.messages.all(sessionId, after ? Number(after.slice(0, cut)) : -1, after ? after.slice(cut + 1) : '', limit) as Array<{ id: string; at: number; data: string }>;
      const last = rows[rows.length - 1];
      return {
        next: rows.length === limit ? `${last.at}:${last.id}` : null,
        rows: rows.flatMap((r): StoredMessage[] => {
          const data = objectOf(r.data);
          if (data.role !== 'user' && data.role !== 'assistant') return [];
          return [{ id: r.id, role: data.role, at: r.at, data, texts: (one.texts.all(r.id) as Array<{ data: string }>).flatMap(p => textOf(objectOf(p.data))) }];
        }),
      };
    };

    // ---- OpenCode 2: the user's words in the message, an answer's in its parts, beside it or inside ----
    const two = has.includes('v2') ? {
      any: db.prepare("SELECT 1 FROM session_message WHERE session_id = ? AND type IN ('user', 'assistant') LIMIT 1"),
      messages: db.prepare("SELECT id, type, seq, time_created AS at, data FROM session_message WHERE session_id = ? AND type IN ('user', 'assistant') AND seq > ? ORDER BY seq LIMIT ?"),
      texts: separateParts ? db.prepare("SELECT data FROM session_part WHERE message_id = ? AND type = 'text' ORDER BY ordinal") : null,
    } : null;
    const twoMessages: SessionStore['messages'] = (sessionId, after, limit) => {
      if (!two) return { rows: [], next: null };
      const rows = two.messages.all(sessionId, after ? Number(after) : -1, limit) as Array<{ id: string; type: 'user' | 'assistant'; seq: number; at: number; data: string }>;
      return {
        next: rows.length === limit ? String(rows[rows.length - 1].seq) : null,
        rows: rows.map((r): StoredMessage => {
          const data = objectOf(r.data);
          if (r.type === 'user') return { id: r.id, role: 'user', at: r.at, data, texts: textOf({ type: 'text', text: data.text }) };
          const beside = (two.texts?.all(r.id) as Array<{ data: string }> | undefined ?? []).flatMap(p => textOf({ type: 'text', ...objectOf(p.data) }));
          return { id: r.id, role: 'assistant', at: r.at, data, texts: beside.length ? beside : Array.isArray(data.content) ? data.content.flatMap(textOf) : [] };
        }),
      };
    };

    return {
      sessions,
      session,
      messages: (sessionId, after, limit) => (two?.any.get(sessionId) ? twoMessages : oneMessages)(sessionId, after, limit),
      close: () => { db.close(); },
    };
  } catch (err) {
    db.close();
    throw err;
  }
}

import Database from 'better-sqlite3';

/**
 * Databases as OpenCode writes them, made for the tests: the tables and columns are those of its public code, 1.19.6
 * (`session`, `message`, `part`; Kilo's are the same) and 2.6.7 (`session_v2`, `session_message`, `session_part`), less
 * the ones nothing here reads. In WAL mode, as both leave theirs.
 */

type Words = Array<['user' | 'assistant', string]>;
interface SessionRow { id: string; directory: string; title: string | null; at: number; parent?: string; version?: string }

const SESSION_COLUMNS = `id text PRIMARY KEY, project_id text NOT NULL, parent_id text, slug text NOT NULL, directory text NOT NULL,
  version text NOT NULL, time_created integer NOT NULL, time_updated integer NOT NULL, time_archived integer`;

function base(file: string, sessions: string) {
  const raw = new Database(file);
  raw.pragma('journal_mode = WAL');
  return {
    raw,
    session: (s: SessionRow) => {
      raw.prepare(`INSERT INTO ${sessions} (id, project_id, parent_id, slug, directory, title, version, time_created, time_updated) VALUES (?, 'p', ?, 'slug', ?, ?, ?, ?, ?)`)
        .run(s.id, s.parent ?? null, s.directory, s.title, s.version ?? '1.19.6', s.at, s.at);
    },
    close: () => { raw.close(); },
  };
}

export function opencodeOne(file: string) {
  const db = base(file, 'session');
  db.raw.exec(`CREATE TABLE IF NOT EXISTS session (${SESSION_COLUMNS}, title text NOT NULL);
    CREATE TABLE IF NOT EXISTS message (id text PRIMARY KEY, session_id text NOT NULL, time_created integer NOT NULL, time_updated integer NOT NULL, data text NOT NULL);
    CREATE TABLE IF NOT EXISTS part (id text PRIMARY KEY, message_id text NOT NULL, session_id text NOT NULL, time_created integer NOT NULL, time_updated integer NOT NULL, data text NOT NULL);
    CREATE INDEX IF NOT EXISTS message_session_time_created_id_idx ON message (session_id, time_created, id);
    CREATE INDEX IF NOT EXISTS part_message_id_id_idx ON part (message_id, id);
    CREATE INDEX IF NOT EXISTS part_session_idx ON part (session_id);`);
  let parts = 0;
  const messageId = (session: string, n: number) => `msg_${session}_${String(n).padStart(4, '0')}`;
  const part = (session: string, n: number, data: object) => {
    db.raw.prepare('INSERT INTO part VALUES (?, ?, ?, 1, 1, ?)').run(`prt_${String(parts++).padStart(6, '0')}`, messageId(session, n), session, JSON.stringify(data));
  };
  return {
    ...db,
    part,
    say: (session: string, words: Words, o: { sameTime?: boolean; from?: number } = {}) => {
      words.forEach(([role, text], i) => {
        const n = (o.from ?? 0) + i;
        const at = 1_000 + (o.sameTime ? 0 : n);
        db.raw.prepare('INSERT INTO message VALUES (?, ?, ?, ?, ?)').run(messageId(session, n), session, at, at, JSON.stringify({ role, time: { created: at } }));
        part(session, n, { type: 'text', text });
      });
    },
  };
}

export function opencodeTwo(file: string) {
  const db = base(file, 'session_v2');
  db.raw.exec(`CREATE TABLE IF NOT EXISTS session_v2 (${SESSION_COLUMNS}, title text);
    CREATE TABLE IF NOT EXISTS session_message (id text PRIMARY KEY, session_id text NOT NULL, type text NOT NULL, seq integer NOT NULL,
      time_created integer NOT NULL, time_updated integer NOT NULL, data text NOT NULL);
    CREATE TABLE IF NOT EXISTS session_part (message_id text NOT NULL, session_id text NOT NULL, ordinal integer NOT NULL, type text NOT NULL, call_id text,
      time_created integer NOT NULL, time_updated integer NOT NULL, data text NOT NULL, PRIMARY KEY (message_id, ordinal));
    CREATE UNIQUE INDEX IF NOT EXISTS session_message_session_seq_idx ON session_message (session_id, seq);`);
  let seq = 0;
  const message = (session: string, type: string, data: object): string => {
    const id = `msg_${session}_${seq}`;
    db.raw.prepare('INSERT INTO session_message VALUES (?, ?, ?, ?, ?, ?, ?)').run(id, session, type, seq, 1_000 + seq, 1_000 + seq, JSON.stringify(data));
    seq++;
    return id;
  };
  return {
    ...db,
    other: (session: string, type: string, data: object) => { message(session, type, data); },
    /** `inline`: an answer's parts in the message itself, as its schema has them, and not in `session_part`. */
    say: (session: string, words: Words, o: { inline?: boolean } = {}) => {
      for (const [role, text] of words) {
        if (role === 'user') { message(session, 'user', { text, time: { created: 1_000 } }); continue; }
        const content = [{ type: 'reasoning', text: 'a thought' }, { type: 'text', text }, { type: 'tool', id: 'c', name: 'bash', state: { status: 'completed' } }];
        const id = message(session, 'assistant', { agent: 'build', time: { created: 1_000 }, content: o.inline ? content : [] });
        if (!o.inline) content.forEach((c, i) => db.raw.prepare('INSERT INTO session_part VALUES (?, ?, ?, ?, NULL, 1, 1, ?)').run(id, session, i, c.type, JSON.stringify(c)));
      }
    },
  };
}

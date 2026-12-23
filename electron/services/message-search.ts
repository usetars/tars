import Database from 'better-sqlite3';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { MESSAGE_SEARCH_DB_FILE } from '../constants';
import type { AgentStatus } from '../types';
import { redactSecrets } from '../utils/redact-secrets';
import { chatFilesKey, readChatItems, type NumberedItem } from './chat-history';
import type { Chat } from './chats';
import type { ScrubContext } from './trace-scrub';

export { MESSAGE_SEARCH_DB_FILE };

export interface MessageSearchHit {
  /** What `textOf` takes. */
  rowid: number;
  chatId: string;
  chatTitle: string;
  itemId: string;
  n: number;
  kind: string;
  at: string | null;
  speaker: string;
}

export interface MessageSearchOptions {
  dbFile?: string;
  homeDir?: string;
  /** The secrets to mask, or a getter asked at each sync that has something to index, so settings changed since the last one are masked too. */
  scrub?: Partial<ScrubContext> | (() => Partial<ScrubContext> | Promise<Partial<ScrubContext>>);
  sliceMs?: number;
}

export interface MessageSearchSyncDeps {
  runnerOf?: (chat: Chat) => AgentStatus | undefined;
  runners?: ReadonlyMap<string, AgentStatus>;
  nameOf?: (agentId: string) => string | undefined;
}

export interface MessageSearchSyncResult {
  indexed: number;
  chats: number;
  removed: number;
}

export interface MessageSearch {
  sync(chats: Chat[], deps?: MessageSearchSyncDeps): Promise<MessageSearchSyncResult>;
  search(query: string, opts?: { limit?: number }): MessageSearchHit[];
  /** A hit's whole text, which can be megabytes: read one at a time. Null once the message is gone. */
  textOf(rowid: number): string | null;
  close(): void;
}

interface ChatRow {
  chat_id: string;
  title: string;
  indexed_count: number;
  last_item_id: string | null;
  files_key: string | null;
}

interface MessageRow {
  chatId: string;
  itemId: string;
  n: number;
  kind: string;
  at: string | null;
  speaker: string;
  text: string;
}

const SCHEMA = `
  CREATE TABLE IF NOT EXISTS chats (
    chat_id TEXT PRIMARY KEY,
    title TEXT NOT NULL,
    indexed_count INTEGER NOT NULL DEFAULT 0,
    last_item_id TEXT,
    files_key TEXT
  );
  CREATE TABLE IF NOT EXISTS messages (
    rowid INTEGER PRIMARY KEY AUTOINCREMENT,
    chat_id TEXT NOT NULL,
    item_id TEXT NOT NULL,
    n INTEGER NOT NULL,
    kind TEXT NOT NULL,
    at TEXT,
    speaker TEXT NOT NULL DEFAULT '',
    text TEXT NOT NULL,
    UNIQUE(chat_id, item_id)
  );
  CREATE INDEX IF NOT EXISTS messages_chat ON messages(chat_id);
  CREATE VIRTUAL TABLE IF NOT EXISTS messages_fts USING fts5(
    text,
    content='messages',
    content_rowid='rowid',
    tokenize='unicode61 remove_diacritics 2'
  );
  CREATE TRIGGER IF NOT EXISTS messages_ai AFTER INSERT ON messages BEGIN
    INSERT INTO messages_fts(rowid, text) VALUES (new.rowid, new.text);
  END;
  CREATE TRIGGER IF NOT EXISTS messages_ad AFTER DELETE ON messages BEGIN
    INSERT INTO messages_fts(messages_fts, rowid, text) VALUES ('delete', old.rowid, old.text);
  END;
  CREATE TRIGGER IF NOT EXISTS messages_au AFTER UPDATE ON messages BEGIN
    INSERT INTO messages_fts(messages_fts, rowid, text) VALUES ('delete', old.rowid, old.text);
    INSERT INTO messages_fts(rowid, text) VALUES (new.rowid, new.text);
  END;
`;

const yieldToLoop = () => new Promise<void>((resolve) => setImmediate(resolve));

function restrictMode(file: string): void {
  try {
    if (fs.existsSync(file)) fs.chmodSync(file, 0o600);
  } catch {
    // Windows does not apply POSIX modes.
  }
}

function restrictIndexFiles(dbFile: string): void {
  restrictMode(dbFile);
  restrictMode(`${dbFile}-wal`);
  restrictMode(`${dbFile}-shm`);
}

function prepareIndexFile(dbFile: string): void {
  fs.mkdirSync(path.dirname(dbFile), { recursive: true, mode: 0o700 });
  if (!fs.existsSync(dbFile)) {
    const fd = fs.openSync(dbFile, 'a', 0o600);
    fs.closeSync(fd);
  }
  restrictMode(dbFile);
}

function secretScrubber(scrub?: Partial<ScrubContext>): (text: string) => string {
  const exact = [...(scrub?.knownSecrets ?? []), ...(scrub?.envValues ?? [])]
    .filter((value): value is string => typeof value === 'string' && value.length >= 8)
    .sort((a, b) => b.length - a.length);
  return (text: string): string => {
    let out = text;
    for (const value of exact) {
      if (out.includes(value)) out = out.split(value).join('[redacted]');
    }
    return redactSecrets(out);
  };
}

function ftsQuery(query: string): string {
  const tokens = query.match(/[\p{L}\p{N}\p{M}]+/gu) ?? [];
  return tokens.map((token) => `"${token.replace(/"/g, '""')}"`).join(' ');
}

/** Who said an item, as the chat page names them. */
function speakerOf(item: NumberedItem, runnerName: string | undefined): string {
  switch (item.kind) {
    case 'user': return 'You';
    case 'message': return item.from || 'Agent';
    case 'note': return item.from || 'Tars';
    case 'text':
    case 'tool': return runnerName || 'Agent';
    case 'raw': return runnerName || 'Tars';
    default: return '';
  }
}

export function openMessageSearch(options: MessageSearchOptions = {}): MessageSearch {
  const dbFile = options.dbFile ?? MESSAGE_SEARCH_DB_FILE;
  const homeDir = options.homeDir ?? os.homedir();
  const sliceMs = Math.max(1, Math.min(50, options.sliceMs ?? 35));
  const scrubNow = async (): Promise<(text: string) => string> => (
    secretScrubber(await (typeof options.scrub === 'function' ? options.scrub() : options.scrub))
  );

  prepareIndexFile(dbFile);
  const db = new Database(dbFile);

  const initialized = db.prepare("SELECT 1 AS ok FROM sqlite_master WHERE type = 'table' AND name = 'messages'").get();
  const autoVacuum = Number(db.pragma('auto_vacuum', { simple: true }));
  if (!initialized) {
    db.pragma('auto_vacuum = INCREMENTAL');
  } else if (autoVacuum !== 2) {
    db.pragma('auto_vacuum = INCREMENTAL');
    db.pragma('VACUUM');
  }

  db.pragma('journal_mode = WAL');
  db.pragma('synchronous = NORMAL');
  // A checkpoint runs inside a commit: small enough (about 1 MB) that it never holds the main thread for long.
  db.pragma('wal_autocheckpoint = 250');
  db.pragma('journal_size_limit = 16777216');
  db.pragma('busy_timeout = 2000');
  db.exec(SCHEMA);
  const messageColumns = db.prepare('PRAGMA table_info(messages)').all() as Array<{ name: string }>;
  if (messageColumns.length && !messageColumns.some((column) => column.name === 'speaker')) {
    db.exec("ALTER TABLE messages ADD COLUMN speaker TEXT NOT NULL DEFAULT ''");
  }
  restrictIndexFiles(dbFile);

  const getChat = db.prepare('SELECT chat_id, title, indexed_count, last_item_id, files_key FROM chats WHERE chat_id = ?');
  const insertChat = db.prepare('INSERT INTO chats (chat_id, title, indexed_count, last_item_id) VALUES (?, ?, 0, NULL)');
  const updateTitle = db.prepare('UPDATE chats SET title = ? WHERE chat_id = ?');
  const updateState = db.prepare('UPDATE chats SET indexed_count = ?, last_item_id = ?, files_key = ? WHERE chat_id = ?');
  const deleteMessages = db.prepare('DELETE FROM messages WHERE chat_id = ?');
  const deleteMessageBatch = db.prepare('DELETE FROM messages WHERE rowid IN (SELECT rowid FROM messages WHERE chat_id = ? LIMIT 256)');
  const deleteChat = db.prepare('DELETE FROM chats WHERE chat_id = ?');
  const listChatIds = db.prepare('SELECT chat_id FROM chats');
  const insertMessage = db.prepare(
    'INSERT OR IGNORE INTO messages (chat_id, item_id, n, kind, at, speaker, text) VALUES (?, ?, ?, ?, ?, ?, ?)'
  );
  const insertBatch = db.transaction((rows: MessageRow[]) => {
    for (const row of rows) {
      insertMessage.run(row.chatId, row.itemId, row.n, row.kind, row.at, row.speaker, row.text);
    }
  });
  const searchStmt = db.prepare(`
    SELECT m.rowid AS rowid, m.chat_id AS chatId, c.title AS chatTitle, m.item_id AS itemId,
           m.n AS n, m.kind AS kind, m.at AS at, m.speaker AS speaker
    FROM messages_fts
    JOIN messages m ON m.rowid = messages_fts.rowid
    JOIN chats c ON c.chat_id = m.chat_id
    WHERE messages_fts MATCH ?
    ORDER BY bm25(messages_fts), m.rowid
    LIMIT ?
  `);
  const textStmt = db.prepare('SELECT text FROM messages WHERE rowid = ?').pluck();

  let tail: Promise<unknown> = Promise.resolve();
  let closed = false;

  async function runSync(chats: Chat[], deps: MessageSearchSyncDeps): Promise<MessageSearchSyncResult> {
    if (closed) throw new Error('message search is closed');
    let scrub: ((text: string) => string) | null = null;
    let indexed = 0;
    let removed = 0;
    let sliceStart = Date.now();
    const yieldIfDue = async (): Promise<void> => {
      if (Date.now() - sliceStart < sliceMs) return;
      await yieldToLoop();
      sliceStart = Date.now();
    };

    const present = new Set(chats.map((chat) => chat.id));
    const known = listChatIds.all() as Array<{ chat_id: string }>;
    for (const row of known) {
      if (present.has(row.chat_id)) continue;
      while (deleteMessageBatch.run(row.chat_id).changes > 0) {
        await yieldIfDue();
      }
      deleteChat.run(row.chat_id);
      removed += 1;
      await yieldIfDue();
    }

    for (const chat of chats) {
      const runner = deps.runnerOf?.(chat) ?? deps.runners?.get(chat.id);
      const state = getChat.get(chat.id) as ChatRow | undefined;
      // Taken before the read: what the chat gains meanwhile is for the next sync.
      const filesKey = await chatFilesKey(chat, { runner, homeDir });
      if (state && state.files_key === filesKey) {
        if (state.title !== chat.title) updateTitle.run(chat.title, chat.id);
        await yieldIfDue();
        continue;
      }
      let items: NumberedItem[];
      try {
        // A chat already indexed that gained something is likely to gain again at its next turn: only that one is kept.
        items = await readChatItems(chat, { runner, nameOf: deps.nameOf, homeDir, keep: state?.files_key ? 'recent' : 'none' });
      } catch {
        continue;
      }
      await yieldIfDue();

      let start = state?.indexed_count ?? 0;
      if (start > items.length || (start > 0 && items[start - 1]?.id !== state?.last_item_id)) {
        deleteMessages.run(chat.id);
        start = 0;
      }
      if (state) updateTitle.run(chat.title, chat.id);
      else insertChat.run(chat.id, chat.title);

      if (start < items.length) {
        scrub ??= await scrubNow();
        let batch: MessageRow[] = [];
        let bytes = 0;
        const runnerName = runner?.name
          || (chat.runnerId ? deps.nameOf?.(chat.runnerId) : undefined)
          || undefined;
        const flush = (): void => {
          if (!batch.length) return;
          insertBatch(batch);
          indexed += batch.length;
          batch = [];
          bytes = 0;
        };
        for (let i = start; i < items.length; i += 1) {
          const item = items[i];
          // What parts the sessions was said by nobody.
          const text = item.kind === 'divider' ? '' : scrub(item.text);
          if (text) {
            batch.push({ chatId: chat.id, itemId: item.id, n: item.n, kind: item.kind, at: item.at, speaker: speakerOf(item, runnerName), text });
            bytes += Buffer.byteLength(text, 'utf8');
          }
          if (batch.length >= 32 || bytes >= 131072 || Date.now() - sliceStart >= sliceMs) {
            flush();
            await yieldIfDue();
          }
        }
        flush();
      }
      updateState.run(items.length, items.length ? items[items.length - 1].id : null, filesKey, chat.id);
      await yieldIfDue();
    }

    if (removed > 0) {
      const autoVacuumNow = Number(db.pragma('auto_vacuum', { simple: true }));
      if (autoVacuumNow === 2) {
        let free = Number(db.pragma('freelist_count', { simple: true }));
        while (free > 0) {
          db.pragma('incremental_vacuum(64)');
          await yieldIfDue();
          const next = Number(db.pragma('freelist_count', { simple: true }));
          if (next >= free) break;
          free = next;
        }
      } else {
        db.pragma('VACUUM');
      }
      try {
        db.pragma('wal_checkpoint(TRUNCATE)');
      } catch {
        // A checkpoint waits for readers; the next sync or close tries again.
      }
    }

    restrictIndexFiles(dbFile);
    return { indexed, chats: chats.length, removed };
  }

  return {
    sync(chats, deps = {}) {
      const run = tail.then(() => runSync(chats, deps));
      tail = run.catch(() => undefined);
      return run;
    },
    search(query, opts = {}) {
      const match = ftsQuery(query);
      if (!match) return [];
      const requested = opts.limit;
      const limit = typeof requested === 'number' && Number.isInteger(requested)
        ? Math.max(1, Math.min(200, requested))
        : 50;
      return searchStmt.all(match, limit) as MessageSearchHit[];
    },
    textOf(rowid) {
      return (textStmt.get(rowid) as string | undefined) ?? null;
    },
    close() {
      if (closed) return;
      closed = true;
      try {
        db.pragma('wal_checkpoint(TRUNCATE)');
      } catch {
        // Closing still releases the handle below.
      }
      try {
        db.close();
      } finally {
        restrictIndexFiles(dbFile);
      }
    },
  };
}

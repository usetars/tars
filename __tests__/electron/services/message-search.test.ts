/**
 * Searching the chats' messages (electron/services/message-search.ts).
 *
 * The search gives what a chat shows, so it stands on the parser and reader
 * of the chat page (services/chat-history.ts, services/chat-transcript.ts):
 * the items of each chat, never the raw transcript. It keeps a SQLite FTS5
 * index of its own under ~/.tars-private, mode 0600, outside the traces'
 * database, and fills it in small slices so the main process is never held
 * for long.
 *
 * How it fails, written before the code:
 *  1. A word inside a message is not found, or the hit does not say which
 *     chat, item, position, kind and text it came from.
 *  2. Accents and capitals are not ignored: "resume" misses "Résumé", or
 *     "RÉSUMÉ" misses "resume".
 *  3. Two words must be adjacent or in order: "bravo alpha" misses "alpha
 *     bravo", or a message holding only one of them matches.
 *  4. Characters that mean something to FTS5 (`"`, `*`, `-`, `:`) are parsed
 *     as syntax: the query throws, matches as a wildcard or column filter, or
 *     a query of only punctuation throws instead of answering nothing.
 *  5. An unreadable transcript, or a line cut mid-write, fails the sync
 *     instead of being skipped, or the cut fragment is indexed as a message.
 *  6. A message appended since the last sync is not found on the next sync,
 *     or is indexed twice.
 *  7. A chat deleted since the last sync is still found.
 *  8. What a tool printed (its tool_result) is indexed, or a secret in a
 *     message is found, or the raw secret is written into the index file.
 *  9. The index file is not of its own under ~/.tars-private at mode 0600, or
 *     it cannot be deleted and rebuilt from the transcripts.
 *
 * Added before the fixes of the Audit's reading of #1075 (2026-12-23):
 * 10. A sync opens again the transcripts of the chats that gained nothing, or
 *     misses what one gained because it no longer opens it, after a restart too.
 * 11. The secrets are gathered at a sync that has nothing to index; or their
 *     getter answers later and a message is indexed before it did; or it
 *     fails and the message is indexed all the same.
 * 12. The lines that part a chat's sessions, which nobody said, are found.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { encodeProjectDirName } from '../../../electron/utils/resume-session';
import { openMessageSearch, MESSAGE_SEARCH_DB_FILE, type MessageSearch } from '../../../electron/services/message-search';
import type { Chat } from '../../../electron/services/chats';

const AT = '2026-12-22T10:00:00.000Z';

let tmp: string;
let homeDir: string;
let projectPath: string;
let dbFile: string;
let search: MessageSearch | null = null;

beforeEach(() => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'tars-message-search-'));
  homeDir = path.join(tmp, 'home');
  projectPath = path.join(tmp, 'project');
  fs.mkdirSync(homeDir, { recursive: true });
  fs.mkdirSync(projectPath, { recursive: true });
  dbFile = path.join(tmp, 'message-search.db');
});

afterEach(() => {
  search?.close();
  search = null;
  fs.rmSync(tmp, { recursive: true, force: true });
});

function transcriptFile(sessionId: string): string {
  const dir = path.join(homeDir, '.claude', 'projects', encodeProjectDirName(fs.realpathSync(projectPath)));
  fs.mkdirSync(dir, { recursive: true });
  return path.join(dir, `${sessionId}.jsonl`);
}

function appendLine(sessionId: string, line: unknown): void {
  fs.appendFileSync(transcriptFile(sessionId), `${JSON.stringify(line)}\n`);
}

function appendRaw(sessionId: string, text: string): void {
  fs.appendFileSync(transcriptFile(sessionId), text);
}

function makeUnreadable(sessionId: string): void {
  fs.mkdirSync(transcriptFile(sessionId), { recursive: true });
}

function userLine(uuid: string, text: string): unknown {
  return { type: 'user', uuid, timestamp: AT, message: { role: 'user', content: text } };
}

function chatOf(id: string, sessionIds: string[], title = id): Chat {
  return {
    id, projectPath, number: 1, title, titleSource: 'user', runnerId: null, sessionIds,
    pinned: false, snoozedUntil: null, settledAt: null, inbox: false, createdAt: AT, updatedAt: AT, lastActivityAt: AT,
  };
}

describe('message search', () => {
  it('finds a word inside a message and says where it was', async () => {
    appendLine('s1', userLine('u1', 'the deployment checklist lives in the wiki'));
    search = openMessageSearch({ dbFile, homeDir });
    await search.sync([chatOf('c1', ['s1'], 'Ops')]);
    const hits = search.search('deployment');
    expect(hits).toHaveLength(1);
    expect(hits[0]).toMatchObject({ chatId: 'c1', chatTitle: 'Ops', itemId: 'u1', n: 0, kind: 'user' });
    expect(search.textOf(hits[0].rowid)).toContain('deployment checklist');
  });

  it('ignores accents and capitals', async () => {
    appendLine('s1', userLine('u1', 'Le Résumé de la réunion est prêt'));
    appendLine('s1', userLine('u2', 'CAFÉ opens at noon'));
    search = openMessageSearch({ dbFile, homeDir });
    await search.sync([chatOf('c1', ['s1'])]);
    expect(search.search('resume').map((h) => h.itemId)).toEqual(['u1']);
    expect(search.search('RÉSUMÉ').map((h) => h.itemId)).toEqual(['u1']);
    expect(search.search('REUNION').map((h) => h.itemId)).toEqual(['u1']);
    expect(search.search('cafe').map((h) => h.itemId)).toEqual(['u2']);
    expect(search.search('CAFÉ').map((h) => h.itemId)).toEqual(['u2']);
  });

  it('finds two words in any order, and only when both are there', async () => {
    appendLine('s1', userLine('u1', 'alpha bravo charlie'));
    appendLine('s1', userLine('u2', 'alpha only'));
    search = openMessageSearch({ dbFile, homeDir });
    await search.sync([chatOf('c1', ['s1'])]);
    expect(search.search('alpha bravo').map((h) => h.itemId)).toEqual(['u1']);
    expect(search.search('bravo alpha').map((h) => h.itemId)).toEqual(['u1']);
    expect(search.search('charlie delta')).toEqual([]);
  });

  it('treats search-engine syntax characters as text', async () => {
    appendLine('s1', userLine('u1', 'say "hello" to foo-bar, read a*b, see note: alpha'));
    appendLine('s1', userLine('u2', 'either this or that'));
    appendLine('s1', userLine('u3', 'apple banana only'));
    search = openMessageSearch({ dbFile, homeDir });
    await search.sync([chatOf('c1', ['s1'])]);
    expect(search.search('"hello"').map((h) => h.itemId)).toEqual(['u1']);
    expect(search.search('foo-bar').map((h) => h.itemId)).toEqual(['u1']);
    expect(search.search('a*b').map((h) => h.itemId)).toEqual(['u1']);
    expect(search.search('note: alpha').map((h) => h.itemId)).toEqual(['u1']);
    expect(search.search('OR').map((h) => h.itemId)).toEqual(['u2']);
    expect(search.search('"*:-')).toEqual([]);
    expect(() => search!.search('"unclosed')).not.toThrow();
  });

  it('skips an unreadable or cut file without failing the search', async () => {
    appendLine('s-good', userLine('u-good', 'the good transcript survives'));
    appendLine('s-cut', userLine('u-cut-ok', 'the complete line survives'));
    appendRaw('s-cut', '{"type":"user","uuid":"u-cut","message":{"role":"user","content":"cutneedle');
    makeUnreadable('s-dir');
    search = openMessageSearch({ dbFile, homeDir });
    await expect(search.sync([
      chatOf('good', ['s-good']),
      chatOf('cut', ['s-cut']),
      chatOf('unreadable', ['s-dir']),
    ])).resolves.toBeDefined();
    expect(search.search('good transcript').map((h) => h.chatId)).toEqual(['good']);
    expect(search.search('complete line').map((h) => h.chatId)).toEqual(['cut']);
    expect(search.search('cutneedle')).toEqual([]);
  });

  it('finds a message added since the last search, once', async () => {
    appendLine('s1', userLine('u1', 'firstword is already here'));
    const chat = chatOf('c1', ['s1']);
    search = openMessageSearch({ dbFile, homeDir });
    await search.sync([chat]);
    expect(search.search('secondword')).toEqual([]);
    appendLine('s1', userLine('u2', 'secondword arrives later'));
    await search.sync([chat]);
    expect(search.search('secondword').map((h) => h.itemId)).toEqual(['u2']);
    expect(search.search('firstword').map((h) => h.itemId)).toEqual(['u1']);
    await search.sync([chat]);
    expect(search.search('secondword')).toHaveLength(1);
  });

  it('forgets a deleted chat', async () => {
    appendLine('s1', userLine('u1', 'retiredword was here'));
    appendLine('s2', userLine('u2', 'keptword is here'));
    const first = chatOf('c1', ['s1']);
    const second = chatOf('c2', ['s2']);
    search = openMessageSearch({ dbFile, homeDir });
    await search.sync([first, second]);
    expect(search.search('retiredword').map((h) => h.chatId)).toEqual(['c1']);
    await search.sync([second]);
    expect(search.search('retiredword')).toEqual([]);
    expect(search.search('keptword').map((h) => h.chatId)).toEqual(['c2']);
  });

  it('never finds what a tool printed, nor a secret', async () => {
    const secret = 'sk-ant-api03-SECRETSECRETSECRETSECRET1234567890';
    const known = 'known-secret-value-1234567890';
    appendLine('s1', userLine('u1', `quarterly report: the key is ${secret}`));
    appendLine('s1', userLine('u2', `the password is ${known}`));
    appendLine('s1', {
      type: 'assistant', uuid: 'a1', timestamp: AT,
      message: { role: 'assistant', content: [{ type: 'tool_use', id: 'tu1', name: 'Bash', input: { command: 'cat notes.txt' } }] },
    });
    appendLine('s1', {
      type: 'user', uuid: 'u3', timestamp: AT,
      message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'tu1', content: 'tooloutputneedle' }] },
    });
    search = openMessageSearch({ dbFile, homeDir, scrub: { homeDirs: [], knownSecrets: [known], envValues: [] } });
    await search.sync([chatOf('c1', ['s1'])]);
    expect(search.search('tooloutputneedle')).toEqual([]);
    expect(search.search(secret)).toEqual([]);
    expect(search.search(known)).toEqual([]);
    expect(search.search('quarterly').map((h) => h.itemId)).toEqual(['u1']);
    search.close();
    search = null;
    const files = [dbFile, `${dbFile}-wal`, `${dbFile}-shm`].filter((f) => fs.existsSync(f));
    const raw = files.map((f) => fs.readFileSync(f));
    expect(raw.some((buf) => buf.includes(Buffer.from(secret)) || buf.includes(Buffer.from(known)))).toBe(false);
  });

  it('finds a file path in a message but not a key in the same message', async () => {
    const key = 'sk-ant-api03-PATHCHECKKEYPATHCHECKKEY1234567890';
    const file = path.join(projectPath, 'notes', 'deployment-checklist.md');
    appendLine('s1', userLine('u1', `read ${file} with key ${key}`));
    search = openMessageSearch({ dbFile, homeDir });
    await search.sync([chatOf('c1', ['s1'])]);
    expect(search.search('checklist').map((h) => h.itemId)).toEqual(['u1']);
    expect(search.search('notes').map((h) => h.itemId)).toEqual(['u1']);
    expect(search.search(key)).toEqual([]);
  });

  it('rebuilds itself when its index file is deleted', async () => {
    appendLine('s1', userLine('u1', 'rebuildneedle lives in the transcript'));
    const chat = chatOf('c1', ['s1']);
    search = openMessageSearch({ dbFile, homeDir });
    await search.sync([chat]);
    expect(search.search('rebuildneedle')).toHaveLength(1);
    search.close();
    search = null;
    for (const f of [dbFile, `${dbFile}-wal`, `${dbFile}-shm`]) fs.rmSync(f, { force: true });
    search = openMessageSearch({ dbFile, homeDir });
    expect(search.search('rebuildneedle')).toEqual([]);
    await search.sync([chat]);
    expect(search.search('rebuildneedle').map((h) => h.itemId)).toEqual(['u1']);
  });

  it('keeps its own file under ~/.tars-private at mode 0600, outside the traces folder', async () => {
    appendLine('s1', userLine('u1', 'defaultpathneedle lives here'));
    const opened = openMessageSearch({ homeDir });
    try {
      await opened.sync([chatOf('c1', ['s1'])]);
      expect(opened.search('defaultpathneedle')).toHaveLength(1);
    } finally {
      opened.close();
    }
    expect(fs.existsSync(MESSAGE_SEARCH_DB_FILE)).toBe(true);
    expect(path.resolve(MESSAGE_SEARCH_DB_FILE)).toBe(path.resolve(path.join(os.homedir(), '.tars-private', 'message-search.db')));
    if (process.platform !== 'win32') expect(fs.statSync(MESSAGE_SEARCH_DB_FILE).mode & 0o777).toBe(0o600);
    const tracesDir = path.join(os.homedir(), '.tars', 'traces') + path.sep;
    expect(path.resolve(MESSAGE_SEARCH_DB_FILE).startsWith(path.resolve(tracesDir))).toBe(false);
  });

  it('10: opens only the transcripts that gained something, after a restart too', async () => {
    appendLine('s1', userLine('u1', 'firstchatword'));
    appendLine('s2', userLine('u2', 'secondchatword'));
    const chats = [chatOf('c1', ['s1']), chatOf('c2', ['s2'])];
    search = openMessageSearch({ dbFile, homeDir });
    await search.sync(chats);
    const open = vi.spyOn(fs.promises, 'open');
    const opened = () => open.mock.calls.map((call) => path.basename(String(call[0])));
    try {
      await search.sync(chats);
      expect(opened()).toEqual([]);
      search.close();
      search = openMessageSearch({ dbFile, homeDir });
      await search.sync(chats);
      expect(opened(), 'after a restart').toEqual([]);
      appendLine('s2', userLine('u3', 'gainedword'));
      await search.sync(chats);
      expect(opened()).toEqual(['s2.jsonl']);
    } finally {
      open.mockRestore();
    }
    expect(search.search('gainedword').map((h) => h.chatId)).toEqual(['c2']);
    expect(search.search('firstchatword')).toHaveLength(1);
    expect(search.search('secondchatword')).toHaveLength(1);
  });

  it('10: still takes the new title of a chat that gained nothing', async () => {
    appendLine('s1', userLine('u1', 'titledword'));
    search = openMessageSearch({ dbFile, homeDir });
    await search.sync([chatOf('c1', ['s1'], 'Before')]);
    await search.sync([chatOf('c1', ['s1'], 'After')]);
    expect(search.search('titledword').map((h) => h.chatTitle)).toEqual(['After']);
  });

  it('11: gathers the secrets only when there is something to index, and waits for them', async () => {
    const secret = 'latesecretvalue123';
    let asked = 0;
    let fails = false;
    appendLine('s1', userLine('u1', `openingword ${secret}`));
    const chat = chatOf('c1', ['s1']);
    search = openMessageSearch({ dbFile, homeDir, scrub: async () => {
      asked += 1;
      await new Promise((resolve) => setTimeout(resolve, 20));
      if (fails) throw new Error('the secrets cannot be read');
      return { knownSecrets: [secret] };
    } });
    await search.sync([chat]);
    expect(asked).toBe(1);
    expect(search.search('openingword')).toHaveLength(1);
    expect(search.search(secret)).toEqual([]);
    await search.sync([chat]);
    expect(asked, 'nothing new: not asked again').toBe(1);
    fails = true;
    appendLine('s1', userLine('u2', `closingword ${secret}`));
    await expect(search.sync([chat])).rejects.toThrow('the secrets cannot be read');
    expect(search.search('closingword'), 'not indexed without them').toEqual([]);
    fails = false;
    await search.sync([chat]);
    expect(search.search('closingword'), 'indexed at the next sync').toHaveLength(1);
    expect(search.search(secret)).toEqual([]);
  });

  it('12: does not find the lines that part the sessions', async () => {
    appendLine('s1', userLine('u1', 'one'));
    appendLine('s2', userLine('u2', 'this session is about parity'));
    search = openMessageSearch({ dbFile, homeDir });
    await search.sync([chatOf('c1', ['s1', 's2'])]);
    expect(search.search('session').map((h) => h.itemId)).toEqual(['u2']);
  });
});

import * as fs from 'fs';
import * as path from 'path';
import { encodeProjectDirName } from '../utils/resume-session';
import { redactSecrets } from '../utils/redact-secrets';
import { writeSecretFileSync } from '../utils/secret-file';
import { opencodeUuidOf } from '../providers/opencode-cli';
import { AGY_CONVERSATION_ID } from './antigravity';
import { openSessionStore, type Page, type SessionStore, type StoredMessage, type StoredSession } from './opencode-store';
import { qwenProjectDir } from './qwen-code';
import { maskTitle } from './recent-conversations';
import {
  agentNamedIn, folderIn, GROK_SUMMARY, isObj, LABEL, metaOf, parse, SAID, storedSaid, str,
  type Ends, type FileProvider, type Meta, type Said, type SessionMessage, type SessionProvider,
} from './session-formats';
import { grokProjectSlug } from './terminal-answer';

export type { SessionMessage, SessionProvider } from './session-formats';

/**
 * The conversations the CLIs keep of Tars's projects, for the window's Search and project pages (3.0.0): whatever their
 * age, those Tars began included, each with its title, its agent and how many messages it holds; and the first messages of
 * one. The same row for every CLI: Claude Code, codex, pi, Qwen Code, OpenCode, Kilo, grok and the Antigravity CLI.
 * session-formats.ts says what each writes, opencode-store.ts reads the two that keep a database, and
 * project-sessions.test.ts says each way this goes wrong.
 *
 * recent-conversations.ts lists what a first run may take up as agents: 30 days, the user's own alone, with its
 * account. This one is only for reading, and shares its rule for titles (maskTitle).
 *
 * What it costs. The CLIs keep gigabytes, so:
 * - Nothing is read when Tars starts: only a page that asks reads. The list of projects reads one small file.
 * - Where a session ran is found first, from the name of its folder or the first 4 KB of its file; only the sessions of
 *   the projects asked for are read further, at their two ends, the newest first, a few at a time.
 * - An answer waits `waitMs` at most, gives what is known, and says with `reading` that the rest is on its way.
 * - What is known is kept in `indexFile`, in the private folder: what has not changed (its inode, size and date; for a
 *   database, its size and date) is not read again, after a restart either. It holds the titles of Tars's projects alone,
 *   masked, and no other word.
 * - A count reads a whole session, once, then what it gained: only for the rows it is asked for. Those not ready are null,
 *   and `counting` says so.
 * Every read of a file is asynchronous and by slices; a database is read by small pages, with the main process let go on
 * between them.
 */

/** The CLIs whose sessions Tars does not read: named to the user where one is used, never passed over. */
export const NOT_READ = ['amp', 'gemini'] as const;
export type NotRead = { provider: (typeof NOT_READ)[number] } | { provider: 'antigravity'; byHand: true };

export interface SessionAgent { id: string; name: string; projectPath: string; worktreePath?: string; provider?: string }

export interface ProjectSessionsDeps {
  home: string;
  /** Each Claude Code `projects` folder: the first account's, and each other's that is not a link to it. */
  claudeRoots(): string[];
  codexHome(): string;
  /** Where Tars's pi agents keep their sessions, one folder per agent. */
  piRoot(): string;
  /** Where pi keeps those of a user who starts it by hand, one folder per project. */
  piOwnRoot(): string;
  qwenRoot(): string;
  grokHome(): string;
  /** Where the Antigravity CLI keeps its conversations: nothing there says in which folder one was held. */
  agyBrain(): string;
  databases(): Array<{ provider: 'opencode' | 'kilo'; file: string }>;
  /** Amp is on this computer. */
  ampHere(): Promise<boolean>;
  /** Tars's projects: added, or an agent's. */
  projects(): string[];
  /** Those the user removed: none of their sessions is given. */
  removed(): string[];
  /** Where a project's folder was before it was moved: a session names the folder it ran in. */
  formerPaths(project: string): string[];
  agents(): SessionAgent[];
  /** The sessions Tars's agents and chats hold. */
  held(): Array<{ agentId: string; sessionIds: string[] }>;
  /** What is masked wherever it appears. When this fails nothing is shown, nor kept. */
  secrets(projects: string[]): Promise<string[]>;
  now?(): number;
  waitMs?: number;
  /** In the private folder; without them nothing is kept from one run to the next. */
  indexFile?: string;
  foldersFile?: string;
}

export interface ProjectSession {
  key: string;
  provider: SessionProvider;
  projectPath: string;
  title: string | null;
  agent: { id: string; name: string } | null;
  messages: number | null;
  lastActiveAt: string;
}
export interface SessionList {
  sessions: ProjectSession[];
  total: number;
  unread: Array<{ provider: SessionProvider; error: string }>;
  /** How many match for each CLI, the most first: whatever `limit` and `provider` leave out. */
  byProvider?: Array<{ provider: SessionProvider; count: number }>;
  notRead?: NotRead[];
  /** Some sessions are still being read: ask again. */
  reading?: true;
  /** Some `messages` are null only because they are still being counted: ask again. */
  counting?: true;
}
export type SessionRead =
  | { success: true; session: ProjectSession; messages: SessionMessage[]; total: number }
  | { success: false; code: 'not-found' | 'unreadable'; error: string };
export interface LastSessions { projects: Array<{ projectPath: string; lastActiveAt: string }>; reading?: true }

const START = 4 * 1024;
const HEAD = 64 * 1024;
const LONG_HEAD = 1024 * 1024;
const TAIL = 64 * 1024;
const LONG_TAIL = 256 * 1024;
const SLICE = 256 * 1024;
const TEXT_MAX = 2_000;
/** How long the list of files is taken as it was: a burst of keystrokes looks at the disk once. */
const FRESH_MS = 1_500;
const SAVE_MS = 30_000;
const SESSIONS_PAGE = 200;
const MESSAGES_PAGE = 50;
/** How many of a stored session's messages are looked at for its first words. */
const OPENING = 8;
/** The name OpenCode and Kilo give a session until it has a title. */
const UNNAMED = /^New session(?: - |$)/;

const codeOf = (err: unknown): string => (err as NodeJS.ErrnoException)?.code ?? 'EIO';

/** `fn` over `items`, `n` at a time. */
async function each<T>(items: readonly T[], n: number, fn: (item: T) => Promise<void>): Promise<void> {
  let next = 0;
  await Promise.all(Array.from({ length: Math.min(n, items.length) }, async () => { while (next < items.length) await fn(items[next++]); }));
}

const yieldToLoop = () => new Promise<void>(resolve => { setImmediate(resolve); });
const plain = (text: string) => text.normalize('NFD').replace(/\p{M}/gu, '').toLowerCase();
/** The text cut to `max` characters, never in the middle of one. */
const cut = (text: string, max: number) => { const c = Array.from(text.slice(0, max * 2)); return c.length > max ? `${c.slice(0, max - 1).join('')}…` : c.join(''); };

/** Whether a loop has held the main process long enough, and the rest it then takes. */
const breather = () => {
  let since = performance.now();
  return { due: () => performance.now() - since > 8, rest: async () => { await yieldToLoop(); since = performance.now(); } };
};

function limitOf(raw: unknown, normal: number, max: number): number {
  return typeof raw === 'number' && Number.isFinite(raw) ? Math.min(max, Math.max(1, Math.floor(raw))) : normal;
}

// ---- what is known of a session --------------------------------------------------------------------------------------

interface Counted { offset: number; own: number; twins: number }
/** A session: a file of its own, or a row of a database. */
interface Item {
  provider: SessionProvider;
  file: string;
  row?: string;
  /** The folder a CLI files it under, when its name says the project: Claude Code, Qwen Code, grok in a terminal. */
  bucket?: string;
  ino: number;
  size: number;
  /** Epoch ms: the file's date, or the row's. */
  at: number;
  /** What says it has not changed. */
  stamp: string;
  /** null: nobody's conversation. undefined: not known yet. '': its file does not say. */
  folder?: string | null;
  /** A row's own title; undefined for one kept from an earlier run, until it is asked for. */
  title?: string | null;
  meta?: Meta | null;
  /** The stamp `meta` was read at, and the one the count was made at. */
  metaAs?: string;
  countedAs?: string;
  counted?: Counted;
  /** codex's own name for it; undefined until its list of names was looked at. */
  named?: { name: string | null; at: number } | null;
  failed?: string;
  opening?: Promise<void>;
  counting?: Promise<void>;
}

const byFolder = (i: Item) => i.provider === 'claude' || i.provider === 'qwen-code';
const due = (i: Item) => i.metaAs !== i.stamp;
const countable = (i: Item) => path.basename(i.file) !== GROK_SUMMARY;
const toCount = (i: Item) => countable(i) && i.countedAs !== i.stamp;
const countOf = (i: Item): number | null => (i.counted ? i.counted.own || i.counted.twins : null);
const agyId = (file: string) => file.split(/[\\/]/).slice(-4)[0];
const isWorktree = (folder: string) => /[\\/](?:\.worktrees|\.claude[\\/]worktrees)[\\/]/.test(folder);

export interface ProjectSessions {
  list(params?: { projectPath?: string; query?: string; provider?: string; limit?: number; count?: number }): Promise<SessionList>;
  read(params: { key: string; limit?: number }): Promise<SessionRead>;
  /** When each project was last worked in, whatever the CLI: from the sessions' dates, no transcript read. */
  last(): Promise<LastSessions>;
  /** The folders the CLIs other than Claude Code worked in, the last first, as a page last found them. */
  foundFolders(): Promise<Array<{ path: string; at: number }>>;
  /** Once everything under way has ended, and is kept. */
  idle(): Promise<void>;
  stats(): { bytes: number; rows: number; longestSlice: number };
}

export function createProjectSessions(deps: ProjectSessionsDeps): ProjectSessions {
  const now = () => deps.now?.() ?? Date.now();
  const stats = { bytes: 0, rows: 0, longestSlice: 0 };
  const items = new Map<string, Item>();
  /** What each database was when its rows were read. */
  const bases = new Map<string, string>();
  let failures: SessionList['unread'] = [];
  let ampHere = false;
  let agyByHand = false;
  let dirty = false;

  const fold = (p: string) => (process.platform === 'darwin' || process.platform === 'win32' ? p.toLowerCase() : p);
  const spelled = (p: string) => fold(path.resolve(p));
  const realOf = new Map<string, string>();
  const goneAs = new Map<string, number>();
  let scans = 0;
  /** A folder as the disk names it; its own spelling once it is gone. Asked once while it exists, else once a scan. */
  const real = async (p: string): Promise<string> => {
    const kept = realOf.get(p);
    if (kept) return kept;
    if (goneAs.get(p) === scans) return spelled(p);
    try {
      const found = fold(await fs.promises.realpath(p));
      realOf.set(p, found);
      return found;
    } catch { goneAs.set(p, scans); return spelled(p); }
  };
  const tilde = (p: string) => (p === deps.home ? '~' : p.startsWith(deps.home + path.sep) ? `~${p.slice(deps.home.length)}` : p);

  // ---- work under way ---------------------------------------------------------------------------------------------

  const waves = new Set<Promise<unknown>>();
  const stores = new Map<string, SessionStore>();
  const storeAt = (file: string): SessionStore => {
    const open = stores.get(file) ?? openSessionStore(file);
    stores.set(file, open);
    return open;
  };
  /** The databases are closed once nothing reads any more. */
  const track = <T>(work: Promise<T>): Promise<T> => {
    waves.add(work);
    const end = () => {
      waves.delete(work);
      if (waves.size) return;
      for (const s of stores.values()) s.close();
      stores.clear();
    };
    work.then(end, end);
    return work;
  };
  const within = async (work: Promise<unknown>, until: number): Promise<void> => {
    if (until <= Date.now()) { await Promise.race([work, yieldToLoop()]); return; }
    let timer: NodeJS.Timeout | undefined;
    await Promise.race([work, new Promise<void>(resolve => { timer = setTimeout(resolve, until - Date.now()); })]);
    clearTimeout(timer);
  };

  // ---- reading ----------------------------------------------------------------------------------------------------

  const readAt = async (handle: fs.promises.FileHandle, length: number, position: number): Promise<Buffer> => {
    const buffer = Buffer.alloc(length);
    const { bytesRead } = await handle.read(buffer, 0, length, position);
    stats.bytes += bytesRead;
    stats.longestSlice = Math.max(stats.longestSlice, bytesRead);
    return buffer.subarray(0, bytesRead);
  };

  /** Opened without following a link: one planted among the transcripts leads nowhere. */
  const open = (file: string) => fs.promises.open(file, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0));

  const tailOf = async (handle: fs.promises.FileHandle, size: number, length: number): Promise<string[]> =>
    (await readAt(handle, Math.min(size, length), Math.max(0, size - length))).toString('utf8').split('\n').slice(size > length ? 1 : 0);

  const endsOf = async (handle: fs.promises.FileHandle, size: number, head: number): Promise<Ends> => {
    const whole = size <= head + TAIL;
    const first = (await readAt(handle, whole ? size : head, 0)).toString('utf8').split('\n');
    if (whole) return { head: first, tail: first, whole };
    first.pop();
    return { head: first, tail: await tailOf(handle, size, TAIL), whole };
  };

  /** Each whole line from `from` on, by slices, until `take` says to stop; gives where the last whole line ended. */
  const lines = async (file: string, from: number, take: (line: string) => boolean | void): Promise<number> => {
    const handle = await open(file);
    try {
      let position = from;
      let done = from;
      let pending: Buffer[] = [];
      for (;;) {
        const slice = await readAt(handle, SLICE, position);
        if (!slice.length) return done;
        position += slice.length;
        const end = slice.lastIndexOf(0x0a);
        if (end === -1) { pending.push(slice); continue; }
        const text = Buffer.concat([...pending, slice.subarray(0, end)]).toString('utf8');
        pending = [slice.subarray(end + 1)];
        for (const line of text.split('\n')) if (take(line)) return done;
        done = position - (slice.length - end - 1);
        await yieldToLoop();
      }
    } finally {
      await handle.close().catch(() => undefined);
    }
  };

  /** What was said in a stored session, page by page, until `take` says to stop. */
  const stored = async (item: Item, take: (said: Said) => boolean | void): Promise<void> => {
    let after: string | null = null;
    do {
      const page: Page<StoredMessage> = storeAt(item.file).messages(item.row as string, after, MESSAGES_PAGE);
      stats.rows += page.rows.length;
      for (const m of page.rows) for (const s of storedSaid(m)) if (take(s)) return;
      after = page.next;
      await yieldToLoop();
    } while (after);
  };

  // ---- what there is ----------------------------------------------------------------------------------------------

  type Failures = Map<SessionProvider, { what: string; code: string; more: number }>;
  const failedAt = (into: Failures, provider: SessionProvider, what: string, code: string) => {
    const known = into.get(provider);
    if (known) known.more++;
    else into.set(provider, { what, code, more: 0 });
  };

  /** Every session file, by its place alone. */
  const filesOf = async (found: Failures): Promise<Array<Pick<Item, 'file' | 'provider' | 'bucket'>>> => {
    const out: Array<Pick<Item, 'file' | 'provider' | 'bucket'>> = [];
    /** A folder's entries; none when it is not there. */
    const entriesOf = async (dir: string, provider: SessionProvider): Promise<fs.Dirent[]> => {
      try { return await fs.promises.readdir(dir, { withFileTypes: true }); } catch (err) {
        if (codeOf(err) !== 'ENOENT') failedAt(found, provider, tilde(dir), codeOf(err));
        return [];
      }
    };
    const jsonl = async (dir: string, provider: SessionProvider, o: { begins?: string; bucket?: string } = {}) => {
      for (const e of await entriesOf(dir, provider)) {
        if (e.isFile() && e.name.startsWith(o.begins ?? '') && e.name.endsWith('.jsonl')) out.push({ file: path.join(dir, e.name), provider, ...(o.bucket ? { bucket: o.bucket } : {}) });
      }
    };
    const folders = async (dir: string, provider: SessionProvider) => (await entriesOf(dir, provider)).filter(e => e.isDirectory()).map(e => path.join(dir, e.name));

    for (const root of new Set(deps.claudeRoots())) await each(await folders(root, 'claude'), 8, dir => jsonl(dir, 'claude', { bucket: path.basename(dir) }));
    const dated = async (dir: string) => (await folders(dir, 'codex')).filter(d => /^\d+$/.test(path.basename(d)));
    for (const y of await dated(path.join(deps.codexHome(), 'sessions'))) for (const m of await dated(y)) await each(await dated(m), 8, d => jsonl(d, 'codex', { begins: 'rollout-' }));
    for (const root of [deps.piRoot(), deps.piOwnRoot()]) await each(await folders(root, 'pi'), 8, dir => jsonl(dir, 'pi'));
    await each(await folders(deps.qwenRoot(), 'qwen-code'), 8, async dir => {
      const bucket = path.basename(dir);
      await jsonl(path.join(dir, 'chats'), 'qwen-code', { bucket });
      await jsonl(path.join(dir, 'chats', 'archive'), 'qwen-code', { bucket });
    });
    // grok keeps a folder for each session: its file is named without looking into it.
    await each(await folders(path.join(deps.grokHome(), 'sessions'), 'grok'), 8, async dir => {
      for (const session of await folders(dir, 'grok')) out.push({ file: path.join(session, GROK_SUMMARY), provider: 'grok' });
    });
    await each(await folders(path.join(deps.grokHome(), 'agent-host', 'projects'), 'grok'), 8, async dir => {
      for (const session of await folders(path.join(dir, 'agent-transcripts'), 'grok')) out.push({ file: path.join(session, `${path.basename(session)}.jsonl`), provider: 'grok', bucket: path.basename(dir) });
    });
    // The Antigravity CLI's: the ones an agent holds, whose project is then known.
    const held = new Set(deps.held().flatMap(h => h.sessionIds));
    agyByHand = false;
    for (const dir of await folders(deps.agyBrain(), 'antigravity')) {
      if (!AGY_CONVERSATION_ID.test(path.basename(dir))) continue;
      if (held.has(path.basename(dir))) out.push({ file: path.join(dir, '.system_generated', 'logs', 'transcript.jsonl'), provider: 'antigravity' });
      else agyByHand = true;
    }
    return out;
  };

  /** A database's sessions, when it changed: its rows alone, no message. */
  const readBase = async (provider: 'opencode' | 'kilo', file: string, found: Failures): Promise<void> => {
    const rowsOf = (keep: (key: string) => boolean) => { for (const [key, i] of items) if (i.file === file && i.row !== undefined && !keep(key)) { items.delete(key); dirty = true; } };
    let stamp: string;
    try {
      const st = await fs.promises.stat(file);
      // An empty log is what reading leaves beside a store its program closed.
      const wal = await fs.promises.stat(`${file}-wal`).then(w => (w.size ? `:${w.size}:${w.mtimeMs}` : ''), () => '');
      stamp = `${st.ino}:${st.size}:${st.mtimeMs}${wal}`;
    } catch (err) {
      if (codeOf(err) === 'ENOENT') { rowsOf(() => false); bases.delete(file); } else failedAt(found, provider, 'its database', codeOf(err));
      return;
    }
    if (bases.get(file) === stamp) return;
    try {
      const seen = new Set<string>();
      let after: string | null = null;
      do {
        const page: Page<StoredSession> = storeAt(file).sessions(after, SESSIONS_PAGE);
        stats.rows += page.rows.length;
        for (const r of page.rows) {
          // A subagent's is nobody's conversation.
          if (r.parent) continue;
          const key = `${file}\0${r.id}`;
          seen.add(key);
          const known = items.get(key);
          const row = { at: r.at, stamp: `${r.at}:${r.title?.length ?? 0}`, folder: path.normalize(r.folder), title: r.title };
          if (known) Object.assign(known, row);
          else items.set(key, { provider, file, row: r.id, ino: 0, size: 0, ...row });
        }
        after = page.next;
        await yieldToLoop();
      } while (after);
      rowsOf(key => seen.has(key));
      bases.set(file, stamp);
      dirty = true;
    } catch (err) { failedAt(found, provider, 'its database', codeOf(err)); }
  };

  let scannedAt = -Infinity;
  let scanning: Promise<void> | null = null;
  /** The sessions there are, with their dates: nothing in them is read but the databases that changed. */
  const scan = (): Promise<void> => {
    if (now() - scannedAt < FRESH_MS) return Promise.resolve();
    scanning ??= (async () => {
      await load();
      const found: Failures = new Map();
      const seen = new Set<string>();
      await each(await filesOf(found), 16, async f => {
        try {
          const st = await fs.promises.lstat(f.file);
          if (!st.isFile()) return;
          seen.add(f.file);
          const stamp = `${st.size}:${st.mtimeMs}`;
          const known = items.get(f.file);
          if (known && known.ino === st.ino) {
            if (st.size < known.size) known.counted = undefined;
            Object.assign(known, f, { size: st.size, at: st.mtimeMs, stamp });
            return;
          }
          const item: Item = { ...f, ino: st.ino, size: st.size, at: st.mtimeMs, stamp };
          // Before Claude Code gave subagents a folder, theirs were beside the user's.
          if (f.provider === 'claude' && path.basename(f.file).startsWith('agent-')) Object.assign(item, { folder: null, meta: null, metaAs: stamp });
          items.set(f.file, item);
        } catch (err) { if (codeOf(err) !== 'ENOENT') failedAt(found, f.provider, 'a session', codeOf(err)); }
      });
      for (const [key, i] of items) if (i.row === undefined && !seen.has(key)) { items.delete(key); dirty = true; }
      const databases = deps.databases();
      for (const [key, i] of items) if (i.row !== undefined && !databases.some(d => d.file === i.file)) items.delete(key);
      for (const d of databases) await readBase(d.provider, d.file, found);
      ampHere = await deps.ampHere().catch(() => false);
      failures = [...found].map(([provider, f]) => ({ provider, error: `${LABEL[provider]}: ${f.what} could not be read (${f.code})${f.more ? `, nor ${f.more} more` : ''}.` }));
      scans++;
      scannedAt = now();
    })().finally(() => { scanning = null; });
    return scanning;
  };

  // ---- whose they are ---------------------------------------------------------------------------------------------

  type Places = Awaited<ReturnType<typeof placesNow>>;
  const placesNow = async () => {
    const gone = new Set<string>();
    for (const p of deps.removed()) { gone.add(spelled(p)); gone.add(await real(p)); }
    const projects = new Map<string, string>();
    /** The names Claude Code, Qwen Code and grok give a project's folder. */
    const named = new Map<string, string>();
    const worktreesOf: Array<[string, string]> = [];
    const slugs = new Map<string, string>();
    const names = async (folder: string, project: string, own: boolean) => {
      for (const at of new Set([path.resolve(folder), await real(folder)])) {
        for (const name of [encodeProjectDirName(at), qwenProjectDir(at)]) {
          if (!named.has(fold(name))) named.set(fold(name), project);
          if (own) worktreesOf.push([fold(`${name}--worktrees-`), project], [fold(`${name}--claude-worktrees-`), project]);
        }
        const slug = fold(grokProjectSlug(at));
        if (!slugs.has(slug)) slugs.set(slug, project);
      }
    };
    for (const p of deps.projects()) {
      const at = await real(p);
      if (gone.has(at) || gone.has(spelled(p))) continue;
      const known = projects.get(at) ?? p;
      projects.set(at, known);
      projects.set(spelled(p), known);
      await names(p, known, true);
    }
    for (const known of new Set(projects.values())) {
      for (const was of deps.formerPaths(known)) {
        for (const at of [spelled(was), await real(was)]) if (!projects.has(at) && !gone.has(at)) projects.set(at, known);
        await names(was, known, true);
      }
    }
    const agents = deps.agents();
    const byId = new Map(agents.map(a => [a.id, a]));
    const worktrees = new Map<string, string>();
    for (const a of agents) {
      if (!a.worktreePath) continue;
      const project = projects.get(await real(a.projectPath)) ?? projects.get(spelled(a.projectPath));
      if (!project) continue;
      worktrees.set(await real(a.worktreePath), project);
      worktrees.set(spelled(a.worktreePath), project);
      await names(a.worktreePath, project, false);
    }
    const holder = new Map<string, string>();
    for (const h of deps.held()) for (const s of h.sessionIds) holder.set(s, h.agentId);

    // Many sessions share a folder, and one that is gone is asked for each time: once per listing.
    const foldersAt = new Map<string, string | undefined>();
    const projectAt = async (folder: string): Promise<string | undefined> => {
      if (foldersAt.has(folder)) return foldersAt.get(folder);
      const at = await real(folder);
      const inside = /^(.+?)[\\/](?:\.worktrees|\.claude[\\/]worktrees)[\\/]/.exec(at);
      const project = projects.get(at) ?? worktrees.get(at) ?? (inside ? projects.get(inside[1]) : undefined);
      foldersAt.set(folder, project);
      return project;
    };
    const buckets = new Map<string, string | null | undefined>();
    /** The project a CLI's folder name says; null when it is cut, and says nothing. Two projects may share a name: the session's own folder decides, once read. */
    const bucketAt = (bucket: string): string | null | undefined => {
      if (!buckets.has(bucket)) {
        const name = fold(bucket);
        buckets.set(bucket, named.get(name) ?? worktreesOf.find(([begins]) => name.startsWith(begins))?.[1] ?? (name.length > 200 ? null : undefined));
      }
      return buckets.get(bucket);
    };
    const holderOf = (i: Item): SessionAgent | undefined => {
      const id = i.provider === 'antigravity' ? agyId(i.file) : i.row ?? i.meta?.id ?? '';
      return byId.get(holder.get(id) ?? '') ?? (i.provider === 'opencode' ? byId.get(holder.get(opencodeUuidOf(id) ?? '') ?? '') : undefined);
    };
    const folderOf = (i: Item): string | null | undefined => {
      const own = i.meta?.folder ?? i.folder;
      if (own) return own;
      if (i.provider === 'grok' && i.bucket) return slugs.get(fold(i.bucket));
      if (i.provider === 'antigravity') return holderOf(i)?.projectPath;
      return byId.get(i.meta?.agentId ?? '')?.projectPath ?? own;
    };
    const projectOf = async (i: Item): Promise<string | undefined> => {
      const folder = folderOf(i);
      if (folder) return projectAt(folder);
      return folder === undefined && byFolder(i) && i.bucket ? bucketAt(i.bucket) ?? undefined : undefined;
    };
    return {
      projects: [...new Set(projects.values())],
      wanted: async (p: string) => projects.get(await real(p)) ?? projects.get(spelled(p)),
      agents, byId, holderOf, bucketAt, projectOf,
    };
  };

  // ---- what each says ---------------------------------------------------------------------------------------------

  let namesKey = '';
  let codexNames: Map<string, { name: string | null; at: number }> | null = null;
  /** codex keeps its sessions' names in one file: read when it changed, or when a session is met for the first time. */
  const readCodexNames = async (met: boolean): Promise<void> => {
    const file = path.join(deps.codexHome(), 'session_index.jsonl');
    const key = await fs.promises.stat(file).then(st => `${st.ino}:${st.size}:${st.mtimeMs}`, () => '');
    if (key === namesKey && (codexNames || !met)) return;
    const names = new Map<string, { name: string | null; at: number }>();
    if (key) {
      try {
        await lines(file, 0, line => {
          const o = parse(line);
          const id = o && str(o.id);
          if (o && id) names.set(id, { name: str(o.thread_name), at: typeof o.updated_at === 'string' ? Date.parse(o.updated_at) || 0 : 0 });
        });
      } catch { return; }
    }
    codexNames = names;
    if (key !== namesKey) dirty = true;
    namesKey = key;
    for (const i of items.values()) if (i.provider === 'codex' && i.meta) i.named = names.get(i.meta.id) ?? null;
  };

  /** Where a session ran, from the first lines of its file. */
  const readFolder = async (i: Item): Promise<void> => {
    const handle = await open(i.file);
    try {
      for (const length of [START, HEAD, LONG_HEAD]) {
        i.folder = folderIn(i.provider as FileProvider, (await readAt(handle, Math.min(length, i.size), 0)).toString('utf8'));
        if (i.folder !== undefined || i.size <= length) break;
      }
    } finally { await handle.close().catch(() => undefined); }
    // Said nowhere: one of Tars's pi agents, which is its agent's, or nothing Tars can place.
    if (i.folder === undefined) i.folder = '';
    dirty = true;
  };

  const readEnds = async (i: Item): Promise<void> => {
    const { stamp, size, at } = i;
    let meta: Meta | null;
    if (i.row !== undefined) {
      const page = storeAt(i.file).messages(i.row, null, OPENING);
      stats.rows += page.rows.length;
      const first = page.rows.flatMap(storedSaid).find(s => s.who === 'you' || s.from);
      const typed = page.rows.find(m => m.role === 'user' && m.texts.length);
      if (i.title === undefined) i.title = storeAt(i.file).session(i.row)?.title ?? null;
      meta = { id: i.row, folder: i.folder ?? null, title: i.title && !UNNAMED.test(i.title) ? i.title : null, first: first?.text.slice(0, TEXT_MAX) ?? null, agentId: typed ? agentNamedIn(typed.texts.join('\n')) : null, at };
      await yieldToLoop();
    } else {
      const provider = i.provider as FileProvider;
      const handle = await open(i.file);
      try {
        let ends = await endsOf(handle, size, HEAD);
        let read = metaOf(provider, i.file, ends, at);
        if (read.more && size > HEAD) { ends = await endsOf(handle, size, LONG_HEAD); read = metaOf(provider, i.file, ends, at); }
        // Claude Code and Qwen Code write a title now and then: the last one can be far from the end.
        if (byFolder(i) && read.meta && !read.meta.title && !ends.whole) read = metaOf(provider, i.file, { ...ends, tail: await tailOf(handle, size, LONG_TAIL) }, at);
        meta = read.meta;
      } finally { await handle.close().catch(() => undefined); }
    }
    i.meta = meta;
    i.metaAs = stamp;
    if (meta?.folder) i.folder = meta.folder;
    if (meta && i.provider === 'codex') i.named = codexNames?.get(meta.id) ?? null;
    dirty = true;
  };

  /** One session, as far as the pages asked for need it. `scope`: a project, '' for all of them, null for its folder alone. */
  const step = async (i: Item, scope: string | null, places: Places): Promise<void> => {
    if (i.folder === null || (i.meta === null && !due(i))) return;
    try {
      const guess = byFolder(i) && i.folder === undefined && i.bucket ? places.bucketAt(i.bucket) : undefined;
      const straight = !!guess && scope !== null && (scope === '' || scope === guess);
      if (i.folder === undefined && !i.meta && !straight && !(i.provider === 'grok' && i.bucket) && i.provider !== 'antigravity') await readFolder(i);
      if (scope === null || !due(i) || i.folder === null) return;
      const project = await places.projectOf(i);
      // A pi agent's folder is known once its session is read.
      if (project ? scope === '' || project === scope : i.folder === '' && i.provider === 'pi') await readEnds(i);
      i.failed = undefined;
    } catch (err) { if (codeOf(err) !== 'ENOENT') i.failed = codeOf(err); }
  };
  const stepOnce = async (i: Item, scope: string | null, places: Places): Promise<void> => {
    while (i.opening) await i.opening;
    i.opening = step(i, scope, places).finally(() => { i.opening = undefined; });
    await i.opening;
  };

  const advance = async (scope: string | null): Promise<void> => {
    const places = await placesNow();
    const rest = breather();
    const probed = new Set<string>();
    for (const i of items.values()) if (byFolder(i) && i.folder) probed.add(`${i.provider}\0${i.bucket}`);
    const todo: Item[] = [];
    // The newest first, whatever the CLI.
    for (const i of [...items.values()].sort((a, b) => b.at - a.at)) {
      if (rest.due()) await rest.rest();
      if (i.folder === null || (i.meta === null && !due(i))) continue;
      if (byFolder(i) && i.folder === undefined && !i.meta) {
        // The name of its folder says its project: only one session of each is read to find where it ran.
        const project = places.bucketAt(i.bucket ?? '');
        const mine = scope !== null && !!project && (scope === '' || scope === project);
        const probe = `${i.provider}\0${i.bucket}`;
        const first = !probed.has(probe) && (i.provider === 'qwen-code' || project !== undefined);
        if (first) probed.add(probe);
        if (mine || first || project === null) todo.push(i);
        continue;
      }
      const folderDue = i.folder === undefined && !i.meta && !(i.provider === 'grok' && i.bucket) && i.provider !== 'antigravity';
      if (folderDue || (scope !== null && due(i))) todo.push(i);
    }
    await readCodexNames(scope !== null && todo.some(i => i.provider === 'codex'));
    await each(todo, 4, i => stepOnce(i, scope, places));
    await findFolders();
    // A project taken off Tars leaves with its words.
    if (dirty || keptProjects !== projectsKey(places)) saveSoon();
  };

  const projectsKey = (places: Places) => [...places.projects].sort().join('\0');
  const runs = new Map<string, { of: string; work: Promise<void> }>();
  /** Everything one page needs, once for each look at the disk, however many ask. */
  const pass = async (scope: string | null): Promise<void> => {
    await scan();
    const key = scope ?? '\0';
    const of = `${scans}\0${[...deps.projects()].sort().join('\0')}\0\0${[...deps.removed()].sort().join('\0')}`;
    const running = runs.get(key);
    if (running?.of === of) return running.work;
    const work = (running?.work.catch(() => undefined) ?? Promise.resolve()).then(() => advance(scope));
    runs.set(key, { of, work });
    return work;
  };

  // ---- counting ---------------------------------------------------------------------------------------------------

  const count = (i: Item): Promise<void> => {
    i.counting ??= (async () => {
      const stamp = i.stamp;
      try {
        if (i.row !== undefined) {
          const next = { offset: 0, own: 0, twins: 0 };
          await stored(i, () => { next.own++; });
          i.counted = next;
        } else {
          const next = { ...(i.counted ?? { offset: 0, own: 0, twins: 0 }) };
          // The last whole line's end is only known after its slice: what a slice adds is kept with it.
          next.offset = await lines(i.file, next.offset, line => {
            for (const s of SAID[i.provider as FileProvider](line)) { if (s.twin) next.twins++; else next.own++; }
          });
          i.counted = next;
        }
        dirty = true;
        saveSoon();
      } catch { /* tried at this state: not again until it changes */ }
      i.countedAs = stamp;
    })().finally(() => { i.counting = undefined; });
    return i.counting;
  };

  // ---- what is kept -----------------------------------------------------------------------------------------------

  let found: Array<{ path: string; at: number }> | null = null;
  const findFolders = async (): Promise<void> => {
    const at = new Map<string, { path: string; at: number }>();
    const rest = breather();
    const lent = new Set(deps.agents().flatMap(a => (a.worktreePath ? [spelled(a.worktreePath)] : [])));
    const add = (folder: string, when: number) => {
      if (!path.isAbsolute(folder) || isWorktree(folder) || lent.has(spelled(folder))) return;
      const key = fold(folder);
      const known = at.get(key);
      if (!known) at.set(key, { path: folder, at: when });
      else if (known.at < when) known.at = when;
    };
    for (const i of items.values()) {
      if (rest.due()) await rest.rest();
      if (i.provider !== 'claude' && i.folder && i.meta !== null) add(i.folder, i.at);
    }
    found = [...at.values()].sort((a, b) => b.at - a.at).slice(0, 500);
  };
  const foundFolders = async (): Promise<Array<{ path: string; at: number }>> => {
    if (found || !deps.foldersFile) return found ?? [];
    try {
      const o = parse(await fs.promises.readFile(deps.foldersFile, 'utf8'));
      if (o?.v !== 1 || !Array.isArray(o.folders)) return [];
      return o.folders.filter((f): f is { path: string; at: number } => isObj(f) && typeof f.path === 'string' && typeof f.at === 'number').map(f => ({ path: f.path, at: f.at }));
    } catch { return []; }
  };

  let keptProjects = '';
  let saver: NodeJS.Timeout | null = null;
  let savedAt = -Infinity;
  let saving: Promise<void> | null = null;
  const saveSoon = () => {
    if (!deps.indexFile || saver) return;
    saver = setTimeout(() => { saver = null; void save(); }, Math.max(1_000, savedAt + SAVE_MS - Date.now()));
    saver.unref?.();
  };
  const save = (): Promise<void> => {
    saving ??= (async () => {
      const file = deps.indexFile;
      if (!file) return;
      dirty = false;
      savedAt = Date.now();
      const places = await placesNow();
      const rest = breather();
      const mine: Array<[Item, string | undefined]> = [];
      for (const i of [...items.values()]) {
        if (rest.due()) await rest.rest();
        mine.push([i, i.meta === null ? undefined : await places.projectOf(i)]);
      }
      const used = [...new Set(mine.flatMap(([, project]) => project ?? []))];
      const secrets = used.length ? await deps.secrets(used) : [];
      const out = [JSON.stringify({ v: 1, names: namesKey, projects: projectsKey(places) })];
      for (const [i, project] of mine) {
        if (rest.due()) await rest.rest();
        const known = project && i.meta && !due(i);
        const none = i.meta === null && !due(i);
        // Outside Tars's projects, a session is kept with where it ran and none of its words, so as not to look again.
        if (!known && !none && i.folder === undefined) continue;
        out.push(JSON.stringify({
          file: i.file, provider: i.provider, row: i.row, bucket: i.bucket, ino: i.ino, size: i.size, at: i.at, stamp: i.stamp, folder: i.folder,
          ...(none ? { none: true } : {}),
          ...(known && i.meta ? {
            meta: { id: i.meta.id, folder: i.meta.folder, title: titleOf(i, secrets), agentId: i.meta.agentId, at: atOf(i) },
            ...(i.counted && i.countedAs === i.stamp ? { counted: [i.counted.offset, i.counted.own, i.counted.twins] } : {}),
          } : {}),
        }));
      }
      for (const [base, stamp] of bases) out.push(JSON.stringify({ base, stamp }));
      writeSecretFileSync(file, `${out.join('\n')}\n`);
      if (deps.foldersFile && found) writeSecretFileSync(deps.foldersFile, `${JSON.stringify({ v: 1, folders: found })}\n`);
      keptProjects = projectsKey(places);
    })().catch(err => { console.warn('The list of past sessions could not be kept:', codeOf(err)); }).finally(() => { saving = null; });
    return saving;
  };

  let loading: Promise<void> | null = null;
  /** What an earlier run knew: checked line by line, and against the disk by the scan that follows. */
  const load = (): Promise<void> => {
    loading ??= (async () => {
      if (!deps.indexFile) return;
      const text = await fs.promises.readFile(deps.indexFile, 'utf8').catch(() => '');
      const rest = breather();
      let from = 0;
      let first = true;
      const num = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v);
      while (from < text.length) {
        const end = text.indexOf('\n', from);
        const o = parse(text.slice(from, end === -1 ? text.length : end));
        from = end === -1 ? text.length : end + 1;
        if (rest.due()) await rest.rest();
        if (first) {
          if (o?.v !== 1) return;
          first = false;
          namesKey = str(o.names) ?? '';
          keptProjects = str(o.projects) ?? '';
          continue;
        }
        if (o && typeof o.base === 'string' && typeof o.stamp === 'string') { bases.set(o.base, o.stamp); continue; }
        if (!o || typeof o.provider !== 'string' || !Object.hasOwn(LABEL, o.provider)) continue;
        if (typeof o.file !== 'string' || typeof o.stamp !== 'string' || !num(o.ino) || !num(o.size) || !num(o.at)) continue;
        const provider = o.provider as SessionProvider;
        const stamp = o.stamp;
        const row = str(o.row) ?? undefined;
        const item: Item = { provider, file: o.file, ...(row ? { row } : {}), ...(str(o.bucket) ? { bucket: String(o.bucket) } : {}), ino: o.ino, size: o.size, at: o.at, stamp, ...(o.folder === null || typeof o.folder === 'string' ? { folder: o.folder } : {}) };
        const m = o.meta;
        if (o.none === true) Object.assign(item, { meta: null, metaAs: stamp });
        else if (isObj(m) && typeof m.id === 'string' && num(m.at)) {
          Object.assign(item, { meta: { id: m.id, folder: str(m.folder), title: str(m.title), first: null, agentId: str(m.agentId), at: m.at }, metaAs: stamp, ...(provider === 'codex' ? { named: null } : {}) });
          if (Array.isArray(o.counted) && o.counted.length === 3 && o.counted.every(num)) Object.assign(item, { counted: { offset: o.counted[0], own: o.counted[1], twins: o.counted[2] }, countedAs: stamp });
        }
        items.set(row ? `${o.file}\0${row}` : o.file, item);
      }
    })();
    return loading;
  };

  // ---- the answers ------------------------------------------------------------------------------------------------

  const atOf = (i: Item) => Math.max(i.meta?.at ?? i.at, i.named?.at ?? 0);
  const titleOf = (i: Item, secrets: string[]) => maskTitle(i.named?.name ?? i.meta?.title ?? i.meta?.first, secrets);

  interface Shown { item: Item; id: string; projectPath: string; agent: { id: string; name: string } | null; at: number }
  const keyOf = (s: Shown) => `${s.item.provider}:${s.id}`;

  /** Every session of Tars's projects, or of one, the newest first, each once. */
  const shown = async (scope: string, places: Places): Promise<Shown[]> => {
    const byKey = new Map<string, Shown>();
    const rest = breather();
    for (const item of [...items.values()]) {
      if (rest.due()) await rest.rest();
      if (!item.meta) continue;
      const projectPath = await places.projectOf(item);
      if (!projectPath || (scope && projectPath !== scope)) continue;
      const agent = places.holderOf(item) ?? places.byId.get(item.meta.agentId ?? '');
      const s: Shown = { item, id: item.meta.id, projectPath, agent: agent ? { id: agent.id, name: agent.name } : null, at: atOf(item) };
      const known = byKey.get(keyOf(s));
      // grok may keep a session in its two folders: the one that holds what was said is taken.
      if (!known || (countable(known.item) === countable(item) ? known.at < s.at : countable(item))) byKey.set(keyOf(s), s);
    }
    return [...byKey.values()].sort((a, b) => b.at - a.at || (a.id < b.id ? -1 : 1));
  };

  const rowOf = (s: Shown, title: string | null): ProjectSession => ({
    key: keyOf(s), provider: s.item.provider, projectPath: s.projectPath, title, agent: s.agent,
    messages: countOf(s.item), lastActiveAt: new Date(s.at).toISOString(),
  });

  const unreadNow = (): SessionList['unread'] => {
    const met: Failures = new Map();
    for (const i of items.values()) if (i.failed) failedAt(met, i.provider, 'a session', i.failed);
    return [...failures, ...[...met].filter(([p]) => !failures.some(f => f.provider === p)).map(([provider, f]) => ({
      provider, error: `${LABEL[provider]}: ${f.what} could not be read (${f.code})${f.more ? `, nor ${f.more} more` : ''}.`,
    }))];
  };

  const notReadIn = async (scope: string, places: Places): Promise<NotRead[]> => {
    const out: NotRead[] = [];
    for (const provider of NOT_READ) {
      let used = provider === 'amp' && ampHere;
      for (const a of places.agents) if (!used && a.provider === provider) { const p = await places.wanted(a.projectPath); used = !!p && (!scope || p === scope); }
      if (used) out.push({ provider });
    }
    if (agyByHand) out.push({ provider: 'antigravity', byHand: true });
    return out;
  };

  const list = async (params: Record<string, unknown>): Promise<SessionList> => {
    if (params.projectPath !== undefined && typeof params.projectPath !== 'string') return { sessions: [], total: 0, unread: [] };
    const until = Date.now() + (deps.waitMs ?? 250);
    const places = await placesNow();
    const scope = params.projectPath === undefined ? '' : await places.wanted(params.projectPath);
    if (scope === undefined) return { sessions: [], total: 0, unread: [] };
    let ended = false;
    await within(track(pass(scope).catch(err => { console.warn('Past sessions could not all be read:', codeOf(err)); }).then(() => { ended = true; })), until);
    const notRead = await notReadIn(scope, places);
    const rest: Partial<SessionList> = { ...(notRead.length ? { notRead } : {}), ...(ended ? {} : { reading: true as const }) };

    const all = await shown(scope, places);
    if (!all.length) return { sessions: [], total: 0, unread: unreadNow(), ...rest };
    let secrets: string[];
    try { secrets = await deps.secrets([...new Set(all.map(s => s.projectPath))]); } catch {
      const providers = [...new Set(all.map(s => s.item.provider))];
      return { sessions: [], total: 0, ...rest, unread: providers.map(provider => ({ provider, error: `${LABEL[provider]}: its sessions are not shown, because Tars could not read the secrets it hides in them.` })) };
    }
    const words = typeof params.query === 'string' ? plain(params.query).split(/\s+/).filter(Boolean) : [];
    let matching = all;
    if (words.length) {
      const pause = breather();
      matching = [];
      for (const s of all) {
        if (pause.due()) await pause.rest();
        const where = plain([titleOf(s.item, secrets) ?? '', s.agent?.name ?? '', LABEL[s.item.provider], s.item.provider, path.basename(s.projectPath)].join('\n'));
        if (words.every(w => where.includes(w))) matching.push(s);
      }
    }
    const counts = new Map<SessionProvider, number>();
    for (const s of matching) counts.set(s.item.provider, (counts.get(s.item.provider) ?? 0) + 1);
    const wanted = typeof params.provider === 'string' ? matching.filter(s => s.item.provider === params.provider) : matching;
    const limit = limitOf(params.limit, 50, 200);
    const page = wanted.slice(0, limit);

    const counted = page.slice(0, limitOf(params.count, limit, limit)).map(s => s.item);
    const missing = counted.filter(toCount);
    if (missing.length) {
      const counting = track(each(missing, 4, count));
      if (Date.now() < until) await within(counting, until);
    }
    return {
      sessions: page.map(s => rowOf(s, titleOf(s.item, secrets))),
      total: wanted.length, unread: unreadNow(),
      byProvider: [...counts].map(([provider, n]) => ({ provider, count: n })).sort((a, b) => b.count - a.count || (a.provider < b.provider ? -1 : 1)),
      ...rest, ...(counted.some(toCount) ? { counting: true as const } : {}),
    };
  };

  const last = async (): Promise<LastSessions> => {
    const places = await placesNow();
    let ended = false;
    await within(track(pass(null).catch(() => undefined).then(() => { ended = true; })), Date.now() + (deps.waitMs ?? 250));
    const rest = breather();
    const buckets = new Map<string, string>();
    for (const i of items.values()) if (byFolder(i) && i.folder && i.bucket) buckets.set(`${i.provider}\0${i.bucket}`, i.folder);
    const at = new Map<string, number>();
    for (const i of [...items.values()]) {
      if (rest.due()) await rest.rest();
      if (i.meta === null || i.folder === null) continue;
      const folder = i.folder ?? (byFolder(i) ? buckets.get(`${i.provider}\0${i.bucket}`) : undefined);
      if (byFolder(i) && !folder) continue;
      const project = await places.projectOf(folder && !i.meta ? { ...i, folder } : i);
      if (project) at.set(project, Math.max(at.get(project) ?? 0, atOf(i)));
    }
    return { projects: [...at].map(([projectPath, when]) => ({ projectPath, lastActiveAt: new Date(when).toISOString() })), ...(ended ? {} : { reading: true as const }) };
  };

  const NOT_FOUND: SessionRead = { success: false, code: 'not-found', error: 'This session is no longer in one of your projects.' };
  const UNREADABLE: SessionRead = { success: false, code: 'unreadable', error: 'This session could not be read.' };

  const read = async (params: Record<string, unknown>): Promise<SessionRead> => {
    const asked = typeof params.key === 'string' ? /^([a-z-]+):(.{6,200})$/.exec(params.key) : null;
    if (!asked) return NOT_FOUND;
    await scan();
    const places = await placesNow();
    // Its id is in the name of its file, or was read before.
    const mine = [...items.values()].filter(i => i.provider === asked[1] && (i.meta?.id === asked[2] || (i.row ?? i.file).includes(asked[2])));
    if (mine.some(i => i.provider === 'codex' && !i.meta)) await readCodexNames(true);
    await each(mine, 4, i => stepOnce(i, '', places));
    const s = (await shown('', places)).find(x => keyOf(x) === params.key);
    if (!s) return NOT_FOUND;
    if (!countable(s.item)) return { success: false, code: 'unreadable', error: `${LABEL[s.item.provider]} keeps what was said in this session in a form Tars does not read.` };
    const secrets = (await deps.secrets([s.projectPath])).filter(x => x.length >= 8).sort((a, b) => b.length - a.length);
    const masked = (text: string) => redactSecrets(secrets.reduce((t, x) => t.split(x).join('[redacted]'), text));
    if (toCount(s.item)) await count(s.item);
    if (!s.item.counted) return UNREADABLE;
    const twins = s.item.counted.own === 0;
    const limit = limitOf(params.limit, 4, 50);
    const messages: SessionMessage[] = [];
    const take = (m: Said): boolean => {
      if (!!m.twin === twins && messages.length < limit) messages.push({ who: m.who, text: cut(masked(m.text), TEXT_MAX), at: m.at, ...(m.from ? { from: masked(m.from) } : {}) });
      return messages.length >= limit;
    };
    if (s.item.row !== undefined) await stored(s.item, take);
    else await lines(s.item.file, 0, line => SAID[s.item.provider as FileProvider](line).some(take));
    return { success: true, session: rowOf(s, titleOf(s.item, secrets)), messages, total: countOf(s.item) ?? messages.length };
  };

  return {
    list: params => list(isObj(params) ? params : {}).catch(() => ({ sessions: [], total: 0, unread: [{ provider: 'claude' as const, error: 'Past sessions could not be read.' }] })),
    read: params => track(read(isObj(params) ? params : {}).catch(() => UNREADABLE)),
    last: () => last().catch(() => ({ projects: [] })),
    foundFolders,
    idle: async () => {
      while (waves.size) await Promise.all([...waves]);
      if (saver) { clearTimeout(saver); saver = null; await save(); } else if (saving) await saving;
    },
    stats: () => ({ ...stats }),
  };
}

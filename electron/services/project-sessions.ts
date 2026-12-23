import * as fs from 'fs';
import * as path from 'path';
import { redactSecrets } from '../utils/redact-secrets';
import { transcriptItems } from './chat-transcript';
import { codexEventOfEntry } from './codex-sessions';
import { piEventOfEntry } from './pi-sessions';
import { maskTitle } from './recent-conversations';

/**
 * The conversations the CLIs keep of Tars's projects, for the window's Search and project pages (3.0.0): whatever
 * their age, those Tars began included, each with its title, its agent and how many messages it holds; and the first
 * messages of one. Claude Code's, codex's and Tars's own pi agents'. project-sessions.test.ts says each way this
 * goes wrong.
 *
 * recent-conversations.ts lists what a first run may take up as agents: 30 days, the user's own alone, with its
 * account. This one is only for reading, and shares its rule for titles (maskTitle).
 *
 * What it costs. `~/.claude/projects` holds gigabytes, and the search asks at each pause of the typing: what is known
 * of a file is kept in memory, by its inode, size and date. A first call reads each file's two ends; the next ones
 * only the files that changed. A count reads a whole file, once, then what it gained: for the sessions asked for
 * alone, within `countWaitMs`; those not ready are null, `counting` says so, and they are ready at a later call.
 * Every read is asynchronous and by slices. Nothing is written to the disk.
 */

export type SessionProvider = 'claude' | 'codex' | 'pi';
const LABEL: Record<SessionProvider, string> = { claude: 'Claude Code', codex: 'Codex', pi: 'Pi' };

export interface SessionAgent { id: string; name: string; projectPath: string; worktreePath?: string }

export interface ProjectSessionsDeps {
  home: string;
  /** Each Claude Code `projects` folder: the first account's, and each other's that is not a link to it. */
  claudeRoots(): string[];
  codexHome(): string;
  /** Where Tars's pi agents keep their sessions, one folder per agent. */
  piRoot(): string;
  /** Tars's projects: added, or an agent's. */
  projects(): string[];
  /** Those the user removed: none of their sessions is given. */
  removed(): string[];
  agents(): SessionAgent[];
  /** The sessions Tars's agents and chats hold. */
  held(): Array<{ agentId: string; sessionIds: string[] }>;
  /** What is masked wherever it appears. When this fails nothing is shown. */
  secrets(projects: string[]): Promise<string[]>;
  now?(): number;
  countWaitMs?: number;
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
  /** Some `messages` are null only because they are still being counted: ask again. */
  counting?: true;
}
export interface SessionMessage { who: 'you' | 'agent'; text: string; at: string | null; from?: string }
export type SessionRead =
  | { success: true; session: ProjectSession; messages: SessionMessage[]; total: number }
  | { success: false; code: 'not-found' | 'unreadable'; error: string };

const HEAD = 64 * 1024;
const LONG_HEAD = 1024 * 1024;
const TAIL = 256 * 1024;
const SLICE = 256 * 1024;
/** A longer line is an image or a tool's output, never words: it is not parsed. */
const LINE_MAX = 16 * 1024 * 1024;
const FIRST_MAX = 4_000;
const TEXT_MAX = 2_000;
/** How long the list of files is taken as it was: a burst of keystrokes looks at the disk once. */
const FRESH_MS = 1_500;

type Obj = Record<string, unknown>;
const isObj = (v: unknown): v is Obj => !!v && typeof v === 'object' && !Array.isArray(v);
const str = (v: unknown): string | null => (typeof v === 'string' && v ? v : null);
const parse = (line: string): Obj | null => {
  if (!line.trim() || line.length > LINE_MAX) return null;
  try { const o: unknown = JSON.parse(line); return isObj(o) ? o : null; } catch { return null; }
};
const timeOf = (o: Obj): number | null => {
  const at = typeof o.timestamp === 'string' ? Date.parse(o.timestamp) : NaN;
  return Number.isFinite(at) ? at : null;
};
const codeOf = (err: unknown): string => (err as NodeJS.ErrnoException)?.code ?? 'EIO';

// ---- what was said, line by line ---------------------------------------------------------------------------------

/** `twin`: codex writes a message as an event and as an item; the events are taken when it wrote any. */
interface Said extends SessionMessage { twin?: true }

const SKILLS_LINE = /^\s*\[IMPORTANT: Use these skills for this session:[^\n]*?\]\s*/;
const TARS_LINE = /^\s*\[Tars: [^\n]*\][ \t]*(?:\n|$)/;
const IDENTITY = /^\s*(?:\[IMPORTANT: Use these skills for this session:[^\n]*?\]\s*)?\[Tars: you are agent ".*?" \(id ([0-9A-Za-z-]{4,})\)/;
/** The guide a CLI with no session hook starts on ends with the team (agent-guide.ts startSection), then the memory (memory-hub.ts). */
const GUIDE = /^[\s\S]*?(?:^|\n)## Your team \(project [^\n]*\)\n(?:(?:- |\(no other agents)[^\n]*(?:\n|$))*/;
const MEMORY = /^\s*<project-memory>[\s\S]*?<\/project-memory>\s*/;

/** What the user or an agent wrote, without what Tars wrote above it at the session's start. */
function withoutHeader(text: string): string {
  const unmarked = (t: string) => { let rest = t; while (TARS_LINE.test(rest)) rest = rest.replace(TARS_LINE, ''); return rest; };
  const rest = text.replace(SKILLS_LINE, '');
  if (!TARS_LINE.test(rest)) return rest;
  return unmarked(unmarked(rest).replace(GUIDE, '').replace(MEMORY, '')).trim();
}

/** A message typed to the agent, by who wrote it: the user, a channel of theirs, or another agent, named. */
function typed(text: string, at: string | null): Said[] {
  const own = withoutHeader(text);
  if (!own.trim() || own.startsWith('[Request interrupted')) return [];
  const [item] = transcriptItems(`${JSON.stringify({ type: 'user', message: { content: own } })}\n`, '');
  if (!item || item.kind === 'note') return [];
  if (item.kind !== 'message') return [{ who: 'you', text: item.text, at }];
  const agent = /^\s*Message from agent "/.test(own);
  return [{ who: agent ? 'agent' : 'you', text: item.text, at, ...(item.from ? { from: item.from } : {}) }];
}

const itemText = (content: unknown): string => (Array.isArray(content)
  ? content.map(c => (isObj(c) && typeof c.text === 'string' ? c.text : '')).join('') : typeof content === 'string' ? content : '');

function claudeSaid(line: string): Said[] {
  if (!line.includes('"user"') && !line.includes('"assistant"') && !line.includes('"queued_command"')) return [];
  // Most of a transcript is what the tools gave back: passed over unparsed. A quote inside a string is escaped, so
  // these match the line's own parts alone.
  if (line.includes('"type":"tool_result"') && !line.includes('"type":"text"')) return [];
  const o = parse(line);
  if (!o || o.isMeta || o.isCompactSummary || o.isSidechain) return [];
  const at = str(o.timestamp);
  if (o.type === 'attachment') {
    const a = o.attachment;
    return isObj(a) && a.type === 'queued_command' && typeof a.prompt === 'string' ? typed(a.prompt, at) : [];
  }
  if (!isObj(o.message)) return [];
  const content = o.message.content;
  // A message of an answer written in parts, between its tool calls, is one line of the transcript each.
  if (o.type === 'assistant') return Array.isArray(content) ? content.flatMap((c): Said[] => (isObj(c) && c.type === 'text' && typeof c.text === 'string' && c.text.trim() ? [{ who: 'agent', text: c.text, at }] : [])) : [];
  if (o.type !== 'user') return [];
  const images = Array.isArray(content) ? content.filter(c => isObj(c) && c.type === 'image').length : 0;
  const words = itemText(content);
  return typed(images ? `${words}${words ? ' ' : ''}[${images} image${images > 1 ? 's' : ''}]` : words, at);
}

function codexSaid(line: string): Said[] {
  // A tool's output is none of these: passed over unparsed.
  if (!line.includes('"message"') && !line.includes('"UserMessage"') && !line.includes('"AgentMessage"')) return [];
  const o = parse(line);
  if (!o) return [];
  const at = str(o.timestamp);
  if (o.type === 'response_item' && isObj(o.payload) && o.payload.type === 'message') {
    const text = itemText(o.payload.content);
    if (o.payload.role === 'assistant') return text.trim() ? [{ who: 'agent', text, at, twin: true }] : [];
    // What codex puts there itself: its environment, the instruction files.
    if (o.payload.role !== 'user' || /^\s*(<|# AGENTS\.md instructions)/.test(text)) return [];
    return typed(text, at).map((s): Said => ({ ...s, twin: true }));
  }
  const e = codexEventOfEntry(o);
  if (e?.kind === 'user') return typed(e.text, at);
  return e?.kind === 'agent' && e.text.trim() ? [{ who: 'agent', text: e.text, at }] : [];
}

function piSaid(line: string): Said[] {
  const o = parse(line);
  const e = piEventOfEntry(o);
  if (!o || !e || e.kind === 'session' || !e.text.trim()) return [];
  return e.kind === 'user' ? typed(e.text, str(o.timestamp)) : [{ who: 'agent', text: e.text, at: str(o.timestamp) }];
}

const SAID: Record<SessionProvider, (line: string) => Said[]> = { claude: claudeSaid, codex: codexSaid, pi: piSaid };

// ---- what is known of a file ---------------------------------------------------------------------------------------

interface Meta {
  id: string;
  folder: string | null;
  /** The CLI's own title, as it is; masked when it is shown. */
  title: string | null;
  first: string | null;
  agentId: string | null;
  at: number;
}
interface Counted { offset: number; own: number; twins: number }
interface Entry { file: string; provider: SessionProvider; ino: number; size: number; mtimeMs: number; meta: Meta | null; counted: Counted | null }

/** The two ends of a file, as lines: its first ones, and its last ones from the end. */
interface Ends { head: string[]; tail: string[]; whole: boolean }

/** The first thing written to the agent, and who it says it is, from a file's first lines. */
function opening(provider: SessionProvider, lines: string[]): { first: string | null; agentId: string | null } {
  let agentId: string | null = null;
  for (const line of lines) {
    const named = agentId ? null : /\[Tars: you are agent /.test(line) ? parse(line) : null;
    if (named) {
      const text = provider === 'codex' && isObj(named.payload) ? itemText(named.payload.content ?? (isObj(named.payload.item) ? named.payload.item.content : ''))
        : isObj(named.message) ? itemText(named.message.content) : '';
      agentId = IDENTITY.exec(text)?.[1] ?? null;
    }
    const [said] = SAID[provider](line).filter(s => s.who === 'you' || s.from);
    if (said) return { first: said.text.slice(0, FIRST_MAX), agentId };
  }
  return { first: null, agentId };
}

function lastTime(lines: string[]): number | null {
  for (let i = lines.length - 1; i >= 0; i--) {
    if (!lines[i].includes('"timestamp"')) continue;
    const o = parse(lines[i]);
    const at = o && timeOf(o);
    if (at) return at;
  }
  return null;
}

function claudeTitle(lines: string[]): string | null {
  for (let i = lines.length - 1; i >= 0; i--) {
    if (!lines[i].includes('-title"')) continue;
    const o = parse(lines[i]);
    const title = o?.type === 'custom-title' ? str(o.customTitle) ?? str(o.title) : o?.type === 'ai-title' ? str(o.aiTitle) : null;
    if (title) return title;
  }
  return null;
}

/** What a file's two ends say of it; null when it is no conversation to list. `more`: its start says too little. */
function metaOf(provider: SessionProvider, file: string, ends: Ends, mtimeMs: number): { meta: Meta | null; more?: boolean } {
  const at = lastTime(ends.tail) ?? mtimeMs;
  if (provider === 'claude') {
    const name = path.basename(file, '.jsonl');
    // Before Claude Code gave subagents a folder, theirs were here.
    if (name.startsWith('agent-')) return { meta: null };
    let folder: string | null = null;
    for (const line of ends.head) {
      if (!line.includes('"cwd"')) continue;
      const o = parse(line);
      if (o?.isSidechain === true) return { meta: null };
      if (o && (folder = str(o.cwd))) break;
    }
    const { first, agentId } = opening('claude', ends.head);
    if (!folder) return { meta: null, more: !ends.whole };
    return { meta: { id: name, folder, title: claudeTitle(ends.tail) ?? claudeTitle(ends.head), first, agentId, at }, more: !first && !ends.whole };
  }
  if (provider === 'codex') {
    const head = ends.head.map(l => (l.includes('"session_meta"') ? parse(l) : null)).find(o => o?.type === 'session_meta');
    const p = isObj(head?.payload) ? head.payload : null;
    if (!p) return { meta: null, more: !ends.whole };
    // A one-shot run (exec) and a subagent are nobody's conversation.
    if (p.source !== undefined && p.source !== 'cli' && p.source !== 'vscode') return { meta: null };
    const id = str(p.id) ?? str(p.session_id);
    if (!id) return { meta: null };
    const { first, agentId } = opening('codex', ends.head);
    return { meta: { id, folder: str(p.cwd), title: null, first, agentId, at }, more: !first && !ends.whole };
  }
  const head = parse(ends.head[0] ?? '');
  const id = head?.type === 'session' ? str(head.id) : null;
  if (!head || !id) return { meta: null };
  return { meta: { id, folder: str(head.cwd), title: null, first: opening('pi', ends.head).first, agentId: path.basename(path.dirname(file)), at } };
}

/** `fn` over `items`, `n` at a time. */
async function each<T>(items: readonly T[], n: number, fn: (item: T) => Promise<void>): Promise<void> {
  let next = 0;
  await Promise.all(Array.from({ length: Math.min(n, items.length) }, async () => { while (next < items.length) await fn(items[next++]); }));
}

const yieldToLoop = () => new Promise<void>(resolve => { setImmediate(resolve); });
const plain = (text: string) => text.normalize('NFD').replace(/\p{M}/gu, '').toLowerCase();
/** The text cut to `max` characters, never in the middle of one. */
const cut = (text: string, max: number) => { const c = Array.from(text.slice(0, max * 2)); return c.length > max ? `${c.slice(0, max - 1).join('')}…` : c.join(''); };

function limitOf(raw: unknown, normal: number, max: number): number {
  return typeof raw === 'number' && Number.isFinite(raw) ? Math.min(max, Math.max(1, Math.floor(raw))) : normal;
}

export interface ProjectSessions {
  list(params?: { projectPath?: string; query?: string; limit?: number }): Promise<SessionList>;
  read(params: { key: string; limit?: number }): Promise<SessionRead>;
  /** Once every count under way has ended. */
  idle(): Promise<void>;
  stats(): { bytes: number; longestSlice: number };
}

export function createProjectSessions(deps: ProjectSessionsDeps): ProjectSessions {
  const now = () => deps.now?.() ?? Date.now();
  const stats = { bytes: 0, longestSlice: 0 };
  let entries = new Map<string, Entry>();
  let unread: SessionList['unread'] = [];
  let codexNames = new Map<string, { name: string | null; at: number }>();
  let codexNamesKey = '';
  const realOf = new Map<string, string>();
  let readAt = -Infinity;
  let refreshing: Promise<void> | null = null;

  const fold = (p: string) => (process.platform === 'darwin' || process.platform === 'win32' ? p.toLowerCase() : p);
  const spelled = (p: string) => fold(path.resolve(p));
  /** A folder as the disk names it; its own spelling once it is gone. Asked once while it exists. */
  const real = async (p: string): Promise<string> => {
    const kept = realOf.get(p);
    if (kept) return kept;
    try {
      const found = fold(await fs.promises.realpath(p));
      realOf.set(p, found);
      return found;
    } catch { return spelled(p); }
  };
  const tilde = (p: string) => (p === deps.home ? '~' : p.startsWith(deps.home + path.sep) ? `~${p.slice(deps.home.length)}` : p);

  // ---- reading --------------------------------------------------------------------------------------------------

  const readAtOffset = async (handle: fs.promises.FileHandle, length: number, position: number): Promise<Buffer> => {
    const buffer = Buffer.alloc(length);
    const { bytesRead } = await handle.read(buffer, 0, length, position);
    stats.bytes += bytesRead;
    stats.longestSlice = Math.max(stats.longestSlice, bytesRead);
    return buffer.subarray(0, bytesRead);
  };

  /** Opened without following a link: one planted among the transcripts leads nowhere. */
  const open = (file: string) => fs.promises.open(file, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0));

  const endsOf = async (handle: fs.promises.FileHandle, size: number, head: number): Promise<Ends> => {
    const whole = size <= head + TAIL;
    const first = (await readAtOffset(handle, whole ? size : head, 0)).toString('utf8').split('\n');
    if (whole) return { head: first, tail: first, whole };
    first.pop();
    const last = (await readAtOffset(handle, TAIL, size - TAIL)).toString('utf8').split('\n').slice(1);
    return { head: first, tail: last, whole };
  };

  /** Each whole line from `from` on, by slices, until `take` says to stop; gives where the last whole line ended. */
  const lines = async (file: string, from: number, take: (line: string) => boolean | void): Promise<number> => {
    const handle = await open(file);
    try {
      let position = from;
      let done = from;
      let pending: Buffer[] = [];
      for (;;) {
        const slice = await readAtOffset(handle, SLICE, position);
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

  // ---- the files --------------------------------------------------------------------------------------------------

  type Failures = Map<SessionProvider, { what: string; code: string; more: number }>;
  const failed = (failures: Failures, provider: SessionProvider, what: string, err: unknown) => {
    const known = failures.get(provider);
    if (known) known.more++;
    else failures.set(provider, { what, code: codeOf(err), more: 0 });
  };

  /** A folder's entries; none when it is not there. */
  const entriesOf = async (dir: string, provider: SessionProvider, failures: Failures): Promise<fs.Dirent[]> => {
    try { return await fs.promises.readdir(dir, { withFileTypes: true }); } catch (err) {
      if (codeOf(err) !== 'ENOENT') failed(failures, provider, tilde(dir), err);
      return [];
    }
  };

  const filesOf = async (failures: Failures): Promise<Array<{ file: string; provider: SessionProvider }>> => {
    const out: Array<{ file: string; provider: SessionProvider }> = [];
    const jsonl = async (dir: string, provider: SessionProvider, begins = '') => {
      for (const e of await entriesOf(dir, provider, failures)) if (e.isFile() && e.name.startsWith(begins) && e.name.endsWith('.jsonl')) out.push({ file: path.join(dir, e.name), provider });
    };
    const folders = async (dir: string, provider: SessionProvider) => (await entriesOf(dir, provider, failures)).filter(e => e.isDirectory()).map(e => path.join(dir, e.name));
    for (const root of new Set(deps.claudeRoots())) await each(await folders(root, 'claude'), 8, dir => jsonl(dir, 'claude'));
    const dated = async (dir: string) => (await folders(dir, 'codex')).filter(d => /^\d+$/.test(path.basename(d)));
    for (const y of await dated(path.join(deps.codexHome(), 'sessions'))) for (const m of await dated(y)) await each(await dated(m), 8, d => jsonl(d, 'codex', 'rollout-'));
    await each(await folders(deps.piRoot(), 'pi'), 8, dir => jsonl(dir, 'pi'));
    return out;
  };

  /** codex keeps its sessions' titles in one file, read again when it changed. */
  const readCodexNames = async (): Promise<void> => {
    const file = path.join(deps.codexHome(), 'session_index.jsonl');
    try {
      const st = await fs.promises.stat(file);
      const key = `${st.ino}:${st.size}:${st.mtimeMs}`;
      if (key === codexNamesKey) return;
      const names = new Map<string, { name: string | null; at: number }>();
      for (const line of (await fs.promises.readFile(file, 'utf8')).split('\n')) {
        const o = parse(line);
        const id = o && str(o.id);
        if (o && id) names.set(id, { name: str(o.thread_name), at: typeof o.updated_at === 'string' ? Date.parse(o.updated_at) || 0 : 0 });
      }
      codexNames = names;
      codexNamesKey = key;
    } catch { codexNames = new Map(); codexNamesKey = ''; }
  };

  const readFile = async ({ file, provider }: { file: string; provider: SessionProvider }, failures: Failures): Promise<Entry | null> => {
    try {
      const st = await fs.promises.lstat(file);
      if (!st.isFile()) return null;
      const known = entries.get(file);
      if (known && known.ino === st.ino && known.size === st.size && known.mtimeMs === st.mtimeMs) return known;
      const same = known && known.ino === st.ino && st.size >= known.size;
      const handle = await open(file);
      let read: ReturnType<typeof metaOf>;
      try {
        read = metaOf(provider, file, await endsOf(handle, st.size, HEAD), st.mtimeMs);
        if (read.more && st.size > HEAD) read = metaOf(provider, file, await endsOf(handle, st.size, LONG_HEAD), st.mtimeMs);
      } finally { await handle.close().catch(() => undefined); }
      return { file, provider, ino: st.ino, size: st.size, mtimeMs: st.mtimeMs, meta: read.meta, counted: same ? known.counted : null };
    } catch (err) {
      if (codeOf(err) !== 'ENOENT') failed(failures, provider, 'a session', err);
      return null;
    }
  };

  const refresh = (): Promise<void> => {
    if (now() - readAt < FRESH_MS) return Promise.resolve();
    refreshing ??= (async () => {
      const failures: Failures = new Map();
      const next = new Map<string, Entry>();
      await readCodexNames();
      await each(await filesOf(failures), 8, async f => { const e = await readFile(f, failures); if (e) next.set(f.file, e); });
      entries = next;
      unread = [...failures].map(([provider, f]) => ({
        provider, error: `${LABEL[provider]}: ${f.what} could not be read (${f.code})${f.more ? `, nor ${f.more} more` : ''}.`,
      }));
      readAt = now();
    })().finally(() => { refreshing = null; });
    return refreshing;
  };

  // ---- counting ---------------------------------------------------------------------------------------------------

  const counts = new Map<string, Promise<void>>();
  const waves = new Set<Promise<void>>();
  const countOf = (e: Entry): number | null => (e.counted ? e.counted.own || e.counted.twins : null);
  const upToDate = (e: Entry) => !!e.counted && e.counted.offset >= e.size;
  /** Tried at this size already: a last line still being written is no reason to read again and again. */
  const triedAt = new Map<string, number>();
  const toCount = (e: Entry) => !upToDate(e) && triedAt.get(e.file) !== e.size;

  const count = (e: Entry): Promise<void> => {
    const running = counts.get(e.file);
    if (running) return running;
    const work = (async () => {
      const from = e.counted ?? { offset: 0, own: 0, twins: 0 };
      const next = { ...from };
      const size = e.size;
      // The last whole line's end is only known after its slice: what a slice adds is kept with it.
      next.offset = await lines(e.file, from.offset, line => {
        for (const s of SAID[e.provider](line)) { if (s.twin) next.twins++; else next.own++; }
      });
      e.counted = next;
      const current = entries.get(e.file);
      if (current && current !== e && current.ino === e.ino) current.counted = next;
      triedAt.set(e.file, size);
    })().catch(() => { triedAt.set(e.file, e.size); }).finally(() => { counts.delete(e.file); });
    counts.set(e.file, work);
    return work;
  };

  // ---- whose they are ---------------------------------------------------------------------------------------------

  interface Shown { entry: Entry; meta: Meta; projectPath: string; agent: { id: string; name: string } | null; at: number }

  /** Every session of Tars's projects, or of one, the newest first, each once. */
  const shown = async (only?: string): Promise<Shown[]> => {
    const gone = new Set<string>();
    for (const p of deps.removed()) { gone.add(spelled(p)); gone.add(await real(p)); }
    const projects = new Map<string, string>();
    for (const p of deps.projects()) {
      const at = await real(p);
      if (gone.has(at) || gone.has(spelled(p))) continue;
      const known = projects.get(at) ?? p;
      projects.set(at, known);
      projects.set(spelled(p), known);
    }
    const wanted = only === undefined ? undefined : projects.get(await real(only)) ?? projects.get(spelled(only));
    if (only !== undefined && !wanted) return [];
    const agents = deps.agents();
    const byId = new Map(agents.map(a => [a.id, a]));
    const worktrees = new Map<string, string>();
    for (const a of agents) if (a.worktreePath) { worktrees.set(await real(a.worktreePath), a.projectPath); worktrees.set(spelled(a.worktreePath), a.projectPath); }
    const holder = new Map<string, string>();
    for (const h of deps.held()) for (const s of h.sessionIds) holder.set(s, h.agentId);
    // Many sessions share a folder, and one that is gone is asked for each time: once per listing.
    const foldersAt = new Map<string, string | undefined>();
    const projectAt = async (folder: string): Promise<string | undefined> => {
      if (!foldersAt.has(folder)) foldersAt.set(folder, await projectOf(folder));
      return foldersAt.get(folder);
    };
    const projectOf = async (folder: string): Promise<string | undefined> => {
      const at = await real(folder);
      const own = projects.get(at);
      if (own) return own;
      const lent = worktrees.get(at);
      if (lent) return projects.get(await real(lent));
      const inside = /^(.+?)[\\/](?:\.worktrees|\.claude[\\/]worktrees)[\\/]/.exec(at);
      return inside ? projects.get(inside[1]) : undefined;
    };
    const byKey = new Map<string, Shown>();
    for (const entry of entries.values()) {
      const meta = entry.meta;
      if (!meta) continue;
      const folder = meta.folder ?? (meta.agentId ? byId.get(meta.agentId)?.projectPath : undefined);
      const projectPath = folder ? await projectAt(folder) : undefined;
      if (!projectPath || (wanted && projectPath !== wanted)) continue;
      const agent = byId.get(holder.get(meta.id) ?? '') ?? byId.get(meta.agentId ?? '');
      const at = Math.max(meta.at, entry.provider === 'codex' ? codexNames.get(meta.id)?.at ?? 0 : 0);
      const key = `${entry.provider}:${meta.id}`;
      const known = byKey.get(key);
      if (!known || known.at < at) byKey.set(key, { entry, meta, projectPath, agent: agent ? { id: agent.id, name: agent.name } : null, at });
    }
    return [...byKey.values()].sort((a, b) => b.at - a.at || (a.meta.id < b.meta.id ? -1 : 1));
  };

  const keyOf = (s: Shown) => `${s.entry.provider}:${s.meta.id}`;
  const titleOf = (s: Shown, secrets: string[]) => maskTitle((s.entry.provider === 'codex' ? codexNames.get(s.meta.id)?.name : s.meta.title) ?? s.meta.first, secrets);
  const rowOf = (s: Shown, title: string | null): ProjectSession => ({
    key: keyOf(s), provider: s.entry.provider, projectPath: s.projectPath, title, agent: s.agent,
    messages: countOf(s.entry), lastActiveAt: new Date(s.at).toISOString(),
  });

  const list = async (params: { projectPath?: unknown; query?: unknown; limit?: unknown }): Promise<SessionList> => {
    if (params.projectPath !== undefined && typeof params.projectPath !== 'string') return { sessions: [], total: 0, unread: [] };
    await refresh();
    const all = await shown(params.projectPath);
    if (!all.length) return { sessions: [], total: 0, unread };
    let secrets: string[];
    try { secrets = await deps.secrets([...new Set(all.map(s => s.projectPath))]); } catch {
      const providers = [...new Set(all.map(s => s.entry.provider))];
      return { sessions: [], total: 0, unread: providers.map(provider => ({ provider, error: `${LABEL[provider]}: its sessions are not shown, because Tars could not read the secrets it hides in them.` })) };
    }
    const titled = all.map(s => ({ s, title: titleOf(s, secrets) }));
    const words = typeof params.query === 'string' ? plain(params.query).split(/\s+/).filter(Boolean) : [];
    const found = words.length ? titled.filter(({ s, title }) => {
      const where = plain([title ?? '', s.agent?.name ?? '', LABEL[s.entry.provider], s.entry.provider, path.basename(s.projectPath)].join('\n'));
      return words.every(w => where.includes(w));
    }) : titled;
    const page = found.slice(0, limitOf(params.limit, 50, 200));

    const missing = page.map(({ s }) => s.entry).filter(toCount);
    if (missing.length) {
      const counted = each(missing, 4, count);
      const wait = deps.countWaitMs ?? 200;
      if (wait > 0) {
        let timer: NodeJS.Timeout | undefined;
        await Promise.race([counted, new Promise<void>(resolve => { timer = setTimeout(resolve, wait); })]);
        clearTimeout(timer);
      }
      waves.add(counted);
      void counted.finally(() => waves.delete(counted));
    }
    const counting = page.some(({ s }) => toCount(s.entry));
    return {
      sessions: page.map(({ s, title }) => rowOf(s, title)),
      total: found.length, unread, ...(counting ? { counting: true as const } : {}),
    };
  };

  const NOT_FOUND: SessionRead = { success: false, code: 'not-found', error: 'This session is no longer in one of your projects.' };
  const UNREADABLE: SessionRead = { success: false, code: 'unreadable', error: 'This session could not be read.' };

  const read = async (params: { key?: unknown; limit?: unknown }): Promise<SessionRead> => {
    if (typeof params.key !== 'string' || !params.key) return NOT_FOUND;
    await refresh();
    const s = (await shown()).find(x => keyOf(x) === params.key);
    if (!s) return NOT_FOUND;
    const secrets = (await deps.secrets([s.projectPath])).filter(x => x.length >= 8).sort((a, b) => b.length - a.length);
    const masked = (text: string) => redactSecrets(secrets.reduce((t, x) => t.split(x).join('[redacted]'), text));
    if (toCount(s.entry)) await count(s.entry);
    if (!s.entry.counted) return UNREADABLE;
    const twins = s.entry.counted.own === 0;
    const limit = limitOf(params.limit, 4, 50);
    const messages: SessionMessage[] = [];
    await lines(s.entry.file, 0, line => {
      for (const m of SAID[s.entry.provider](line)) {
        if (!!m.twin !== twins || messages.length >= limit) continue;
        messages.push({ who: m.who, text: cut(masked(m.text), TEXT_MAX), at: m.at, ...(m.from ? { from: masked(m.from) } : {}) });
      }
      return messages.length >= limit;
    });
    return { success: true, session: rowOf(s, titleOf(s, secrets)), messages, total: countOf(s.entry) ?? messages.length };
  };

  return {
    list: params => list(isObj(params) ? params : {}).catch(() => ({ sessions: [], total: 0, unread: [{ provider: 'claude' as const, error: 'Past sessions could not be read.' }] })),
    read: params => read(isObj(params) ? params : {}).catch(() => UNREADABLE),
    idle: async () => { while (waves.size || counts.size) await Promise.all([...waves, ...counts.values()]); },
    stats: () => ({ ...stats }),
  };
}

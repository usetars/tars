import * as fs from 'fs';
import { privatePath } from '../constants';
import { writeSecretFileSync } from '../utils/secret-file';
import type { MessageSender } from '../core/pty-manager';

/**
 * An agent's inbox (the agent inbox, PR 1): every message Tars hands an agent with a sender, kept with how it went and
 * who read it (reports/agent-inbox/PLAN.md; the Audit's C6 and C9).
 *
 * Recorded at the one place every typed message passes, writeProgrammaticInput (core/pty-manager.ts), and followed
 * through its callbacks: `waiting` when handed over, `held` while it waits for a person (a dialog, or the field),
 * `typed` once it is in, or `dropped` (its terminal went), `withdrawn` (its request was cancelled), `refused`. It only
 * goes forward. A message that starts or wakes a session is the launch's prompt instead, recorded where the launch hands
 * it over (services/agent-inbox-recorder.ts recordLaunched; the Audit's M1 on #713). Delivery does not change: a
 * message is still typed as before; the inbox is its copy, kept as the terminal had it (its look-alike sender lines
 * quoted, M3), which the agent reads again with its own terminal's token (GET /api/agents/:id/inbox, the orchestrator
 * server's inbox_read), and the window lists.
 *
 * Reading never erases (C6, M2): a read is recorded with the session that made it, and the agent always gets back every
 * message typed into its current session, or into its current terminal when there was no session to type it into, read
 * or not, and every message not typed yet or dropped. Whoever took the agent's token and reads with it hides nothing.
 *
 * Kept in ~/.tars-private (agents are not handed it: the messages carry the owner's words and the other agents' work),
 * each change appended to its journal as it happens (0600, born closed on Windows) and folded into the file, written as
 * the queue is (writeSecretFileSync), past INBOX_JOURNAL_MAX, at load and at quit (BAC-929). Bounded per
 * agent, in count and in age, and a message's text in size.
 */

export const INBOX_FILE = () => privatePath('agent-inbox.json');
/** The most messages kept per agent: the oldest go first. */
export const INBOX_PER_AGENT_MAX = 200;
/** How long a message is kept. */
export const INBOX_KEEP_MS = 14 * 24 * 3_600_000;
/** The most of a message's text kept, in characters; the rest is cut, and said. */
export const INBOX_TEXT_MAX = 64 * 1024;

export type InboxState = 'waiting' | 'held' | 'typed' | 'dropped' | 'withdrawn' | 'refused';
const ENDED: ReadonlySet<InboxState> = new Set(['typed', 'dropped', 'withdrawn', 'refused']);

export interface InboxEntry {
  id: string;
  to: string;
  /** As Tars verified it (resolveCaller, the channels), never read from the text. */
  sender: MessageSender;
  /** The line Tars types before the message: its sender line, with the mark of a narrower mode. */
  header: string;
  text: string;
  /** The text was longer than INBOX_TEXT_MAX: what is kept is its start. */
  cut?: boolean;
  taskRef?: string;
  /** A note: it hands no work over. */
  note?: boolean;
  createdAt: string;
  state: InboxState;
  heldAt?: string;
  heldBy?: 'dialog' | 'field';
  typedAt?: string;
  /** The agent's session when it was typed in. */
  typedIntoSession?: string;
  /**
   * The terminal it was typed into: what finds it again for a CLI that registers no session (opencode, amp), and
   * for the prompt a session started on, typed before its session registered (the Audit's M1 and M2 on #713).
   */
  typedIntoTerminal?: string;
  /** The prompt a session started on, handed over with the launch rather than typed (the Audit's M1 on #713). */
  launch?: boolean;
  endedAt?: string;
  /** Why it ended without being typed (dropped): what the sender is told and reads back. */
  endedReason?: string;
  reads: Array<{ at: string; session: string }>;
}

export interface InboxDeps {
  file: string;
  now?: () => number;
  /** Kept for its callers: every change is in the journal at once now, and the file is written only when it is folded. */
  writeDelayMs?: number;
  /** The journal's size past which it is folded into the file (bytes). */
  journalMaxBytes?: number;
}

/**
 * The journal beside the file (BAC-929): each change appended as one line, as it happens, and folded into the file
 * past INBOX_JOURNAL_MAX bytes, at load and at quit. The file was written whole half a second after each change: 2.1 MB
 * at every message handed over, read and typed, on the owner's Mac on 18/12. A line cut by a crash is the last one,
 * and is skipped; every one before it is read back.
 */
export const inboxJournalOf = (file: string) => `${file.replace(/\.json$/, '')}.journal.jsonl`;
export const INBOX_JOURNAL_MAX = 512 * 1024;

type JournalLine =
  | { add: InboxEntry }
  | { id: string; set: Partial<InboxEntry> }
  | { read: string[]; at: string; session: string };

export function createAgentInbox(deps: InboxDeps) {
  const now = deps.now ?? Date.now;
  const journalMax = deps.journalMaxBytes ?? INBOX_JOURNAL_MAX;
  const journal = inboxJournalOf(deps.file);
  const iso = () => new Date(now()).toISOString();
  /** There at the start and not read: this run never writes over that file, nor erases that journal, which the next start replays. */
  let fileUnread = false;
  let journalUnread = false;
  /** Whether it was there, for an error that kept it from being read. */
  const notRead = (err: unknown): boolean => {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return false;
    console.warn(`[agent-inbox] the messages kept could not be read (${(err as Error).message}): left as they are until the next start`);
    return true;
  };
  let entries: InboxEntry[] = load(deps.file, (err) => { fileUnread = notRead(err); });
  let seq = 0;
  let journalBytes = 0;

  const byId = (id: string) => entries.find(e => e.id === id);

  /** Replays the journal a crash or a quit left, then folds it in: the file holds everything, the journal nothing. */
  function replay(): void {
    let text: string;
    try { text = fs.readFileSync(journal, 'utf8'); } catch (err) { journalUnread = notRead(err); return; }
    for (const raw of text.split('\n')) {
      if (!raw.trim()) continue;
      let line: JournalLine;
      try { line = JSON.parse(raw) as JournalLine; } catch { continue; }
      if ('add' in line) {
        if (line.add && typeof line.add.id === 'string' && typeof line.add.to === 'string' && !byId(line.add.id)) entries.push(line.add);
      } else if ('set' in line) {
        const e = byId(line.id);
        if (e && (!ENDED.has(e.state) || (e.state === 'typed' && line.set.state === 'dropped'))) Object.assign(e, line.set);
      } else if ('read' in line && Array.isArray(line.read)) {
        for (const id of line.read) {
          const e = byId(id);
          if (e && !e.reads.some(r => r.at === line.at && r.session === line.session)) e.reads.push({ at: line.at, session: line.session });
        }
      }
    }
    prune();
    try {
      flush();
    } catch (err) {
      // Everything is in memory and still in the journal: the next fold writes it.
      console.warn(`[agent-inbox] ${deps.file} could not be written (${(err as Error).message}): its journal is kept`);
    }
  }

  function append(line: JournalLine): void {
    // A journal this process did not start (a fold that failed) may end on a line a crash cut: a new line first.
    const after = journalBytes === 0 && fs.existsSync(journal);
    const text = `${after ? '\n' : ''}${JSON.stringify(line)}\n`;
    try {
      if (!after && !fs.existsSync(journal)) writeSecretFileSync(journal, '');
      fs.appendFileSync(journal, text, { mode: 0o600 });
      journalBytes += Buffer.byteLength(text);
    } catch (err) {
      // A journal that cannot be written: the whole file then, as before.
      console.warn(`[agent-inbox] ${journal} could not be written (${(err as Error).message}): the inbox is written whole`);
      flush();
      return;
    }
    if (journalBytes > journalMax) flush();
  }

  function prune(): void {
    const oldest = now() - INBOX_KEEP_MS;
    entries = entries.filter(e => Date.parse(e.createdAt) >= oldest);
    const count = new Map<string, number>();
    for (let i = entries.length - 1; i >= 0; i--) {
      const n = (count.get(entries[i].to) ?? 0) + 1;
      count.set(entries[i].to, n);
      if (n > INBOX_PER_AGENT_MAX) entries.splice(i, 1);
    }
  }

  /** Folds the journal in: the whole file, written atomically, then the journal emptied. A crash between the two replays it again, which changes nothing. */
  function flush(): void {
    if (fileUnread) return;
    writeSecretFileSync(deps.file, `${JSON.stringify({ version: 1, entries })}\n`);
    journalBytes = 0;
    if (journalUnread) return;
    try { fs.rmSync(journal, { force: true }); } catch { /* replayed at the next load, to the same result */ }
  }

  /** Moves an entry forward; nothing moves one that has ended, but neverSent, a typed one. */
  function move(id: string, change: (e: InboxEntry) => void, typedToo = false): void {
    const e = byId(id);
    if (!e || (ENDED.has(e.state) && !(typedToo && e.state === 'typed'))) return;
    const before = { ...e };
    change(e);
    const set: Partial<InboxEntry> = {};
    for (const key of Object.keys(e) as Array<keyof InboxEntry>) {
      if (e[key] !== before[key]) (set as Record<string, unknown>)[key] = e[key];
    }
    append({ id, set });
  }

  replay();

  return {
    add(to: string, m: { sender: MessageSender; header: string; text: string; taskRef?: string; note?: boolean; launch?: boolean }): string {
      const id = `in-${now().toString(36)}-${(seq++).toString(36)}`;
      const cut = m.text.length > INBOX_TEXT_MAX;
      entries.push({
        id, to, sender: m.sender, header: m.header,
        text: cut ? `${m.text.slice(0, INBOX_TEXT_MAX)}\n[Tars: the rest of this message, ${m.text.length - INBOX_TEXT_MAX} characters, is not kept here]` : m.text,
        ...(cut ? { cut: true } : {}),
        ...(m.taskRef ? { taskRef: m.taskRef } : {}),
        ...(m.note ? { note: true } : {}),
        ...(m.launch ? { launch: true } : {}),
        createdAt: iso(), state: 'waiting', reads: [],
      });
      prune();
      // What the bound dropped leaves the file at the next fold; a load prunes the same way meanwhile.
      const added = byId(id);
      if (added) append({ add: added });
      return id;
    },
    held(id: string, by: 'dialog' | 'field'): void {
      move(id, e => { e.state = 'held'; e.heldAt = iso(); e.heldBy = by; });
    },
    typed(id: string, session: string | undefined, terminal?: string): void {
      move(id, e => {
        e.state = 'typed';
        e.typedAt = iso();
        if (session) e.typedIntoSession = session;
        if (terminal) e.typedIntoTerminal = terminal;
      });
    },
    ended(id: string, how: 'dropped' | 'withdrawn' | 'refused', reason?: string, at?: number): void {
      move(id, e => {
        e.state = how;
        e.endedAt = new Date(at ?? now()).toISOString();
        if (reason) e.endedReason = reason;
      });
    },
    /** A message pasted into a terminal that was gone before its Enter: typed, and never sent (BAC-909). */
    neverSent(id: string, reason: string, at?: number): void {
      if (byId(id)?.state !== 'typed') return;
      move(id, e => {
        e.state = 'dropped';
        e.endedAt = new Date(at ?? now()).toISOString();
        e.endedReason = reason;
      }, true);
    },
    /**
     * What the agent reads (its own terminal's token, its current session and terminal): every message typed into that
     * session, or into that terminal when it was typed with no session (a CLI that registers none, a session's prompt),
     * read or not; every one not typed yet, or dropped, whatever its reads; and every one nobody has read yet. Each read
     * is recorded; none is hidden by it (C6, and the Audit's M2 on #713).
     */
    read(agentId: string, session: string, terminal = ''): InboxEntry[] {
      const at = iso();
      const ours = (e: InboxEntry) => e.state !== 'typed' || e.reads.length === 0
        || (e.typedIntoSession ? e.typedIntoSession === session : !!terminal && e.typedIntoTerminal === terminal);
      const out = entries.filter(e => e.to === agentId && e.state !== 'withdrawn' && e.state !== 'refused' && ours(e));
      for (const e of out) e.reads.push({ at, session });
      if (out.length) append({ read: out.map(e => e.id), at, session });
      return out.map(e => ({ ...e, reads: [...e.reads] }));
    },
    /** One entry, as a copy, or undefined: what a lesson's provenance is checked against (services/lessons.ts). Marks nothing. */
    get(id: string): InboxEntry | undefined {
      const e = byId(id);
      return e ? { ...e, reads: [...e.reads] } : undefined;
    },
    /** The window's listing: everything kept for the agent, oldest first. Marks nothing. */
    list(agentId: string): InboxEntry[] {
      return entries.filter(e => e.to === agentId).map(e => ({ ...e, reads: [...e.reads] }));
    },
    flush,
  };
}

/** What the file holds, or nothing: a file that does not parse is set aside beside it, never written over unread. */
function load(file: string, notRead: (err: unknown) => void): InboxEntry[] {
  let text: string;
  try { text = fs.readFileSync(file, 'utf8'); } catch (err) { notRead(err); return []; }
  try {
    const parsed = JSON.parse(text) as { entries?: unknown };
    return Array.isArray(parsed.entries) ? (parsed.entries as InboxEntry[]).filter(e => e && typeof e.id === 'string' && typeof e.to === 'string') : [];
  } catch {
    try { fs.renameSync(file, `${file}.unreadable-${Date.now()}`); } catch { /* left: the next write replaces it */ }
    console.warn(`[agent-inbox] ${file} does not parse: set aside, the inbox starts empty`);
    return [];
  }
}

export type AgentInbox = ReturnType<typeof createAgentInbox>;

let inbox: AgentInbox | undefined;
/** The process's inbox, on ~/.tars-private/agent-inbox.json. */
export function agentInbox(): AgentInbox {
  return (inbox ??= createAgentInbox({ file: INBOX_FILE() }));
}
/** Test seam. */
export function resetAgentInbox(next?: AgentInbox): void {
  inbox = next;
}

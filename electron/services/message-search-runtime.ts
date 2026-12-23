import * as fs from 'node:fs';
import { MESSAGE_SEARCH_DB_FILE } from '../constants';
import type { AgentStatus } from '../types';
import type { Chat } from './chats';
import { openMessageSearch, type MessageSearch, type MessageSearchHit } from './message-search';
import { endingOf } from './task-ledger';
import type { ScrubContext } from './trace-scrub';

/**
 * The runtime of the chats' message search (3.0.0): it owns the FTS5 index
 * file under ~/.tars-private/message-search.db, fills it once after the start
 * when Tars is at rest and after a chat's turn ends, and answers the window's
 * `search:messages` while it fills.
 *
 * The file is private (mode 0600): it holds every chat's text, scrubbed of the
 * secrets Tars knows before a message is inserted. A missing file is created
 * and filled. A broken file never stops Tars from starting: the search answers
 * that it is not available for the rest of the session, the file is set aside
 * (`.corrupt-<stamp>`), and the next start builds it again. Nothing here logs
 * a message, a query or a path.
 *
 * A sync yields to the event loop in small slices (message-search.ts,
 * sliceMs), so the main process is never held for long. The search answers
 * with what is already indexed, and `filling` says a sync is running or
 * waiting.
 */

export interface MessageSearchMark {
  start: number;
  end: number;
}

export interface MessageSearchHitView {
  chatId: string;
  chatTitle: string;
  itemId: string;
  at: string | null;
  speaker: string;
  excerpt: string;
  marks: MessageSearchMark[];
}

export interface MessageSearchAnswer {
  available: boolean;
  filling: boolean;
  hits: MessageSearchHitView[];
}

export interface MessageSearchRuntimeDeps {
  /** Every chat, as the store has them now. */
  chats: () => Chat[];
  /** The agent the fleet confirms as a chat's runner. */
  runnerOf: (chat: Chat) => AgentStatus | undefined;
  nameOf: (agentId: string) => string | undefined;
  /** True while Tars is not at rest (a chat's runner is working): the first sync waits. */
  busy?: () => boolean;
  /** The secrets to mask, read at each sync (settings, tokens, the projects' .env values). */
  scrub?: () => Partial<ScrubContext>;
  dbFile?: string;
  homeDir?: string;
  sliceMs?: number;
  /** How long after the start the first sync waits for Tars to be at rest. */
  startDelayMs?: number;
  /** How long after a chat's turn ends the sync waits, coalescing changes. */
  debounceMs?: number;
  /** `agentStatusEmitter`'s fleet changes: a chat's runner ending its turn starts a sync. */
  onFleetChange?: (listener: (agentId: string) => void) => () => void;
}

export interface MessageSearchRuntime {
  /** Schedule the first sync after the start, when Tars is at rest. */
  start(): void;
  /** Schedule a sync after a change (a chat deleted, a turn ended): coalesced. */
  requestSync(): void;
  /** Run one sync now, waiting for one in flight. Never throws. */
  syncNow(): Promise<void>;
  search(query: unknown, limit?: unknown): MessageSearchAnswer;
  status(): { available: boolean; filling: boolean };
  stop(): void;
}

interface Folded {
  folded: string;
  starts: number[];
  ends: number[];
}

const CONTEXT_BEFORE = 60;
const CONTEXT_AFTER = 120;
const EXCERPT_MAX = 180;

/** Lowercase, without diacritics, with each folded UTF-16 unit's range in the original text. */
function foldWithMap(text: string): Folded {
  let folded = '';
  const starts: number[] = [];
  const ends: number[] = [];
  let i = 0;
  for (const ch of text) {
    const start = i;
    i += ch.length;
    const base = ch.normalize('NFD').replace(/\p{M}+/gu, '').toLowerCase();
    for (const cp of base) {
      for (let k = 0; k < cp.length; k += 1) {
        starts.push(start);
        ends.push(i);
      }
      folded += cp;
    }
  }
  return { folded, starts, ends };
}

function queryTokens(query: string): string[] {
  const raw = query.match(/[\p{L}\p{N}\p{M}]+/gu) ?? [];
  const tokens: string[] = [];
  for (const token of raw) {
    const folded = token.normalize('NFD').replace(/\p{M}+/gu, '').toLowerCase();
    if (folded && !tokens.includes(folded)) tokens.push(folded);
  }
  return tokens;
}

function marksIn(folded: Folded, tokens: string[]): MessageSearchMark[] {
  if (!tokens.length || !folded.folded) return [];
  const alternatives = tokens.map((token) => token.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('|');
  const pattern = new RegExp(`(?<![\\p{L}\\p{N}])(?:${alternatives})(?![\\p{L}\\p{N}])`, 'gu');
  const marks: MessageSearchMark[] = [];
  for (const match of folded.folded.matchAll(pattern)) {
    const at = match.index ?? 0;
    const to = at + match[0].length;
    marks.push({ start: folded.starts[at], end: folded.ends[to - 1] });
  }
  return marks;
}

const isLowSurrogate = (code: number): boolean => code >= 0xdc00 && code <= 0xdfff;

/** A short window of a message around the first word found, with the marks of every query word in it. */
export function excerptOf(text: string, query: string): { excerpt: string; marks: MessageSearchMark[] } {
  if (!text) return { excerpt: '', marks: [] };
  const tokens = queryTokens(query);
  if (!tokens.length) return { excerpt: text.slice(0, EXCERPT_MAX), marks: [] };
  const whole = foldWithMap(text);
  const found = marksIn(whole, tokens);
  if (!found.length) return { excerpt: text.slice(0, EXCERPT_MAX), marks: [] };
  let start = Math.max(0, found[0].start - CONTEXT_BEFORE);
  let end = Math.min(text.length, found[0].end + CONTEXT_AFTER);
  if (start > 0 && isLowSurrogate(text.charCodeAt(start))) start -= 1;
  if (end < text.length && isLowSurrogate(text.charCodeAt(end))) end += 1;
  const excerpt = text.slice(start, end);
  return { excerpt, marks: marksIn(foldWithMap(excerpt), tokens) };
}

function toView(hit: MessageSearchHit, query: string): MessageSearchHitView {
  const { excerpt, marks } = excerptOf(hit.text, query);
  return {
    chatId: hit.chatId,
    chatTitle: hit.chatTitle,
    itemId: hit.itemId,
    at: hit.at,
    speaker: hit.speaker ?? '',
    excerpt,
    marks,
  };
}

const BROKEN_CODES = new Set(['SQLITE_CORRUPT', 'SQLITE_NOTADB']);

function errorCode(err: unknown): string {
  const code = (err as { code?: unknown } | null)?.code;
  return typeof code === 'string' && code ? code : 'unreadable';
}

function looksBroken(err: unknown): boolean {
  const code = (err as { code?: unknown } | null)?.code;
  if (typeof code === 'string' && BROKEN_CODES.has(code)) return true;
  const message = String((err as { message?: unknown } | null)?.message ?? '').toLowerCase();
  return message.includes('not a database') || message.includes('malformed');
}

/** A name beside the index that nothing holds yet: a file set aside is never written over. */
function asideName(dbFile: string): string {
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  let name = `${dbFile}.corrupt-${stamp}`;
  for (let n = 2; fs.existsSync(name); n += 1) name = `${dbFile}.corrupt-${stamp}-${n}`;
  return name;
}

function quarantine(dbFile: string): void {
  if (!fs.existsSync(dbFile)) return;
  const aside = asideName(dbFile);
  try {
    fs.renameSync(dbFile, aside);
  } catch {
    return;
  }
  for (const suffix of ['-wal', '-shm']) {
    try {
      if (fs.existsSync(`${dbFile}${suffix}`)) fs.renameSync(`${dbFile}${suffix}`, `${aside}${suffix}`);
    } catch {
      // The database file is already set aside; the next start makes a fresh one.
    }
  }
}

let liveRequester: (() => void) | null = null;

/** Told by the chat handlers that a chat was deleted: the next sync removes its messages. */
export function requestMessageSearchSync(): void {
  liveRequester?.();
}

export function startMessageSearchRuntime(deps: MessageSearchRuntimeDeps): MessageSearchRuntime {
  const dbFile = deps.dbFile ?? MESSAGE_SEARCH_DB_FILE;
  const startDelayMs = deps.startDelayMs ?? 1500;
  const debounceMs = deps.debounceMs ?? 400;

  let index: MessageSearch | null = null;
  let unavailable = false;
  let closed = false;
  let started = false;
  let running: Promise<void> | null = null;
  let again = false;
  let pending = false;
  let timer: ReturnType<typeof setTimeout> | null = null;
  let unsubscribe: (() => void) | null = null;
  let requester: (() => void) | null = null;

  const clearTimer = (): void => {
    if (timer) {
      clearTimeout(timer);
      timer = null;
    }
  };

  const open = (): void => {
    try {
      index = openMessageSearch({
        dbFile,
        homeDir: deps.homeDir,
        sliceMs: deps.sliceMs,
        scrub: () => deps.scrub?.() ?? {},
      });
    } catch (err) {
      unavailable = true;
      index = null;
      console.warn(`[message-search] the index is not available this session (${errorCode(err)})`);
      quarantine(dbFile);
    }
  };
  open();

  const becomeUnavailable = (): void => {
    unavailable = true;
    pending = false;
    clearTimer();
    try {
      index?.close();
    } catch {
      // Closing still releases the handle below.
    }
    index = null;
    quarantine(dbFile);
    console.warn('[message-search] the index is not available this session (corrupt)');
  };

  const syncOnce = async (): Promise<void> => {
    if (!index || unavailable || closed) return;
    try {
      await index.sync(deps.chats(), { runnerOf: deps.runnerOf, nameOf: deps.nameOf });
    } catch (err) {
      if (looksBroken(err)) becomeUnavailable();
      else console.warn(`[message-search] a sync failed (${errorCode(err)})`);
    }
  };

  const run = (): Promise<void> => {
    pending = false;
    if (closed || unavailable || !index) return Promise.resolve();
    if (running) {
      again = true;
      return running;
    }
    running = (async () => {
      try {
        do {
          again = false;
          await syncOnce();
        } while (again && !closed && !unavailable);
      } finally {
        running = null;
      }
    })();
    return running;
  };

  const arm = (delay: number): void => {
    pending = true;
    clearTimer();
    timer = setTimeout(() => {
      timer = null;
      void run();
    }, Math.max(0, delay));
    timer.unref?.();
  };

  const armInitial = (): void => {
    pending = true;
    clearTimer();
    timer = setTimeout(() => {
      timer = null;
      if (closed || unavailable || !index) {
        pending = false;
        return;
      }
      if (deps.busy?.()) {
        armInitial();
        return;
      }
      void run();
    }, Math.max(0, startDelayMs));
    timer.unref?.();
  };

  const requestSync = (): void => {
    if (closed || unavailable || !index) return;
    arm(debounceMs);
  };

  const start = (): void => {
    if (started || closed) return;
    started = true;
    requester = requestSync;
    liveRequester = requestSync;
    if (deps.onFleetChange) {
      unsubscribe = deps.onFleetChange((agentId) => {
        if (closed || unavailable || !index) return;
        const agent = deps.chats().map((chat) => deps.runnerOf(chat)).find((candidate) => candidate?.id === agentId);
        if (agent && endingOf(agent)) requestSync();
      });
    }
    if (unavailable || !index) return;
    armInitial();
  };

  const search = (rawQuery: unknown, rawLimit?: unknown): MessageSearchAnswer => {
    const query = typeof rawQuery === 'string' ? rawQuery : '';
    const limit = typeof rawLimit === 'number' && Number.isInteger(rawLimit) && rawLimit >= 1 ? Math.min(200, rawLimit) : 50;
    const filling = !closed && (pending || running !== null);
    if (closed || unavailable || !index) return { available: false, filling: false, hits: [] };
    if (!query.trim()) return { available: true, filling, hits: [] };
    try {
      const hits = index.search(query, { limit }).map((hit) => toView(hit, query));
      return { available: true, filling, hits };
    } catch (err) {
      if (looksBroken(err)) {
        becomeUnavailable();
        return { available: false, filling: false, hits: [] };
      }
      console.warn(`[message-search] a search failed (${errorCode(err)})`);
      return { available: true, filling, hits: [] };
    }
  };

  const stop = (): void => {
    if (closed) return;
    closed = true;
    pending = false;
    clearTimer();
    unsubscribe?.();
    unsubscribe = null;
    if (requester && liveRequester === requester) liveRequester = null;
    requester = null;
    try {
      index?.close();
    } catch {
      // The handle is released on the next start.
    }
    index = null;
  };

  return {
    start,
    requestSync,
    syncNow(): Promise<void> {
      if (closed || unavailable || !index) return Promise.resolve();
      clearTimer();
      pending = true;
      return run();
    },
    search,
    status: () => ({ available: !closed && !unavailable && index !== null, filling: !closed && (pending || running !== null) }),
    stop,
  };
}

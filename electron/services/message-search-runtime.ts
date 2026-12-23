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
 * sliceMs), and so does a search between two pieces of the messages it looks
 * through, so the main process is never held for long. The search answers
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
  /** The secrets to mask, asked at each sync that has something to index (settings, tokens, the projects' .env values). */
  scrub?: () => Partial<ScrubContext> | Promise<Partial<ScrubContext>>;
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
  search(query: unknown, limit?: unknown): Promise<MessageSearchAnswer>;
  status(): { available: boolean; filling: boolean };
  stop(): void;
}

interface Folded {
  folded: string;
  starts: number[];
  ends: number[];
}

/** How long a search looks through messages before it lets the main thread run. */
const SEARCH_SLICE_MS = 15;
/** How much of a message is looked through at once, in UTF-16 units. */
const PIECE_UNITS = 32 * 1024;
/** What no word holds: a message is cut in pieces there. */
const SEPARATOR = /[\s\p{P}\p{S}]/u;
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

/** The same folding, without the ranges: far faster on a long text. */
function fold(text: string): string {
  if (!/[\u0080-\uffff]/.test(text)) return text.toLowerCase();
  return text.normalize('NFD').replace(/\p{M}+/gu, '').toLowerCase();
}

function queryTokens(query: string): string[] {
  const raw = query.match(/[\p{L}\p{N}\p{M}]+/gu) ?? [];
  const tokens: string[] = [];
  for (const token of raw) {
    const folded = fold(token);
    if (folded && !tokens.includes(folded)) tokens.push(folded);
  }
  return tokens;
}

/** Any of the query's words, whole, in a folded text. */
function wordsPattern(tokens: string[]): RegExp {
  const alternatives = tokens.map((token) => token.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('|');
  return new RegExp(`(?<![\\p{L}\\p{N}])(?:${alternatives})(?![\\p{L}\\p{N}])`, 'gu');
}

function marksIn(text: string, words: RegExp): MessageSearchMark[] {
  const { folded, starts, ends } = foldWithMap(text);
  return [...folded.matchAll(words)].map((match) => ({ start: starts[match.index], end: ends[match.index + match[0].length - 1] }));
}

type Pause = () => Promise<void>;

/** Lets the main thread run once a slice of work is done. */
function pauser(): Pause {
  let since = Date.now();
  return async () => {
    if (Date.now() - since < SEARCH_SLICE_MS) return;
    await new Promise<void>((resolve) => setImmediate(resolve));
    since = Date.now();
  };
}

/**
 * Where the first of the query's words is in a message, however long: looked
 * for a piece at a time, each cut after a separator so no word is in two. The
 * ranges are made for the piece that holds it, not for the whole message.
 */
async function firstMark(text: string, words: RegExp, pause: Pause): Promise<MessageSearchMark | null> {
  // Inside a run with no separator longer than a piece: what is left of it is no word of its own.
  let midRun = false;
  for (let at = 0; at < text.length; await pause()) {
    let start = at;
    let end = Math.min(text.length, at + PIECE_UNITS);
    if (end < text.length) {
      const full = end;
      while (end > start && !SEPARATOR.test(text[end - 1])) end -= 1;
      if (end === start) {
        midRun = true;
        at = full;
        continue;
      }
    }
    at = end;
    if (midRun) while (start < end && !SEPARATOR.test(text[start])) start += 1;
    midRun = false;
    const piece = text.slice(start, end);
    if (fold(piece).search(words) === -1) continue;
    const [mark] = marksIn(piece, words);
    if (mark) return { start: start + mark.start, end: start + mark.end };
  }
  return null;
}

const isLowSurrogate = (code: number): boolean => code >= 0xdc00 && code <= 0xdfff;

/** A short window of a message around the first word found, with the marks of every query word in it. */
export async function excerptOf(text: string, query: string, pause: Pause = pauser()): Promise<{ excerpt: string; marks: MessageSearchMark[] }> {
  const tokens = queryTokens(query);
  const words = tokens.length ? wordsPattern(tokens) : null;
  const first = words && await firstMark(text, words, pause);
  if (!words || !first) return { excerpt: text.slice(0, EXCERPT_MAX), marks: [] };
  let start = Math.max(0, first.start - CONTEXT_BEFORE);
  let end = Math.min(text.length, first.end + CONTEXT_AFTER);
  if (start > 0 && isLowSurrogate(text.charCodeAt(start))) start -= 1;
  if (end < text.length && isLowSurrogate(text.charCodeAt(end))) end += 1;
  const excerpt = text.slice(start, end);
  return { excerpt, marks: marksIn(excerpt, words) };
}

async function toView(hit: MessageSearchHit, text: string, query: string, pause: Pause): Promise<MessageSearchHitView> {
  const { excerpt, marks } = await excerptOf(text, query, pause);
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
      // Stopped meanwhile: the index closed under the sync.
      if (closed) return;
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

  const search = async (rawQuery: unknown, rawLimit?: unknown): Promise<MessageSearchAnswer> => {
    const query = typeof rawQuery === 'string' ? rawQuery : '';
    const limit = typeof rawLimit === 'number' && Number.isInteger(rawLimit) && rawLimit >= 1 ? Math.min(200, rawLimit) : 50;
    const filling = !closed && (pending || running !== null);
    const asked = index;
    if (closed || unavailable || !asked) return { available: false, filling: false, hits: [] };
    if (!query.trim()) return { available: true, filling, hits: [] };
    try {
      const pause = pauser();
      const hits: MessageSearchHitView[] = [];
      for (const hit of asked.search(query, { limit })) {
        // One text at a time: fifty of them can be a hundred megabytes. Null: its chat was deleted meanwhile.
        const text = asked.textOf(hit.rowid);
        if (text !== null) hits.push(await toView(hit, text, query, pause));
        await pause();
        if (index !== asked) return { available: false, filling: false, hits: [] };
      }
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

import * as fs from 'fs';
import { SCAN_ROWS, TraceStore, isLocked, type SweepLimits, type TraceFilter, type Trainable } from './trace-store';
import { sessionDocument, traceExportLines, type SessionDocument } from './trace-export';
import type { ListRules } from './trace-gate';
import { TraceUploader, type UploadBuild, type UploadPayload } from './trace-upload';

/**
 * The trace store with all that reads or writes it whole, as its own thread runs it (trace-db-worker.ts): the store's
 * calls, and those that would otherwise carry its sessions to the main thread one piece at a time (a session's
 * document, an export, what a session's upload sends).
 *
 * What may take long is cut in pieces (LONG): a deletion by session, a sweep by session, an export by line, the first
 * count of a store 2.1.0 wrote by rows, the models of the sessions to share by time. The thread answers what else waits
 * between two.
 */

/** What a piece says when another program held the store: wait a little before the next. */
export const LOCKED = 'locked';
/** What a sweep would delete: how many sessions, and the start of the first and of the last (0 with none). */
export interface WouldDelete { sessions: number; from: number; to: number }
type Pieces<T> = Generator<typeof LOCKED | undefined, T, void>;
/** Tries of one piece refused at a lock, each after better-sqlite3's own wait of 5 s. */
const LOCKED_TRIES = 24;
/** The longest the share state, and each piece of what it counts, reads the requests' models before it lets others by. */
export const VIEW_MS = 200;

/** The recorded sessions of one harness and model the owner's list leaves out now, and when the first and the last began. */
export interface LeftOutKept { harness: string; model: string; sessions: number; from: number; to: number }

export class LocalTraceDb extends TraceStore {
  constructor(file: string, trainable: Trainable) {
    super(file, { trainable });
  }

  /** One session as the reader's tables, or null when there is none. */
  sessionDocument(traceId: string): SessionDocument | null {
    return sessionDocument(this, traceId);
  }

  /** Every session the filter selects, into a JSONL file of the user's own (0600): how many. */
  exportTo(file: string, filter: TraceFilter): { sessions: number } {
    return whole(this.exporting(file, filter));
  }

  /** What a session's upload sends (trace-upload.ts buildPayload), read, scrubbed and cut in batches here. */
  buildUpload(q: UploadBuild): UploadPayload | null {
    return TraceUploader.build(this, q);
  }

  /** The models uploadView had no time to read, so that its next answer holds the queue. */
  readQueued(clientVersion: string, since?: number): void {
    whole(this.readingQueued(clientVersion, since));
  }

  *readingQueued(clientVersion: string, since?: number): Pieces<void> {
    while (!this.uploadView(clientVersion, since, VIEW_MS).queue) yield;
  }

  *counted(): Pieces<void> {
    while (!(yield* this.unlocked(() => this.scanTotals(SCAN_ROWS)))) yield;
  }

  *counting(): Pieces<ReturnType<TraceStore['stats']>> {
    yield* this.counted();
    return this.stats();
  }

  *sweeping(o: Parameters<TraceStore['sweep']>[0]): Pieces<ReturnType<TraceStore['sweep']>> {
    yield* this.counted();
    let deleted = 0;
    for (;;) {
      const step = yield* this.unlocked(() => this.sweepStep(o));
      deleted += step.deleted;
      if (!step.more) return { deleted, bodiesDropped: step.bodiesDropped };
      yield;
    }
  }

  /**
   * The sessions a sweep by these limits would delete now, and when the first and the last of them started: nothing is
   * deleted, or written (BAC-1231). A blob several sessions hold is freed by the last of them to go, so the sessions are
   * read from the last to the first; that is asked of a store over its cap only.
   */
  wouldDelete(o: SweepLimits): WouldDelete {
    return whole(this.foreseeing(o));
  }

  *foreseeing(o: SweepLimits): Pieces<WouldDelete> {
    yield* this.counted();
    const { ended, open } = yield* this.unlocked(() => this.sweepOrder(o));
    let going = ended.filter(s => s.expired).length;
    let left = this.bytes() ?? 0;
    if (left > o.capBytes) {
      const others = new Set<string>();
      const freed = new Map<string, number>();
      for (const traceId of [...open, ...ended.map(s => s.traceId).reverse()]) {
        freed.set(traceId, yield* this.unlocked(() => this.freedBy(traceId, others)));
        yield;
      }
      ended.forEach((s, i) => {
        if (i > going || (i === going && left <= o.capBytes)) return;
        left -= freed.get(s.traceId) ?? 0;
        if (i === going) going++;
      });
    }
    const starts = ended.slice(0, going).map(s => s.startedAt);
    return { sessions: going, from: going ? starts.reduce((a, b) => Math.min(a, b)) : 0, to: going ? starts.reduce((a, b) => Math.max(a, b)) : 0 };
  }

  *removing(sel: Parameters<TraceStore['remove']>[0]): Pieces<ReturnType<TraceStore['remove']>> {
    yield* this.counted();
    const done = { deleted: 0, bytesFreed: 0 };
    for (const traceId of this.selected(sel)) {
      const r = yield* this.unlocked(() => this.remove({ traceIds: [traceId] }));
      done.deleted += r.deleted;
      done.bytesFreed += r.bytesFreed;
      yield;
    }
    return done;
  }

  /** The sessions kept of what the owner's list leaves out now, by harness and model, the most first. Nothing is deleted. */
  keptLeftOut(rules: ListRules): LeftOutKept[] {
    const groups = new Map<string, LeftOutKept>();
    for (const s of this.leftOut(rules)) {
      const key = JSON.stringify([s.harness, s.model]);
      const g = groups.get(key);
      if (g) { g.sessions++; g.to = s.startedAt; } else groups.set(key, { harness: s.harness, model: s.model, sessions: 1, from: s.startedAt, to: s.startedAt });
    }
    return [...groups.values()].sort((a, b) => b.sessions - a.sessions || a.from - b.from);
  }

  /**
   * Those of one harness and model deleted, on the owner's word: `shown` is the number the window showed. Nothing goes
   * when there are more by now, or when the list lets that model through again. What is there afterwards, either way.
   */
  removeLeftOut(rules: ListRules, what: { harness: string; model: string }, shown: number): { deleted: number; kept: LeftOutKept[] } {
    return whole(this.removingLeftOut(rules, what, shown));
  }

  *removingLeftOut(rules: ListRules, what: { harness: string; model: string }, shown: number): Pieces<{ deleted: number; kept: LeftOutKept[] }> {
    const ids = (yield* this.unlocked(() => this.leftOut(rules))).filter(s => s.harness === what.harness && s.model === what.model).map(s => s.traceId);
    const deleted = ids.length > 0 && ids.length <= shown ? (yield* this.removing({ traceIds: ids })).deleted : 0;
    return { deleted, kept: yield* this.unlocked(() => this.keptLeftOut(rules)) };
  }

  *exporting(file: string, filter: TraceFilter): Pieces<{ sessions: number }> {
    const out = fs.openSync(file, 'w', 0o600);
    let sessions = 0;
    try {
      for (const line of traceExportLines(this, filter)) {
        if (line.startsWith('{"table":"traces"')) { sessions++; yield; }
        fs.writeSync(out, `${line}\n`);
      }
    } finally {
      fs.closeSync(out);
    }
    return { sessions };
  }

  /** One piece, tried again while another program holds the store. */
  private *unlocked<T>(piece: () => T): Pieces<T> {
    for (let tries = 1; ; tries++) {
      try { return piece(); } catch (err) { if (!isLocked(err) || tries >= LOCKED_TRIES) throw err; }
      yield LOCKED;
    }
  }
}

function whole<T>(pieces: Pieces<T>): T {
  for (;;) { const r = pieces.next(); if (r.done) return r.value; }
}

/** The calls cut in pieces, by name, and the generator that does each. */
export const LONG = { stats: 'counting', sweep: 'sweeping', wouldDelete: 'foreseeing', remove: 'removing', removeLeftOut: 'removingLeftOut', exportTo: 'exporting', readQueued: 'readingQueued' } as const;

import * as fs from 'fs';
import { LINKS_MIGRATION_ROWS, SCAN_ROWS, TraceStore, isLocked, type TraceFilter, type Trainable } from './trace-store';
import { sessionDocument, traceExportLines, type SessionDocument } from './trace-export';
import { TraceUploader, type UploadBuild, type UploadPayload } from './trace-upload';

/**
 * The trace store with all that reads or writes it whole, as its own thread runs it (trace-db-worker.ts): the store's
 * calls, and those that would otherwise carry its sessions to the main thread one piece at a time (a session's
 * document, an export, what a session's upload sends).
 *
 * What may take long is cut in pieces (LONG): a deletion by session, a sweep by session, an export by line, the first
 * count of a store 2.1.0 wrote by rows. The thread answers what else waits between two.
 */

/** What a piece says when another program held the store: wait a little before the next. */
export const LOCKED = 'locked';
type Pieces<T> = Generator<typeof LOCKED | undefined, T, void>;
/** Tries of one piece refused at a lock, each after better-sqlite3's own wait of 5 s. */
const LOCKED_TRIES = 24;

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

  /** The links of an older store, converted by pieces: one transaction per piece, its cursor with it (BAC-1118). */
  *migratingLinks(rows = LINKS_MIGRATION_ROWS): Pieces<{ converted: number }> {
    let converted = 0;
    for (;;) {
      const r = yield* this.unlocked(() => this.migrateLinksPiece(rows));
      converted += r.converted;
      if (r.done) return { converted };
      yield;
    }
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

/**
 * Drives the links' conversion piece by piece, between the calls that come: it stops before a piece while `allowed`
 * is false (the disk is under its floor) and goes on when the space is back, and stops for good when `closing` is true.
 */
export async function driveLinksMigration(o: {
  pieces: Pieces<{ converted: number }>;
  allowed: () => boolean;
  closing: () => boolean;
  wait: (ms: number) => Promise<void>;
  lockWaitMs: number;
}): Promise<'done' | 'waiting' | 'closed'> {
  for (;;) {
    if (o.closing()) return 'closed';
    if (!o.allowed()) return 'waiting';
    const r = o.pieces.next();
    if (r.done) return 'done';
    await o.wait(r.value === LOCKED ? o.lockWaitMs : 0);
  }
}

/** The calls cut in pieces, by name, and the generator that does each. */
export const LONG = { stats: 'counting', sweep: 'sweeping', remove: 'removing', exportTo: 'exporting', migrateLinks: 'migratingLinks' } as const;

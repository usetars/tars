import * as fs from 'fs';
import { describeSecretFileError, writeSecretFileSync } from '../utils/secret-file';
import { readRegularText } from '../utils/regular-file';

/**
 * Recording stops before the disk is full (BAC-1118): under 5 GiB free nothing more of a session is written, and it is
 * back by itself at 6 GiB, so that it does not switch back and forth around one number.
 *
 * - **Said once.** The stop and the return each have their moment, told once. The time of the stop is kept in a file:
 *   a restart between 5 and 6 GiB stays stopped, since the same time, and tells it to nobody again.
 * - **Told to who records.** With recording turned off there is nothing to say of the disk, though it is as full.
 * - **A disk that cannot be read** changes nothing: it neither stops recording nor ends a stop.
 */
export const TRACES_MIN_FREE_BYTES = 5 * 1024 ** 3;
export const TRACES_RESUME_FREE_BYTES = 6 * 1024 ** 3;

/** What each window is told, at each change and when it asks. `since`: when it stopped (ms), while it is. */
export interface RecordingState { paused: boolean; since?: number; freeBytes: number | null; floorBytes: number; resumeBytes: number }
/** The stop (`at` is then `since`), or the return at `at` of a recording stopped `since`. */
export interface RecordingMoment { kind: 'paused' | 'resumed'; since: number; at: number }

/** Whether recording is stopped with `free` bytes free, given whether it was before. */
export function nextRecordingPaused(paused: boolean, free: number | null): boolean {
  if (free === null) return paused;
  return free < (paused ? TRACES_RESUME_FREE_BYTES : TRACES_MIN_FREE_BYTES);
}

const gb = (bytes: number): string => (bytes >= 1024 ** 3 ? `${(bytes / 1024 ** 3).toFixed(1)} GB` : `${Math.round(bytes / 1024 ** 2)} MB`);
const time = (ms: number): string => new Date(ms).toLocaleString('en-US', { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' });

/**
 * The words of a moment, for the system's notification, and the stop's for the user's phone. Rounded, the space of a stop
 * is never the one it waits for.
 */
export function recordingNotice(state: RecordingState, moment: RecordingMoment): { title: string; body: string } {
  const bytes = state.freeBytes ?? 0;
  const free = gb(moment.kind === 'paused' ? Math.min(bytes, state.resumeBytes - 0.1 * 1024 ** 3) : bytes);
  return moment.kind === 'paused'
    ? { title: 'Session recording stopped', body: `Only ${free} is free on this disk. Your agents keep working, but their sessions are not recorded until ${gb(state.resumeBytes)} is free.` }
    : { title: 'Session recording is back', body: `${free} is free on this disk. Sessions were not recorded from ${time(moment.since)} to ${time(moment.at)}.` };
}

/**
 * A change, told: every window at once, then the system for the stop and for the return. The user's phone hears the
 * stop alone, once, and last: one that cannot be reached holds nobody else back.
 */
export function tellRecording(state: RecordingState, moment: RecordingMoment | undefined, to: {
  windows(state: RecordingState): void;
  system(title: string, body: string): void;
  phone(text: string): void;
}): void {
  to.windows(state);
  if (!moment) return;
  const { title, body } = recordingNotice(state, moment);
  to.system(title, body);
  if (moment.kind === 'paused') to.phone(`${title}. ${body}`);
}

export interface RecordingPauseDeps {
  /** Where the time of the stop is kept while it lasts. */
  file: string;
  free(): number | null;
  /** Whether the owner's recording is on. */
  recording(): boolean;
  /** Each change; without a moment, the owner turned recording off during a stop. */
  told(state: RecordingState, moment?: RecordingMoment): void;
  now?(): number;
}

export class RecordingPause {
  /** The disk's side, whoever records. */
  private low: boolean;
  /** When recording stopped, as told; none while it has not. */
  private since: number | undefined;
  private freeBytes: number | null = null;
  /** The file does not say yet what `since` does. */
  private unsaved = false;
  /** Why it does not, said once in the log. */
  private unsavedWhy: string | undefined;

  constructor(private readonly deps: RecordingPauseDeps) {
    this.since = this.saved();
    this.low = this.since !== undefined;
  }

  /** Reads the disk, tells a change, and answers whether a session may be written now. */
  allowed(): boolean {
    this.freeBytes = this.deps.free();
    this.low = nextRecordingPaused(this.low, this.freeBytes);
    const since = this.since;
    const stopped = this.low && this.deps.recording();
    if (stopped !== (since !== undefined)) {
      const at = this.now();
      this.since = stopped ? at : undefined;
      this.unsaved = true;
      this.save();
      this.tell(stopped ? { kind: 'paused', since: at, at } : this.low ? undefined : { kind: 'resumed', since: since!, at });
    } else if (this.unsaved) this.save();
    return !this.low;
  }

  /** As last read. */
  state(): RecordingState {
    return {
      paused: this.since !== undefined, ...(this.since !== undefined ? { since: this.since } : {}),
      freeBytes: this.freeBytes, floorBytes: TRACES_MIN_FREE_BYTES, resumeBytes: TRACES_RESUME_FREE_BYTES,
    };
  }

  private now(): number {
    return this.deps.now?.() ?? Date.now();
  }

  /** A word that could not be said is a line in the log: a request being recorded goes on. */
  private tell(moment: RecordingMoment | undefined): void {
    try {
      this.deps.told(this.state(), moment);
    } catch (err) {
      console.error(`[traces] the change of recording was not told: ${(err as Error).message}`);
    }
  }

  private saved(): number | undefined {
    try {
      const { since } = (JSON.parse(readRegularText(this.deps.file) ?? '{}') ?? {}) as { since?: unknown };
      return typeof since === 'number' && since > 0 && since <= this.now() ? since : undefined;
    } catch (err) {
      console.error(`[traces] when recording stopped could not be read: ${describeSecretFileError(err)}`);
      return undefined;
    }
  }

  /** The time of the stop on the disk, or the file gone; tried again at each check until it is. */
  private save(): void {
    try {
      if (this.since === undefined) fs.rmSync(this.deps.file, { force: true });
      else writeSecretFileSync(this.deps.file, JSON.stringify({ since: this.since }));
      this.unsaved = false;
      this.unsavedWhy = undefined;
    } catch (err) {
      const why = describeSecretFileError(err);
      if (why !== this.unsavedWhy) console.error(`[traces] when recording stopped could not be kept: ${why}`);
      this.unsavedWhy = why;
    }
  }
}

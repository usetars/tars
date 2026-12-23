import { performance } from 'perf_hooks';
import type { SlowCall } from './samples';

/**
 * How long the window's requests take, and which there are, for the health samples (monitor.ts). On its own, with
 * nothing of the engine: the host times what it answers (host/electron-host.ts), and loads before the engine does.
 */

/** The slowest call of each channel since the last sample. */
export class SlowCalls {
  private slowest = new Map<string, number>();

  note(channel: string, ms: number): void {
    if (ms > (this.slowest.get(channel) ?? -1)) this.slowest.set(channel, ms);
  }

  /** The `n` slowest channels, slowest first, then a new window. */
  take(n = 3): SlowCall[] {
    const out = [...this.slowest].sort((a, b) => b[1] - a[1]).slice(0, n).map(([channel, ms]) => ({ channel, ms: Math.round(ms) }));
    this.slowest.clear();
    return out;
  }
}

export const slowCalls = new SlowCalls();

/**
 * The channels this process registered: what a sample may name when it
 * leaves (samples.ts, Vocabulary). The samples file is in ~/.tars, which
 * agents may write, so a word in the channel's pattern is not one of them.
 */
export class IpcChannels {
  private channels = new Set<string>();

  add(channel: string): void { this.channels.add(channel); }

  known(): ReadonlySet<string> { return this.channels; }
}

export const ipcChannels = new IpcChannels();

/**
 * An answer, timed: what it gives and how it fails pass through as they were, at once or later. Its channel is known
 * from now on.
 */
export function timed<F extends (...args: never[]) => unknown>(channel: string, answer: F, calls = slowCalls, channels = ipcChannels): F {
  channels.add(channel);
  return ((...args: never[]) => {
    const start = performance.now();
    const note = () => calls.note(channel, performance.now() - start);
    let given: unknown;
    try {
      given = answer(...args);
    } catch (err) {
      note();
      throw err;
    }
    if (given && typeof (given as PromiseLike<unknown>).then === 'function') return Promise.resolve(given).finally(note);
    note();
    return given;
  }) as F;
}

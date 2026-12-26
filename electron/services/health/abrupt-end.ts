import type { HealthSample } from './samples';

/** What the local log keeps of it; no report carries it (2.1.3). */
export interface AbruptEnd {
  /** The version that ran, `2.0.2`; null when the record did not say. */
  previousVersion: string | null;
  uptimeMinutes: number | null;
  /** What the OS named the crash, without memory (macOS: the .ips report's exception type); null when it gave none. */
  crashType: string | null;
  lastSample: HealthSample | null;
}

/**
 * What is known of a run that ended abruptly (2.0.3, monitoring option 1), from
 * its run record (run-state.ts) and the health samples it left: its version,
 * how long it ran, the OS's name for the crash when there is one, and its last
 * sample. Its uptime runs to the later of the record's last write and its last
 * sample: the record is written when an agent's state changes, which can be
 * hours before the end.
 */
export function abruptEndPayload(
  previous: { startedAt: number; lastWriteAt: number; version: string | null },
  samples: HealthSample[],
  crashType: string | null,
): AbruptEnd {
  const ofThatRun = samples.filter((s) => s.at >= previous.startedAt);
  const lastSample = ofThatRun.length ? ofThatRun[ofThatRun.length - 1] : null;
  const end = Math.max(previous.lastWriteAt, lastSample?.at ?? 0);
  return {
    previousVersion: previous.version,
    uptimeMinutes: Math.max(0, Math.round((end - previous.startedAt) / 60_000)),
    crashType,
    lastSample,
  };
}

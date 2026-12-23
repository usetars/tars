/**
 * The trace store's free-space floor (BAC-1118). Recording pauses under 5 GiB free and resumes at 6 GiB, so the state
 * does not switch back and forth every 30 seconds. The links' conversion obeys the same 5 GiB floor: under it a piece
 * waits, and goes on when the space is back.
 */
export const TRACES_MIN_FREE_BYTES = 5 * 1024 ** 3;
export const TRACES_RESUME_FREE_BYTES = 6 * 1024 ** 3;

/** The paused state after reading `free` bytes free, given whether recording was paused before. */
export function nextRecordingPaused(paused: boolean, free: number | null): boolean {
  if (free === null) return false;
  return paused ? free < TRACES_RESUME_FREE_BYTES : free < TRACES_MIN_FREE_BYTES;
}

/** Whether the links' conversion may run with `free` bytes free. An unreadable disk refuses nothing. */
export function traceMigrationAllowed(free: number | null): boolean {
  return free === null || free >= TRACES_MIN_FREE_BYTES;
}

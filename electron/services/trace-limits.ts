/**
 * What may delete a recorded session without its owner asking for it (BAC-1231): a number of days, or nothing at all,
 * when the owner keeps every session (`keepAll`).
 *
 * - **The size deletes nothing.** `capBytes`, the size cap of a Tars before 2.1.3, is kept in the settings as it is
 *   found, for such a Tars opened later, which still deletes by it. Nothing here goes by it.
 * - **An answer that cannot be read keeps everything.** A choice that is neither on nor off, a number that is none, a
 *   settings file that is gone, broken or silent about the traces: none of them is the owner's word for deleting.
 * - **The previous Tars reads the two numbers alone.** While every session is kept they are written so high that it
 *   deletes nothing either, and the owner's own wait in `limitsBefore`. It drops what it does not know when it saves, so
 *   the two high numbers alone are read as the choice too.
 */

export interface OwnLimits { capBytes: number; retentionDays: number }
export interface TraceLimits extends OwnLimits {
  /** Every session is kept: no sweep deletes one, whatever the two numbers say. */
  keepAll: boolean;
  /** While `keepAll`: the owner's two numbers, which come back when it is turned off. */
  limitsBefore?: OwnLimits;
}

export const DEFAULT_LIMITS: Readonly<OwnLimits> = { capBytes: 5 * 1024 ** 3, retentionDays: 30 };
/** What is written in the two numbers while every session is kept: a hundred years, and no disk's size. */
const NO_LIMIT: Readonly<OwnLimits> = { capBytes: Number.MAX_SAFE_INTEGER, retentionDays: 36_500 };

const record = (v: unknown): Record<string, unknown> | undefined => (v && typeof v === 'object' && !Array.isArray(v) ? v as Record<string, unknown> : undefined);
const limit = (v: unknown): number | undefined => (typeof v === 'number' && Number.isFinite(v) && v > 0 ? v : undefined);

/** Every session kept, with the owner's two numbers to come back to. */
export function keepingAll(own: OwnLimits): TraceLimits {
  return { keepAll: true, ...NO_LIMIT, limitsBefore: { capBytes: own.capBytes, retentionDays: own.retentionDays } };
}

/** The owner's two numbers, in force or waiting. */
export function ownLimits(l: TraceLimits): OwnLimits {
  return l.limitsBefore ?? { capBytes: l.capBytes, retentionDays: l.retentionDays };
}

/** The limits the traces' settings say: 5 GiB and 30 days where they say nothing. */
export function limitsOf(traces: unknown): TraceLimits {
  const t = record(traces) ?? {};
  const cap = limit(t.capBytes);
  const days = limit(t.retentionDays);
  const unreadable = (t.capBytes !== undefined && cap === undefined) || (t.retentionDays !== undefined && days === undefined);
  const high = cap === NO_LIMIT.capBytes && days === NO_LIMIT.retentionDays;
  if ((t.keepAll === undefined || t.keepAll === false) && !unreadable && !high) {
    return { keepAll: false, capBytes: cap ?? DEFAULT_LIMITS.capBytes, retentionDays: days ?? DEFAULT_LIMITS.retentionDays };
  }
  const before = record(t.limitsBefore) ?? {};
  return keepingAll({
    capBytes: limit(before.capBytes) ?? (cap === NO_LIMIT.capBytes ? undefined : cap) ?? DEFAULT_LIMITS.capBytes,
    retentionDays: limit(before.retentionDays) ?? (days === NO_LIMIT.retentionDays ? undefined : days) ?? DEFAULT_LIMITS.retentionDays,
  });
}

/** The limits a settings file's text says, or null when it says nothing that can be read of the traces. */
export function savedLimits(text: string | null): TraceLimits | null {
  if (text === null) return null;
  try {
    const traces = record((record(JSON.parse(text)) ?? {}).traces);
    return traces ? limitsOf(traces) : null;
  } catch {
    return null;
  }
}

/** The widest of two answers: what either keeps is kept. */
export function widest(a: TraceLimits, b: TraceLimits): TraceLimits {
  return { keepAll: a.keepAll || b.keepAll, capBytes: Math.max(a.capBytes, b.capBytes), retentionDays: Math.max(a.retentionDays, b.retentionDays) };
}

/** The limits after a change asked in the window, or why it is refused. */
export function changedLimits(now: TraceLimits, patch: { keepAll?: unknown; capBytes?: unknown; retentionDays?: unknown }): { limits: TraceLimits } | { error: string } {
  const own = { ...ownLimits(now) };
  if (patch.keepAll !== undefined && typeof patch.keepAll !== 'boolean') return { error: 'Keeping every session is on or off.' };
  if (patch.capBytes !== undefined) {
    if (typeof patch.capBytes !== 'number' || !(patch.capBytes >= 64 * 1024 * 1024)) return { error: 'The cap is 64 MiB at least.' };
    own.capBytes = Math.floor(patch.capBytes);
  }
  if (patch.retentionDays !== undefined) {
    const days = patch.retentionDays;
    if (typeof days !== 'number' || !Number.isInteger(days) || days < 1 || days > 3650) return { error: 'Retention is 1 to 3650 days.' };
    own.retentionDays = days;
  }
  return { limits: (patch.keepAll as boolean | undefined) ?? now.keepAll ? keepingAll(own) : { keepAll: false, ...own } };
}

/** Whether a sweep by `next` may delete a session that one by `now` keeps. */
export function deletesMore(now: TraceLimits, next: TraceLimits): boolean {
  return !next.keepAll && (now.keepAll || next.retentionDays < now.retentionDays);
}

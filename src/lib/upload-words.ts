import type { TraceRefusedSession, UploadState } from '@/types/electron';
import { clockOf, dayClockOf } from '@/lib/traces-format';
import { flat } from '@/lib/stop-line';

/**
 * What Traces, Upload says of a deletion owed and of the sessions the back-office refused (BAC-876 C1, on PR 937's
 * contract). Frame: `Traces · upload · a session refused, and a deletion running`, and its light copy. Its failures
 * are listed, and pinned, in __tests__/lib/upload-words.test.ts.
 */

/** A deletion the back-office is still doing: running, with when Tars asks again (now when unset or past). */
export function runningWord(nextTryAt: number | undefined, now: number): string {
  const when = nextTryAt !== undefined && nextTryAt > now ? `at ${clockOf(nextTryAt)}` : 'now';
  return `the deletion is running · Tars asks the back-office again ${when}`;
}

/** A reason inside a sentence: flattened, its trailing spaces and one final period off, so the sentence ends once. */
function clause(reason: string): string {
  return flat(reason).trim().replace(/\.$/, '');
}

/**
 * The deletion box's line while a deletion is owed, and whether Delete again shows: not while it runs, since Tars
 * asks again by itself; null when none is owed. Give up this deletion shows whenever one is owed, running included:
 * PR 937 counts no answer as running, and a person whose back-office is gone needs it (the Audit's M1 on PR 942).
 */
export function deletionLine(state: UploadState, now: number): { word: string; tone: 'waiting' | 'error'; again: boolean } | null {
  if (!state.deletionOwed) return null;
  const d = state.deletion;
  if (d?.state === 'running') return { word: runningWord(d.nextTryAt, now), tone: 'waiting', again: false };
  if (d?.state === 'failed') return { word: `not deleted: ${clause(d.error)}. Delete again, or give it up.`, tone: 'error', again: true };
  return { word: `not confirmed yet${state.lastError ? `: ${clause(state.lastError)}` : ''}. Nothing new is sent meanwhile.`, tone: 'waiting', again: true };
}

/** `1 session refused by the back-office`, `3 sessions …`. */
export function refusedCount(n: number): string {
  return `${n} ${n === 1 ? 'session' : 'sessions'} refused by the back-office`;
}

/**
 * A refused session on one line: its agent, its CLI, when it started, the status and code; then the fields the
 * back-office did not take, or null. An agent's name and the back-office's words are flattened as a name is.
 */
export function refusedRow(s: TraceRefusedSession): { line: string; details: string | null } {
  const who = s.agentName ? flat(s.agentName) : '';
  return {
    line: `${who || 'an agent'} · ${flat(s.harness)} · ${dayClockOf(s.startedAt)} · ${s.status} ${flat(s.code)}`,
    details: s.details && s.details.length ? s.details.map(flat).join('; ') : null,
  };
}

/** Under the refused sessions: the rest went, and nothing is the user's to do. */
export const REFUSED_NOTE = 'The others were sent. Tars sends these again once they change, or once Tars is updated: nothing to do.';

/** PR 934's notice masking_too_old (BAC-877): the back-office needs a newer masking of secrets; the owner's words. */
export const MASKING_TOO_OLD = 'Update Tars to share again: this version masks secrets in an older way. Your sessions stay on this computer.';

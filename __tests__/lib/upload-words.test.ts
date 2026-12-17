import { describe, it, expect } from 'vitest';
import { REFUSED_NOTE, deletionLine, refusedCount, refusedRow, runningWord } from '../../src/lib/upload-words';
import type { TraceRefusedSession, UploadState } from '../../src/types/electron';

/**
 * What Traces, Upload says of a session the back-office refused and of a deletion still running (BAC-876 C1, on
 * #937's contract: UploadState.refused, UploadState.deletion, deleteEverywhere's `running`). Frame:
 * `Traces · upload · a session refused, and a deletion running`, and its light copy.
 *
 * Written before the code. How it can fail:
 * 1. a deletion still running reads as failed, or offers Delete again; or hides Give up this deletion, which a person
 *    whose back-office is gone needs (#937 counts no answer as running: the Audit's M1 on #942); or its next try is
 *    not said, or a next try already past reads as a time rather than now;
 * 2. a deletion that failed loses its reason, or hides Delete again and Give up this deletion; or a reason that
 *    ends with a period reads "..", which the traces-window spec saw in -b3's run ("404 not_found.. Delete again");
 * 3. an owed deletion of a main before #937 (no `deletion`) loses the line it had;
 * 4. a refused session is not named with its agent, its CLI, when it started, its status and code; or its details
 *    are lost; or an agent's name, or the back-office's words, carry what hides, turns or breaks a line;
 * 5. the count says "1 sessions", or the note asks the user to do something.
 */

const NOW = new Date(2026, 11, 17, 16, 30).getTime();
const at = (h: number, m: number) => new Date(2026, 11, 17, h, m).getTime();
const state = (over: Partial<UploadState>): UploadState => ({
  configured: true, registered: true, pendingSessions: 0, sentSessions: 41, deletionCleared: false, deletionOwed: false,
  installIdSent: true, refused: [], ...over,
});

describe('a deletion (1, 2, 3)', () => {
  it('says a deletion still running is running, with its next try, and offers no Delete again', () => {
    expect(deletionLine(state({ deletionOwed: true, deletion: { state: 'running', nextTryAt: at(16, 42) } }), NOW))
      .toEqual({ word: 'the deletion is running · Tars asks the back-office again at 16:42', tone: 'waiting', again: false });
    expect(deletionLine(state({ deletionOwed: true, deletion: { state: 'running' } }), NOW))
      .toEqual({ word: 'the deletion is running · Tars asks the back-office again now', tone: 'waiting', again: false });
    expect(runningWord(at(16, 0), NOW)).toBe('the deletion is running · Tars asks the back-office again now');
  });

  it('says a failed deletion with its reason, and keeps its two buttons', () => {
    expect(deletionLine(state({ deletionOwed: true, deletion: { state: 'failed', error: 'the back-office answered 403 forbidden' } }), NOW))
      .toEqual({ word: 'not deleted: the back-office answered 403 forbidden. Delete again, or give it up.', tone: 'error', again: true });
  });

  it('ends a sentence once, when the reason already ends with a period, at both lines', () => {
    expect(deletionLine(state({ deletionOwed: true, deletion: { state: 'failed', error: 'The back-office answered 404 not_found.' } }), NOW)?.word)
      .toBe('not deleted: The back-office answered 404 not_found. Delete again, or give it up.');
    expect(deletionLine(state({ deletionOwed: true, deletion: { state: 'failed', error: 'gone. ' } }), NOW)?.word)
      .toBe('not deleted: gone. Delete again, or give it up.');
    expect(deletionLine(state({ deletionOwed: true, lastError: 'The back-office was not reached.' }), NOW)?.word)
      .toBe('not confirmed yet: The back-office was not reached. Nothing new is sent meanwhile.');
  });

  it('keeps the line of an owed deletion without a state, and says nothing when none is owed', () => {
    expect(deletionLine(state({ deletionOwed: true, lastError: 'offline' }), NOW))
      .toEqual({ word: 'not confirmed yet: offline. Nothing new is sent meanwhile.', tone: 'waiting', again: true });
    // The back-office's words, flattened as the others.
    expect(deletionLine(state({ deletionOwed: true, lastError: 'off\u202Eline\nnow' }), NOW)?.word)
      .toBe('not confirmed yet: off line now. Nothing new is sent meanwhile.');
    expect(deletionLine(state({}), NOW)).toBeNull();
  });
});

describe('a refused session (4, 5)', () => {
  const refused = (over: Partial<TraceRefusedSession> = {}): TraceRefusedSession => ({
    sessionId: 'refused-b', harness: 'qwen-code', agentName: 'T', startedAt: at(14, 2), status: 422, code: 'invalid_batch',
    details: ['sessions[0].finalStatus: must be a known status'], at: at(14, 10), ...over,
  });

  it('names the agent, the CLI, the start, the status and code, then the fields not taken', () => {
    expect(refusedRow(refused())).toEqual({ line: 'T · qwen-code · 17/12 14:02 · 422 invalid_batch', details: 'sessions[0].finalStatus: must be a known status' });
    expect(refusedRow(refused({ agentName: undefined, details: undefined }))).toEqual({ line: 'an agent · qwen-code · 17/12 14:02 · 422 invalid_batch', details: null });
  });

  it('flattens what an agent or the back-office wrote', () => {
    const row = refusedRow(refused({ agentName: 'Ev\u202Eil\nT', details: ['a\u200B b', 'c\u2028d'] }));
    expect(row.line.startsWith('Ev il T · ')).toBe(true);
    expect(row.details).toBe('a b; c d');
  });

  it('counts in words, and asks nothing of the user', () => {
    expect(refusedCount(1)).toBe('1 session refused by the back-office');
    expect(refusedCount(3)).toBe('3 sessions refused by the back-office');
    expect(REFUSED_NOTE).toBe('The others were sent. Tars sends these again once they change, or once Tars is updated: nothing to do.');
  });
});

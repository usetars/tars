import { describe, it, expect } from 'vitest';
import { stateWord } from '../../src/components/Traces/UploadView';
import type { UploadState } from '../../src/types/electron';

/**
 * The words of the share line while the sessions to send are still being counted (UploadState.pendingSessions absent).
 *
 * How it fails, written before the code:
 *  1. The line says a number, or that all is shared or nothing is, before main knows what is left to send.
 *  2. The number known, the line still says it is being read.
 *  3. What must be said first (a failure, an owed deletion) is hidden by the count.
 */

const state = (over: Partial<UploadState>): UploadState => ({
  configured: true, registered: true, sentSessions: 41, deletionCleared: false, deletionOwed: false, installIdSent: true, refused: [], ...over,
}) as UploadState;

describe('the share line while the count is read', () => {
  it('1: says reading, and no number', () => {
    expect(stateWord(state({}))).toEqual({ word: 'reading', tone: 'idle' });
    expect(stateWord(state({ sentSessions: 0 }))).toEqual({ word: 'reading', tone: 'idle' });
  });

  it('2: says the number once it is known, 0 included', () => {
    expect(stateWord(state({ pendingSessions: 2 })).word).toBe('sending · 2 sessions queued');
    expect(stateWord(state({ pendingSessions: 0 })).word).toBe('41 sessions shared');
  });

  it('3: says a failure and an owed deletion first', () => {
    expect(stateWord(state({ lastError: '500 error' })).word).toBe('failed: 500 error');
    expect(stateWord(state({ deletionOwed: true })).word).toContain('nothing is sent meanwhile');
  });
});

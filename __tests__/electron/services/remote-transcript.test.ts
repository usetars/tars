import { describe, it, expect, beforeEach } from 'vitest';
import {
  REMOTE_TRANSCRIPT_TTL_MS, remoteTranscriptKey, putRemoteTranscript, peekRemoteTranscript, clearRemoteTranscriptCache,
} from '../../../electron/services/remote-transcript';

/**
 * The last transcript tail read on a host (services/remote-transcript.ts), between the ssh reads of the watch passes.
 *
 * How it fails, written before the code:
 * 1. A tail read for one agent's session is handed to another agent or another session: the key is not the agent and
 *    session together.
 * 2. A tail stays past its time: the status watch, the interrupt watch and the run's end read an old tail for ever,
 *    and an interrupt written after it is never seen.
 * 3. A tail is read just before it expires and taken as fresh, or the entry stays in the map after it expired.
 * 4. Tars's start (clearAgentTruthCache) leaves a host's tails behind, and a test or a restart reads them again.
 */

describe('the remote transcript cache', () => {
  beforeEach(() => clearRemoteTranscriptCache());

  it('1. keys a tail by agent and session, and hands it back only to that key', () => {
    expect(remoteTranscriptKey('agent-1', 's-1')).toBe('agent-1:s-1');
    putRemoteTranscript(remoteTranscriptKey('agent-1', 's-1'), 'tail one', 1_000);
    expect(peekRemoteTranscript('agent-1:s-1', 1_000)).toBe('tail one');
    expect(peekRemoteTranscript('agent-1:s-2', 1_000)).toBeUndefined();
    expect(peekRemoteTranscript('agent-2:s-1', 1_000)).toBeUndefined();
  });

  it('2, 3. keeps a tail until its time is up, and drops it after, never reading it again', () => {
    putRemoteTranscript('agent-1:s-1', 'tail', 1_000);
    expect(peekRemoteTranscript('agent-1:s-1', 1_000 + REMOTE_TRANSCRIPT_TTL_MS)).toBe('tail');
    expect(peekRemoteTranscript('agent-1:s-1', 1_001 + REMOTE_TRANSCRIPT_TTL_MS)).toBeUndefined();
    expect(peekRemoteTranscript('agent-1:s-1', 1_000)).toBeUndefined();
  });

  it('4. clear forgets every tail', () => {
    putRemoteTranscript('agent-1:s-1', 'a', 1_000);
    putRemoteTranscript('agent-2:s-2', 'b', 1_000);
    clearRemoteTranscriptCache();
    expect(peekRemoteTranscript('agent-1:s-1', 1_000)).toBeUndefined();
    expect(peekRemoteTranscript('agent-2:s-2', 1_000)).toBeUndefined();
  });
});

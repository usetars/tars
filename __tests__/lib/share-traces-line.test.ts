import { describe, it, expect } from 'vitest';
import { shareOnLine } from '../../src/lib/share-traces-line';

/**
 * The line Share recordings reads (Settings, Session recording, frames c3 3.04 to 3.10): where the sessions go. The
 * sentence is the owner's of 17/12, changed with his yes of 18/12 in two places only ("recorded on this computer" for
 * "of the agents and projects you opt in", "Each model server" for "Each endpoint"), and its leading "On. " dropped
 * on 19/12 (BAC-967). The Audit's L1 on #931, HQ's decision of 17/12: with any address but Tars's traces server, the
 * line named Tars's server all the same, and said more sharing than there is. It names the address set now; with
 * Tars's server, the approved sentence stays word for word. Written before the code. How it can fail:
 * 1. Tars's own server (https://traces.tars.cloud, with a path, a trailing slash or the host in capitals): the
 *    approved sentence changed by a single character;
 * 2. another address: Tars's server still named, the address set not named;
 * 3. an address that only looks like Tars's server (traces.tars.cloud.example.com, a user part before an @): read
 *    as Tars's server;
 * 4. the rest of the sentence: anything but the destination changed (what is sent, who reads it, training, the
 *    model server's notice, how to stop and delete);
 * 5. an address carrying a character that hides, turns or breaks text: shown as it is, the line reordered or split;
 * 6. an address that does not parse as a URL, or one with spaces around it: dropped, or the approved sentence shown.
 */

const APPROVED = 'The full sessions recorded on this computer go to Tars\'s traces server (traces.tars.cloud): every request and answer, and the code and files the agents read, with secrets masked first. Sessions recorded before you turned this on go too. People and AI agents at Tars may read and replay them to measure and improve agents, and they are also used to train models. Each model server is told the agent, session and install of every request. Turning this off stops sending; Delete everything sent, below, erases what the server holds.';
const TARS = 'Tars\'s traces server (traces.tars.cloud)';

describe('shareOnLine', () => {
  it('keeps the approved sentence word for word for Tars\'s traces server (1)', () => {
    for (const a of ['https://traces.tars.cloud', 'https://traces.tars.cloud/', 'https://traces.tars.cloud/v1/upload', 'https://TRACES.tars.cloud']) {
      expect(shareOnLine(a)).toBe(APPROVED);
    }
  });

  it('names another address, and changes nothing else (2, 4)', () => {
    const line = shareOnLine('https://traces.example.com');
    expect(line).toContain('go to the traces server at https://traces.example.com:');
    expect(line).not.toContain('traces.tars.cloud');
    expect(line.replace('the traces server at https://traces.example.com', TARS)).toBe(APPROVED);
  });

  it('never reads an address that only looks like Tars\'s server as Tars\'s (3)', () => {
    for (const a of ['https://traces.tars.cloud.example.com', 'https://traces.tars.cloud@example.com', 'http://192.168.1.20:8080']) {
      expect(shareOnLine(a)).toContain(`the traces server at ${a}:`);
    }
  });

  it('flattens a character that hides, turns or breaks text (5)', () => {
    const line = shareOnLine('https://traces.exam\u202Eple.com\u2028/x');
    expect(line).not.toMatch(/[\u202E\u2028]/);
    expect(line).toContain('the traces server at https://traces.exam');
  });

  it('names an address that does not parse, trimmed (6)', () => {
    expect(shareOnLine('  traces.internal:9000 ')).toContain('the traces server at traces.internal:9000:');
  });
});

import { describe, it, expect, afterEach } from 'vitest';
import { readRemoteLink, forgetRemoteLink } from '../../../electron/services/remote-link';

/**
 * The OSC 7502 reader on a remote agent's terminal (2.0.7, part B, step 2; reports/remote-agents/PLAN.md): the
 * supervisor on this computer prints ESC ] 7502 ; down BEL when ssh ends and ESC ] 7502 ; up BEL when it re-attaches.
 *
 * How it fails, written before the code:
 * 1. A sequence split across two PTY chunks is missed, and the card never says the link went down or came back.
 * 2. A sequence ended with ST (ESC \) instead of BEL is missed.
 * 3. An unrelated OSC or plain text mentioning 7502 is read as the link state.
 * 4. Two sequences in one chunk report the first instead of the last, or two terminals share a partial sequence.
 * 5. After forget, the tail of an old sequence completes with the next terminal's data.
 */

const BEL = '\x07';
const ST = '\x1b\\';

describe('the OSC 7502 link reader', () => {
  afterEach(() => {
    forgetRemoteLink('p1');
    forgetRemoteLink('p2');
  });

  it('reads down and up ended by BEL, in one chunk or split anywhere', () => {
    expect(readRemoteLink('p1', `\x1b]7502;down${BEL}`)).toBe('down');
    expect(readRemoteLink('p1', `noise\x1b]7502;up${BEL}more`)).toBe('up');
    expect(readRemoteLink('p1', 'out\x1b]75')).toBeUndefined();
    expect(readRemoteLink('p1', `02;down${BEL}`)).toBe('down');
    expect(readRemoteLink('p1', '\x1b]7502;u')).toBeUndefined();
    expect(readRemoteLink('p1', `p${BEL}`)).toBe('up');
  });

  it('reads a sequence ended by ST', () => {
    expect(readRemoteLink('p1', `\x1b]7502;down${ST}`)).toBe('down');
    expect(readRemoteLink('p1', `\x1b]7502;up${ST}`)).toBe('up');
  });

  it('ignores another OSC and plain text that mention 7502', () => {
    expect(readRemoteLink('p1', `\x1b]0;title 7502;down${BEL}`)).toBeUndefined();
    expect(readRemoteLink('p1', 'the log said 7502;down here')).toBeUndefined();
    expect(readRemoteLink('p1', `\x1b]7502;sideways${BEL}`)).toBeUndefined();
  });

  it('reports the last state in a chunk and keeps terminals apart', () => {
    expect(readRemoteLink('p1', `\x1b]7502;down${BEL}\x1b]7502;up${BEL}`)).toBe('up');
    expect(readRemoteLink('p1', '\x1b]7502;do')).toBeUndefined();
    expect(readRemoteLink('p2', `wn${BEL}`)).toBeUndefined();
    expect(readRemoteLink('p1', `wn${BEL}`)).toBe('down');
  });

  it('forgets a partial sequence and does not grow without bound on an unterminated one', () => {
    expect(readRemoteLink('p1', '\x1b]7502;do')).toBeUndefined();
    forgetRemoteLink('p1');
    expect(readRemoteLink('p1', `wn${BEL}`)).toBeUndefined();
    const junk = `\x1b]7502;${'x'.repeat(10_000)}`;
    expect(readRemoteLink('p1', junk)).toBeUndefined();
    expect(readRemoteLink('p1', `\x1b]7502;up${BEL}`)).toBe('up');
  });
});

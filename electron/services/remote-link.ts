import type { AgentStatus } from '../types';

/**
 * The link state of a remote agent, read from its terminal (2.0.7, part B, step 2; reports/remote-agents/PLAN.md).
 *
 * The supervisor on this computer (`remoteLaunchLine`, core/remote-launch.ts) prints OSC 7502;down when ssh ends
 * while the host's tmux session outlives it, and OSC 7502;up when it re-attaches. The PTY delivers those bytes in
 * chunks that can split a sequence anywhere, so each terminal keeps the tail of a sequence still being read. A
 * sequence with no terminator is dropped past a small cap: it is noise, not a state to wait for forever.
 */
export type RemoteLink = NonNullable<AgentStatus['remoteLink']>;

const MARKER = '\x1b]7502;';
const BEL = '\x07';
const ST = '\x1b\\';
const MAX_PENDING = 128;

const pending = new Map<string, string>();

/** The longest suffix of `buf` that could be the start of `MARKER`. */
function partialMarkerTail(buf: string): string {
  for (let n = Math.min(buf.length, MARKER.length - 1); n > 0; n--) {
    if (MARKER.startsWith(buf.slice(buf.length - n))) return buf.slice(buf.length - n);
  }
  return '';
}

/** Feeds one PTY chunk to the reader of `ptyId`; returns the last link state the chunk announced, if any. */
export function readRemoteLink(ptyId: string, data: string): RemoteLink | undefined {
  let buf = (pending.get(ptyId) ?? '') + data;
  let found: RemoteLink | undefined;
  for (;;) {
    const at = buf.indexOf(MARKER);
    if (at < 0) {
      buf = partialMarkerTail(buf);
      break;
    }
    const rest = buf.slice(at + MARKER.length);
    const bel = rest.indexOf(BEL);
    const st = rest.indexOf(ST);
    let end = -1;
    let term = 1;
    if (bel >= 0 && (st < 0 || bel < st)) end = bel;
    else if (st >= 0) {
      end = st;
      term = 2;
    }
    if (end < 0) {
      // Still being read: keep it, capped so an unterminated sequence cannot grow without bound.
      buf = buf.slice(at);
      if (buf.length > MAX_PENDING) buf = buf.slice(buf.length - MAX_PENDING);
      break;
    }
    const value = rest.slice(0, end);
    if (value === 'down' || value === 'up') found = value;
    buf = rest.slice(end + term);
  }
  if (buf) pending.set(ptyId, buf);
  else pending.delete(ptyId);
  return found;
}

/** Drops the reader of a terminal that ended, with any partial sequence it kept. */
export function forgetRemoteLink(ptyId: string): void {
  pending.delete(ptyId);
}

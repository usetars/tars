import * as path from 'path';
import { DATA_DIR } from '../constants';
import type { FieldHeldBy, HeldWait } from '../core/pty-manager';
import { retentionLog } from './agent-tmp';

/**
 * What is said of a message a terminal's field holds, and what is kept of each such wait (BAC-1149).
 *
 * One line per wait in ~/.tars/logs/held-messages.log, written when it ends: the agent, when it began and ended, each
 * way the field held it, how many messages waited, how long the text was, what ended the wait, and whether the person
 * was told. Never the text: HeldWait has no place for it. No date of expiry: past 256 KB the file moves to .1, in
 * place of the one before, so about the last 1,500 to 3,000 waits are kept.
 */
export const HELD_WAITS_LOG = path.join(DATA_DIR, 'logs', 'held-messages.log');

export function logHeldWait(wait: HeldWait): void {
  retentionLog(`[held] ${JSON.stringify({ ...wait, since: new Date(wait.since).toISOString(), until: new Date(wait.until).toISOString() })}`, HELD_WAITS_LOG);
}

/** Why the terminal holds it, for whoever sent it (heldBy, core/pty-manager.ts). */
export const HELD_REASONS: Record<FieldHeldBy | 'writing' | 'turn' | 'other', string> = {
  typing: 'Somebody is typing in that terminal. The message goes in by itself once they have stopped and its field is empty.',
  draft: 'A text typed in that terminal was left there, not sent. '
    + 'The message goes in by itself once whoever is at that terminal sends the text or clears it.',
  unsure: "Tars cannot tell whether that terminal's field is empty: a key it does not follow was pressed there, or a command's panel may be open. "
    + 'The message goes in by itself once whoever is at that terminal sends or clears what is typed there, or closes the panel.',
  writing: 'Tars is typing another message into that terminal. This one goes in by itself after it.',
  turn: "That agent's CLI is in a turn, where it may show a question Tars cannot see, and a typed Enter would answer it. "
    + 'The message goes in by itself once the turn is over.',
  other: 'The message goes in by itself as soon as that terminal is free.',
};

/** The notification for messages a field has held past the alert's delay. */
export function heldByFieldNotice(name: string, count: number, heldMs: number, by: 'draft' | 'unsure'): { title: string; body: string } {
  const minutes = Math.max(1, Math.round(heldMs / 60_000));
  const wait = `${count === 1 ? 'A message has' : `${count} messages have`} been waiting for ${minutes} minute${minutes === 1 ? '' : 's'}`;
  const goIn = count === 1 ? 'the message goes in' : 'the messages go in';
  return {
    title: `${name} has ${count === 1 ? 'a message' : 'messages'} waiting`,
    body: by === 'draft'
      ? `${wait} behind a text left in this agent's terminal. Send the text or clear it: ${goIn} right after.`
      : `${wait}: Tars cannot tell whether this agent's field is empty. Send or clear what is typed there, or close the panel open there: ${goIn} right after.`,
  };
}

import * as fs from 'fs';
import * as path from 'path';

/**
 * Whether Claude Code would ask which account to continue a conversation on, rather than continue it (B2, 2026-12-18).
 *
 * Claude Code records, in a session's transcript, the account and organisation it was begun on (a `session-owner`
 * line, written again as the session goes). Resumed while signed in to another account, it draws "This session
 * belongs to another account" and asks the user to copy the conversation over, to continue, or to exit; the task its
 * command line carried is dropped ("so nothing was sent", claude 2.1.352). It does not ask for a move the user told it
 * not to ask about again: `approvedAccountMoves` in .claude.json, keyed `login:<account>:<org>>login:<account>:<org>`.
 *
 * On 2026-12-18 the owner signed Claude Code in to another account: every asleep agent whose conversation was begun
 * on the account before was woken onto that question, its task dropped, and no turn began. A start that carries a task
 * now resumes no conversation Claude Code would ask about, decided against the account that launch runs on: it begins
 * a new one, which takes its task, and says so to the sender, the agent and its output. A start with no task (a person
 * at the window) resumes as before: the question is theirs to answer, and Tars types nothing into it.
 *
 * On any doubt (no owner on record, a session not begun on a login, a file Tars cannot read), it says Claude Code
 * would not ask, and the conversation is resumed as before.
 */

export interface SessionOwner { accountUuid: string; organizationUuid: string; via: string }
export interface SignedIn { accountUuid: string; organizationUuid: string; approvedMoves: string[] }

const str = (v: unknown): v is string => typeof v === 'string' && v.length > 0;

/** The last `session-owner` record of a transcript's text, or undefined. A line that is not one, never. */
export function sessionOwnerIn(text: string): SessionOwner | undefined {
  const lines = text.split('\n');
  for (let i = lines.length - 1; i >= 0; i--) {
    const line = lines[i];
    if (!line.includes('"session-owner"')) continue;
    let e: Record<string, unknown>;
    try { e = JSON.parse(line); } catch { continue; }
    if (e?.type !== 'session-owner') continue;
    if (!str(e.accountUuid) || !str(e.organizationUuid)) return undefined;
    return { accountUuid: e.accountUuid, organizationUuid: e.organizationUuid, via: str(e.via) ? e.via : '' };
  }
  return undefined;
}

/** Who a .claude.json says is signed in, and the moves approved, or undefined. */
export function signedInOf(json: string): SignedIn | undefined {
  let d: { oauthAccount?: { accountUuid?: unknown; organizationUuid?: unknown }; approvedAccountMoves?: unknown };
  try { d = JSON.parse(json); } catch { return undefined; }
  const a = d?.oauthAccount;
  if (!a || !str(a.accountUuid) || !str(a.organizationUuid)) return undefined;
  const moves = d.approvedAccountMoves && typeof d.approvedAccountMoves === 'object' ? d.approvedAccountMoves as Record<string, unknown> : {};
  return { accountUuid: a.accountUuid, organizationUuid: a.organizationUuid, approvedMoves: Object.keys(moves).filter((k) => moves[k] === true) };
}

/** Whether Claude Code would ask, for a session begun as `owner`, resumed while `signedIn`. */
export function accountAsked(owner: SessionOwner | undefined, signedIn: SignedIn | undefined): boolean {
  if (!owner || !signedIn || owner.via !== 'login') return false;
  if (owner.accountUuid === signedIn.accountUuid && owner.organizationUuid === signedIn.organizationUuid) return false;
  const move = `login:${owner.accountUuid}:${owner.organizationUuid}>login:${signedIn.accountUuid}:${signedIn.organizationUuid}`;
  return !signedIn.approvedMoves.includes(move);
}

/** How much of a transcript is read: its tail, where Claude Code writes the record again (transcripts reach 280 MB). */
const TAIL_BYTES = 1024 * 1024;

function tailOf(file: string): string | undefined {
  let fd: number | undefined;
  try {
    fd = fs.openSync(file, 'r');
    const { size } = fs.fstatSync(fd);
    const length = Math.min(size, TAIL_BYTES);
    const buffer = Buffer.alloc(length);
    fs.readSync(fd, buffer, 0, length, size - length);
    return buffer.toString('utf-8');
  } catch {
    return undefined;
  } finally {
    if (fd !== undefined) fs.closeSync(fd);
  }
}

/** Whether Claude Code would ask which account to continue this transcript's session on, signed in as `claudeJson` says. */
export function asksWhichAccount(transcript: string, claudeJson: string): boolean {
  const tail = tailOf(transcript);
  if (tail === undefined) return false;
  let json: string;
  try { json = fs.readFileSync(claudeJson, 'utf-8'); } catch { return false; }
  return accountAsked(sessionOwnerIn(tail), signedInOf(json));
}

/**
 * The .claude.json a launch's Claude Code reads: `CLAUDE_CONFIG_DIR`'s, the folder of the Tars account the launch was
 * put on (core/account-env.ts, chosen for this launch, a move included), or the home folder's with none.
 */
export function claudeJsonIn(configDir: string | undefined, homeDir: string): string {
  return configDir ? path.join(configDir, '.claude.json') : path.join(homeDir, '.claude.json');
}

/** Why a start with a task began a new conversation: kept on the agent and told its sender (B2). */
export interface NewConversation { why: 'begun-on-another-claude-account'; previousSessionId: string; at: string }

/** What the agent itself is told, before its task, when its start began a new conversation. */
export const NEW_CONVERSATION_NOTE = '[Tars: this session is a new conversation. Your last one was begun on another Claude account than the one Claude Code is signed in to now, and Claude Code would not continue it without asking. What you knew from it is not here: ask whoever sent this task for what you need.]';

/** The line put in the agent's output, where a person reading its terminal's history finds it. */
export const NEW_CONVERSATION_LINE = '[Tars] This session is a new conversation: the last one was begun on another Claude account than the one Claude Code is signed in to, which Claude Code would not continue without asking, and this start carried a task.';

import { describe, it, expect, beforeEach, afterAll } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { sessionOwnerIn, signedInOf, accountAsked, asksWhichAccount, claudeJsonIn } from '../../electron/utils/claude-session-owner';
import { encodeProjectDirName, resolveResumeSessionId, resumeAsksAccount } from '../../electron/utils/resume-session';

/**
 * A conversation Claude Code would not resume without asking which account to continue it on (B2, 2026-12-18).
 *
 * Measured on the owner's 2.1.0 (claude 2.1.352): the owner signed Claude Code in to another account at about 10:27Z.
 * Three asleep agents were handed a task; each was woken with `claude --resume <id> "<task>"` on a conversation begun
 * under the account before. Claude Code drew "This session belongs to another account" (its binary: "so nothing was
 * sent"), dropped the task, and no turn began: one task failed after 15 minutes, two agents were said never to have
 * taken their message after 10. It asks only when the account and organisation the session was begun on (the last
 * `session-owner` line of its transcript) are not the ones signed in (`oauthAccount` in .claude.json), and that move
 * is not among those the user said not to ask about again (`approvedAccountMoves`, keyed
 * `login:<account>:<org>>login:<account>:<org>`): one account to the new one was, and those agents resumed in a second.
 *
 * How it fails, written before the code:
 * 1. The owner differs and the move is not approved: the conversation is resumed all the same, Claude Code asks, and
 *    the task is dropped (the defect).
 * 2. The same account, or a move approved: the resume is refused, and the agent loses its conversation for nothing.
 * 3. No owner on record (an older Claude Code, a session begun on a key, a tail cut before it), an unreadable or
 *    unparsable transcript or .claude.json, nobody signed in: refused on no evidence. Each resumes, as before.
 * 4. The first owner line is read rather than the last.
 * 5. The words `session-owner` said in a message, or quoted by the model, read as the record.
 * 6. The whole transcript read (the owner's run 280 MB): only its tail is.
 * 7. The sign-in read is not the one the launch runs on: account 1's for an agent put on another Tars account, or the
 *    account the agent last ran on when Tars moves it to another for this launch, or the option is off (the Audit's I1
 *    on #953). Only the launch's own CLAUDE_CONFIG_DIR says.
 * 8. The same account in another organisation taken for the same: the key holds both.
 * 9. A session begun on anything but a login (`via` other than `login`) compared as one.
 * 10. (the Audit's B1 on #953) The rule applied to every resume: a person who starts an agent from the window, with
 *     no task, loses a conversation they could have kept by answering Claude Code. resolveResumeSessionId stays as it
 *     was; only a start that carries a task asks resumeAsksAccount.
 * 11. Asked of a CLI that is not Claude Code (codex, pi, agy, Qwen Code): another CLI's session is never refused.
 */

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'tars-owner-'));
afterAll(() => fs.rmSync(home, { recursive: true, force: true }));

const OLD = { acct: 'aaaa1111-0000-4000-8000-000000000001', org: 'aaaa2222-0000-4000-8000-000000000001' };
const NEW = { acct: 'bbbb1111-0000-4000-8000-000000000002', org: 'bbbb2222-0000-4000-8000-000000000002' };
const OTHER = { acct: 'cccc1111-0000-4000-8000-000000000003', org: 'cccc2222-0000-4000-8000-000000000003' };
const SID = 'dddd0000-0000-4000-8000-000000000004';

const ownerLine = (o: { acct: string; org: string }, via = 'login') =>
  JSON.stringify({ type: 'session-owner', accountUuid: o.acct, organizationUuid: o.org, via, sessionId: SID });
const claudeJson = (o: { acct: string; org: string } | null, approved: string[] = []) =>
  JSON.stringify({
    ...(o ? { oauthAccount: { accountUuid: o.acct, organizationUuid: o.org, emailAddress: 'x' } } : {}),
    approvedAccountMoves: Object.fromEntries(approved.map((k) => [k, true])),
  });
const move = (a: { acct: string; org: string }, b: { acct: string; org: string }) => `login:${a.acct}:${a.org}>login:${b.acct}:${b.org}`;

describe('reading who began the session, and who is signed in', () => {
  it('reads the last owner line, never the first (4)', () => {
    const tail = [ownerLine(OTHER), '{"type":"user"}', ownerLine(OLD)].join('\n');
    expect(sessionOwnerIn(tail)).toEqual({ accountUuid: OLD.acct, organizationUuid: OLD.org, via: 'login' });
  });

  it('takes only a line that is the record, not the words in a message (5)', () => {
    const said = JSON.stringify({ type: 'user', message: { role: 'user', content: ownerLine(OTHER) } });
    expect(sessionOwnerIn(said)).toBeUndefined();
    expect(sessionOwnerIn([ownerLine(OLD), said].join('\n'))?.accountUuid).toBe(OLD.acct);
  });

  it('says nothing for no owner, a cut line or a line that is not JSON (3)', () => {
    expect(sessionOwnerIn('')).toBeUndefined();
    expect(sessionOwnerIn('"type":"session-owner","accountUuid":"x"}')).toBeUndefined();
    expect(sessionOwnerIn('{"type":"session-owner","accountUuid":7}')).toBeUndefined();
  });

  it('reads the signed-in account and the moves approved, or nothing (3)', () => {
    expect(signedInOf(claudeJson(NEW, [move(OTHER, NEW)]))).toEqual({ accountUuid: NEW.acct, organizationUuid: NEW.org, approvedMoves: [move(OTHER, NEW)] });
    expect(signedInOf(claudeJson(null))).toBeUndefined();
    expect(signedInOf('{not json')).toBeUndefined();
  });
});

describe('whether Claude Code would ask', () => {
  const signedIn = (o: { acct: string; org: string }, approved: string[] = []) => signedInOf(claudeJson(o, approved))!;
  const owner = (o: { acct: string; org: string }, via = 'login') => sessionOwnerIn(ownerLine(o, via))!;

  it('asks for a session begun on another account, its move not approved (1)', () => {
    expect(accountAsked(owner(OLD), signedIn(NEW))).toBe(true);
  });

  it('does not ask on the same account, or a move approved (2)', () => {
    expect(accountAsked(owner(NEW), signedIn(NEW))).toBe(false);
    expect(accountAsked(owner(OTHER), signedIn(NEW, [move(OTHER, NEW)]))).toBe(false);
    // The move approved the other way round is another move.
    expect(accountAsked(owner(OLD), signedIn(NEW, [move(NEW, OLD)]))).toBe(true);
  });

  it('asks for the same account in another organisation (8)', () => {
    expect(accountAsked(owner({ acct: NEW.acct, org: OTHER.org }), signedIn(NEW))).toBe(true);
  });

  it('compares nothing for a session not begun on a login, nor with nothing known (9, 3)', () => {
    expect(accountAsked(owner(OLD, 'api-key'), signedIn(NEW))).toBe(false);
    expect(accountAsked(undefined, signedIn(NEW))).toBe(false);
    expect(accountAsked(owner(OLD), undefined)).toBe(false);
  });
});

describe('from the files', () => {
  const transcript = path.join(home, 't.jsonl');
  const config = path.join(home, 'c.json');
  beforeEach(() => {
    fs.rmSync(transcript, { force: true });
    fs.rmSync(config, { force: true });
  });

  it('asks on the owner\'s files of 18/12, not once the move is approved', () => {
    fs.writeFileSync(transcript, `${ownerLine(OLD)}\n{"type":"cost-state"}\n`);
    fs.writeFileSync(config, claudeJson(NEW, [move(OTHER, NEW)]));
    expect(asksWhichAccount(transcript, config)).toBe(true);
    fs.writeFileSync(config, claudeJson(NEW, [move(OLD, NEW)]));
    expect(asksWhichAccount(transcript, config)).toBe(false);
  });

  it('reads the tail only: an owner line far before it is not read (6)', () => {
    // A mutant reading the whole file would find the owner, and ask.
    fs.writeFileSync(transcript, `${ownerLine(OLD)}\n${'{"type":"x","pad":"' + 'p'.repeat(2_000_000) + '"}'}\n`);
    fs.writeFileSync(config, claudeJson(NEW));
    expect(asksWhichAccount(transcript, config)).toBe(false);
  });

  it('asks nothing when a file is missing (3)', () => {
    fs.writeFileSync(config, claudeJson(NEW));
    expect(asksWhichAccount(transcript, config)).toBe(false);
    fs.writeFileSync(transcript, `${ownerLine(OLD)}\n`);
    expect(asksWhichAccount(transcript, path.join(home, 'none.json'))).toBe(false);
  });

  it('reads the sign-in of the folder the launch runs on (7)', () => {
    expect(claudeJsonIn(undefined, home)).toBe(path.join(home, '.claude.json'));
    expect(claudeJsonIn(path.join(home, '.claude-accounts', 'acct-0a1b2c'), home)).toBe(path.join(home, '.claude-accounts', 'acct-0a1b2c', '.claude.json'));
  });
});

describe('the resume a start with a task decides', () => {
  const PROJECT = '/Users/you/tars';
  const dir = path.join(home, '.claude', 'projects', encodeProjectDirName(PROJECT));
  const acct = path.join(home, '.claude-accounts', 'acct-0a1b2c');
  beforeEach(() => {
    fs.rmSync(path.join(home, '.claude'), { recursive: true, force: true });
    fs.rmSync(path.join(home, '.claude-accounts'), { recursive: true, force: true });
    fs.mkdirSync(dir, { recursive: true });
    fs.mkdirSync(acct, { recursive: true });
    fs.writeFileSync(path.join(dir, `${SID}.jsonl`), `${ownerLine(OLD)}\n`);
  });

  it('asks for the account the launch runs on, whatever the agent ran on before (1, 7)', () => {
    // Account 1 still signs in the old account; the launch is put on another Tars account, signed in to the new one.
    fs.writeFileSync(path.join(home, '.claude.json'), claudeJson(OLD));
    fs.writeFileSync(path.join(acct, '.claude.json'), claudeJson(NEW));
    const agent = { provider: 'claude', projectPath: PROJECT };
    expect(resumeAsksAccount(agent, SID, acct, home)).toBe(true);
    expect(resumeAsksAccount(agent, SID, undefined, home)).toBe(false);
    // And the other way round: back on account 1, signed in to the new one.
    fs.writeFileSync(path.join(home, '.claude.json'), claudeJson(NEW));
    fs.writeFileSync(path.join(acct, '.claude.json'), claudeJson(OLD));
    expect(resumeAsksAccount(agent, SID, undefined, home)).toBe(true);
    expect(resumeAsksAccount(agent, SID, acct, home)).toBe(false);
  });

  it('leaves the resume of a start with no task as it was (10)', () => {
    fs.writeFileSync(path.join(home, '.claude.json'), claudeJson(NEW));
    expect(resolveResumeSessionId({ resumableSessionId: SID, projectPath: PROJECT }, home)).toBe(SID);
  });

  it('never refuses another CLI\'s session, nor a transcript not found (11, 3)', () => {
    fs.writeFileSync(path.join(home, '.claude.json'), claudeJson(NEW));
    for (const provider of ['codex', 'pi', 'omp', 'antigravity', 'qwen-code']) expect(resumeAsksAccount({ provider, projectPath: PROJECT }, SID, undefined, home)).toBe(false);
    expect(resumeAsksAccount({ provider: 'claude', projectPath: '/Users/you/elsewhere' }, SID, undefined, home)).toBe(false);
  });
});

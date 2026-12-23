/**
 * The conversations the CLIs keep of Tars's projects, listed and read by the window alone
 * (electron/services/project-sessions.ts; the pages Projects and Search of 3.0.0). The fixtures are written in
 * throwaway homes, in the formats recent-conversations.test.ts measured: no test reads a real home.
 *
 * How it fails, written before the code:
 * 1. A session older than 30 days is not listed.
 * 2. A session Tars began is left out, though it is mostly those that are looked for; or a subagent's is listed.
 * 3. A folder that is no project of Tars's is listed, a removed project comes back, or naming a project lists another
 *    one's. A folder inside a project is another folder.
 * 4. A session of a worktree is shown under the worktree, or not at all, once its agent has left the fleet.
 * 5. The title: a secret in it reaches the window; Tars's own header is taken for what the user wrote; the first words
 *    are used where the CLI has a title; a title of several lines.
 * 6. The agent is not named, or an agent that has left the fleet is.
 * 7. `messages` counts tool calls and their output, the CLI's own lines, or codex's messages twice (it writes each in
 *    two forms); a file that grew keeps its old count; a count not ready is said to be none rather than null.
 * 8. The search asks for one word out of several, minds the case or the accents, or looks into what was said.
 * 9. `limit` is not kept, or `total` is what was sent and not what matches.
 * 10. One CLI that cannot be read empties the whole answer, or the listing rejects. Its reason names the home folder.
 * 11. `read` opens what `list` would never show: a made-up key, a path in a key, a folder outside the projects, a
 *     removed project, a link planted in the CLI's folder.
 * 12. `read` shows tool calls, a secret, or more than 2000 characters; it is not the oldest first.
 * 13. The main thread is held by a very large transcript, or each keystroke reads every file again.
 * 14. A line being written, or one that is not JSON, throws.
 * 15. A key changes from one call to the next, or holds a path.
 * 16. The words of another agent are said to be the user's, with no name.
 */
import { describe, it, expect, beforeEach } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { createProjectSessions, type ProjectSessionsDeps } from '../../../electron/services/project-sessions';
import { encodeProjectDirName } from '../../../electron/utils/resume-session';
import { skipOnWindows } from '../../setup/platform-limits';

const DAY = 86_400_000;
const NOW = Date.parse('2026-12-11T12:00:00Z');
const iso = (msAgo: number) => new Date(NOW - msAgo).toISOString();
const line = (o: unknown) => `${JSON.stringify(o)}\n`;
const id = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
/** A key-shaped string, made at run time: no key-shaped text in the repository for a scanner to stop on. */
const FAKE_KEY = ['sk', 'ant', 'api03', 'abcdefghijklmnopqrstuvwxyz0123456789ABCDEFGH'].join('-');

let home: string;
let alpha: string;
let beta: string;
let removed: string[];
let agents: ReturnType<ProjectSessionsDeps['agents']>;
let secrets: string[];
let clock: number;

const sessions = (over: Partial<ProjectSessionsDeps> = {}) => createProjectSessions({
  claudeRoots: () => [path.join(home, '.claude', 'projects')],
  codexHome: () => path.join(home, '.codex'),
  piRoot: () => path.join(home, '.tars', 'pi', 'sessions'),
  home,
  projects: () => [alpha, beta],
  removed: () => removed,
  agents: () => agents,
  held: () => [],
  secrets: async () => secrets,
  now: () => clock,
  countWaitMs: 5_000,
  ...over,
});

const said = (text: string, ago: number, uuid: string) => line({ type: 'user', uuid, timestamp: iso(ago), message: { role: 'user', content: text } });
const answered = (text: string, ago: number, uuid: string) => line({ type: 'assistant', uuid, timestamp: iso(ago), message: { role: 'assistant', model: 'm', content: [{ type: 'text', text }] } });

/** A Claude Code transcript: its folder on the first line, two messages, a tool call and its output between them. */
function claude(folder: string, n: number, o: { title?: string; first?: string; ago?: number; extra?: string; answer?: string; root?: string } = {}): string {
  const dir = path.join(o.root ?? path.join(home, '.claude', 'projects'), encodeProjectDirName(folder));
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, `${id(n)}.jsonl`);
  const ago = o.ago ?? DAY;
  fs.writeFileSync(file, line({ type: 'permission-mode', permissionMode: 'default', sessionId: id(n) })
    + line({ type: 'user', sessionId: id(n), cwd: folder, timestamp: iso(ago + 3000), uuid: 'u1', message: { role: 'user', content: o.first ?? 'hello there' } })
    + line({ type: 'assistant', uuid: 'a0', timestamp: iso(ago + 2000), message: { role: 'assistant', content: [{ type: 'tool_use', id: 't', name: 'Bash', input: { command: 'ls' } }] } })
    + line({ type: 'user', uuid: 'r0', timestamp: iso(ago + 1500), message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 't', content: 'a.txt' }] } })
    + (o.title ? line({ type: 'ai-title', aiTitle: o.title, sessionId: id(n) }) : '')
    + (o.extra ?? '')
    + answered(o.answer ?? 'done', ago, 'a1'));
  const t = new Date(NOW - ago);
  fs.utimesSync(file, t, t);
  return file;
}

/** A codex rollout, each message written in its two forms, as codex 0.163 writes them. */
function codex(folder: string, n: number, o: { name?: string; ago?: number; source?: unknown; old?: boolean } = {}): void {
  const ago = o.ago ?? DAY;
  const dir = path.join(home, '.codex', 'sessions', '2026', '12', '10');
  fs.mkdirSync(dir, { recursive: true });
  const item = (role: string, text: string) => line({ timestamp: iso(ago), type: 'response_item', payload: { type: 'message', role, content: [{ type: role === 'user' ? 'input_text' : 'output_text', text }] } });
  const event = (type: string, text: string) => line({ timestamp: iso(ago), type: 'event_msg', payload: { type: 'item_completed', item: { type, content: [{ type: 'text', text }] } } });
  fs.writeFileSync(path.join(dir, `rollout-2026-12-10T10-00-00-${id(n)}.jsonl`),
    line({ timestamp: iso(ago), type: 'session_meta', payload: { id: id(n), cwd: folder, source: o.source ?? 'cli', timestamp: iso(ago) } })
    + item('user', `<environment_context>${folder}</environment_context>`)
    + item('user', 'fix the build') + (o.old ? '' : event('UserMessage', 'fix the build'))
    + line({ timestamp: iso(ago), type: 'response_item', payload: { type: 'function_call', name: 'shell' } })
    + item('assistant', 'the build is fixed') + (o.old ? '' : event('AgentMessage', 'the build is fixed')));
  if (o.name) fs.appendFileSync(path.join(home, '.codex', 'session_index.jsonl'), line({ id: id(n), thread_name: o.name, updated_at: iso(ago) }));
}

beforeEach(() => {
  home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'tars-sessions-')));
  alpha = path.join(home, 'work', 'alpha');
  beta = path.join(home, 'work', 'beta');
  for (const d of [alpha, beta, path.join(home, '.claude', 'projects')]) fs.mkdirSync(d, { recursive: true });
  removed = [];
  agents = [];
  secrets = [];
  clock = NOW;
});

describe('listing', () => {
  it('1. a session of last year is listed, the newest first', async () => {
    claude(alpha, 1, { title: 'Old one', ago: 400 * DAY });
    claude(alpha, 2, { title: 'New one' });
    const r = await sessions().list();
    expect(r.sessions.map(s => s.title)).toEqual(['New one', 'Old one']);
    expect(r).toMatchObject({ total: 2, unread: [] });
    expect(r.sessions[1].lastActiveAt).toBe(iso(400 * DAY));
  });

  it('2, 5, 6. a session Tars began is listed, by its agent, without the header Tars wrote; a subagent\'s is not', async () => {
    agents = [{ id: 'agent-1', name: 'Backend', projectPath: alpha }];
    claude(alpha, 1, { first: `[Tars: you are agent "Backend" (id agent-1), worker of project ${alpha}. Work [on] your own.]\n\nMessage from agent "Lead" ("lead-1"), task t-12345678: \nAdd the   login\npage` });
    claude(alpha, 2, { first: `[Tars: you are agent "Gone" (id agent-9), worker of project ${alpha}.]\n\nold work` });
    const sub = path.join(home, '.claude', 'projects', encodeProjectDirName(alpha), id(1), 'subagents');
    fs.mkdirSync(sub, { recursive: true });
    fs.writeFileSync(path.join(sub, 'agent-x.jsonl'), said('a subagent', 0, 'x'));
    const side = path.join(home, '.claude', 'projects', encodeProjectDirName(alpha), 'agent-old.jsonl');
    fs.writeFileSync(side, line({ type: 'user', isSidechain: true, cwd: alpha, timestamp: iso(0), uuid: 's', message: { role: 'user', content: 'an old subagent' } }));
    const r = await sessions().list();
    const by = Object.fromEntries(r.sessions.map(s => [s.key, s]));
    expect(Object.keys(by).sort()).toEqual([`claude:${id(1)}`, `claude:${id(2)}`]);
    expect(by[`claude:${id(1)}`]).toMatchObject({ title: 'Add the login page', agent: { id: 'agent-1', name: 'Backend' } });
    expect(by[`claude:${id(2)}`]).toMatchObject({ title: 'old work', agent: null });
  });

  it('3. only Tars\'s projects, only the one asked for, and never one removed', async () => {
    const other = path.join(home, 'work', 'other');
    const inside = path.join(alpha, 'packages', 'app');
    for (const d of [other, inside]) fs.mkdirSync(d, { recursive: true });
    claude(alpha, 1); claude(beta, 2); claude(other, 3); claude(inside, 4);
    const s = sessions();
    expect((await s.list()).sessions.map(x => x.projectPath).sort()).toEqual([alpha, beta]);
    expect((await s.list({ projectPath: `${beta}/` })).sessions.map(x => x.key)).toEqual([`claude:${id(2)}`]);
    expect((await s.list({ projectPath: other })).total).toBe(0);
    removed = [beta];
    expect((await s.list()).sessions.map(x => x.projectPath)).toEqual([alpha]);
    expect((await s.list({ projectPath: beta })).total).toBe(0);
  });

  it('4. a worktree\'s session is its project\'s, its agent there or gone', async () => {
    const wt = path.join(alpha, '.worktrees', 'feat-x');
    const elsewhere = path.join(home, 'clones', 'alpha-2');
    claude(wt, 1);
    claude(path.join(beta, '.claude', 'worktrees', 'y'), 2);
    claude(elsewhere, 3);
    agents = [{ id: 'a', name: 'A', projectPath: alpha, worktreePath: elsewhere }];
    const r = await sessions().list();
    expect(Object.fromEntries(r.sessions.map(s => [s.key.slice(-1), s.projectPath]))).toEqual({ 1: alpha, 2: beta, 3: alpha });
  });

  it('5. the title: the CLI\'s own first, else the first words; one line, secrets masked', async () => {
    secrets = ['hunter2-of-the-user'];
    claude(alpha, 1, { title: `Rotate ${FAKE_KEY} now`, first: 'not this' });
    claude(alpha, 2, { first: 'use hunter2-of-the-user\nto sign in', ago: 2 * DAY });
    codex(alpha, 3, { name: 'Fix the build', ago: 3 * DAY });
    codex(beta, 4, { ago: 4 * DAY });
    const titles = (await sessions().list()).sessions.map(s => s.title);
    expect(titles).toEqual(['Rotate ••• now', 'use ••• to sign in', 'Fix the build', 'fix the build']);
  });

  it('5. a CLI that starts on Tars\'s guide and memory: neither is taken for what the user wrote', async () => {
    agents = [{ id: 'agent-2', name: 'Codex', projectPath: alpha }];
    const start = `[Tars: you are agent "Codex" (id agent-2), worker of project ${alpha}.]\n\n## Your role\nBuild.\n\n## Your team (project ${alpha})\n- "Lead" (id: l): orchestrator\n- "QA" (id: q): worker\n\n<project-memory>\nWhat this project already knows.\n</project-memory>\n\n`;
    claude(alpha, 1, { first: `${start}Write the page` });
    claude(alpha, 2, { first: `[IMPORTANT: Use these skills for this session: a, b. Invoke them with /<skill-name> when relevant to the task.] ${start}Message from agent "Lead" ("l"): \nTest the page`, ago: 2 * DAY });
    const r = await sessions().list();
    expect(r.sessions.map(s => [s.title, s.agent?.id])).toEqual([['Write the page', 'agent-2'], ['Test the page', 'agent-2']]);
  });

  it('6. the agent that holds the session is named even when no header says it', async () => {
    claude(alpha, 1);
    const r = await sessions({ held: () => [{ agentId: 'a7', name: 'Main', sessionIds: [id(1)] }] }).list();
    expect(r.sessions[0].agent).toBeNull();
    agents = [{ id: 'a7', name: 'Main', projectPath: alpha }];
    const again = await sessions({ held: () => [{ agentId: 'a7', name: 'Main', sessionIds: [id(1)] }] }).list();
    expect(again.sessions[0].agent).toEqual({ id: 'a7', name: 'Main' });
  });

  it('7. messages: what was said, tool calls and the CLI\'s own lines left out, codex\'s once', async () => {
    const file = claude(alpha, 1, { extra: line({ type: 'system', subtype: 'compact_boundary' }) + line({ type: 'user', isMeta: true, uuid: 'm', message: { role: 'user', content: 'meta' } }) });
    codex(alpha, 2, { ago: 2 * DAY });
    codex(alpha, 3, { ago: 3 * DAY, old: true });
    const s = sessions();
    expect((await s.list()).sessions.map(x => x.messages)).toEqual([2, 2, 2]);
    fs.appendFileSync(file, said('one more', 0, 'u9'));
    clock += 60_000;
    await s.list();
    expect((await s.list()).sessions[0].messages).toBe(3);
  });

  it('7, 13. a count that is not ready is null, and said to be on its way', async () => {
    claude(alpha, 1);
    const s = sessions({ countWaitMs: 0 });
    expect(await s.list()).toMatchObject({ counting: true, sessions: [{ messages: null }] });
    await s.idle();
    const r = await s.list();
    expect(r.counting).toBeUndefined();
    expect(r.sessions[0].messages).toBe(2);
  });

  it('8. every word, in the title, the agent, the CLI or the project; no case, no accents; never what was said', async () => {
    claude(alpha, 1, { title: 'Réparer la Connexion', answer: 'zebra' });
    codex(beta, 2, { name: 'Connexion lente' });
    const s = sessions();
    const keys = async (query: string) => (await s.list({ query })).sessions.map(x => x.key);
    expect(await keys('connexion REPARER')).toEqual([`claude:${id(1)}`]);
    expect(await keys('connexion')).toHaveLength(2);
    expect(await keys('connexion beta codex')).toEqual([`codex:${id(2)}`]);
    expect(await keys('zebra')).toEqual([]);
    expect(await keys('   ')).toHaveLength(2);
  });

  it('9. fifty unless asked, two hundred at most, and the total is what matches', async () => {
    for (let n = 1; n <= 210; n++) claude(alpha, n, { ago: n * 1000 });
    const s = sessions();
    expect(await s.list().then(r => [r.sessions.length, r.total])).toEqual([50, 210]);
    expect(await s.list({ limit: 3 }).then(r => [r.sessions.length, r.total])).toEqual([3, 210]);
    expect((await s.list({ limit: 9999 })).sessions).toHaveLength(200);
    expect((await s.list({ limit: -1 })).sessions).toHaveLength(1);
    expect((await s.list({ limit: Number.NaN })).sessions).toHaveLength(50);
  });

  it.skipIf(process.getuid?.() === 0 || skipOnWindows('a folder without read permission'))('10. a CLI that cannot be read is said, without the home\'s path, and the others answer', async () => {
    claude(alpha, 1);
    codex(alpha, 2);
    const dir = path.join(home, '.codex', 'sessions');
    fs.chmodSync(dir, 0o000);
    try {
      const r = await sessions().list();
      expect(r.sessions.map(s => s.provider)).toEqual(['claude']);
      expect(r.unread).toHaveLength(1);
      expect(r.unread[0]).toMatchObject({ provider: 'codex', error: expect.stringContaining('EACCES') });
      expect(r.unread[0].error).not.toContain(home);
    } finally { fs.chmodSync(dir, 0o755); }
  });

  it('10. nothing on the disk, or nonsense asked, answers an empty list', async () => {
    fs.rmSync(path.join(home, '.claude'), { recursive: true });
    const s = sessions({ secrets: async () => { throw new Error('unreadable'); } });
    expect(await s.list()).toEqual({ sessions: [], total: 0, unread: [] });
    expect(await s.list({ query: 7, limit: 'x', projectPath: {} } as never)).toEqual({ sessions: [], total: 0, unread: [] });
  });

  it('10. with the secrets unreadable, nothing is shown unmasked', async () => {
    claude(alpha, 1, { title: 'Holds a secret, maybe' });
    const r = await sessions({ secrets: async () => { throw new Error('unreadable'); } }).list();
    expect(r.sessions).toEqual([]);
    expect(r.unread.length).toBeGreaterThan(0);
  });

  it('13. a second listing reads no transcript again, and one that grew only what it gained', async () => {
    const file = claude(alpha, 1, { extra: Array.from({ length: 4000 }, (_, i) => answered('y'.repeat(500), 5000, `f${i}`)).join('') });
    const s = sessions();
    await s.list();
    const before = s.stats().bytes;
    clock += 60_000;
    await s.list();
    expect(s.stats().bytes).toBe(before);
    fs.appendFileSync(file, said('more', 0, 'u9'));
    clock += 60_000;
    await s.list();
    await s.idle();
    expect(s.stats().bytes - before).toBeLessThan(700_000);
    expect(s.stats().longestSlice).toBeLessThanOrEqual(1024 * 1024);
  });

  it('14. a line cut short or not JSON is passed over', async () => {
    const file = claude(alpha, 1, { title: 'Fine', extra: 'not json\n' });
    fs.appendFileSync(file, '{"type":"assistant","message":{"content":[{"type":"te');
    expect((await sessions().list()).sessions[0]).toMatchObject({ title: 'Fine', messages: 2 });
    const dir = path.join(home, '.claude', 'projects', encodeProjectDirName(alpha));
    fs.writeFileSync(path.join(dir, `${id(2)}.jsonl`), 'nonsense');
    fs.writeFileSync(path.join(dir, `${id(3)}.jsonl`), '');
    expect((await sessions().list()).total).toBe(1);
  });

  it('pi: the sessions of Tars\'s pi agents, by the folder their header names, else their agent\'s', async () => {
    const dir = path.join(home, '.tars', 'pi', 'sessions', 'p1');
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 's.jsonl'), line({ type: 'session', id: id(5), timestamp: iso(DAY) })
      + line({ type: 'message', timestamp: iso(DAY), message: { role: 'user', content: 'pi, look' } })
      + line({ type: 'message', timestamp: iso(DAY), message: { role: 'assistant', stopReason: 'toolUse', content: [{ type: 'toolCall' }] } })
      + line({ type: 'message', timestamp: iso(DAY), message: { role: 'assistant', stopReason: 'stop', content: [{ type: 'text', text: 'looked' }] } }));
    agents = [{ id: 'p1', name: 'Pi', projectPath: beta }];
    expect((await sessions().list()).sessions).toEqual([expect.objectContaining({
      key: `pi:${id(5)}`, provider: 'pi', projectPath: beta, title: 'pi, look', messages: 2, agent: { id: 'p1', name: 'Pi' },
    })]);
  });
});

describe('reading', () => {
  it('12, 16. the first messages, oldest first, each by who wrote it, masked, tool calls left out', async () => {
    secrets = ['hunter2-of-the-user'];
    claude(alpha, 1, {
      first: 'sign in with hunter2-of-the-user',
      extra: answered(`the key is ${FAKE_KEY}`, 900, 'b1') + said('Message from agent "Lead" ("lead-1"), task t-12345678: \nship it', 800, 'b2') + answered('z'.repeat(3000), 700, 'b3'),
    });
    const r = await sessions().read({ key: `claude:${id(1)}` });
    if (!r.success) throw new Error(r.error);
    expect(r.total).toBe(5);
    expect(r.session).toEqual((await sessions().list()).sessions[0]);
    expect(r.messages.map(m => [m.who, m.from])).toEqual([['you', undefined], ['agent', undefined], ['agent', 'Lead'], ['agent', undefined]]);
    expect(r.messages[0].text).toBe('sign in with [redacted]');
    expect(r.messages[1].text).not.toContain(FAKE_KEY);
    expect(r.messages[2].text).toBe('ship it');
    expect(Array.from(r.messages[3].text)).toHaveLength(2000);
    expect(r.messages[0].at).toBe(iso(DAY + 3000));
  });

  it('9. four unless asked, fifty at most; codex\'s once each', async () => {
    claude(alpha, 1, { extra: Array.from({ length: 80 }, (_, i) => said(`n${i}`, 500, `n${i}`)).join('') });
    codex(alpha, 2);
    const s = sessions();
    const count = async (limit?: number) => { const r = await s.read({ key: `claude:${id(1)}`, limit }); return r.success ? r.messages.length : -1; };
    expect([await count(), await count(10), await count(500)]).toEqual([4, 10, 50]);
    const c = await s.read({ key: `codex:${id(2)}` });
    expect(c).toMatchObject({ success: true, total: 2, messages: [{ who: 'you', text: 'fix the build' }, { who: 'agent', text: 'the build is fixed' }] });
  });

  it('11, 15. a key list would not give reads nothing', async () => {
    const other = path.join(home, 'work', 'other');
    fs.mkdirSync(other, { recursive: true });
    claude(other, 1);
    claude(beta, 2);
    removed = [beta];
    const s = sessions();
    for (const key of [`claude:${id(1)}`, `claude:${id(2)}`, `claude:${id(8)}`, 'claude:../../x', path.join(home, '.claude'), '', undefined, 7]) {
      expect(await s.read({ key } as never)).toMatchObject({ success: false, code: 'not-found' });
    }
    expect(await s.read(undefined as never)).toMatchObject({ success: false, code: 'not-found' });
    removed = [];
    const keys = (await s.list()).sessions.map(x => x.key);
    expect(keys).toEqual((await s.list()).sessions.map(x => x.key));
    expect(keys.join()).not.toContain(path.sep);
  });

  it.skipIf(skipOnWindows('links without the privilege'))('11. a link planted among the transcripts is not followed', async () => {
    const secret = path.join(home, 'secret.jsonl');
    fs.writeFileSync(secret, line({ type: 'user', cwd: alpha, uuid: 'u', timestamp: iso(0), message: { role: 'user', content: 'private' } }));
    const dir = path.join(home, '.claude', 'projects', encodeProjectDirName(alpha));
    fs.mkdirSync(dir, { recursive: true });
    fs.symlinkSync(secret, path.join(dir, `${id(1)}.jsonl`));
    expect((await sessions().list()).total).toBe(0);
  });

  it('a transcript that has gone since it was listed says so', async () => {
    const file = claude(alpha, 1);
    const s = sessions();
    await s.list();
    fs.rmSync(file);
    expect(await s.read({ key: `claude:${id(1)}` })).toMatchObject({ success: false, code: expect.stringMatching(/not-found|unreadable/) });
  });
});

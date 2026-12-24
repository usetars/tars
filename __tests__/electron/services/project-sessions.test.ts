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
 *
 * And, for the sessions of every CLI (BAC-1179), written before the code that reads them:
 * 17. A CLI whose sessions Tars can read is left out, or has a shape of its own: Qwen Code (its archive too), OpenCode's
 *     two sets of tables, Kilo, Grok's two folders, pi started by hand, the Antigravity conversations an agent holds.
 * 18. Something is read before a page asks: when Tars starts, or by the list of projects.
 * 19. One project's page reads the transcripts of the others.
 * 20. What has not changed is read again, after a restart too; or what has changed is not.
 * 21. The answer waits for the last session, or does not say that it goes on; the oldest are read first.
 * 22. The kept file holds a secret, a word of a session outside Tars's projects or of a project taken off Tars, or can be
 *     read by another account; one that is damaged stops everything.
 * 23. A CLI whose sessions Tars cannot read is passed over in silence, or named where nobody uses it.
 * 24. A subagent's session, or a one-shot run's, is listed.
 * 25. The number for each CLI counts what was sent and not what there is.
 * 26. A project worked in with another CLI than Claude Code is not found, or a worktree is taken for a project.
 * 27. The last date of each project reads whole transcripts.
 * 28. A project whose folder was moved loses the sessions that name where it was, its worktrees' too; or they go to it
 *     though another project is in that folder now.
 */
import { afterEach, describe, it, expect, beforeEach, vi } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { createProjectSessions, type ProjectSessionsDeps } from '../../../electron/services/project-sessions';
import { encodeProjectDirName } from '../../../electron/utils/resume-session';
import { opencodeUuidOf } from '../../../electron/providers/opencode-cli';
import { opencodeOne, opencodeTwo } from '../../setup/fixtures/opencode-db';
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
let ampHere: boolean;

const sessions = (over: Partial<ProjectSessionsDeps> = {}) => createProjectSessions({
  claudeRoots: () => [path.join(home, '.claude', 'projects')],
  codexHome: () => path.join(home, '.codex'),
  piRoot: () => path.join(home, '.tars', 'pi', 'sessions'),
  piOwnRoot: () => path.join(home, '.pi', 'agent', 'sessions'),
  qwenRoot: () => path.join(home, '.qwen', 'projects'),
  grokHome: () => path.join(home, '.grok'),
  agyBrain: () => path.join(home, '.gemini', 'antigravity-cli', 'brain'),
  databases: () => [{ provider: 'opencode', file: path.join(home, 'opencode.db') }, { provider: 'kilo', file: path.join(home, 'kilo.db') }],
  ampHere: async () => ampHere,
  home,
  projects: () => [alpha, beta],
  removed: () => removed,
  formerPaths: () => [],
  agents: () => agents,
  held: () => [],
  secrets: async () => secrets,
  now: () => clock,
  waitMs: 20_000,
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
  ampHere = false;
});
afterEach(() => { vi.restoreAllMocks(); });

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
    const s = sessions({ waitMs: 0 });
    await s.list();
    await s.idle();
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

/** A Qwen Code chat file, as its public code writes one. */
function qwen(folder: string, n: number, o: { title?: string; archived?: boolean; ago?: number } = {}): string {
  const dir = path.join(home, '.qwen', 'projects', folder.replace(/[^a-zA-Z0-9]/g, '-'), 'chats', ...(o.archived ? ['archive'] : []));
  fs.mkdirSync(dir, { recursive: true });
  const ago = o.ago ?? DAY;
  const record = (type: string, more: object) => line({ uuid: `${type}${n}`, parentUuid: null, sessionId: id(n), timestamp: iso(ago), type, cwd: folder, version: '0.25.2', ...more });
  const file = path.join(dir, `${id(n)}.jsonl`);
  fs.writeFileSync(file, record('user', { message: { role: 'user', parts: [{ text: 'qwen, look' }] } })
    + record('assistant', { message: { role: 'model', parts: [{ text: 'a thought', thought: true }, { functionCall: { name: 'ls' } }] } })
    + record('tool_result', { message: { role: 'user', parts: [{ functionResponse: {} }] } })
    + record('user', { subtype: 'notification', provenance: 'system', message: { role: 'user', parts: [{ text: 'a background task ended' }] } })
    + record('assistant', { message: { role: 'model', parts: [{ text: 'looked' }] } })
    + (o.title ? record('system', { subtype: 'custom_title', systemPayload: { customTitle: o.title } }) : ''));
  const t = new Date(NOW - ago);
  fs.utimesSync(file, t, t);
  return file;
}

/** A grok session in a terminal, under its background service (grok 2.0.21, as terminal-answer.ts reads it). */
function grokHosted(folder: string, n: number, words = 'grok, look'): void {
  const dir = path.join(home, '.grok', 'agent-host', 'projects', folder.replace(/[^a-zA-Z0-9]/g, '-').replace(/-+/g, '-').replace(/^-+|-+$/g, ''), 'agent-transcripts', id(n));
  fs.mkdirSync(dir, { recursive: true });
  const said = (role: string, content: object[]) => line({ role, message: { content } });
  fs.writeFileSync(path.join(dir, `${id(n)}.jsonl`), said('user', [{ type: 'text', text: `<timestamp>2026-12-10T10:00:00Z</timestamp>\n<user_query>\n${words}\n</user_query>` }])
    + said('assistant', [{ type: 'text', text: 'I look' }, { type: 'tool_use', name: 'ls' }]) + said('assistant', [{ type: 'text', text: 'looked' }]));
}

/** A grok session under the folder it documents. */
function grokDocumented(folder: string, n: number, o: { title?: string; hidden?: boolean } = {}): void {
  const dir = path.join(home, '.grok', 'sessions', encodeURIComponent(folder), id(n));
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'summary.json'), JSON.stringify({
    info: { id: id(n), cwd: folder }, session_summary: 'a summary', ...(o.title ? { generated_title: o.title } : {}), created_at: iso(2 * DAY), updated_at: iso(DAY), num_messages: 9, num_chat_messages: 5, ...(o.hidden ? { hidden: true } : {}),
  }));
}

/** A pi session started by hand, under the folder pi names after its own. */
function piByHand(folder: string, n: number): void {
  const dir = path.join(home, '.pi', 'agent', 'sessions', `--${folder.replace(/^[/\\]/, '').replace(/[/\\:]/g, '-')}--`);
  fs.mkdirSync(dir, { recursive: true });
  const said = (role: string, content: unknown) => line({ type: 'message', timestamp: iso(DAY), message: { role, ...(role === 'assistant' ? { stopReason: 'stop' } : {}), content } });
  fs.writeFileSync(path.join(dir, `2026-12-10_${id(n)}.jsonl`), line({ type: 'session', version: 3, id: id(n), timestamp: iso(DAY), cwd: folder }) + said('user', 'pi, by hand') + said('assistant', [{ type: 'text', text: 'looked' }]));
}

function agy(n: number): void {
  const dir = path.join(home, '.gemini', 'antigravity-cli', 'brain', id(n), '.system_generated', 'logs');
  fs.mkdirSync(dir, { recursive: true });
  const step = (o: object) => line({ created_at: '2026-12-10T10:00:00Z', ...o });
  fs.writeFileSync(path.join(dir, 'transcript.jsonl'), step({ source: 'USER_EXPLICIT', type: 'USER_INPUT', content: '<USER_REQUEST>\nagy, look\n</USER_REQUEST>\n<ADDITIONAL_METADATA>\nnot said\n</ADDITIONAL_METADATA>' })
    + step({ source: 'MODEL', type: 'RUN_COMMAND', content: 'ls' }) + step({ source: 'MODEL', type: 'PLANNER_RESPONSE', content: 'looked' }));
}

const openData = (name: string) => path.join(home, name);

describe('the sessions of every CLI', () => {
  it('17. each in the same shape, with its title, its number of messages and its agent', async () => {
    agents = [{ id: 'g1', name: 'Gravity', projectPath: alpha, provider: 'antigravity' }, { id: 'o1', name: 'Open', projectPath: alpha, provider: 'opencode' }];
    claude(alpha, 1, { title: 'By claude' });
    codex(alpha, 2, { name: 'By codex' });
    qwen(alpha, 3, { title: 'By qwen' });
    qwen(alpha, 4, { archived: true, ago: 9 * DAY });
    grokHosted(alpha, 5);
    grokDocumented(alpha, 6, { title: 'By grok' });
    piByHand(alpha, 7);
    agy(8);
    const one = opencodeOne(openData('opencode.db'));
    one.session({ id: 'ses_one00000', directory: alpha, title: 'By opencode', at: NOW - DAY });
    one.say('ses_one00000', [['user', 'open, look'], ['assistant', 'looked']]);
    one.close();
    const kilo = opencodeOne(openData('kilo.db'));
    kilo.session({ id: 'ses_kilo0000', directory: alpha, title: 'By kilo', at: NOW - DAY });
    kilo.say('ses_kilo0000', [['user', 'kilo, look'], ['assistant', 'looked']]);
    kilo.close();
    const r = await sessions({ held: () => [{ agentId: 'g1', sessionIds: [id(8)] }, { agentId: 'o1', sessionIds: [opencodeUuidOf('ses_one00000')!] }] }).list({ projectPath: alpha });
    const by = Object.fromEntries(r.sessions.map(s => [s.key, s]));
    expect(Object.fromEntries(Object.entries(by).map(([key, s]) => [key, [s.title, s.messages, s.agent?.name ?? null]]))).toEqual({
      [`claude:${id(1)}`]: ['By claude', 2, null],
      [`codex:${id(2)}`]: ['By codex', 2, null],
      [`qwen-code:${id(3)}`]: ['By qwen', 2, null],
      [`qwen-code:${id(4)}`]: ['qwen, look', 2, null],
      [`grok:${id(5)}`]: ['grok, look', 2, null],
      // Its own record says how many messages, tool calls among them: not what the others count.
      [`grok:${id(6)}`]: ['By grok', null, null],
      [`pi:${id(7)}`]: ['pi, by hand', 2, null],
      [`antigravity:${id(8)}`]: ['agy, look', 2, 'Gravity'],
      'opencode:ses_one00000': ['By opencode', 2, 'Open'],
      'kilo:ses_kilo0000': ['By kilo', 2, null],
    });
    for (const s of r.sessions) expect(Object.keys(s).sort(), s.key).toEqual(['agent', 'key', 'lastActiveAt', 'messages', 'projectPath', 'provider', 'title']);
    expect(r.counting).toBeUndefined();
    expect(r.unread).toEqual([]);
    expect(Object.fromEntries((r.byProvider ?? []).map(p => [p.provider, p.count]))).toEqual({ claude: 1, codex: 1, 'qwen-code': 2, grok: 2, pi: 1, antigravity: 1, opencode: 1, kilo: 1 });
  });

  it('17. what was said in each can be read, but for the ones whose record Tars does not read', async () => {
    agents = [{ id: 'g1', name: 'Gravity', projectPath: alpha, provider: 'antigravity' }];
    qwen(alpha, 3); grokHosted(alpha, 5); grokDocumented(alpha, 6); piByHand(alpha, 7); agy(8);
    const two = opencodeTwo(openData('opencode.db'));
    two.session({ id: 'ses_two00000', directory: alpha, title: null, at: NOW - DAY });
    two.say('ses_two00000', [['user', 'open, look'], ['assistant', 'looked']]);
    two.close();
    const s = sessions({ held: () => [{ agentId: 'g1', sessionIds: [id(8)] }] });
    for (const [key, first] of [[`qwen-code:${id(3)}`, 'qwen, look'], [`grok:${id(5)}`, 'grok, look'], [`pi:${id(7)}`, 'pi, by hand'], [`antigravity:${id(8)}`, 'agy, look'], ['opencode:ses_two00000', 'open, look']]) {
      const r = await s.read({ key });
      expect(r, key).toMatchObject({ success: true, total: 2, session: { title: first }, messages: [{ who: 'you', text: first }, { who: 'agent', text: 'looked' }] });
    }
    expect(await s.read({ key: `grok:${id(6)}` })).toMatchObject({ success: false, code: 'unreadable', error: expect.stringContaining('Grok') });
  });

  it('24. no subagent, no one-shot run, no hidden session', async () => {
    const db = opencodeOne(openData('opencode.db'));
    db.session({ id: 'ses_parent00', directory: alpha, title: 'Mine', at: 2 });
    db.session({ id: 'ses_child000', directory: alpha, title: 'A subagent', at: 3, parent: 'ses_parent00' });
    db.close();
    codex(alpha, 1, { source: 'exec' });
    codex(alpha, 2, { source: { subagent: 'review' } });
    grokDocumented(alpha, 3, { hidden: true });
    expect((await sessions().list()).sessions.map(s => s.key)).toEqual(['opencode:ses_parent00']);
  });

  it('17. OpenCode\'s header names its agent, whoever holds the session now', async () => {
    agents = [{ id: 'agent-3', name: 'Open', projectPath: alpha, provider: 'opencode' }];
    const db = opencodeOne(openData('opencode.db'));
    db.session({ id: 'ses_one00000', directory: alpha, title: 'New session', at: 2 });
    db.say('ses_one00000', [['user', `[Tars: you are agent "Open" (id agent-3), worker of project ${alpha}.]\n\nwrite the page`]]);
    db.close();
    expect((await sessions().list()).sessions[0]).toMatchObject({ agent: { id: 'agent-3', name: 'Open' }, messages: 1 });
  });

  it('10, 17. a database that is not one is said, and the others answer', async () => {
    claude(alpha, 1);
    fs.writeFileSync(openData('kilo.db'), 'not a database, by far: long enough to hold a header of a hundred bytes or more, and some more after it.');
    const r = await sessions().list();
    expect(r.sessions.map(s => s.provider)).toEqual(['claude']);
    expect(r.unread).toEqual([{ provider: 'kilo', error: expect.stringContaining('Kilo') }]);
    expect(r.unread[0].error).not.toContain(home);
  });

  it('23. what Tars cannot read is named, where somebody uses it', async () => {
    claude(alpha, 1);
    expect((await sessions().list()).notRead).toBeUndefined();
    agents = [{ id: 'a1', name: 'Amp', projectPath: beta, provider: 'amp' }];
    expect((await sessions().list({ projectPath: alpha })).notRead).toBeUndefined();
    expect((await sessions().list({ projectPath: beta })).notRead).toEqual([{ provider: 'amp' }]);
    agents = [{ id: 'g1', name: 'Gravity', projectPath: alpha, provider: 'antigravity' }];
    ampHere = true;
    agy(8);
    const held = { held: () => [{ agentId: 'g1', sessionIds: [id(8)] }] };
    expect((await sessions(held).list({ projectPath: alpha })).notRead).toEqual([{ provider: 'amp' }]);
    // One opened by hand: nothing says which folder it was in.
    agy(9);
    expect((await sessions(held).list({ projectPath: alpha })).notRead).toEqual([{ provider: 'amp' }, { provider: 'antigravity', byHand: true }]);
  });

  it('25. the number for each CLI is of all that match, whatever was sent', async () => {
    for (let n = 1; n <= 12; n++) claude(alpha, n, { title: 'One' });
    codex(alpha, 20, { name: 'One' });
    const r = await sessions().list({ projectPath: alpha, limit: 3 });
    expect(r).toMatchObject({ total: 13, byProvider: [{ provider: 'claude', count: 12 }, { provider: 'codex', count: 1 }] });
    expect(r.sessions).toHaveLength(3);
  });
});

describe('what it costs', () => {
  const indexFile = () => path.join(home, 'private', 'sessions-index.json');
  const foldersFile = () => path.join(home, 'private', 'session-folders.json');
  const kept = (over: Partial<ProjectSessionsDeps> = {}) => sessions({ indexFile: indexFile(), foldersFile: foldersFile(), ...over });
  const long = (n: number) => ({ extra: Array.from({ length: n }, (_, i) => answered('y'.repeat(500), 5000, `f${i}`)).join('') });

  it('18. nothing is read before a page asks, nor by the list of projects', async () => {
    claude(alpha, 1); qwen(beta, 2);
    const reads = vi.spyOn(fs.promises, 'open');
    const s = kept();
    expect(await s.foundFolders()).toEqual([]);
    await s.idle();
    expect(s.stats()).toMatchObject({ bytes: 0, rows: 0 });
    expect(reads).not.toHaveBeenCalled();
  });

  it('19. a project\'s page opens no transcript of another, and only the start of a file whose name does not say its folder', async () => {
    const other = path.join(home, 'work', 'other');
    fs.mkdirSync(other, { recursive: true });
    claude(alpha, 1);
    for (let n = 2; n < 12; n++) claude(beta, n, long(600));
    for (let n = 20; n < 30; n++) codex(other, n);
    const s = sessions();
    await s.list({ projectPath: alpha });
    await s.idle();
    expect(s.stats().bytes).toBeLessThan(60_000);
  });

  it('20. what has not changed is not read again, after a restart either; what has is', async () => {
    const file = claude(alpha, 1, { title: 'One', ...long(600) });
    codex(alpha, 2, { name: 'Two' });
    qwen(alpha, 3, { title: 'Three' });
    const db = opencodeOne(openData('opencode.db'));
    db.session({ id: 'ses_one00000', directory: alpha, title: 'Four', at: NOW - DAY });
    db.say('ses_one00000', [['user', 'open, look']]);
    db.close();
    const first = kept();
    const before = await first.list();
    expect(before.sessions).toHaveLength(4);
    await first.idle();

    const second = kept();
    expect(await second.list()).toEqual(before);
    await second.idle();
    expect(second.stats()).toMatchObject({ bytes: 0, rows: 0 });

    fs.appendFileSync(file, said('one more', 0, 'u9'));
    const again = opencodeOne(openData('opencode.db'));
    again.session({ id: 'ses_two00000', directory: alpha, title: 'Five', at: NOW });
    again.close();
    const third = kept();
    const after = await third.list();
    expect(after.sessions.find(s => s.key === `claude:${id(1)}`)?.messages).toBe(603);
    expect(after.sessions.map(s => s.title)).toContain('Five');
    // Its two ends, and what it gained: never the whole of it.
    expect(third.stats().bytes).toBeLessThan(fs.statSync(file).size);
  });

  it('20. a transcript that has gone is no longer listed', async () => {
    const file = claude(alpha, 1);
    claude(alpha, 2); codex(alpha, 3);
    const first = kept();
    await first.list();
    await first.idle();
    fs.rmSync(file);
    fs.rmSync(path.join(home, '.codex', 'sessions'), { recursive: true });
    expect((await kept().list()).sessions.map(s => s.key)).toEqual([`claude:${id(2)}`]);
  });

  it('21. it answers at once with what it has, says it goes on, then gives the rest', async () => {
    for (let n = 1; n <= 40; n++) claude(alpha, n, { ago: n * DAY });
    const s = kept({ waitMs: 0 });
    expect(await s.list({ projectPath: alpha })).toMatchObject({ reading: true });
    await s.idle();
    const r = await s.list({ projectPath: alpha });
    expect(r.reading).toBeUndefined();
    expect(r.total).toBe(40);
  });

  it('21. the newest first', async () => {
    for (let n = 1; n <= 30; n++) claude(alpha, n, { ago: ((n * 7) % 31) * DAY });
    const opened: string[] = [];
    const real = fs.promises.open;
    vi.spyOn(fs.promises, 'open').mockImplementation(((file: string, ...rest: unknown[]) => { opened.push(path.basename(file)); return (real as (...a: unknown[]) => unknown)(file, ...rest); }) as never);
    await sessions().list({ projectPath: alpha, limit: 1 });
    const order = opened.filter((name, i) => opened.indexOf(name) === i).map(name => (Number(name.slice(-8, -6)) * 7) % 31);
    expect(order).toHaveLength(30);
    expect(order).toEqual([...order].sort((a, b) => a - b));
  });

  it('13. only as many messages are counted as were asked for', async () => {
    for (let n = 1; n <= 6; n++) claude(alpha, n, { ago: n * DAY });
    const r = await sessions().list({ projectPath: alpha, count: 2 });
    expect(r.sessions.map(s => s.messages)).toEqual([2, 2, null, null, null, null]);
    expect(r.counting).toBeUndefined();
  });

  it('22. what is kept holds no secret, and no word of a session outside Tars\'s projects', async () => {
    const other = path.join(home, 'work', 'other');
    fs.mkdirSync(other, { recursive: true });
    secrets = ['hunter2-of-the-user'];
    claude(alpha, 1, { title: `Rotate ${FAKE_KEY} with hunter2-of-the-user` });
    codex(other, 2);
    const db = opencodeOne(openData('opencode.db'));
    db.session({ id: 'ses_one00000', directory: other, title: 'Private matters', at: NOW });
    db.close();
    const s = kept();
    await s.list();
    await s.idle();
    const text = fs.readFileSync(indexFile(), 'utf8');
    expect(text).toContain('Rotate');
    expect(text).not.toMatch(/hunter2|sk-ant|fix the build|Private matters/);
    if (process.platform !== 'win32') expect(fs.statSync(indexFile()).mode & 0o077).toBe(0);
    // Taken off Tars, its words go at the next reading.
    removed = [alpha];
    claude(beta, 5);
    const later = kept();
    await later.list();
    await later.idle();
    expect(fs.readFileSync(indexFile(), 'utf8')).not.toContain('Rotate');
  });

  it.each(['', '{', '[]', '{"v":1,"files":7,"bases":{}}', '{"v":1,"files":[null,{"file":3}],"bases":[{"file":1}]}', '{"v":99,"files":[]}'])('22. a kept file that is damaged is read anew: %s', async text => {
    claude(alpha, 1);
    fs.mkdirSync(path.dirname(indexFile()), { recursive: true });
    fs.writeFileSync(indexFile(), text);
    fs.writeFileSync(foldersFile(), text);
    const s = kept();
    expect(await s.foundFolders()).toEqual([]);
    expect((await s.list()).total).toBe(1);
  });

  it('26. the folders another CLI than Claude Code worked in are found, newest first, once a page has read them', async () => {
    const made = (name: string) => { const p = path.join(home, 'work', name); fs.mkdirSync(p, { recursive: true }); return p; };
    codex(made('by-codex'), 1, { ago: 2 * DAY });
    codex(made('one-shot'), 2, { source: 'exec' });
    qwen(made('by-qwen'), 3, { ago: 3 * DAY });
    piByHand(made('by-pi'), 4);
    grokDocumented(made('by-grok'), 5);
    claude(made('by-claude'), 6);
    codex(path.join(made('by-codex'), '.worktrees', 'x'), 7);
    codex(made('an-agents-worktree'), 8);
    agents = [{ id: 'a', name: 'A', projectPath: alpha, worktreePath: made('an-agents-worktree') }];
    const db = opencodeTwo(openData('opencode.db'));
    db.session({ id: 'ses_two00000', directory: made('by-opencode'), title: 'x', at: NOW - 9 * DAY });
    db.close();
    const s = kept();
    await s.last();
    await s.idle();
    // After a restart too, from its own small file.
    for (const from of [s, kept()]) {
      const found = (await from.foundFolders()).map(f => path.basename(f.path));
      expect([...found].sort()).toEqual(['by-codex', 'by-grok', 'by-opencode', 'by-pi', 'by-qwen']);
      expect(found[found.length - 1]).toBe('by-opencode');
    }
  });

  it('27. the last date of each project, from the start of a few files', async () => {
    for (let n = 1; n <= 20; n++) claude(alpha, n, { ago: n * DAY, ...long(400) });
    codex(beta, 30, { ago: 3 * DAY });
    const s = sessions();
    const r = await s.last();
    expect(r.reading).toBeUndefined();
    expect(Object.fromEntries(r.projects.map(p => [p.projectPath, p.lastActiveAt]))).toMatchObject({ [alpha]: iso(DAY) });
    expect(r.projects.map(p => p.projectPath).sort()).toEqual([alpha, beta]);
    expect(s.stats().bytes).toBeLessThan(80_000);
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

  it('28. a project whose folder was moved keeps the sessions of where it was', async () => {
    const was = path.join(home, 'before', 'alpha');
    codex(was, 1);
    codex(path.join(was, '.worktrees', 'fix'), 2);
    codex(`${was}-2`, 3);
    claude(was, 4);
    const formerPaths = (p: string) => (p === alpha ? [was] : []);
    const { sessions: rows } = await sessions({ formerPaths }).list({ projectPath: alpha });
    expect(rows.map(r => r.projectPath)).toEqual([alpha, alpha, alpha]);
    expect((await sessions().list({ projectPath: alpha })).total).toBe(0);
    // Another project is there now: they are its own.
    codex(beta, 5);
    expect((await sessions({ formerPaths: p => (p === alpha ? [beta] : []) }).list({ projectPath: beta })).total).toBe(1);
  });

  it('a transcript that has gone since it was listed says so', async () => {
    const file = claude(alpha, 1);
    const s = sessions();
    await s.list();
    fs.rmSync(file);
    expect(await s.read({ key: `claude:${id(1)}` })).toMatchObject({ success: false, code: expect.stringMatching(/not-found|unreadable/) });
  });
});

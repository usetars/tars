import { describe, it, expect } from 'vitest';
import { agentLine, ago, searchRows, sidebarList } from '../../src/lib/sidebar-rows';
import type { AgentStatus, ChatView } from '../../src/types/electron';

/**
 * What the 3.0.0 sidebar lists, from the chats' records and the fleet (src/lib/sidebar-rows.ts). Frames: 4.01 to 4.03,
 * 4.47 and 4.55 of design/b/shell-home.pen. Written before the code. How it can fail:
 * 1. a project's orchestrator shows twice, once as itself and once as its chat Main, or Main keeps its record's name;
 * 2. a Main the user renamed loses the user's title;
 * 3. the agent that runs a chat shows beside it as one more agent;
 * 4. an agent, or a project that has only agents, is nowhere;
 * 5. rows move about while agents work: the order is not the orchestrator, the agents awake as the fleet has them, the
 *    chats, then what sleeps or is stopped;
 * 6. a snoozed, settled or pinned chat stays in its project too, or is counted there;
 * 7. a project the user added, with nothing in it, is missing; one that only the disk knows is there;
 * 8. two projects of the same name are merged;
 * 9. an agent that waits, works, fails, wakes, sleeps or is stopped reads as another state, or a rest gives no time;
 * 10. an agent on an API key reads as its provider and not as claude, the CLI it runs on;
 * 11. an agent with no model, or no branch, prints "undefined", "Default" or an empty dot: the frames (4.01) say nothing;
 * 12. a search misses a chat put away, or matches nothing on the project's name, or is thrown by case or spaces;
 * 13. a date that does not parse prints NaN;
 * 14. a chat put away hides that it asks something: a permission or a question is said whichever chat it is in;
 * 15. a project taken off Tars, or hidden from the sidebar, is still a group there, for its settled chats or for the
 *     agents it left; or its settled chats, which can still be read, are gone with it.
 */

const NOW = Date.parse('2026-12-22T10:00:00.000Z');
const before = (minutes: number) => new Date(NOW - minutes * 60_000).toISOString();

const agent = (o: Partial<AgentStatus>): AgentStatus => ({
  id: 'a', name: 'A', status: 'idle', provider: 'claude', role: 'worker', projectPath: '/p/atlas', skills: [], output: [],
  createdAt: before(900), lastActivity: before(1), restSince: before(12), ...o,
} as AgentStatus);

const chat = (o: Partial<ChatView>): ChatView => ({
  id: 'c', projectPath: '/p/atlas', number: 2, title: 'Release notes', titleSource: 'user', runnerId: null, sessionIds: [],
  pinned: false, snoozedUntil: null, settledAt: null, inbox: false, createdAt: before(900), updatedAt: before(60),
  lastActivityAt: before(60), runner: null, ...o,
} as ChatView);

const runner = (a: AgentStatus): ChatView['runner'] => ({
  id: a.id, name: a.name ?? '', status: a.status, waking: false, live: true, lastActivity: a.lastActivity, permissionAsk: null,
});
const orion = agent({ id: 'orion', name: 'Orion', role: 'orchestrator', status: 'running', model: 'claude-opus-5-5' });
const main = chat({ id: 'main', number: 1, title: 'Main', runnerId: 'orion', runner: runner(orion) });

const list = (chats: ChatView[], agents: AgentStatus[], added: string[] = []) => sidebarList({ chats, agents, added, now: NOW });
const titles = (rows: Array<{ title: string }>) => rows.map(row => row.title);

describe('sidebarList', () => {
  it('shows an orchestrator and its chat Main as one row, under the orchestrator\'s name, which opens the chat (1)', () => {
    const { projects } = list([main], [orion]);
    expect(projects).toHaveLength(1);
    expect(titles(projects[0].rows)).toEqual(['Orion']);
    expect(projects[0].rows[0]).toMatchObject({ kind: 'chat', state: 'working', word: 'working', sub: 'claude · Opus 5.5' });
  });

  it('keeps the title a user gave Main, and Main\'s own when nobody runs it (1, 2)', () => {
    expect(titles(list([{ ...main, title: 'Planning' }], [orion]).projects[0].rows)).toEqual(['Planning']);
    expect(titles(list([{ ...main, runner: null, runnerId: null }], []).projects[0].rows)).toEqual(['Main']);
  });

  it('shows the agent that runs a chat only as that chat, with its model (3)', () => {
    const r = agent({ id: 'r', name: 'Release notes runner', kind: 'chat', chatId: 'c', status: 'waiting', restSince: undefined, model: 'claude-opus-5-5' });
    const { projects } = list([chat({ runnerId: 'r', runner: runner(r) })], [r]);
    expect(titles(projects[0].rows)).toEqual(['Release notes']);
    expect(projects[0].rows[0]).toMatchObject({ sub: 'chat · Opus 5.5', state: 'asks', word: 'asks you' });
    expect(list([chat({})], []).projects[0].rows[0].sub).toBe('chat');
    expect(list([chat({ runnerId: 'r', runner: runner(r) })], [{ ...r, model: undefined }]).projects[0].rows[0].sub).toBe('chat');
  });

  it('orders a project and keeps that order while its agents work (4, 5)', () => {
    const agents = [
      agent({ id: 'qa', name: 'QA', status: 'asleep' }), agent({ id: 'fe', name: 'Frontend', status: 'waiting' }),
      agent({ id: 'be', name: 'Backend', status: 'error' }), agent({ id: 'old', name: 'Old', status: 'stopped' }), orion,
    ];
    const chats = [chat({ id: 'c2', title: 'Older', lastActivityAt: before(90) }), chat({ id: 'c3', number: 3, title: 'Newer', lastActivityAt: before(5) }), main];
    const order = ['Orion', 'Frontend', 'Backend', 'Newer', 'Older', 'QA', 'Old'];
    expect(titles(list(chats, agents).projects[0].rows)).toEqual(order);
    const later = agents.map(a => (a.id === 'be' ? { ...a, lastActivity: before(0), status: 'running' as const } : a));
    expect(titles(list(chats, later).projects[0].rows)).toEqual(order);
  });

  it('puts a snoozed, a settled and a pinned chat in one place each, by project and number (6)', () => {
    const got = list([
      chat({ id: 's', number: 3, title: 'Cleanup', snoozedUntil: new Date(NOW + 3_600_000).toISOString() }),
      chat({ id: 'd', number: 4, title: 'Done', settledAt: before(5) }), chat({ id: 'p', number: 5, title: 'Kept', pinned: true }), main,
    ], [orion]);
    expect(titles(got.projects[0].rows)).toEqual(['Orion']);
    expect([titles(got.snoozed), titles(got.settled), titles(got.pinned)]).toEqual([['Cleanup'], ['Done'], ['Kept']]);
    expect([got.snoozed[0].sub, got.settled[0].sub, got.pinned[0].sub]).toEqual(['atlas #3', 'atlas #4', 'atlas #5']);
    expect(got.snoozed[0].word).toMatch(/^until /);
    expect(got.snoozed[0].state).toBe('rest');
  });

  it('says that a snoozed or a settled chat asks something, and not that it works (14)', () => {
    const r = agent({ id: 'r', kind: 'chat', chatId: 'c', status: 'waiting', restSince: undefined });
    const away = (o: Partial<ChatView>, a: AgentStatus) => {
      const got = list([chat({ runnerId: 'r', runner: runner(a), ...o })], [a]);
      return [...got.snoozed, ...got.settled].map(row => [row.state, row.word]);
    };
    const later = new Date(NOW + 3_600_000).toISOString();
    expect(away({ snoozedUntil: later }, r)).toEqual([['asks', 'asks you']]);
    expect(away({ settledAt: before(5) }, r)).toEqual([['asks', 'asks you']]);
    expect(away({ settledAt: before(5) }, { ...r, status: 'running' })).toEqual([['rest', '1h']]);
  });

  it('says that a chat wakes when the fleet does not know its runner (9)', () => {
    const [row] = list([chat({ runnerId: 'r', runner: { ...runner(agent({ id: 'r' }))!, waking: true } })], []).projects[0].rows;
    expect([row.state, row.word]).toEqual(['waking', 'waking']);
  });

  it('lists projects by name: those with an agent or a chat, even one put away, and those the user added (4, 7, 8)', () => {
    const got = list(
      [chat({ projectPath: '/p/pier', settledAt: before(5) })],
      [agent({ projectPath: '/q/atlas' }), agent({ id: 'b', projectPath: '/p/atlas' })],
      ['/p/new', '/p/atlas/'],
    );
    expect(got.projects.map(p => [p.path, p.name, p.rows.length])).toEqual([
      ['/p/atlas', 'atlas', 1], ['/q/atlas', 'atlas', 1], ['/p/new', 'new', 0], ['/p/pier', 'pier', 0],
    ]);
    expect(got.projects.map(p => p.empty)).toEqual([null, null, 'No chats yet.', 'No chats in pier.']);
  });

  it('reads each state, and the time of a rest (9, 13)', () => {
    const read = (o: Partial<AgentStatus>) => { const [r] = list([], [agent(o)]).projects[0].rows; return [r.state, r.word]; };
    expect(read({ status: 'running' })).toEqual(['working', 'working']);
    expect(read({ status: 'waiting', restSince: undefined })).toEqual(['asks', 'asks you']);
    expect(read({ status: 'waiting' })).toEqual(['rest', '12m']);
    expect(read({ status: 'error' })).toEqual(['error', 'error']);
    expect(read({ status: 'asleep' })).toEqual(['asleep', 'asleep']);
    expect(read({ status: 'stopped' })).toEqual(['stopped', 'stopped']);
    expect(read({ status: 'running', waking: { by: 'you' } as unknown as AgentStatus['waking'] })).toEqual(['waking', 'waking']);
    expect(read({ status: 'completed' })).toEqual(['rest', '12m']);
    expect(read({ status: 'idle', restSince: undefined, statusSince: before(150) })).toEqual(['rest', '2h']);
    expect(read({ status: 'idle', restSince: 'soon', statusSince: undefined })).toEqual(['rest', '']);
  });
});

describe('a project left out of the sidebar', () => {
  const settled = chat({ id: 'done', title: 'Old plan', settledAt: before(5) });
  const other = agent({ id: 'fe', name: 'Frontend', projectPath: '/p/pier' });
  const left = (without: string[]) => sidebarList({ chats: [settled], agents: [agent({ status: 'stopped' }), other], added: ['/p/atlas'], without, now: NOW });

  it('has no group, however its path is written, and keeps its settled chats (15)', () => {
    expect(titles(left([]).projects.map(project => ({ title: project.name })))).toEqual(['atlas', 'pier']);
    const list = left(['/p/atlas/']);
    expect(list.projects.map(project => project.name)).toEqual(['pier']);
    expect(titles(list.settled)).toEqual(['Old plan']);
  });
});

describe('agentLine', () => {
  it('names the CLI, the model and the branch, and leaves out what it does not know (10, 11)', () => {
    expect(agentLine(agent({ model: 'claude-sonnet-5', branchName: 'inbox' }))).toBe('claude · Sonnet 5 · inbox');
    expect(agentLine(agent({ provider: 'codex', model: 'gpt-5.3' }))).toBe('codex · gpt-5.3');
    expect(agentLine(agent({ provider: 'opencode' }))).toBe('opencode');
    expect(agentLine(agent({ provider: 'opencode', branchName: 'docs' }))).toBe('opencode · docs');
    expect(agentLine(agent({ provider: 'deepseek', model: 'deepseek/deepseek-r1' }))).toBe('claude · DeepSeek R1');
    expect(agentLine(agent({ provider: undefined }))).toBe('claude');
  });
});

describe('ago', () => {
  it('counts in the largest unit, now under a minute, and says nothing of no date (13)', () => {
    expect([ago(before(0), NOW), ago(before(2), NOW), ago(before(125), NOW), ago(before(1500), NOW)]).toEqual(['now', '2m', '2h', '1d']);
    expect([ago('soon', NOW), ago(undefined, NOW), ago(before(-3), NOW)]).toEqual(['', '', 'now']);
  });
});

describe('searchRows', () => {
  const all = list([main, chat({ title: 'Inbox digest', settledAt: before(5) }), chat({ id: 'p', number: 8, title: 'Kept', pinned: true })],
    [orion, agent({ id: 'fe', name: 'Frontend', branchName: 'inbox' })]);

  it('finds a chat wherever it is, by its title, its line or its project, whatever the case (12)', () => {
    expect(titles(searchRows(all, ' INBOX '))).toEqual(['Frontend', 'Inbox digest']);
    expect(titles(searchRows(all, 'atlas'))).toEqual(['Kept', 'Orion', 'Frontend', 'Inbox digest']);
    expect(searchRows(all, 'nothing like it')).toEqual([]);
  });
});

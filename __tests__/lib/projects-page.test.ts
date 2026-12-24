import { describe, it, expect } from 'vitest';
import {
  activeTile, activeWords, agentsNote, chatsNote, chatsToSettle, fieldSays, folderGone, missingWords, notMovedWords, projectLines, projectsLine, notReadWords, removalLines, sessionClis, sessionsShown, sessionsTile, sessionTitle, teamSays, workWord,
  type ProjectLine, type ProjectsInput,
} from '../../src/lib/projects-page';
import { followed, willFollow } from '../../src/lib/conversations-follow';
import { cliWord } from '../../src/lib/sidebar-rows';
import type { AgentStatus, ChatView, ProjectSession } from '../../src/types/electron';

/**
 * What the Projects page and a project's page say (src/lib/projects-page.ts). Frames: 8.01 to 8.19 of
 * design/b/projects.pen. Written before the code. How it can fail:
 * 1. a project is listed twice for a slash at its end, or one with only agents, or only chats, is missing;
 * 2. a project taken off Tars is still listed, or a hidden one is gone, or is not last;
 * 3. the most recently active is not first, or a project climbs the list each time a terminal repaints;
 * 4. the line over the title counts the agents of a project that is not listed, or says "1 projects", or "0 hidden";
 * 5. an agent that runs a chat counts as a member, or its orchestrator counts as a chat and is not one of the rows;
 * 6. a pinned chat is missing from its project's chats, or one put away is there;
 * 7. "at work" counts who asks, who rests or who sleeps; a project where one only asks reads "at rest";
 * 8. a project with every agent stopped reads "at rest", and one with no agent anything but "none yet";
 * 9. a date reads in another day's words around midnight, prints NaN, or loses the year of an older one;
 * 10. the removal's window counts the chats already settled, says "1 agents", or a line about nothing;
 * 13. (8.14, 8.36) a project whose agent lost only its worktree reads as missing, or one nobody dated says a date; why its
 *     folder was not moved shows the whole home, two full stops, or a `~` in the middle of a name;
 * 11. an agent asleep says a sentence longer than its row, or hides why it could not wake;
 * 12. (8.07, 8.08) the project's sessions hide how many more there are, or the one that is open; a filter names two
 *     providers of one CLI twice, or is there for a single CLI; a session with no title has nothing to press.
 * 13. (BAC-1179) the tile of the sessions counts only the ones sent, or says a number before anything was read;
 * 14. a CLI whose sessions were not read is passed over in silence, or named twice; the removal does not say that a
 *     chat put in Settled is there to be read only;
 * 15. a project with no agent whose folder is gone is not listed, or its page looks fine; the page goes on saying it is
 *     missing, on an agent's old word, once the disk says it is there;
 * 16. every agent of a project whose folder is missing says so again, in red, in place of when; or one that still works,
 *     or asks, no longer says it;
 * 17. conversations are said to follow for a CLI where nobody saw one resumed from the new folder; agents are, where
 *     there is none; a removal says that a folder that is gone stays on the disk;
 * 18. a folder gone today is missing since a date, not since an hour; or one gone yesterday since an hour alone;
 * 19. (8.41) an agent at rest in a project whose folder is missing says when the folder went, which the page says above,
 *     or since when it sleeps, and not when it was last active;
 * 20. (8.42, 8.43) where the conversations of no CLI of the project are known to follow, the CLIs are listed one by one;
 *     or where only some are, those that may start over are not named;
 * 21. (8.41, 8.44) where one works, asks or fails, those stopped are not counted beside it; or they are where all the
 *     others rest;
 * 22. (8.48) a chat put away whose agent holds back the project's folder has no row, and nothing on the page stops it; or it
 *     has one with nothing open, with the folder there, or for an agent already in the team; or it counts as an open chat;
 * 23. (8.49, 8.52) the row of an agent at rest does not say that text is left in its field, which holds the folder back; or
 *     says anything of it where Tars cannot follow the field, with the folder there, or of one that works or asks;
 * 24. (8.51) an agent of a project inside a missing folder, or of a worktree in it, holds the folder back and is not on its
 *     page; or it is there with the folder there, or for a neighbour whose name starts the same; or it counts in the team;
 *     or one that only runs a chat is there with nothing open, or under a name the refusal does not use.
 */

// In the window's own time, as the page reads it.
const NOW = new Date(2026, 11, 10, 10, 49);
const at = (day: number, hour: number, minute: number, month = 11, year = 2026) => new Date(year, month, day, hour, minute).toISOString();
const ATLAS = '/Users/x/projects/atlas-api';
const PIER = '/Users/x/notes/pier-notes';

const agent = (o: Partial<AgentStatus>): AgentStatus => ({
  id: 'a', name: 'Backend', status: 'idle', provider: 'claude', role: 'worker', projectPath: ATLAS, skills: [], output: [],
  createdAt: at(1, 9, 0), lastActivity: at(10, 8, 0), restSince: at(10, 8, 0), ...o,
} as AgentStatus);
const chat = (o: Partial<ChatView>): ChatView => ({
  id: 'c', projectPath: ATLAS, number: 2, title: 'Release notes', titleSource: 'user', runnerId: null, sessionIds: [],
  pinned: false, snoozedUntil: null, settledAt: null, inbox: false, createdAt: at(1, 9, 0), updatedAt: at(1, 9, 0),
  lastActivityAt: at(10, 7, 0), runner: null, ...o,
} as ChatView);
const orion = agent({ id: 'orion', name: 'Orion', role: 'orchestrator' });
const main = chat({ id: 'main', number: 1, title: 'Main', runnerId: 'orion', runner: { id: 'orion', name: 'Orion', status: 'idle', waking: false, live: true, lastActivity: at(10, 8, 0), permissionAsk: null } });

const lines = (o: Partial<ProjectsInput>): ProjectLine[] => projectLines({
  known: [], seen: [], agents: [], chats: [], prefs: { hidden: [], removed: [], defaultPath: '' }, now: NOW.getTime(), ...o,
});
const names = (list: ProjectLine[]) => list.map(line => line.name);

describe('projectLines', () => {
  it('lists each folder once, whoever knows it (1)', () => {
    const list = lines({
      known: [{ path: `${ATLAS}/`, custom: true }],
      agents: [agent({}), agent({ id: 'b', projectPath: '/w/harbor' })],
      chats: [main, chat({ id: 'p', projectPath: PIER })],
      seen: [{ path: ATLAS, lastActivity: new Date(at(9, 9, 0)) }],
    });
    expect(names(list).sort()).toEqual(['atlas-api', 'harbor', 'pier-notes']);
    expect(list.find(line => line.name === 'atlas-api')).toMatchObject({ path: ATLAS, added: true });
    expect(list.find(line => line.name === 'harbor')).toMatchObject({ added: false });
  });

  it('leaves out what was removed, and puts what is hidden last (2)', () => {
    const list = lines({
      known: [{ path: '/w/old', custom: true }, { path: PIER, custom: true }, { path: '/w/gone' }],
      agents: [agent({ projectPath: '/w/old', restSince: at(10, 10, 48) })],
      chats: [chat({ projectPath: '/w/gone', settledAt: at(10, 9, 0) })],
      prefs: { hidden: ['/w/old/'], removed: ['/w/gone/'], defaultPath: PIER },
    });
    expect(names(list)).toEqual(['pier-notes', 'old']);
    expect(list.map(line => [line.hidden, line.isDefault])).toEqual([[false, true], [true, false]]);
  });

  it('puts the most recently active first, by its turns and not by what its terminals print (3)', () => {
    const work = (id: string, projectPath: string, since: string, printed: string) => agent({ id, projectPath, status: 'running', restSince: undefined, statusSince: since, lastActivity: printed });
    const one = work('1', '/w/one', at(10, 10, 40), at(10, 10, 41));
    const two = work('2', '/w/two', at(10, 10, 30), at(10, 10, 48));
    const list = lines({ agents: [two, one] });
    expect(names(list)).toEqual(['one', 'two']);
    expect(list.map(line => line.activeAt)).toEqual([Date.parse(at(10, 10, 41)), Date.parse(at(10, 10, 48))]);
    expect(names(lines({ known: [{ path: '/w/b' }, { path: '/w/a' }], agents: [one] }))).toEqual(['one', 'a', 'b']);
  });

  it('counts its members and its chats as the sidebar lists them (5, 6)', () => {
    const runner = agent({ id: 'r', name: 'Release notes', kind: 'chat' });
    const [atlas] = lines({
      agents: [agent({ id: 'fe', name: 'Frontend' }), orion, runner],
      chats: [
        main,
        chat({ id: 'pin', title: 'Plan', pinned: true }),
        chat({ id: 'open', number: 3, runnerId: 'r', runner: { ...main.runner!, id: 'r' } }),
        chat({ id: 'later', snoozedUntil: at(12, 9, 0) }),
        chat({ id: 'done', settledAt: at(9, 9, 0), pinned: true }),
      ],
    });
    expect(atlas.team.map(member => member.name)).toEqual(['Orion', 'Frontend']);
    expect(atlas.chats.map(row => row.title)).toEqual(['Orion', 'Frontend', 'Plan', 'Release notes']);
    expect([atlas.snoozed, atlas.settled]).toEqual([1, 1]);
  });
});

describe('the chats put away that hold back a missing folder (22)', () => {
  const runner = (o: Partial<AgentStatus>) => agent({ id: 'r', name: 'Orion · Plan', kind: 'chat', ptyId: 'pty-1', pathMissing: true, projectMissingSince: at(10, 10, 47), ...o });
  const held = (away: Partial<ChatView>, by: Partial<AgentStatus> = {}, missing = [ATLAS]) => {
    const [atlas] = lines({ missing, agents: [orion, runner(by)], chats: [main, chat({ id: 'away', title: 'Plan', runnerId: 'r', runner: { ...main.runner!, id: 'r' }, ...away })] });
    return { held: atlas.holding.map(row => row.title), open: atlas.chats.map(row => row.title) };
  };
  const snoozed = { snoozedUntil: at(12, 9, 0) };

  it('have a row, and count as no open chat', () => {
    expect(held(snoozed)).toEqual({ held: ['Plan'], open: ['Orion'] });
    expect(held({ settledAt: at(9, 9, 0) })).toEqual({ held: ['Plan'], open: ['Orion'] });
  });

  it('have none with nothing open, asleep, with the folder there, or when the chat is open', () => {
    expect(held(snoozed, { ptyId: undefined }).held).toEqual([]);
    expect(held(snoozed, { status: 'asleep' }).held).toEqual([]);
    expect(held(snoozed, { pathMissing: false, projectMissingSince: undefined }, []).held).toEqual([]);
    expect(held({})).toEqual({ held: [], open: ['Orion', 'Plan'] });
  });

  it('have none for an agent of the team, which has its own', () => {
    const [atlas] = lines({ missing: [ATLAS], agents: [{ ...orion, ptyId: 'pty-2', pathMissing: true, projectMissingSince: at(10, 10, 47) }], chats: [chat({ ...main, ...snoozed })] });
    expect(atlas.holding).toEqual([]);
  });
});

describe('the projects inside a missing folder (24)', () => {
  const gone = { pathMissing: true, projectMissingSince: at(10, 10, 47) };
  const SITE = `${ATLAS}/site`;
  const inside = (agents: AgentStatus[], chats: ChatView[] = [], missing = [ATLAS, SITE]) => {
    const atlas = lines({ missing, agents: [{ ...orion, ...gone }, ...agents], chats }).find(line => line.path === ATLAS)!;
    return { inside: atlas.inside.map(one => [one.name, one.path, one.team.map(a => a.name)]), team: atlas.team.map(a => a.name) };
  };
  const writer = agent({ id: 'w', name: 'Site Writer', projectPath: `${SITE}/`, ...gone });

  it('have their agents on its page, by project, the orchestrator first, and none in its team', () => {
    const lead = agent({ id: 'l', name: 'Site Lead', role: 'orchestrator', projectPath: SITE, ...gone });
    const docs = agent({ id: 'd', name: 'Docs', projectPath: `${ATLAS}/docs`, ...gone });
    expect(inside([writer, lead, docs])).toEqual({ inside: [['docs', `${ATLAS}/docs`, ['Docs']], ['site', SITE, ['Site Lead', 'Site Writer']]], team: ['Orion'] });
    expect(lines({ missing: ['C:\\code\\atlas'], agents: [agent({ projectPath: 'C:\\code\\atlas' }), agent({ id: 'w', projectPath: 'C:\\code\\atlas\\site' })] })
      .find(line => line.path === 'C:\\code\\atlas')!.inside).toHaveLength(1);
  });

  it('have none with the folder there, nor for a neighbour whose name starts the same', () => {
    expect(inside([agent({ id: 'w', projectPath: SITE })], [], []).inside).toEqual([]);
    expect(inside([agent({ id: 'n', projectPath: `${ATLAS}-two` })]).inside).toEqual([]);
  });

  it('so has another project\'s agent whose worktree is in it', () => {
    expect(inside([agent({ id: 'p', name: 'Pia', projectPath: PIER, worktreePath: `${ATLAS}/.worktrees/pia`, pathMissing: true })]).inside).toEqual([['pier-notes', PIER, ['Pia']]]);
  });

  it('name one that only runs a chat by its chat, for as long as its terminal is open', () => {
    const runner = agent({ id: 'r', name: 'Site Lead · Plan', kind: 'chat', projectPath: SITE, ptyId: 'pty-1', ...gone });
    const plan = chat({ id: 'plan', title: 'Plan', projectPath: SITE, runnerId: 'r', runner: { ...main.runner!, id: 'r' } });
    expect(inside([runner], [plan]).inside).toEqual([['site', SITE, ['Plan']]]);
    expect(inside([{ ...runner, ptyId: undefined }], [plan]).inside).toEqual([]);
  });
});

describe('text left in a field (23)', () => {
  const missing = { ptyId: 'pty-1', pathMissing: true, projectMissingSince: at(10, 10, 47) };

  it('is said on the row of an agent at rest whose folder is missing, once Tars is sure', () => {
    expect(fieldSays(agent({ ...missing, fieldText: 'text' }))).toBe('Text left in its field');
    expect(fieldSays(agent({ ...missing, fieldText: 'unsure' }))).toBeNull();
  });

  it('is not said with none, with the folder there, or of one that works or asks', () => {
    expect(fieldSays(agent(missing))).toBeNull();
    expect(fieldSays(agent({ fieldText: 'text' }))).toBeNull();
    expect(fieldSays(agent({ ...missing, fieldText: 'text', status: 'running' }))).toBeNull();
    expect(fieldSays(agent({ ...missing, fieldText: 'text', status: 'waiting', restSince: undefined }))).toBeNull();
  });
});

describe('what the lines say', () => {
  const counts = (...agents: Partial<AgentStatus>[]) => lines({ known: [{ path: ATLAS }], agents: agents.map((o, i) => agent({ id: `${i}`, ...o })) })[0].counts;
  const working: Partial<AgentStatus> = { status: 'running' };
  const asking: Partial<AgentStatus> = { status: 'waiting', restSince: undefined, waitingOn: { kind: 'question', text: 'Which one?' } as AgentStatus['waitingOn'] };

  it('counts projects, agents and hidden ones over the title (4)', () => {
    const list = lines({ known: [{ path: PIER }], agents: [orion, agent({ id: 'b' })], prefs: { hidden: [PIER], removed: [], defaultPath: '' } });
    expect(projectsLine(list)).toBe('2 projects · 2 agents · 1 hidden');
    expect(projectsLine(lines({ agents: [orion] }))).toBe('1 project · 1 agent');
    expect(projectsLine([])).toBe('0 projects');
  });

  it('says who works, else who asks, else that it rests (7)', () => {
    expect(workWord(counts(working, working, asking))).toEqual({ word: '2 at work', state: 'working' });
    expect(workWord(counts(asking, {}))).toEqual({ word: '1 asks you', state: 'asks' });
    expect(workWord(counts({ status: 'asleep' }, {}))).toEqual({ word: 'at rest', state: null });
    expect(workWord(counts())).toEqual({ word: 'at rest', state: null });
  });

  it('says it of a team, stopped and missing ones included (7, 8)', () => {
    expect(agentsNote(counts(working, working, asking, { status: 'asleep' }))).toBe('2 at work · 1 asks you');
    expect(agentsNote(counts({ status: 'stopped' }, { status: 'stopped' }))).toBe('2 stopped');
    expect(agentsNote(counts({ status: 'stopped' }, {}))).toBe('at rest');
    expect(agentsNote(counts({ status: 'error' }, working))).toBe('1 at work · 1 error');
    expect(agentsNote(counts(working, { status: 'stopped' }, { status: 'stopped' }, { status: 'stopped' }))).toBe('1 at work · 3 stopped');
    expect(agentsNote(counts(asking, { status: 'error' }, { status: 'stopped' }, {}))).toBe('1 asks you · 1 error · 1 stopped');
    expect(agentsNote(counts({ status: 'asleep' }, { status: 'asleep' }, { status: 'stopped' }))).toBe('at rest');
    expect(agentsNote(counts())).toBe('none yet');
  });

  it('says how many chats were put away (6, 8)', () => {
    expect(chatsNote({ open: 5, snoozed: 1, settled: 12 })).toBe('1 snoozed · 12 settled');
    expect(chatsNote({ open: 2, snoozed: 0, settled: 0 })).toBe('none settled');
    expect(chatsNote({ open: 0, snoozed: 0, settled: 0 })).toBe('none yet');
    expect(chatsNote({ open: 0, snoozed: 0, settled: 3 })).toBe('3 settled');
  });

  it('writes a moment as today, yesterday or its day (9)', () => {
    const said = (iso: string) => activeWords(Date.parse(iso), NOW);
    expect(said(at(10, 0, 1))).toBe('today 00:01');
    expect(said(at(9, 23, 59))).toBe('yesterday');
    expect(said(at(3, 9, 0))).toBe('3 Dec');
    expect(said(at(12, 9, 0, 9, 2025))).toBe('12 Oct 2025');
    expect(activeWords(null, NOW)).toBe('');
    expect(activeWords(Number.NaN, NOW)).toBe('');
    // The first of January: yesterday is in another month and another year.
    expect(activeWords(Date.parse(at(31, 22, 0)), new Date(2027, 0, 1, 8, 0))).toBe('yesterday');
  });

  it('writes the same moment in a tile, the large word first (9)', () => {
    expect(activeTile(Date.parse(at(10, 10, 48)), NOW)).toEqual({ large: '10:48', small: 'today' });
    expect(activeTile(Date.parse(at(6, 18, 2)), NOW)).toEqual({ large: '6 Dec', small: '18:02' });
    expect(activeTile(null, NOW)).toEqual({ large: '', small: 'none yet' });
  });

  it('says of an asleep agent since when, and why one could not wake (11)', () => {
    expect(teamSays(agent({ status: 'asleep', asleepSince: at(10, 10, 39) }), NOW)).toBe('since 10:39');
    expect(teamSays(agent({ status: 'asleep', asleepSince: at(6, 18, 2) }), NOW)).toBe('since 6 Dec 18:02');
    expect(teamSays(agent({ status: 'asleep', asleepSince: at(10, 10, 39), error: 'no terminal' }), NOW)).toContain('no terminal');
    expect(teamSays(agent({ status: 'running', currentTask: 'Wires the inbox', statusSince: at(10, 10, 47) }), NOW)).toBe('Wires the inbox · 2m');
  });
});

describe('the removal', () => {
  it('counts the chats it will settle, not those already put there (10)', () => {
    const chats = [main, chat({ id: 'later', snoozedUntil: at(12, 9, 0) }), chat({ id: 'done', settledAt: at(9, 9, 0) }), chat({ id: 'else', projectPath: PIER })];
    expect(chatsToSettle(chats, `${ATLAS}/`)).toBe(2);
  });

  it('says one thing a line, and nothing of what there is none of (10)', () => {
    expect(removalLines({ path: ATLAS, agents: 4, chats: 5 })).toEqual([
      'Its 4 agents stop and are removed.', 'Its 5 chats move to Settled, read only.', '~/projects/atlas-api stays on disk, untouched.',
    ]);
    expect(removalLines({ path: ATLAS, agents: 1, chats: 1 }).slice(0, 2)).toEqual(['Its agent stops and is removed.', 'Its chat moves to Settled, read only.']);
    expect(removalLines({ path: ATLAS, agents: 0, chats: 0 })).toEqual(['~/projects/atlas-api stays on disk, untouched.']);
  });
});

describe('the sessions of a project (12)', () => {
  const session = (key: string, provider: ProjectSession['provider'] = 'claude', title: string | null = key): ProjectSession => ({ key, provider, projectPath: ATLAS, title, agent: null, messages: 3, lastActiveAt: at(9, 9, 0) });
  const seven = ['1', '2', '3', '4', '5', '6', '7'].map(key => session(key, key === '6' ? 'codex' : 'claude'));
  const shown = (o: Partial<Parameters<typeof sessionsShown>[1]> = {}) => {
    const { rows, more } = sessionsShown(seven, { cli: null, all: false, open: null, ...o });
    return [rows.map(row => row.key).join(''), more];
  };

  it('shows five, says how many more, then all of them', () => {
    expect(shown()).toEqual(['12345', 2]);
    expect(shown({ all: true })).toEqual(['1234567', 0]);
    expect(shown({ cli: 'claude' })).toEqual(['12345', 1]);
    expect(shown({ cli: 'codex' })).toEqual(['6', 0]);
  });

  it('keeps the open one among them, in its place, whatever the filter hides', () => {
    expect(shown({ open: '7' })).toEqual(['123457', 1]);
    expect(shown({ open: '2' })).toEqual(['12345', 2]);
    expect(shown({ open: '7', cli: 'codex' })).toEqual(['6', 0]);
  });

  it('filters by the CLI they ran on, and offers no choice of one', () => {
    expect(sessionClis([{ provider: 'claude', count: 6 }, { provider: 'qwen-code', count: 1 }])).toEqual([{ value: 'claude', label: 'claude' }, { value: 'qwen-code', label: cliWord('qwen-code') }]);
    expect(sessionClis([{ provider: 'claude', count: 5 }])).toEqual([]);
    expect(sessionClis(undefined)).toEqual([]);
  });

  it('says in a tile how many there are, and of which CLI, the most first (13)', () => {
    expect(sessionsTile([{ provider: 'claude', count: 31 }, { provider: 'codex', count: 9 }, { provider: 'kilo', count: 8 }])).toEqual({ large: '48', small: 'claude 31 · codex 9 · kilo 8' });
    expect(sessionsTile([])).toEqual({ large: '0', small: 'none yet' });
    // Not read yet: no number is made up.
    expect(sessionsTile(undefined)).toEqual({ large: '', small: '' });
  });

  it('names each CLI that was not read, once, and Antigravity as read in part (14)', () => {
    expect(notReadWords({ unread: [], notRead: undefined })).toBe('');
    expect(notReadWords({ unread: [{ provider: 'codex', error: 'x' }], notRead: [{ provider: 'amp' }, { provider: 'antigravity', byHand: true }] })).toBe('Not read: codex, amp, some of antigravity.');
    expect(notReadWords({ unread: [{ provider: 'antigravity', error: 'x' }], notRead: [{ provider: 'antigravity', byHand: true }] })).toBe('Not read: antigravity.');
  });

  it('names one without a title by its project and its moment', () => {
    expect(sessionTitle(session('1', 'claude', null), NOW)).toBe('atlas-api, yesterday');
    expect(sessionTitle(session('1'), NOW)).toBe('1');
  });
});

describe('a project whose folder is gone (13)', () => {
  const now = new Date(2026, 11, 11, 9);
  const lineOf = (...agents: Array<Partial<AgentStatus>>) => projectLines({
    known: [], seen: [], chats: [], prefs: { hidden: [], removed: [], defaultPath: '' }, now: now.getTime(),
    agents: agents.map((a, i) => ({ id: `a${i}`, status: 'idle', projectPath: '/p/atlas', skills: [], output: [], lastActivity: '', ...a }) as unknown as AgentStatus),
  })[0];

  it('is missing since the first of its agents that said so, and not for a worktree', () => {
    const at = new Date(2026, 11, 6, 18, 2);
    const line = lineOf({ pathMissing: true, projectMissingSince: new Date(2026, 11, 8).toISOString() }, { pathMissing: true, projectMissingSince: at.toISOString() }, {});
    expect(line.missing).toBe(true);
    expect(missingWords(line.missingSince, now)).toBe('since 6 Dec 18:02');
    expect(lineOf({ pathMissing: true, worktreePath: '/p/atlas/.worktrees/a' }).missing).toBe(false);
    expect(missingWords(lineOf({ pathMissing: true }).missingSince, now)).toBe('');
  });

  it('is missing since an hour alone when it is today (18)', () => {
    const today = new Date(now.getFullYear(), now.getMonth(), now.getDate(), 0, 7);
    const yesterday = new Date(now.getFullYear(), now.getMonth(), now.getDate() - 1, 23, 59);
    expect(missingWords(today.getTime(), now)).toBe('since 00:07');
    expect(missingWords(yesterday.getTime(), now)).toMatch(/^since \d+ [A-Z][a-z]{2} 23:59$/);
  });

  it('is missing as the disk says, with no agent as with one (15)', () => {
    const base = { known: [{ path: '/p/alone', custom: true }, { path: '/p/there' }], chats: [chat({ projectPath: '/p/talked', settledAt: at(9, 9, 0) })], agents: [agent({ projectPath: '/p/there', pathMissing: true, projectMissingSince: at(9, 9, 0) })] };
    const list = lines({ ...base, missing: ['/p/alone/', '/p/talked'] });
    expect(list.filter(line => line.missing).map(line => line.name).sort()).toEqual(['alone', 'talked']);
    expect(list.find(line => line.name === 'alone')).toMatchObject({ added: true, missingSince: Infinity });
    expect(lines(base).filter(line => line.missing).map(line => line.name), 'not asked yet: its agents\' word').toEqual(['there']);
  });

  it('says of each agent only when it was last active, but for one that works or asks (16, 19)', () => {
    const gone = { pathMissing: true, projectMissingSince: new Date(2026, 11, 6, 18, 2).toISOString() };
    const says = (o: Partial<AgentStatus>) => { const one = agent({ ...gone, ...o }); return [teamSays(one, now), folderGone(one)]; };
    for (const status of ['idle', 'stopped', 'asleep', 'error'] as const) expect(says({ status, restSince: undefined }), status).toEqual(['10 Dec 08:00', false]);
    // Its rest first, whatever its terminal repainted since; asleep, not since when it sleeps.
    const rested = new Date(2026, 11, 4, 14, 30).toISOString();
    expect(says({ restSince: rested, statusSince: now.toISOString() })).toEqual(['4 Dec 14:30', false]);
    expect(says({ status: 'asleep', restSince: undefined, statusSince: now.toISOString(), asleepSince: now.toISOString(), lastActivity: rested })).toEqual(['4 Dec 14:30', false]);
    expect(says({ status: 'running', restSince: undefined, currentTask: 'Write the notes', statusSince: now.toISOString() })).toEqual(['Write the notes', false]);
    expect(says({ status: 'waiting', restSince: undefined, waitingOn: { kind: 'question', text: 'Which one?' } as AgentStatus['waitingOn'] })).toEqual(['Asks: Which one?', false]);
    // Its worktree alone: its project's page has no banner to say it.
    const alone = agent({ pathMissing: true, worktreePath: `${ATLAS}/.worktrees/a` });
    expect([teamSays(alone, now), folderGone(alone)]).toEqual([`Its folder is gone: ${ATLAS}`, true]);
  });

  it('says that conversations follow only for the CLIs it was seen on, and names the others when there are both (17, 20)', () => {
    const seenOn = ['claude', 'codex'];
    expect(willFollow({ agents: 2, programs: ['claude', 'codex'] }, seenOn)).toEqual(['Its agents, conversations, memory, tasks and MCP servers will follow.']);
    expect(willFollow({ agents: 3, programs: ['claude', 'pi', 'qwen-code'] }, seenOn)).toEqual([
      'Its agents, memory, tasks and MCP servers will follow.', 'Conversations of Pi and Qwen Code may start over.',
    ]);
    expect(willFollow({ agents: 2, programs: ['codex', 'kilo'] }, seenOn)[1]).toBe('Conversations of Kilo may start over.');
    for (const programs of [['pi'], ['pi', 'kilo', 'qwen-code']]) expect(willFollow({ agents: 1, programs }, seenOn)[1], programs.join()).toBe('Its conversations may start over.');
    expect(willFollow({ agents: 0, programs: [] }, seenOn)).toEqual(['Its memory, tasks and MCP servers will follow.']);
    expect(followed({ agents: 2, programs: ['claude'] }, seenOn)).toBe('Its agents, conversations and memory followed.');
    expect(followed({ agents: 2, programs: ['claude', 'pi'] }, seenOn)).toBe('Its agents and memory followed.');
    expect(followed({ agents: 0, programs: [] }, seenOn)).toBe('Its memory followed.');
  });

  it('names a provider that runs on claude as claude, those that run its chats included (17)', () => {
    const programs = (...agents: Array<Partial<AgentStatus>>) => lineOf(...agents).programs;
    expect(programs({ provider: 'deepseek' }, { provider: 'ollama' }, { provider: 'claude' }, { provider: 'codex', kind: 'chat' })).toEqual(['claude', 'codex']);
  });

  it('a removal does not say that a folder that is gone stays (17)', () => {
    expect(removalLines({ path: ATLAS, agents: 1, chats: 0, missing: true })).toEqual(['Its agent stops and is removed.', '~/projects/atlas-api is missing.']);
  });

  it('says why it was not moved, its home as ~', () => {
    expect(notMovedWords('Ana is still working. Stop it first.')).toBe('Not moved: Ana is still working. Stop it first.');
    expect(notMovedWords('/Users/you/code/atlas already keeps /home/you/x')).toBe('Not moved: ~/code/atlas already keeps ~/x.');
    expect(notMovedWords('C:\\Users\\Some One\\atlas is not a folder.')).toBe('Not moved: ~\\atlas is not a folder.');
    expect(notMovedWords('/srv/Users/you/x is not a folder.')).toBe('Not moved: /srv/Users/you/x is not a folder.');
  });
});

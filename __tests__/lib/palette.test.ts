import { describe, it, expect } from 'vitest';
import { countWord, filesFound, paletteGroups, stepTo, type PaletteInput } from '../../src/lib/palette';
import { sidebarList } from '../../src/lib/sidebar-rows';
import type { AgentStatus, ChatView } from '../../src/types/electron';

/**
 * What the search window finds (src/lib/palette.ts). Frames: 4.43 to 4.45 of design/b/shell-home.pen. Written before the
 * code. How it can fail:
 * 1. a chat put away, or a pinned one, is not found, or a chat is found twice;
 * 2. an agent is not found by what it works on, or an orchestrator is found as an agent and as its chat;
 * 3. accents, case, spaces or the order of the words hide a result; a word that matches nothing is ignored;
 * 4. a name that starts with what is typed comes after one that only holds it, or what matches on the project alone
 *    comes before a name;
 * 5. a kind with many results hides the others, or the count says only what is shown;
 * 6. with nothing typed there is nothing to open, or the recent ones are not the most recent, or a snoozed chat is one;
 * 7. a page opens elsewhere than its icon or its row of More does, or shows a key that does not open it;
 * 8. New chat is offered with no orchestrator to talk to;
 * 9. the Chats tab shows pages or actions, or misses the agents, which have no tab of their own;
 * 10. a file reads without its project or its folder, a folder with a trailing slash doubles it, or a Windows root gives
 *     a path that opens nothing;
 * 11. the arrows stop at an end, or start from nowhere when the chosen result went away;
 * 12. folding the sidebar is not found, says it folds when it unfolds, or joins the actions shown before anything is typed;
 * 13. a page whose name changed is not found by its old one, typed with any apostrophe or with none; it is shown under it;
 *     or it comes before a page that has the word typed in its name.
 */

const NOW = Date.parse('2026-12-22T10:00:00.000Z');
const before = (minutes: number) => new Date(NOW - minutes * 60_000).toISOString();
const agent = (o: Partial<AgentStatus>): AgentStatus => ({
  id: 'a', name: 'A', status: 'idle', provider: 'claude', role: 'worker', projectPath: '/p/atlas', skills: [], output: [],
  createdAt: before(900), lastActivity: before(100), ...o,
} as AgentStatus);
const chat = (o: Partial<ChatView>): ChatView => ({
  id: 'c', projectPath: '/p/atlas', number: 2, title: 'Release notes', titleSource: 'user', runnerId: null, sessionIds: [],
  pinned: false, snoozedUntil: null, settledAt: null, inbox: false, createdAt: before(900), updatedAt: before(60),
  lastActivityAt: before(60), runner: null, ...o,
} as ChatView);

const orion = agent({ id: 'orion', name: 'Orion', role: 'orchestrator' });
const main = chat({ id: 'main', number: 1, title: 'Main', runnerId: 'orion', lastActivityAt: before(3), runner: { id: 'orion', name: 'Orion', status: 'idle', waking: false, live: true, lastActivity: before(3), permissionAsk: null } as ChatView['runner'] });

const PAGES: PaletteInput['pages'] = [
  { id: 'home', label: 'Home', open: { href: '/home' }, first: true },
  { id: 'dashboard', label: 'Workspace', open: { href: '/' }, keys: '⌘1', first: true },
  { id: 'usage', label: 'Usage', open: { card: 'usage' }, keys: '⌘0' },
  { id: 'whats-new', label: 'Changelog', also: "What's New", open: { card: 'whats-new' } },
  { id: 'newsletter', label: 'Team newsletter', open: { href: '/newsletter' } },
];
const find = (query: string, o: { chats?: ChatView[]; agents?: AgentStatus[]; tab?: PaletteInput['tab']; folded?: boolean } = {}) => {
  const agents = o.agents ?? [orion];
  return paletteGroups({ query, tab: o.tab ?? 'everything', list: sidebarList({ chats: o.chats ?? [main], agents, added: [], now: NOW }), agents, pages: PAGES, sidebar: { folded: o.folded ?? false, keys: '⌘B' } });
};
const said = (groups: ReturnType<typeof find>['groups']) => groups.map(g => `${g.head}: ${g.found.map(f => f.title).join(', ')}`);

describe('paletteGroups, something typed', () => {
  it('finds every chat once, those put away included (1)', () => {
    const chats = [main, chat({ id: 'p', number: 3, title: 'Inbox, kept', pinned: true }), chat({ id: 's', number: 4, title: 'Inbox digest', settledAt: before(5) }), chat({ id: 'z', number: 5, title: 'Inbox later', snoozedUntil: before(-60) })];
    const { groups, count } = find('inbox', { chats });
    expect(groups.map(g => g.head)).toEqual(['Chats']);
    expect(groups[0].found.map(f => f.title).sort()).toEqual(['Inbox digest', 'Inbox later', 'Inbox, kept']);
    expect(groups[0].found.find(f => f.id === 'chat:s')).toMatchObject({ note: 'atlas #4', open: { href: '/chats?chat=s' } });
    expect(count).toBe(3);
  });

  it('finds an agent by its work, and says that work; the orchestrator is its chat alone (2)', () => {
    const qa = agent({ id: 'qa', name: 'QA', provider: 'gemini', currentTask: 'run the inbox e2e' });
    expect(find('inbox', { agents: [orion, qa] }).groups).toMatchObject([{ head: 'Agents', found: [{ title: 'QA', note: 'gemini · run the inbox e2e', open: { href: '/?agent=qa' } }] }]);
    expect(find('qa', { agents: [orion, qa] }).groups[0].found[0].note).toBe('atlas · gemini');
    expect(said(find('orion').groups)).toEqual(['Chats: Orion']);
  });

  it('is not thrown by accents, case, spaces or the order of the words, and needs every word (3)', () => {
    const chats = [main, chat({ title: 'Résumé des Notes' })];
    for (const typed of ['  RESUME ', 'notes résumé', 'atlas resume']) expect(said(find(typed, { chats }).groups), typed).toEqual(['Chats: Résumé des Notes']);
    expect(find('resume nothing', { chats })).toEqual({ groups: [], count: 0 });
  });

  it('puts the names that start with it first, then those that hold it, then the rest (4)', () => {
    const chats = [chat({ id: '1', number: 2, title: 'Notes', projectPath: '/p/export' }), chat({ id: '2', number: 3, title: 'Reexport' }), chat({ id: '3', number: 4, title: 'The export route' }), chat({ id: '4', number: 5, title: 'Export' })];
    expect(find('export', { chats, agents: [] }).groups[0].found.map(f => f.title)).toEqual(['Export', 'The export route', 'Reexport', 'Notes']);
  });

  it('shows five of a kind and counts them all; the tab shows them all (5)', () => {
    const chats = Array.from({ length: 9 }, (_, i) => chat({ id: `n${i}`, number: i + 2, title: `Usage ${i}` }));
    const all = find('usage', { chats, agents: [] });
    expect(all.groups.map(g => [g.head, g.found.length])).toEqual([['Chats', 5], ['Pages', 1]]);
    expect(all.count).toBe(10);
    expect(find('usage', { chats, agents: [], tab: 'chats' }).groups.map(g => [g.head, g.found.length])).toEqual([['Chats', 9]]);
  });

  it('opens a page as its icon or its row does (7), and keeps pages and actions out of Chats (9)', () => {
    expect(find('usage').groups).toMatchObject([{ head: 'Pages', found: [{ title: 'Usage', note: '⌘0', open: { card: 'usage' } }] }]);
    expect(find('new agent').groups).toMatchObject([{ head: 'Actions', found: [{ title: 'New agent', open: { act: 'new-agent' } }] }]);
    const qa = agent({ id: 'qa', name: 'Usage tester' });
    expect(said(find('usage', { agents: [orion, qa], tab: 'chats' }).groups)).toEqual(['Agents: Usage tester']);
  });
});

describe('a page whose name changed', () => {
  it('is found by its old name, however it is typed, and shown under its own (13)', () => {
    for (const typed of ["what's new", 'What\u2019s New', 'whats new', "new what's", 'changelog']) {
      expect(find(typed).groups, typed).toMatchObject([{ head: 'Pages', found: [{ id: 'page:whats-new', title: 'Changelog', open: { card: 'whats-new' } }] }]);
      expect(find(typed).count, typed).toBe(1);
    }
  });

  it('comes after a page that has the word in its name (13)', () => {
    expect(find('new').groups.find(g => g.head === 'Pages')?.found.map(f => f.title)).toEqual(['Team newsletter', 'Changelog']);
  });
});

describe('the sidebar, folded or not', () => {
  it('is found by its action, with its key, once something is typed (12)', () => {
    expect(find('fold the').groups).toMatchObject([{ head: 'Actions', found: [{ title: 'Fold the sidebar', note: '⌘B', open: { act: 'fold-sidebar' } }] }]);
    expect(said(find('sidebar', { folded: true }).groups)).toEqual(['Actions: Unfold the sidebar']);
    expect(said(find('').groups).at(-1)).toBe('Actions: New chat, New agent, Settings');
  });
});

describe('paletteGroups, nothing typed', () => {
  it('gives the three most recent, the pages of the foot and the actions (6)', () => {
    const chats = [main, chat({ id: 'old', number: 2, title: 'Old', lastActivityAt: before(500) }), chat({ id: 'z', number: 3, title: 'Snoozed', lastActivityAt: before(1), snoozedUntil: before(-60) })];
    const agents = [orion, agent({ id: 'fe', name: 'Frontend', lastActivity: before(2) }), agent({ id: 'be', name: 'Backend', lastActivity: before(10) })];
    expect(said(find('  ', { chats, agents }).groups)).toEqual(['Recent: Frontend, Orion, Backend', 'Pages: Home, Workspace', 'Actions: New chat, New agent, Settings']);
  });

  it('has no New chat without an orchestrator, and no empty Recent (6, 8)', () => {
    expect(said(find('', { chats: [], agents: [] }).groups)).toEqual(['Pages: Home, Workspace', 'Actions: New agent, Settings']);
  });
});

describe('filesFound', () => {
  it('says the file, its folder and its project, and what opens it (10)', () => {
    expect(filesFound([{ root: '/p/atlas/', files: ['src/Inbox.tsx', 'inbox.md'] }, { root: 'C:\\w\\pier', files: ['src/a/inbox.ts'] }], 'inbox')).toMatchObject([
      { title: 'inbox.md', note: 'atlas', open: { reveal: '/p/atlas/inbox.md' } },
      { title: 'Inbox.tsx', note: 'atlas · src', open: { reveal: '/p/atlas/src/Inbox.tsx' } },
      { title: 'inbox.ts', note: 'pier · src/a', open: { reveal: 'C:\\w\\pier\\src\\a\\inbox.ts' } },
    ]);
  });
});

describe('stepTo and countWord', () => {
  it('goes round, and starts at the first when the chosen one went away (11)', () => {
    const ids = ['a', 'b', 'c'];
    expect([stepTo(ids, 'c', 1), stepTo(ids, 'a', -1), stepTo(ids, 'gone', 1), stepTo(ids, 'gone', -1), stepTo([], 'a', 1)]).toEqual(['a', 'c', 'b', 'c', null]);
  });
  it('counts in words (5)', () => {
    expect([countWord(0), countWord(1), countWord(6), countWord(50, true)]).toEqual(['0 results', '1 result', '6 results', '50+ results']);
  });
});

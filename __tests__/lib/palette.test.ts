import { describe, it, expect } from 'vitest';
import { countWord, excerptParts, filesFound, messagesFound, messagesWord, paletteGroups, PALETTE_TABS, sessionsFound, stepTo, type PaletteInput } from '../../src/lib/palette';
import { sidebarList } from '../../src/lib/sidebar-rows';
import type { AgentStatus, ChatView, MessageSearchHit, ProjectSession } from '../../src/types/electron';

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
 * 13. a message is found without its chat, its speaker or its moment, or opens another chat; Main reads "Main" and not its
 *     project; the words found are marked one letter off, or marks that overlap or fall outside the excerpt break it;
 * 14. a session reads "null messages", "1 messages" or no title at all; two projects of one name are one group; its address
 *     loses a key that holds a sign.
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

describe('messagesFound (13)', () => {
  const now = new Date(2026, 11, 10, 10, 49);
  const at = (day: number, hour: number) => new Date(2026, 11, day, hour, 21).toISOString();
  const hit = (o: Partial<MessageSearchHit>): MessageSearchHit => ({ chatId: 'c', chatTitle: 'The export e2e', itemId: 'i', at: at(10, 9), speaker: 'QA', excerpt: 'It returns Retry-After: 60.', marks: [{ start: 11, end: 22 }], ...o });

  it('says its chat, who said it and when, and opens that chat', () => {
    const [found, inMain, monday, old, undated] = messagesFound([hit({}), hit({ chatId: 'main', chatTitle: 'Main', at: at(9, 9) }), hit({ itemId: 'm', at: at(7, 9) }), hit({ itemId: 'o', at: at(1, 9) }), hit({ itemId: 'u', at: null })], [main, chat({})], now);
    expect(found).toMatchObject({ kind: 'message', title: 'The export e2e', note: 'QA', when: '09:21', open: { href: '/chats?chat=c' } });
    expect(inMain).toMatchObject({ title: 'atlas', when: 'yesterday' });
    expect([monday.when, old.when, undated.when]).toEqual(['Mon', '1 Dec', '']);
    expect(new Set([found, inMain, monday, old, undated].map(one => one.id)).size).toBe(5);
  });

  it('marks what was found, whatever the marks', () => {
    const cut = (marks: MessageSearchHit['marks']) => excerptParts('0123456789', marks).map(part => (part.marked ? `[${part.text}]` : part.text)).join('');
    expect(cut([{ start: 2, end: 4 }])).toBe('01[23]456789');
    expect(cut([{ start: 6, end: 8 }, { start: 0, end: 2 }])).toBe('[01]2345[67]89');
    expect(cut([{ start: 2, end: 5 }, { start: 4, end: 7 }])).toBe('01[23456]789');
    expect(cut([{ start: 8, end: 99 }, { start: -3, end: 1 }, { start: 5, end: 5 }])).toBe('[0]1234567[89]');
    expect(cut([])).toBe('0123456789');
  });

  it('counts the messages and their chats', () => {
    expect(messagesWord([hit({}), hit({ itemId: 'j' }), hit({ chatId: 'd' })])).toBe('3 messages in 2 chats');
    expect(messagesWord([hit({})])).toBe('1 message in 1 chat');
    expect(messagesWord([])).toBe('0 messages');
  });
});

describe('sessionsFound (14)', () => {
  const now = new Date(2026, 11, 10, 10, 49);
  const session = (o: Partial<ProjectSession>): ProjectSession => ({ key: 'claude:1', provider: 'claude', projectPath: '/p/atlas', title: 'Plan the inbox', agent: { id: 'orion', name: 'Orion' }, messages: 212, lastActiveAt: new Date(2026, 11, 10, 10, 48).toISOString(), ...o });

  it('says its CLI, its agent, its messages and its moment, and only what is known', () => {
    const [group] = sessionsFound([session({}), session({ key: 'codex:2', provider: 'codex', agent: null, messages: null, title: null }), session({ key: 'k', messages: 1 })], now);
    expect(group.head).toBe('atlas');
    expect(group.found.map(found => found.note)).toEqual(['claude · Orion · 212 messages · today 10:48', 'codex · today 10:48', 'claude · Orion · 1 message · today 10:48']);
    expect(group.found[1].title).toBe('atlas, today 10:48');
  });

  it('opens it on its project\'s page, its key kept whole', () => {
    const [{ found: [one] }] = sessionsFound([session({ key: 'claude:a&b=/c', projectPath: '/p/a b' })], now);
    const url = new URL((one.open as { href: string }).href, 'http://x');
    expect([url.pathname, url.searchParams.get('path'), url.searchParams.get('session')]).toEqual(['/project', '/p/a b', 'claude:a&b=/c']);
  });

  it('keeps two projects of one name apart, in the order they came', () => {
    const groups = sessionsFound([session({}), session({ key: '2', projectPath: '/q/atlas' }), session({ key: '3' })], now);
    expect(groups.map(group => [group.head, group.found.length])).toEqual([['atlas', 2], ['atlas', 1]]);
  });

  it('has its tab last, and Messages after Everything', () => {
    expect(PALETTE_TABS.map(tab => tab.label)).toEqual(['Everything', 'Messages', 'Chats', 'Files', 'Sessions']);
  });
});

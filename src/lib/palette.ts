import type { AgentStatus, ChatView, MessageSearchHit, MessageSearchMark, ProjectSession } from '@/types/electron';
import { projectNameOf } from '@/hooks/useChats';
import { agentHref } from './open-agent';
import { pathOf } from './project-counts';
import { activeWords, foundWhen } from './projects-page';
import { cliWord, type SidebarList, type SidebarRow } from './sidebar-rows';

/**
 * What the search window finds (4.43 to 4.45 of design/b/shell-home.pen): the sidebar's chats and agents, the pages, the
 * actions, and the projects' files; what was said in the chats (4.75) and the conversations the CLIs keep (8.29 of
 * design/b/projects.pen). The agents have no tab of their own, so they are under Chats too.
 */

export const PALETTE_TABS = [
  { value: 'everything', label: 'Everything' },
  { value: 'messages', label: 'Messages' },
  { value: 'chats', label: 'Chats' },
  { value: 'files', label: 'Files' },
  { value: 'sessions', label: 'Sessions' },
] as const;
export type PaletteTab = (typeof PALETTE_TABS)[number]['value'];

/** Where a result goes: a page's address, a page's card, something to make, or a file shown in its folder. */
export type PaletteOpen = { href: string } | { card: string } | { act: 'new-agent' | 'fold-sidebar' } | { reveal: string };

export interface PaletteFound {
  id: string;
  kind: 'chat' | 'agent' | 'page' | 'action' | 'file' | 'message' | 'session';
  title: string;
  /** At its right: its project, or the key that opens it. */
  note: string;
  open: PaletteOpen;
  /** A message's: when it was said, and the words around what was found. */
  when?: string;
  excerpt?: ExcerptPart[];
}
export interface ExcerptPart { text: string; marked: boolean }
/** `id` where two groups can have one head: the projects of the sessions. */
export interface PaletteGroup { id?: string; head: string; found: PaletteFound[] }

export interface PalettePage {
  id: string;
  label: string;
  open: PaletteOpen;
  /** The keys that open it. */
  keys?: string;
  /** Shown before anything is typed. */
  first?: boolean;
}

export interface PaletteInput {
  query: string;
  tab: 'everything' | 'chats';
  list: SidebarList;
  agents: readonly AgentStatus[];
  pages: readonly PalettePage[];
  /** The key that opens Settings, where there is one. */
  settingsKeys?: string;
  sidebar: { folded: boolean; keys: string };
}

const RECENT = 3;
/** Of each kind under Everything, so that one does not hide the others. */
const SHOWN = 5;

const fold = (text: string) => text.normalize('NFD').replace(/\p{M}/gu, '').toLowerCase().trim();

/** How well a name answers what was typed: 0 it starts with it, 1 one of its words does, 2 it holds it, 3 only the rest does; null, it does not. */
function rank(typed: string, title: string, rest: string[]): number | null {
  const name = fold(title);
  const all = [name, ...rest.map(fold)].join(' ');
  if (!typed.split(/\s+/).every(word => all.includes(word))) return null;
  if (name.startsWith(typed)) return 0;
  if (name.split(/[^\p{L}\p{N}]+/u).some(word => word.startsWith(typed))) return 1;
  return name.includes(typed) ? 2 : 3;
}

function best<T>(items: readonly T[], typed: string, words: (item: T) => [string, ...string[]]): T[] {
  return items
    .map(item => { const [title, ...rest] = words(item); return { item, at: rank(typed, title, rest) }; })
    .filter((x): x is { item: T; at: number } => x.at !== null)
    .sort((a, b) => a.at - b.at)
    .map(x => x.item);
}

export function paletteGroups({ query, tab, list, agents, pages, settingsKeys = '', sidebar }: PaletteInput): { groups: PaletteGroup[]; count: number } {
  const typed = fold(query);
  const byId = new Map(agents.map(agent => [agent.id, agent]));
  const taskOf = (row: SidebarRow) => (row.kind === 'agent' ? byId.get(row.agentId)?.currentTask ?? '' : '');
  const rows = [...list.pinned, ...list.projects.flatMap(project => project.rows), ...list.snoozed, ...list.settled];

  const found = (row: SidebarRow): PaletteFound => {
    const project = projectNameOf(row.projectPath);
    if (row.kind === 'chat') return { id: row.id, kind: 'chat', title: row.title, note: `${project} #${row.chat.number}`, open: { href: `/chats?chat=${encodeURIComponent(row.chat.id)}` } };
    const cli = row.sub.split(' · ')[0];
    const task = taskOf(row);
    // Found by its work alone, it says that work: its name would not tell why it is here.
    const byWork = !!typed && !!task && rank(typed, row.title, [row.sub, project]) === null;
    return { id: row.id, kind: 'agent', title: row.title, note: byWork ? `${cli} · ${task}` : `${project} · ${cli}`, open: { href: agentHref(row.agentId) } };
  };
  const page = (p: PalettePage): PaletteFound => ({ id: `page:${p.id}`, kind: 'page', title: p.label, note: p.keys ?? '', open: p.open });
  const actions: PaletteFound[] = [
    // A chat is with a project's orchestrator: with none there is nobody to talk to.
    ...(agents.some(agent => agent.role === 'orchestrator' && agent.projectPath) ? [{ id: 'action:new-chat', kind: 'action' as const, title: 'New chat', note: '', open: { href: '/chats?new=1' } }] : []),
    { id: 'action:new-agent', kind: 'action', title: 'New agent', note: '', open: { act: 'new-agent' } },
    { id: 'action:settings', kind: 'action', title: 'Settings', note: settingsKeys, open: { href: '/settings' } },
  ];

  const sidebarAction: PaletteFound = { id: 'action:fold-sidebar', kind: 'action', title: `${sidebar.folded ? 'Unfold' : 'Fold'} the sidebar`, note: sidebar.keys, open: { act: 'fold-sidebar' } };

  let groups: PaletteGroup[];
  if (!typed) {
    // An agent's by its state, not `lastActivity`, which each repaint of its terminal moves: the rows would change places.
    const last = (row: SidebarRow) => {
      const agent = row.kind === 'agent' ? byId.get(row.agentId) : undefined;
      return Date.parse((row.kind === 'chat' ? row.chat.lastActivityAt : agent?.restSince ?? agent?.statusSince ?? agent?.lastActivity) ?? '') || 0;
    };
    const open = [...list.pinned, ...list.projects.flatMap(project => project.rows)].sort((a, b) => last(b) - last(a));
    groups = [
      { head: 'Recent', found: (tab === 'chats' ? open : open.slice(0, RECENT)).map(found) },
      ...(tab === 'chats' ? [] : [{ head: 'Pages', found: pages.filter(p => p.first).map(page) }, { head: 'Actions', found: actions }]),
    ];
  } else {
    const hits = best(rows, typed, row => [row.title, row.sub, projectNameOf(row.projectPath), taskOf(row)]);
    groups = [
      { head: 'Chats', found: hits.filter(row => row.kind === 'chat').map(found) },
      { head: 'Agents', found: hits.filter(row => row.kind === 'agent').map(found) },
      ...(tab === 'chats' ? [] : [
        { head: 'Pages', found: best(pages, typed, p => [p.label]).map(page) },
        { head: 'Actions', found: best([...actions, sidebarAction], typed, a => [a.title]) },
      ]),
    ];
  }
  const count = groups.reduce((n, group) => n + group.found.length, 0);
  const shown = typed && tab === 'everything' ? groups.map(group => ({ ...group, found: group.found.slice(0, SHOWN) })) : groups;
  return { groups: shown.filter(group => group.found.length > 0), count };
}

/** The files main found in each project (`project:search-files`, their paths from the root with `/`). */
export function filesFound(answers: ReadonlyArray<{ root: string; files: readonly string[] }>, query: string): PaletteFound[] {
  const files = answers.flatMap(({ root, files: paths }) => {
    const base = root.replace(/[\\/]+$/, '');
    const windows = /^[a-z]:\\|^\\\\/i.test(base);
    return paths.map((path): PaletteFound => {
      const cut = path.lastIndexOf('/');
      const project = projectNameOf(base);
      return {
        id: `file:${base}:${path}`,
        kind: 'file',
        title: path.slice(cut + 1),
        note: cut < 0 ? project : `${project} · ${path.slice(0, cut)}`,
        open: { reveal: windows ? `${base}\\${path.replaceAll('/', '\\')}` : `${base}/${path}` },
      };
    });
  });
  const depth = (file: PaletteFound) => file.note.split('/').length + (file.note.includes(' · ') ? 1 : 0);
  return best(files.sort((a, b) => depth(a) - depth(b)), fold(query), file => [file.title, file.note]);
}

/** An excerpt cut at its marks, whatever their order; two that overlap are one, and what falls outside is dropped. */
export function excerptParts(excerpt: string, marks: readonly MessageSearchMark[]): ExcerptPart[] {
  const parts: ExcerptPart[] = [];
  const add = (from: number, to: number, marked: boolean) => {
    if (to <= from) return;
    const last = parts[parts.length - 1];
    if (last?.marked === marked) last.text += excerpt.slice(from, to);
    else parts.push({ text: excerpt.slice(from, to), marked });
  };
  let at = 0;
  for (const mark of [...marks].sort((a, b) => a.start - b.start)) {
    const start = Math.max(at, mark.start);
    const end = Math.min(excerpt.length, mark.end);
    if (end <= start) continue;
    add(at, start, false);
    add(start, end, true);
    at = end;
  }
  add(at, excerpt.length, false);
  return parts;
}

/** The messages the app found, the best first as it gave them. Main has its project's name: every project has one. */
export function messagesFound(hits: readonly MessageSearchHit[], chats: readonly ChatView[], now: Date): PaletteFound[] {
  const byId = new Map(chats.map(chat => [chat.id, chat]));
  return hits.map(hit => {
    const chat = byId.get(hit.chatId);
    return {
      id: `message:${hit.chatId}:${hit.itemId}`,
      kind: 'message',
      title: chat && chat.number === 1 && hit.chatTitle === 'Main' ? projectNameOf(chat.projectPath) : hit.chatTitle,
      note: hit.speaker,
      open: { href: `/chats?chat=${encodeURIComponent(hit.chatId)}` },
      when: foundWhen(Date.parse(hit.at ?? ''), now),
      excerpt: excerptParts(hit.excerpt, hit.marks),
    };
  });
}

/** `12 messages in 4 chats`. */
export function messagesWord(hits: readonly MessageSearchHit[]): string {
  const chats = new Set(hits.map(hit => hit.chatId)).size;
  const said = `${hits.length} ${hits.length === 1 ? 'message' : 'messages'}`;
  return chats === 0 ? said : `${said} in ${chats} ${chats === 1 ? 'chat' : 'chats'}`;
}

/** The sessions by project, each project where its first one came. A session opens on its project's page, to be read. */
export function sessionsFound(sessions: readonly ProjectSession[], now: Date): PaletteGroup[] {
  const groups = new Map<string, PaletteGroup>();
  for (const session of sessions) {
    const path = pathOf(session.projectPath);
    const head = projectNameOf(path);
    const when = activeWords(Date.parse(session.lastActiveAt), now);
    const group = groups.get(path) ?? { id: path, head, found: [] };
    groups.set(path, group);
    group.found.push({
      id: `session:${session.key}`,
      kind: 'session',
      title: session.title || [head, when].filter(Boolean).join(', '),
      note: [cliWord(session.provider), session.agent?.name, session.messages !== null && `${session.messages} ${session.messages === 1 ? 'message' : 'messages'}`, when].filter(Boolean).join(' · '),
      open: { href: `/project?path=${encodeURIComponent(path)}&session=${encodeURIComponent(session.key)}` },
    });
  }
  return [...groups.values()];
}

export const sessionsWord = (count: number) => `${count} ${count === 1 ? 'session' : 'sessions'}`;

/** The result an arrow goes to, round from one end to the other; from the first when the chosen one went away. */
export function stepTo(ids: readonly string[], from: string | null, by: 1 | -1): string | null {
  if (ids.length === 0) return null;
  const at = Math.max(0, ids.indexOf(from ?? ''));
  return ids[(at + by + ids.length) % ids.length];
}

export const countWord = (count: number, more = false) => `${count}${more ? '+' : ''} ${count === 1 && !more ? 'result' : 'results'}`;

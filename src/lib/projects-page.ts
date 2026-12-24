import type { AgentStatus, ChatView, ProjectSession, SessionList } from '@/types/electron';
import { projectNameOf } from '@/hooks/useChats';
import { cliForProvider } from './clis';
import { tildePath } from './display-path';
import { agentSays } from './home';
import { countsOf, pathOf, stateOf, type ProjectCounts, type RowState } from './project-counts';
import { cliWord, sidebarList, type SidebarRow } from './sidebar-rows';
import { flat } from './stop-line';

/**
 * What the Projects page and a project's own page say (8.01 to 8.19 of design/b/projects.pen). Its failures are listed,
 * and pinned, in __tests__/lib/projects-page.test.ts.
 */

export interface ProjectPrefs {
  /** The folders hidden from the sidebar. */
  hidden: readonly string[];
  /** Those taken off Tars, whoever else still knows them. */
  removed: readonly string[];
  defaultPath: string;
}

export interface ProjectsInput {
  /** The folders main lists, `custom` when the user added them. */
  known: ReadonlyArray<{ path: string; custom?: boolean }>;
  /** Those a CLI keeps sessions of, whichever it is, and when it last wrote one. */
  seen: ReadonlyArray<{ path: string; lastActivity?: Date | string }>;
  agents: readonly AgentStatus[];
  chats: readonly ChatView[];
  prefs: ProjectPrefs;
  now: number;
  /** Those whose folder is not on the disk, as main found them; absent until it has said, and its agents' word is taken. */
  missing?: readonly string[];
}

export interface ProjectLine {
  path: string;
  name: string;
  /** The user added it: the only kind that can be removed. */
  added: boolean;
  hidden: boolean;
  isDefault: boolean;
  /** Its folder is gone from the disk. */
  missing: boolean;
  /** When it was first found gone, as its agents keep it; Infinity while nobody can say. */
  missingSince: number;
  /** Its agents, the orchestrator first, those that only run a chat left out. */
  team: AgentStatus[];
  /** Those of the projects inside its folder, or of a worktree there, by project, while it is missing: those still open hold it back too (8.51). */
  inside: Array<{ path: string; name: string; team: AgentStatus[] }>;
  /** The CLIs its agents run on, those that run its chats included, by their ids in clis.ts. */
  programs: string[];
  /** What the sidebar lists of it, its pinned chats included. */
  chats: SidebarRow[];
  /** Its chats put away whose agent has a terminal open while the folder is missing (8.48): a row each, for that time. */
  holding: SidebarRow[];
  snoozed: number;
  settled: number;
  /** What every agent of it does, those that run its chats included. */
  counts: ProjectCounts;
  /** When something last happened in it; null when nobody can say. */
  activeAt: number | null;
}

/** The CLI a provider runs on, by its id: one reached with a key runs on claude. */
const programOf = (provider: AgentStatus['provider']): string => cliForProvider(provider ?? 'claude')?.id ?? 'claude';

/**
 * Whether the agent that runs a chat may hold back its project's folder, gone and to be found again: a terminal of it is
 * open, and the move is refused while it works (services/project-locate.ts). One of the team has its own row.
 */
export const chatHoldsBack = (agent: AgentStatus | undefined): boolean =>
  agent?.kind === 'chat' && !!agent.projectMissingSince && !!(agent.cliRunning || agent.ptyId) && !agent.waking && agent.status !== 'asleep';

const isWithin = (path: string | undefined, folder: string) => !!path && path.length > folder.length && path.startsWith(folder) && /[\\/]/.test(path[folder.length]);
const leadFirst = (agents: AgentStatus[]) => agents.sort((a, b) => Number(b.role === 'orchestrator') - Number(a.role === 'orchestrator'));

/** One that only runs a chat is there as `chatHoldsBack` says, under its chat's title, which the refusal names it by. */
function teamsInside(folder: string, agents: readonly AgentStatus[], chats: readonly ChatView[]): ProjectLine['inside'] {
  const teams = new Map<string, AgentStatus[]>();
  for (const agent of agents) {
    const path = pathOf(agent.projectPath || '');
    if (!path || path === folder || !(isWithin(path, folder) || isWithin(agent.worktreePath, folder))) continue;
    if (agent.kind === 'chat' && !chatHoldsBack(agent)) continue;
    const name = agent.kind === 'chat' ? chats.find(chat => chat.runnerId === agent.id)?.title : undefined;
    teams.set(path, [...teams.get(path) ?? [], name ? { ...agent, name } : agent]);
  }
  return [...teams].map(([path, team]) => ({ path, name: projectNameOf(path), team: leadFirst(team) })).sort((a, b) => a.name.localeCompare(b.name));
}

const timeOf = (at: string | Date | undefined) => (at ? new Date(at).getTime() || 0 : 0);

export function projectLines({ known, seen, agents, chats, prefs, now, missing }: ProjectsInput): ProjectLine[] {
  const hidden = new Set(prefs.hidden.map(pathOf));
  const removed = new Set(prefs.removed.map(pathOf));
  const gone = missing && new Set(missing.map(pathOf));
  const added = new Set(known.filter(project => project.custom).map(project => pathOf(project.path)));
  const paths = new Set([
    ...known.map(project => project.path), ...seen.map(project => project.path),
    ...agents.map(agent => agent.projectPath), ...chats.map(chat => chat.projectPath),
  ].filter(Boolean).map(pathOf));

  return [...paths].filter(path => !removed.has(path)).map(path => {
    const here = agents.filter(agent => agent.projectPath && pathOf(agent.projectPath) === path);
    const talks = chats.filter(chat => pathOf(chat.projectPath) === path);
    const list = sidebarList({ chats: talks.map(chat => ({ ...chat, pinned: false })), agents: here, added: [], now });
    const told = [...talks.map(chat => timeOf(chat.lastActivityAt)), ...seen.filter(project => pathOf(project.path) === path).map(project => timeOf(project.lastActivity))];
    const line: ProjectLine = {
      path,
      name: projectNameOf(path),
      added: added.has(path),
      hidden: hidden.has(path),
      isDefault: !!prefs.defaultPath && pathOf(prefs.defaultPath) === path,
      // An agent whose worktree alone is gone leaves its project where it is.
      missing: gone ? gone.has(path) : here.some(agent => agent.pathMissing && (!agent.worktreePath || !!agent.projectMissingSince)),
      missingSince: Math.min(...here.map(agent => timeOf(agent.projectMissingSince) || Infinity)),
      team: leadFirst(here.filter(agent => agent.kind !== 'chat')),
      inside: [],
      programs: [...new Set(here.map(agent => programOf(agent.provider)))],
      chats: list.projects[0]?.rows ?? [],
      holding: [...list.snoozed, ...list.settled].filter(row => chatHoldsBack(here.find(agent => agent.id === row.chat.runner?.id))),
      snoozed: list.snoozed.length,
      settled: list.settled.length,
      counts: countsOf(here, path),
      activeAt: Math.max(0, ...told, ...here.map(agent => timeOf(agent.lastActivity))) || null,
    };
    if (line.missing) line.inside = teamsInside(path, agents, chats);
    // Placed by its turns: `lastActivity` moves at each repaint of a terminal, and the rows would change places.
    return { line, turn: Math.max(0, ...told, ...here.map(agent => timeOf(agent.restSince ?? agent.statusSince ?? agent.lastActivity))) };
  })
    .sort((a, b) => Number(a.line.hidden) - Number(b.line.hidden) || b.turn - a.turn || a.line.name.localeCompare(b.line.name) || a.line.path.localeCompare(b.line.path))
    .map(({ line }) => line);
}

const count = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;

/** `5 projects · 6 agents · 1 hidden`, over the title. */
export function projectsLine(lines: readonly ProjectLine[]): string {
  const agents = lines.reduce((n, line) => n + line.team.length, 0);
  const hidden = lines.filter(line => line.hidden).length;
  return [count(lines.length, 'project'), agents > 0 && count(agents, 'agent'), hidden > 0 && `${hidden} hidden`].filter(Boolean).join(' · ');
}

/** The one state a project's row says: who works, else who asks, else what failed; null at rest. */
export function workWord(counts: ProjectCounts): { word: string; state: RowState | null } {
  if (counts.working > 0) return { word: `${counts.working} at work`, state: 'working' };
  if (counts.asks > 0) return { word: count(counts.asks, 'asks you', 'ask you'), state: 'asks' };
  if (counts.error > 0) return { word: count(counts.error, 'error'), state: 'error' };
  return { word: 'at rest', state: null };
}

/** Under the number of a project's agents: who works, asks or fails, and beside them those stopped (8.41). */
export function agentsNote(counts: ProjectCounts): string {
  const total = Object.values(counts).reduce((sum, n) => sum + n, 0);
  if (total === 0) return 'none yet';
  if (counts.stopped === total) return `${total} stopped`;
  const busy = [
    counts.working > 0 && `${counts.working} at work`,
    counts.asks > 0 && count(counts.asks, 'asks you', 'ask you'),
    counts.error > 0 && count(counts.error, 'error'),
  ].filter(Boolean);
  return busy.length ? [...busy, ...(counts.stopped > 0 ? [`${counts.stopped} stopped`] : [])].join(' · ') : 'at rest';
}

/** Under the number of its chats. */
export function chatsNote({ open, snoozed, settled }: { open: number; snoozed: number; settled: number }): string {
  const away = [snoozed > 0 && `${snoozed} snoozed`, settled > 0 && `${settled} settled`].filter(Boolean).join(' · ');
  return away || (open > 0 ? 'none settled' : 'none yet');
}

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const DAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
const two = (n: number) => String(n).padStart(2, '0');
const clock = (at: Date) => `${two(at.getHours())}:${two(at.getMinutes())}`;
const day = (at: Date, now: Date) => `${at.getDate()} ${MONTHS[at.getMonth()]}${at.getFullYear() === now.getFullYear() ? '' : ` ${at.getFullYear()}`}`;
/** Whether it is the day that many days before today, whatever the hour or the length of a day. */
const daysBefore = (at: Date, now: Date, days: number) => at.toDateString() === new Date(now.getFullYear(), now.getMonth(), now.getDate() - days).toDateString();
const dateOf = (at: number | null) => (at === null || !Number.isFinite(at) ? null : new Date(at));

/** `today 10:48`, `yesterday`, `3 Dec`; nothing for a moment nobody knows. */
export function activeWords(ms: number | null, now: Date): string {
  const at = dateOf(ms);
  if (!at) return '';
  if (daysBefore(at, now, 0)) return `today ${clock(at)}`;
  return daysBefore(at, now, 1) ? 'yesterday' : day(at, now);
}

/** `10:47` for today, `6 Dec 18:02` for another day. */
const moment = (at: Date, now: Date) => `${daysBefore(at, now, 0) ? '' : `${day(at, now)} `}${clock(at)}`;

/** `since 10:47`, `since 6 Dec 18:02`, after a folder that is missing; nothing for a moment nobody knows. */
export function missingWords(ms: number, now: Date): string {
  const at = dateOf(ms);
  return at ? `since ${moment(at, now)}` : '';
}

/** Why a project's folder was not found again, in the app's words, its home as `~`. */
export const notMovedWords = (why: string): string =>
  `Not moved: ${why.trim().replace(/[.\s]+$/, '')}.`.replace(/(?<=\s)(?:\/(?:Users|home)\/[^/\s]+(?=\/)|[A-Za-z]:\\Users\\[^\\]+(?=\\))/g, '~');

/** The same at the right of a message found: `09:21`, `yesterday`, `Mon`, `1 Dec`. */
export function foundWhen(ms: number | null, now: Date): string {
  const at = dateOf(ms);
  if (!at) return '';
  if (daysBefore(at, now, 0)) return clock(at);
  if (daysBefore(at, now, 1)) return 'yesterday';
  return [2, 3, 4, 5, 6].some(days => daysBefore(at, now, days)) ? DAYS[at.getDay()] : day(at, now);
}

/** The same in a tile: its large word, and the one under it. */
export function activeTile(ms: number | null, now: Date): { large: string; small: string } {
  const at = dateOf(ms);
  if (!at) return { large: '', small: 'none yet' };
  return daysBefore(at, now, 0) ? { large: clock(at), small: 'today' } : { large: day(at, now), small: clock(at) };
}

/** Whether its row says that its folder is gone: not when its whole project's is, which the page says once, above. */
export const folderGone = (agent: AgentStatus): boolean => !!agent.pathMissing && !agent.projectMissingSince;

/**
 * What the row of an agent at rest says of the text left in its field, which holds back a folder to be found again (8.49);
 * null for any other, and where Tars cannot tell: its row then stays as it is at rest (8.52).
 */
export function fieldSays(agent: AgentStatus): string | null {
  return agent.projectMissingSince && agent.fieldText === 'text' && stateOf(agent) === 'rest' ? 'Text left in its field' : null;
}

/**
 * What a member's row says: Home's line, but for one asleep, whose state is said beside it, and for one at rest in a
 * project whose folder is missing (8.14, 8.41): only when it was last active. The page says since when the folder is missing.
 */
export function teamSays(agent: AgentStatus, now: Date): string {
  if (agent.pathMissing && agent.projectMissingSince) {
    const last = dateOf(timeOf(agent.restSince ?? agent.lastActivity) || null);
    return !last || ['working', 'asks'].includes(stateOf(agent)) ? agentSays({ ...agent, pathMissing: false }, now) : moment(last, now);
  }
  const at = dateOf(Date.parse(agent.asleepSince ?? ''));
  if (agent.pathMissing || agent.waking || agent.status !== 'asleep' || flat(agent.error) || !at) return agentSays(agent, now);
  return `since ${moment(at, now)}`;
}

/** How many chats a removal moves to Settled. */
export const chatsToSettle = (chats: readonly ChatView[], projectPath: string): number =>
  chats.filter(chat => pathOf(chat.projectPath) === pathOf(projectPath) && !chat.settledAt).length;

/** What a removal does, one line each (8.11): its agents, its chats, then its folder, `missing` when it is not there. */
export function removalLines({ path, agents, chats, missing = false }: { path: string; agents: number; chats: number; missing?: boolean }): string[] {
  return [
    ...(agents > 0 ? [agents === 1 ? 'Its agent stops and is removed.' : `Its ${agents} agents stop and are removed.`] : []),
    ...(chats > 0 ? [`Its ${chats === 1 ? 'chat moves' : `${chats} chats move`} to Settled, read only.`] : []),
    `${tildePath(path)} ${missing ? 'is missing' : 'stays on disk, untouched'}.`,
  ];
}

/** A session's title; its project and its moment for one whose CLI kept none. */
export const sessionTitle = (session: ProjectSession, now: Date): string =>
  session.title || [projectNameOf(session.projectPath), activeWords(Date.parse(session.lastActiveAt), now)].filter(Boolean).join(', ');

type ByCli = SessionList['byProvider'];

/** The CLIs a project's sessions can be filtered by, the most used first; none when there is only one. */
export const sessionClis = (byCli: ByCli): Array<{ value: string; label: string }> =>
  (byCli && byCli.length > 1 ? byCli.map(({ provider }) => ({ value: provider, label: cliWord(provider) })) : []);

/** The tile of a project's sessions: how many, and of which CLI. */
export function sessionsTile(byCli: ByCli): { large: string; small: string } {
  if (!byCli) return { large: '', small: '' };
  return { large: `${byCli.reduce((sum, one) => sum + one.count, 0)}`, small: byCli.map(one => `${cliWord(one.provider)} ${one.count}`).join(' · ') || 'none yet' };
}

/** The CLIs whose sessions were not read, each once: those that failed, then those Tars does not read. */
export function notRead(list: Pick<SessionList, 'unread' | 'notRead'>): string[] {
  const failed = list.unread.map(one => cliWord(one.provider));
  const unknown = (list.notRead ?? []).filter(one => !failed.includes(cliWord(one.provider)));
  return [...new Set([...failed, ...unknown.map(one => `${one.byHand ? 'some of ' : ''}${cliWord(one.provider)}`)])];
}
export function notReadWords(list: Pick<SessionList, 'unread' | 'notRead'>): string {
  const names = notRead(list);
  return names.length > 0 ? `Not read: ${names.join(', ')}.` : '';
}

/** What is shown of the sessions before the rest is asked for. */
export const SESSIONS = 5;

/** The sessions a project's page lists, and how many more a press shows. The open one is listed wherever it comes. */
export function sessionsShown(sessions: readonly ProjectSession[], { cli, all, open }: { cli: string | null; all: boolean; open: string | null }): { rows: ProjectSession[]; more: number } {
  const kept = sessions.filter(session => cli === null || session.provider === cli);
  const rows = all ? kept : kept.filter((session, i) => i < SESSIONS || session.key === open);
  return { rows, more: kept.length - rows.length };
}

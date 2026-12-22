import type { AgentStatus, ChatView } from '@/types/electron';
import { shortModel } from '@/components/Chat/team-view';
import { projectNameOf } from '@/hooks/useChats';
import { sectionOf } from './chat-sections';
import { snoozeLabel } from './chat-snooze';
import { getProviderDef, providerWord } from './providers';

/**
 * What the sidebar lists: the chats of the records and the agents of the fleet, by project (4.01 of
 * design/b/shell-home.pen). A project's orchestrator and its chat Main are one conversation, so one row, the chat's,
 * under the orchestrator's name. An agent that runs a chat is that chat's row. A pinned, snoozed or settled chat is
 * under its own head and nowhere else. The order never follows who works: rows would move under the pointer.
 */

export type RowState = 'working' | 'asks' | 'error' | 'waking' | 'asleep' | 'stopped' | 'rest';

interface RowBase {
  key: string;
  title: string;
  /** The line under the title. */
  sub: string;
  state: RowState;
  /** What the right of the row says: the state, or how long ago it was active. */
  word: string;
  projectPath: string;
}
export type ChatRowData = RowBase & { kind: 'chat'; chat: ChatView };
export type AgentRowData = RowBase & { kind: 'agent'; agentId: string };
export type SidebarRow = ChatRowData | AgentRowData;

export interface SidebarProject {
  path: string;
  name: string;
  rows: SidebarRow[];
  /** What it says with no row; null with one. */
  empty: string | null;
}

export interface SidebarList {
  pinned: ChatRowData[];
  projects: SidebarProject[];
  snoozed: ChatRowData[];
  settled: ChatRowData[];
}

const WORDS: Record<Exclude<RowState, 'rest'>, string> = {
  working: 'working', asks: 'asks you', error: 'error', waking: 'waking', asleep: 'asleep', stopped: 'stopped',
};

/** How long ago, in its largest unit: `now`, `2m`, `2h`, `1d`; nothing for no date. */
export function ago(iso: string | undefined, now: number): string {
  const at = iso ? Date.parse(iso) : NaN;
  if (Number.isNaN(at)) return '';
  const minutes = Math.floor((now - at) / 60_000);
  if (minutes < 1) return 'now';
  if (minutes < 60) return `${minutes}m`;
  const hours = Math.floor(minutes / 60);
  return hours < 24 ? `${hours}h` : `${Math.floor(hours / 24)}d`;
}

type Named = Pick<AgentStatus, 'provider' | 'model' | 'sessionModel' | 'localModel'>;

/** The model by its name, `Opus 5.5` or `DeepSeek R1`; its id when Tars has no name for it. */
function modelWord(agent: Named): string {
  const id = agent.sessionModel || agent.model || agent.localModel;
  if (!id) return 'Default';
  const known = getProviderDef(agent.provider ?? 'claude')?.models.find(model => model.id === id)?.name;
  if (known) return known;
  const family = shortModel({ ...agent, provider: 'claude' });
  return /^(fable|mythos|opus|sonnet|haiku)\b/.test(family) ? family[0].toUpperCase() + family.slice(1) : id;
}

/** An agent's line: its CLI, its model, its branch. A provider reached with a key runs on claude. */
export function agentLine(agent: Named & Pick<AgentStatus, 'branchName'>): string {
  const def = agent.provider ? getProviderDef(agent.provider) : undefined;
  const cli = def && !def.requiresCli ? 'claude' : providerWord(agent.provider);
  return [cli, modelWord(agent), agent.branchName].filter(Boolean).join(' · ');
}

function stateOf(status: AgentStatus['status'] | undefined, waking: boolean): RowState {
  if (waking) return 'waking';
  switch (status) {
    case 'running': return 'working';
    case 'waiting': return 'asks';
    case 'error': return 'error';
    case 'asleep': return 'asleep';
    case 'stopped': return 'stopped';
    default: return 'rest';
  }
}

const said = (state: RowState, since: string | undefined, now: number) => (state === 'rest' ? ago(since, now) : WORDS[state]);

/** One path for a folder, however it was saved. */
const pathOf = (path: string) => path.replace(/[\\/]+$/, '') || path;

export function sidebarList({ chats, agents, added, now }: {
  chats: readonly ChatView[];
  agents: readonly AgentStatus[];
  /** The projects the user added to Tars, which show with nothing in them. */
  added: readonly string[];
  now: number;
}): SidebarList {
  const byId = new Map(agents.map(agent => [agent.id, agent]));
  const running = new Set(chats.map(chat => chat.runner?.id).filter(Boolean));

  const chatRow = (chat: ChatView): ChatRowData => {
    const agent = chat.runner ? byId.get(chat.runner.id) : undefined;
    const isMain = chat.number === 1;
    const place = sectionOf(chat, now);
    const elsewhere = place === 'Pinned' || place === 'Snoozed' || place === 'Settled';
    const away = place === 'Snoozed' || place === 'Settled';
    const state = away ? 'rest' : stateOf(agent?.status ?? chat.runner?.status, !!(agent?.waking ?? chat.runner?.waking));
    return {
      kind: 'chat',
      key: `chat:${chat.id}`,
      chat,
      projectPath: pathOf(chat.projectPath),
      title: isMain && chat.title === 'Main' && chat.runner?.name ? chat.runner.name : chat.title,
      sub: elsewhere ? `${projectNameOf(chat.projectPath)} #${chat.number}`
        : isMain && agent ? agentLine(agent)
          : agent ? `chat · ${modelWord(agent)}` : 'chat',
      state,
      word: place === 'Snoozed' ? snoozeLabel(chat.snoozedUntil, new Date(now)) ?? '' : said(state, chat.lastActivityAt, now),
    };
  };
  const agentRow = (agent: AgentStatus): AgentRowData => {
    const state = stateOf(agent.status, !!agent.waking);
    return {
      kind: 'agent',
      key: `agent:${agent.id}`,
      agentId: agent.id,
      projectPath: pathOf(agent.projectPath),
      title: agent.name || agent.id,
      sub: agentLine(agent),
      state,
      word: said(state, agent.restSince ?? agent.statusSince, now),
    };
  };

  const newest = [...chats].sort((a, b) => (Date.parse(b.lastActivityAt) || 0) - (Date.parse(a.lastActivityAt) || 0)
    || a.projectPath.localeCompare(b.projectPath) || a.number - b.number);
  const placed = (name: ReturnType<typeof sectionOf>) => newest.filter(chat => sectionOf(chat, now) === name).map(chatRow);
  const open = newest.filter(chat => ['Active', 'Working'].includes(sectionOf(chat, now)));
  const team = agents.filter(agent => agent.kind !== 'chat' && !running.has(agent.id));

  const paths = new Set([...added, ...agents.map(agent => agent.projectPath), ...chats.map(chat => chat.projectPath)].filter(Boolean).map(pathOf));
  const projects = [...paths]
    .map(path => ({ path, name: projectNameOf(path) }))
    .sort((a, b) => a.name.localeCompare(b.name) || a.path.localeCompare(b.path))
    .map(({ path, name }) => {
      const here = team.filter(agent => pathOf(agent.projectPath) === path);
      const down = (agent: AgentStatus) => agent.status === 'asleep' || agent.status === 'stopped';
      const talks = open.filter(chat => pathOf(chat.projectPath) === path);
      const rows: SidebarRow[] = [
        ...talks.filter(chat => chat.number === 1).map(chatRow),
        ...here.filter(agent => agent.role === 'orchestrator').map(agentRow),
        ...here.filter(agent => agent.role !== 'orchestrator' && !down(agent)).map(agentRow),
        ...talks.filter(chat => chat.number !== 1).map(chatRow),
        ...here.filter(agent => agent.role !== 'orchestrator' && agent.status === 'asleep').map(agentRow),
        ...here.filter(agent => agent.role !== 'orchestrator' && agent.status === 'stopped').map(agentRow),
      ];
      const had = chats.some(chat => pathOf(chat.projectPath) === path);
      return { path, name, rows, empty: rows.length > 0 ? null : had ? `No chats in ${name}.` : 'No chats yet.' };
    });

  return { pinned: placed('Pinned'), projects, snoozed: placed('Snoozed'), settled: placed('Settled') };
}

/** The rows a search keeps, in the list's own order, those put away included: by title, line or project. */
export function searchRows(list: SidebarList, query: string): SidebarRow[] {
  const typed = query.trim().toLowerCase();
  const all: SidebarRow[] = [...list.pinned, ...list.projects.flatMap(project => project.rows), ...list.snoozed, ...list.settled];
  return all.filter(row => [row.title, row.sub, projectNameOf(row.projectPath)].some(text => text.toLowerCase().includes(typed)));
}

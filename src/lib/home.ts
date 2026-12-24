import type { AgentStatus, ChatView } from '@/types/electron';
import { projectNameOf } from '@/hooks/useChats';
import { asleepLine, wakingLine } from './asleep-line';
import { blockedReason } from './blocked-reason';
import { permissionAskLine } from './permission-ask';
import { countsLine, pathOf, stateOf, type ProjectCounts } from './project-counts';
import { ago, sidebarList, type SidebarRow } from './sidebar-rows';
import { flat, stopLine } from './stop-line';

/**
 * What Home says of one project: its title and the line under it, a card for each agent that asks, the other projects
 * that ask, and a line for each agent (5.01 to 5.28 of design/b/shell-home.pen). Its failures are listed, and pinned,
 * in __tests__/lib/home.test.ts.
 */

const NUMBERS = ['No', 'One', 'Two', 'Three', 'Four', 'Five', 'Six', 'Seven', 'Eight', 'Nine', 'Ten', 'Eleven', 'Twelve'];

/** `Three agents at work.`: those that work and those that ask. */
export function homeTitle(counts: ProjectCounts): string {
  if (Object.values(counts).every(n => n === 0)) return 'No agent yet.';
  const n = counts.asks + counts.working;
  return `${NUMBERS[n] ?? n} agent${n > 1 ? 's' : ''} at work.`;
}

const timeOf = (iso: string | undefined) => (iso ? Date.parse(iso) : NaN);
const agoWords = (iso: string | undefined, now: number) => {
  const said = ago(iso, now);
  return said === 'now' ? 'just now' : said && `${said} ago`;
};

/** The project's counts, and when its last turn ended once nobody works or asks. */
export function homeLine(counts: ProjectCounts, agents: readonly AgentStatus[], projectPath: string, now: number): string {
  const line = countsLine(counts);
  if (!line || counts.asks + counts.working > 0) return line;
  const rests = agents.filter(agent => pathOf(agent.projectPath) === pathOf(projectPath)).map(agent => timeOf(agent.restSince)).filter(at => !Number.isNaN(at));
  return rests.length > 0 ? `${line} · last turn ${agoWords(new Date(Math.max(...rests)).toISOString(), now)}` : line;
}

const RUNS = /^(bash|shell|local_shell|exec_command|run_shell_command|run_command|powershell)$/i;
const CHANGES = /^(write|edit|multiedit|notebookedit|write_file|edit_file|replace|patch|apply_patch)$/i;
const READS = /^(read|read_file|read_many_files|view)$/i;

/** A path as it is compared: one kind of slash, `.` and `..` followed, a Windows one in one case. */
function plainPath(path: string): string {
  const parts: string[] = [];
  for (const part of path.replace(/\\/g, '/').split('/')) {
    if (part === '..') parts.pop();
    else if (part && part !== '.') parts.push(part);
  }
  const plain = parts.join('/');
  return /^[a-z]:/i.test(plain) ? plain.toLowerCase() : plain;
}

/** Whether a path is in none of the agent's folders. A relative one is in the folder it works in. */
function isOutside(path: string | undefined, agent: AgentStatus): boolean {
  if (!path || !/^([\\/~]|[a-z]:)/i.test(path)) return false;
  const at = plainPath(path);
  return ![agent.projectPath, agent.worktreePath, agent.secondaryProjectPath]
    .some(folder => folder && (at === plainPath(folder) || at.startsWith(`${plainPath(folder)}/`)));
}

/** What an agent asks, after its name: `asks to run a command`. */
function asksWhat(agent: AgentStatus): string {
  const ask = agent.permissionAsk;
  if (!ask) {
    const blocked = blockedReason(agent);
    if (agent.waitingOn?.kind === 'question' || (!agent.waitingOn && blocked?.kind === 'question')) return 'asks a question';
    if (agent.waitingOn || blocked?.kind === 'permission') return 'asks permission';
    return blocked ? 'is not signed in' : 'asks you';
  }
  const tool = flat(ask.tool);
  const outside = isOutside(ask.fields.file_path ?? ask.fields.notebook_path ?? ask.fields.path, agent);
  const project = projectNameOf(agent.projectPath);
  if (RUNS.test(tool)) return 'asks to run a command';
  if (CHANGES.test(tool)) return outside ? `asks to change a file outside ${project}` : 'asks to change a file';
  if (READS.test(tool)) return outside ? `asks to read outside ${project}` : 'asks to read a file';
  if (/^(webfetch|web_fetch)$/i.test(tool)) return 'asks to open a web page';
  if (/^(websearch|web_search|google_web_search)$/i.test(tool)) return 'asks to search the web';
  return `asks to use ${tool}`;
}

export interface HomeAsk {
  agent: AgentStatus;
  name: string;
  what: string;
  /** permission: Tars holds it and answers here. question, dialog: only the agent's own page takes the answer. */
  kind: 'permission' | 'question' | 'dialog';
  title: string;
  /** What it asks, for the two Tars does not hold; the permission's card reads the call itself. */
  text: string;
}

/** The name the sidebar gives it: a chat's title for the agent that runs one, but for Main. */
function nameOf(agent: AgentStatus, chats: readonly ChatView[]): string {
  const chat = chats.find(one => one.runner?.id === agent.id);
  return chat && !(chat.number === 1 && chat.title === 'Main') ? chat.title : agent.name || agent.id;
}

const askedAt = (agent: AgentStatus) => {
  const at = timeOf(agent.permissionAsk?.askedAt ?? agent.dialogSince ?? agent.statusSince);
  return Number.isNaN(at) ? Infinity : at;
};

const asking = (agents: readonly AgentStatus[]) =>
  agents.filter(agent => stateOf(agent) === 'asks')
    .sort((a, b) => (askedAt(a) === askedAt(b) ? 0 : askedAt(a) - askedAt(b)));

/** A card for each agent of the project that asks, a chat's included, the oldest ask on top. */
export function asksOf(agents: readonly AgentStatus[], chats: readonly ChatView[], projectPath: string): HomeAsk[] {
  return asking(agents.filter(agent => pathOf(agent.projectPath) === pathOf(projectPath))).map(agent => {
    const what = asksWhat(agent);
    const name = nameOf(agent, chats);
    return {
      agent,
      name,
      what,
      kind: agent.permissionAsk ? 'permission' : what === 'asks a question' ? 'question' : 'dialog',
      title: `${name} ${what}`,
      text: flat(agent.waitingOn?.text ?? agent.programStatus?.msg),
    };
  });
}

export interface HomeOther { path: string; name: string; count: number; title: string }

/** The other projects that ask, one line each, in the order their oldest ask came. */
export function othersThatAsk(agents: readonly AgentStatus[], chats: readonly ChatView[], projectPath: string): HomeOther[] {
  const others = new Map<string, HomeOther>();
  for (const agent of asking(agents)) {
    const path = pathOf(agent.projectPath);
    if (!path || path === pathOf(projectPath)) continue;
    const seen = others.get(path);
    if (seen) seen.count += 1;
    else others.set(path, { path, name: projectNameOf(path), count: 1, title: `${nameOf(agent, chats)} ${asksWhat(agent)}` });
  }
  return [...others.values()];
}

/** The lines of a call a card shows closed. One line left over is shown: its count would take the same room. */
const CLOSED = 3;
export const askLines = (lines: string[], all: boolean) =>
  all || lines.length <= CLOSED + 1 ? { shown: lines, more: 0 } : { shown: lines.slice(0, CLOSED), more: lines.length - CLOSED };

/** An agent's line under its name: why it does nothing, else what it is on, else the last thing it did. */
export function agentSays(agent: AgentStatus, now: Date): string {
  if (agent.pathMissing) return `Its folder is gone: ${agent.projectPath}`;
  const waking = wakingLine(agent);
  if (waking) return waking;
  const task = flat(agent.currentTask);
  switch (stateOf(agent)) {
    case 'error': return flat(agent.error) || 'Its last turn failed';
    case 'stopped': return stopLine(agent, now) ?? 'Stopped';
    case 'asleep': return flat(agent.error) ? `Could not wake: ${flat(agent.error)}` : asleepLine(agent, now) ?? 'Asleep';
    case 'asks': {
      const held = permissionAskLine(agent, now);
      const blocked = blockedReason(agent);
      if (!held && !agent.waitingOn && blocked?.kind === 'auth') return flat(blocked.line);
      const what = asksWhat(agent);
      const text = held ? held.subject : flat(agent.waitingOn?.text ?? agent.programStatus?.msg);
      const words = what === 'asks a question' ? 'Asks' : what[0].toUpperCase() + what.slice(1);
      return text ? `${words}: ${text}` : words;
    }
    case 'working': {
      const since = timeOf(agent.statusSince);
      // A line it wrote about itself before this turn is about another one.
      const own = agent.checkpoint && !(timeOf(agent.checkpoint.at) < since) ? flat(agent.checkpoint.line) : '';
      const long = ago(agent.statusSince, now.getTime());
      return [own || task || 'Working', long !== 'now' && long].filter(Boolean).join(' · ');
    }
    default: {
      const done = flat(agent.checkpoint?.line) || task;
      return done ? [`Last: ${done}`, agoWords(agent.restSince, now.getTime())].filter(Boolean).join(', ') : 'No task yet';
    }
  }
}

const DAYS = ['sunday', 'monday', 'tuesday', 'wednesday', 'thursday', 'friday', 'saturday'];
const MONTHS = ['january', 'february', 'march', 'april', 'may', 'june', 'july', 'august', 'september', 'october', 'november', 'december'];
/** `thursday 10 december`, in the window's own time. */
export const dayWords = (at: Date) => `${DAYS[at.getDay()]} ${at.getDate()} ${MONTHS[at.getMonth()]}`;

/**
 * Who Home shows: the project's chat Main and the orchestrator it is with, then everybody else as the sidebar lists
 * them. A chat put away is there only while its agent works or asks.
 */
export function homeTeam({ agents, chats, projectPath, now }: {
  agents: readonly AgentStatus[];
  chats: readonly ChatView[];
  projectPath: string;
  now: number;
}): { main: ChatView | null; lead: AgentStatus | null; rows: SidebarRow[] } {
  const isHere = (one: { projectPath: string }) => !!one.projectPath && pathOf(one.projectPath) === pathOf(projectPath);
  const team = agents.filter(isHere);
  const talks = chats.filter(isHere);
  const main = talks.find(chat => chat.number === 1) ?? null;
  const lead = team.find(agent => agent.id === main?.runner?.id) ?? team.find(agent => agent.role === 'orchestrator' && agent.kind !== 'chat') ?? null;
  const busy = (chat: ChatView) => team.some(agent => agent.id === chat.runner?.id && ['working', 'asks'].includes(stateOf(agent)));
  const away = (chat: ChatView) => !!chat.settledAt || Date.parse(chat.snoozedUntil ?? '') > now;
  const listed = talks.filter(chat => !away(chat) || busy(chat)).map(chat => ({ ...chat, pinned: false, snoozedUntil: null, settledAt: null }));
  const all = sidebarList({ chats: listed, agents: team, added: [], now }).projects[0]?.rows ?? [];
  const rows = all.filter(row => (row.kind === 'chat' ? row.chat.id !== main?.id : !main || row.agentId !== lead?.id));
  return { main, lead, rows };
}

/** What a row offers against what its agent says: a restart after a failure, Resources when no terminal is left. */
export function rowAction(agent: AgentStatus): 'restart' | 'resources' | null {
  if (agent.pathMissing || (agent.status !== 'error' && agent.status !== 'asleep')) return null;
  if (/^No terminal can be opened/.test(flat(agent.error))) return 'resources';
  return agent.status === 'error' ? 'restart' : null;
}

/** The project Home shows: the one asked for, the one last shown, the most recently active, the first by name. */
export function homeProject({ asked, last, paths, agents }: {
  asked: string | null;
  last: string | null;
  paths: readonly string[];
  agents: readonly AgentStatus[];
}): string | null {
  const known = new Set(paths.map(pathOf));
  for (const path of [asked, last]) if (path && known.has(pathOf(path))) return pathOf(path);
  const active = agents.filter(agent => agent.projectPath && known.has(pathOf(agent.projectPath)))
    .sort((a, b) => (timeOf(b.lastActivity) || 0) - (timeOf(a.lastActivity) || 0))[0];
  if (active) return pathOf(active.projectPath);
  return [...known].sort((a, b) => projectNameOf(a).localeCompare(projectNameOf(b)))[0] ?? null;
}

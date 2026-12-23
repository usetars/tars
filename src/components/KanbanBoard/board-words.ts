import type { AgentStatus } from '@/types/electron';
import { stateOf, type RowState } from '@/lib/project-counts';

/**
 * A Hermes board as the Kanban page reads it, and what its cards say (chapter 9 of design/b/kanban.pen). Its failures are
 * listed, and pinned, in __tests__/components/kanban-board-words.test.ts.
 */

export type Kind = 'backlog' | 'todo' | 'doing' | 'other' | 'done';
export const KINDS: readonly Kind[] = ['backlog', 'todo', 'doing', 'other', 'done'];

/** Hermes's own eight columns, in its order: never folded onto fewer, which a move could not undo. */
const COLUMNS: Record<string, Kind> = {
  triage: 'todo', todo: 'todo', scheduled: 'backlog', ready: 'todo', running: 'doing', blocked: 'other', review: 'doing', done: 'done',
};

export const kindOf = (column: string): Kind => COLUMNS[column] ?? 'other';

/** The fields of a card the page reads; its dates are seconds. */
export interface HermesTask {
  id: string;
  title?: string;
  body?: string | null;
  status: string;
  assignee?: string | null;
  created_by?: string | null;
  created_at?: number | null;
  completed_at?: number | null;
  current_run_started_at?: number | null;
  comment_count?: number;
  /** The project's folder, for a card an agent of Tars filed. */
  tenant?: string | null;
}

export interface HermesTaskDetail {
  task: HermesTask;
  comments?: Array<{ id: number; author?: string; body: string; created_at?: number }>;
  events?: Array<{ id: number; kind: string; payload?: unknown; created_at?: number; run_id?: number | null }>;
  links?: { parents?: string[]; children?: string[] };
  link_tasks?: Array<{ id: string; title?: string; status?: string }>;
}

export interface Board {
  columns: string[];
  /** Every card but the archived ones, each with its column as `status`. */
  tasks: HermesTask[];
  /** Hermes's profiles, which a card can be given to. */
  profiles: string[];
}

const LANE = 'tars:';
/** The lane of Tars's agents where a card waits for one of them to take it (services/kanban-board.ts). */
const UNCLAIMED = 'tars:unclaimed';

/** The gateway answers `columns` as an array of `{ name, tasks }`, never a map. */
export function boardOf(payload: unknown): Board {
  const { columns, assignees } = (payload && typeof payload === 'object' ? payload : {}) as { columns?: unknown; assignees?: unknown };
  const board: Board = {
    columns: Object.keys(COLUMNS),
    tasks: [],
    profiles: Array.isArray(assignees) ? assignees.filter((one): one is string => typeof one === 'string' && !one.startsWith(LANE)) : [],
  };
  for (const column of Array.isArray(columns) ? columns : []) {
    const { name, tasks } = (column ?? {}) as { name?: unknown; tasks?: unknown };
    if (typeof name !== 'string' || name === 'archived') continue;
    if (!board.columns.includes(name)) board.columns.push(name);
    if (Array.isArray(tasks)) board.tasks.push(...tasks.map((task: HermesTask) => ({ ...task, status: name })));
  }
  return board;
}

/** `12 tasks`, or `6 of 12 tasks` when a filter hides some. */
export const countLine = (shown: number, total: number): string => `${shown === total ? '' : `${shown} of `}${total} task${total === 1 ? '' : 's'}`;

/** Who a card is given to. With neither `agent` nor `profile`, an agent Tars no longer has. */
export interface Holder { name: string; agent?: AgentStatus; profile?: true }

export function holderOf(assignee: string | null | undefined, agents: readonly AgentStatus[]): Holder | null {
  if (!assignee || assignee === UNCLAIMED) return null;
  if (!assignee.startsWith(LANE)) return { name: assignee, profile: true };
  // Hermes stores an assignee in lower case.
  const agent = agents.find(one => `${LANE}${one.id}`.toLowerCase() === assignee);
  return agent ? { name: agent.name || agent.id, agent } : { name: assignee };
}

/** What its holder does, when it is worth a word on the card: nothing for one at rest, or for a card that is done. */
export function workOf(task: HermesTask, holder: Holder | null): RowState | null {
  if (!holder || task.status === 'done') return null;
  if (holder.agent) {
    const state = stateOf(holder.agent);
    return state === 'working' || state === 'asks' || state === 'error' ? state : null;
  }
  return holder.profile && task.status === 'running' ? 'working' : null;
}

export interface Filters {
  kinds: readonly Kind[];
  /** Assignees as Hermes writes them; '' for the cards nobody holds. */
  holders: readonly string[];
}

/** What a filter calls the holder of a card. */
export const holderKey = (task: HermesTask, agents: readonly AgentStatus[]): string => (holderOf(task.assignee, agents) ? task.assignee ?? '' : '');

export const filterTasks = (tasks: readonly HermesTask[], { kinds, holders }: Filters, agents: readonly AgentStatus[]): HermesTask[] =>
  tasks.filter(task => (!kinds.length || kinds.includes(kindOf(task.status))) && (!holders.length || holders.includes(holderKey(task, agents))));

const pad = (n: number) => String(n).padStart(2, '0');

/** `10:31` today, else `Dec 7 · 18:04`. */
export function dayTime(seconds: number | null | undefined, now: Date): string {
  if (!seconds) return '';
  const date = new Date(seconds * 1000);
  const clock = `${pad(date.getHours())}:${pad(date.getMinutes())}`;
  return date.toDateString() === now.toDateString() ? clock : `${date.toLocaleDateString('en-US', { month: 'short', day: 'numeric' })} · ${clock}`;
}

/** `done by writer`, with the hour when that was today. */
export function doneWords(task: HermesTask, holder: Holder | null, now: Date): string {
  if (task.status !== 'done' || !holder) return '';
  const when = dayTime(task.completed_at, now);
  return [`done by ${holder.name}`, when.includes('·') ? '' : when].filter(Boolean).join(' · ');
}

export const projectOf = (task: HermesTask): string => (task.tenant ?? '').split(/[\\/]/).filter(Boolean).pop() ?? '';

/** The agent of Tars that filed the card, which signs it: Hermes records every one made over its API as its dashboard's. */
const filedBy = (task: HermesTask): string | undefined => /^Filed by (.+) \(Tars agent [^)]+\)\.$/m.exec(task.body ?? '')?.[1];

export const creatorOf = (task: HermesTask): string => filedBy(task) ?? nameOf(task.created_by);

const nameOf = (author: string | null | undefined): string => (!author || author === 'dashboard' ? 'You' : author);

/** The column each of Hermes's events leaves the card in. */
const MOVES: Record<string, string> = { promoted: 'ready', promoted_manual: 'ready', scheduled: 'scheduled', blocked: 'blocked', unblocked: 'ready', review_requested: 'review', completed: 'done' };

export interface Told { key: string; who: string; what: string; when: string; comment: boolean }

/** What happened to a card, newest first: its moves and its comments. An event the page has no words for is left out. */
export function activityOf(detail: HermesTaskDetail, holder: Holder | null, now: Date): Told[] {
  const { task, events = [], comments = [] } = detail;
  const told: Array<Told & { at: number }> = [];
  // Hermes does not say who asked over its API: on a card of the agents it may be one of them as well as the user.
  const byHand = filedBy(task) ? 'Tars' : 'You';
  for (const event of events) {
    const to = (event.payload as { status?: unknown } | null | undefined)?.status;
    const column = typeof to === 'string' && (event.kind === 'status' || event.kind === 'promoted') ? to : MOVES[event.kind];
    const said = event.kind === 'created' ? [creatorOf(task), 'created it']
      : event.kind === 'claimed' ? [holder?.name ?? 'Hermes', 'took it, running']
        // In a run it is its worker's doing; a promotion is Hermes's; the rest was asked for by hand.
        : column ? [event.run_id ? holder?.name ?? 'Hermes' : event.kind === 'promoted' ? 'Hermes' : byHand, `moved it to ${column}`]
          : null;
    if (said) told.push({ key: `event ${event.id}`, who: said[0], what: said[1], when: dayTime(event.created_at, now), at: event.created_at ?? 0, comment: false });
  }
  for (const { id, author, body, created_at: at } of comments) told.push({ key: `comment ${id}`, who: nameOf(author), what: body, when: dayTime(at, now), at: at ?? 0, comment: true });
  // The later of two in the same second comes first.
  return told.reverse().sort((a, b) => b.at - a.at).map(({ key, who, what, when, comment }) => ({ key, who, what, when, comment }));
}

/** Hermes's sentence, its long dash as a colon. */
export const plainWords = (words: string): string => words.replace(/\s*[\u2013\u2014]\s*/g, ': ');

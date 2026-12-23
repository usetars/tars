import { comparablePath, pathName } from './display-path';

/**
 * The first project's one screen, in words and counts (3.0.0, BAC-715; frames `A1` to `A7 · First project` of
 * design/b/first-launch.pen): the conversations main found in the last 30 days, grouped by folder, each folder a
 * project to add and each conversation an agent to come. Pure: the screen is components/FirstRun/FirstProject.tsx.
 */

// The channels of PR #903 (`electronAPI.conversations`), as its electron.d.ts words them. Its types come with it: this
// block then goes, for an import from '@/types/electron'.
export interface RecentConversation {
  key: string;
  provider: 'claude' | 'codex' | 'pi';
  id: string;
  folder: string;
  folderExists: boolean;
  folderIssue: string | null;
  title: string | null;
  lastActiveAt: string;
  model: string | null;
  account: { id: string; label: string } | 'ambiguous' | 'unknown' | null;
  organization: string | null;
  held: { agentId: string; name: string } | null;
  openElsewhere: boolean | null;
  cliInstalled: boolean;
  unreadable?: string;
}
export interface ConversationSource {
  key: string;
  label: string;
  path: string;
  state: 'read' | 'unreadable' | 'absent';
  count: number;
  code?: string;
  error?: string;
}
export type TakeUpResult =
  | { key: string; success: true; agentId: string; name: string; note?: string }
  | { key: string; success: false; code: string; error: string };
/** `label` and `conversations`: asked of PR 903 for the frame `A2`, which shows what is found while the rest is read. */
export interface ConversationsProgress {
  key: string;
  state: 'reading' | ConversationSource['state'];
  count: number;
  label?: string;
  conversations?: RecentConversation[];
}
export interface ConversationsApi {
  listRecent: (params?: { days?: number }) => Promise<{ conversations: RecentConversation[]; sources: ConversationSource[]; readAt: string }>;
  takeUp: (params: { keys: string[]; accounts?: Record<string, string> }) => Promise<{ results: TakeUpResult[] }>;
  onProgress: (callback: (event: ConversationsProgress) => void) => () => void;
}
/** The channels, or undefined in a Tars that has none: the first run then stays as it was. */
export const conversationsApi = (): ConversationsApi | undefined =>
  typeof window === 'undefined' ? undefined : (window.electronAPI as { conversations?: ConversationsApi } | undefined)?.conversations;

export interface FoundProject {
  folder: string;
  name: string;
  /** The conversations taken up as its agents. */
  keys: string[];
  /** Those of a Claude account Tars does not have, until it is signed in. */
  waiting: number;
}
export type Source = Pick<ConversationSource, 'key' | 'label'> & { state: ConversationsProgress['state'] };
export interface Refusal { folder: string; error: string }

const count = (n: number, word: string) => `${n} ${word}${n === 1 ? '' : 's'}`;
const joined = (words: string[]) => words.length < 2 ? words.join('') : `${words.slice(0, -1).join(', ')} and ${words[words.length - 1]}`;

/** Whether main would take it up, its account aside (services/conversation-takeup.ts refuses the rest). */
const free = (c: RecentConversation) =>
  !c.held && c.folderExists && !c.folderIssue && c.cliInstalled && c.openElsewhere !== true && !c.unreadable;

/** One project per folder: the folders the user chose, then those found, the newest conversation first. */
export function foundProjects(conversations: readonly RecentConversation[], chosen: readonly string[] = []): FoundProject[] {
  const projects = new Map<string, FoundProject>();
  const at = (folder: string) => {
    const key = comparablePath(folder);
    const known = projects.get(key);
    if (known) return known;
    const made: FoundProject = { folder, name: pathName(folder) || folder, keys: [], waiting: 0 };
    projects.set(key, made);
    return made;
  };
  chosen.forEach(at);
  const newest = new Map<string, number>();
  for (const c of conversations) {
    if (!free(c)) continue;
    const project = at(c.folder);
    if (c.account === 'unknown') project.waiting++;
    else project.keys.push(c.key);
    const key = comparablePath(c.folder);
    newest.set(key, Math.max(newest.get(key) ?? 0, Date.parse(c.lastActiveAt) || 0));
  }
  const first = new Set(chosen.map(comparablePath).filter(key => !newest.has(key)));
  const rank = (p: FoundProject) => first.has(comparablePath(p.folder)) ? Infinity : newest.get(comparablePath(p.folder)) ?? 0;
  // Two chosen folders are both Infinity, whose difference is not a number: equal, they keep their order.
  return [...projects.values()].sort((a, b) => rank(a) === rank(b) ? 0 : rank(b) - rank(a));
}

/** "12 agents", "5 agents · 6 waiting"; nothing for a chosen folder with no conversation. */
export function projectCount(p: Pick<FoundProject, 'keys' | 'waiting'>): string {
  return [
    p.keys.length ? count(p.keys.length, 'agent') : '',
    p.waiting ? `${p.waiting} waiting` : '',
  ].filter(Boolean).join(' · ');
}

export const pickedLine = (found: number, picked: number) => `last 30 days · ${picked} of ${found} picked`;
export const addLabel = (picked: number, reading: boolean) => reading || picked === 0 ? 'Add projects' : `Add ${count(picked, 'project')}`;

/** Pi answers "not supported" until Tars reads its sessions: neither a chip nor a failure (it is in no frame). */
const shown = (s: { state: string; code?: string }) => s.state !== 'absent' && s.code !== 'ENOTSUP';
export const sourceChips = (sources: readonly ConversationSource[]): Source[] =>
  sources.filter(shown).map(({ key, label, state }) => ({ key, label, state }));

export const readingLine = (sources: readonly Source[]) => `reading ${joined(sources.filter(s => s.state === 'reading').map(s => s.label))}`;

/** "Codex could not be read · permission denied": never the path nor the code, which stay in the tooltip. */
export function unreadLine(sources: readonly ConversationSource[]): string | null {
  const failed = sources.filter(s => s.state === 'unreadable' && shown(s));
  if (failed.length === 0) return null;
  const denied = failed.every(s => s.code === 'EACCES' || s.code === 'EPERM');
  return `${joined(failed.map(s => s.label))} could not be read${denied ? ' · permission denied' : ''}`;
}

/** The conversations signing in to one more Claude account would bring, or null. */
export function waitingAccount(conversations: readonly RecentConversation[]): string | null {
  const n = conversations.filter(c => free(c) && c.account === 'unknown').length;
  return n ? `Another Claude account · ${count(n, 'conversation')}` : null;
}

/** Main takes 50 conversations up a call (TAKE_UP_CAP). */
export function takeUpBatches(keys: readonly string[], size = 50): string[][] {
  const once = [...new Set(keys)];
  return Array.from({ length: Math.ceil(once.length / size) }, (_, i) => once.slice(i * size, (i + 1) * size));
}

/** Two of the user's accounts in one organisation: main cannot tell which began it, and takes it on the one named here. */
export function takeUpAccounts(conversations: readonly RecentConversation[], keys: readonly string[]): Record<string, string> {
  const asked = new Set(keys);
  return Object.fromEntries(conversations.filter(c => asked.has(c.key) && c.account === 'ambiguous').map(c => [c.key, 'default']));
}

/** What was made, project by project, from main's answers. */
export function addedSummary(picked: readonly FoundProject[], results: readonly TakeUpResult[], refused: readonly Refusal[] = []) {
  const by = new Map(results.map(r => [r.key, r]));
  const rows = picked.map(p => {
    const no = refused.find(r => r.folder === p.folder);
    if (no) return { folder: p.folder, name: p.name, refused: true, partial: false, word: refusalWord(no.error), why: no.error };
    const its = p.keys.flatMap(key => by.get(key) ?? []);
    const made = its.filter(r => r.success).length;
    const not = its.length - made;
    return {
      folder: p.folder, name: p.name, refused: false, partial: not > 0,
      word: [made ? count(made, 'agent') : '', not ? `${not} not resumed` : ''].filter(Boolean).join(' · '),
      why: [...new Set(its.flatMap(r => r.success ? [] : [r.error]))].join('\n'),
    };
  });
  const agents = results.filter(r => r.success).length;
  return { line: [count(rows.filter(r => !r.refused).length, 'project'), agents ? count(agents, 'agent') : ''].filter(Boolean).join(' · '), rows };
}

/** Main's sentence (`fs:add-custom-project` gives no code) in the frame's word; any other is "not added", main's own in the tooltip. */
function refusalWord(error: string): string {
  if (error === 'Folder not found') return 'not found';
  return error.startsWith('A folder of credentials') ? 'not allowed' : 'not added';
}

/** When main refused every one, the list stays, and each is said above it. */
export function refusedLines(refused: readonly Refusal[]): string[] {
  return refused.map(r => `${pathName(r.folder) || r.folder} could not be added · ${refusalWord(r.error)}`);
}

/** A path cut in its middle: its two ends say where it is and which one it is. */
export function middleCut(text: string, max: number): string {
  if (text.length <= max) return text;
  const head = Math.ceil((max - 1) / 2);
  return `${text.slice(0, head)}…${text.slice(text.length - (max - 1 - head))}`;
}

/** How many rows lie wholly under the list's foot, for "28 more". */
export const rowsBelow = ({ rows, rowHeight, scrollTop, height }: { rows: number; rowHeight: number; scrollTop: number; height: number }) =>
  rowHeight > 0 ? Math.max(0, rows - Math.ceil((scrollTop + height) / rowHeight)) : 0;

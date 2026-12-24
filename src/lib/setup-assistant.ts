/**
 * The setup assistant's steps, and where the user stopped (3.0.0, DES-198; frames 1.19 to 1.86 of
 * design/b/first-launch.pen). Pure: the page is app/setup, the screens components/SetupAssistant.
 */

export type SetupStepId = 'welcome' | 'account' | 'agents' | 'project' | 'dictation' | 'ready';
export interface SetupStepInfo { id: SetupStepId; title: string; need: '' | 'optional' | 'required' }
/** `at`: the step on screen. `done`: the ones passed. `finished`: Open Tars was pressed once. */
export interface SetupProgress { at: SetupStepId; done: SetupStepId[]; finished: boolean }

/** Where the progress is kept: this window's localStorage, with the theme. */
export const SETUP_KEY = 'tars-setup';

const STEPS: readonly SetupStepInfo[] = [
  { id: 'welcome', title: 'Welcome', need: '' },
  { id: 'account', title: 'Tars account', need: 'optional' },
  { id: 'agents', title: 'Agents', need: 'required' },
  { id: 'project', title: 'First project', need: 'required' },
  { id: 'dictation', title: 'Dictation', need: 'optional' },
  { id: 'ready', title: 'Ready', need: '' },
];

/** The steps this Tars can do something in: the account and dictation wait for their engine. */
export function shownSteps(engines: { account: boolean; dictation: boolean }): readonly SetupStepInfo[] {
  return STEPS.filter(s => (s.id !== 'account' || engines.account) && (s.id !== 'dictation' || engines.dictation));
}

export const startOver = (): SetupProgress => ({ at: 'welcome', done: [], finished: false });

const indexOf = (steps: readonly SetupStepInfo[], id: SetupStepId) => steps.findIndex(s => s.id === id);

/** The line above a page's title. */
export function kicker(progress: SetupProgress, steps: readonly SetupStepInfo[]): string {
  const n = indexOf(steps, progress.at);
  return n <= 0 ? 'Before you start' : `${n} / ${steps.length - 1}  ·  ${steps[n].title}`;
}

/** The left panel's rows. On the finished list no step is on screen: every one is passed. */
export function stepRows(progress: SetupProgress, steps: readonly SetupStepInfo[]) {
  const listed = progress.finished && progress.at === 'ready';
  return steps.map((step, n) => {
    const current = !listed && step.id === progress.at;
    const done = listed || (!current && progress.done.includes(step.id));
    return { id: step.id, text: `[${current ? '>' : done ? 'x' : ' '}] ${n}  ${step.title}`, word: done ? 'done' : step.need, current };
  });
}

/** Continue: the step on screen is passed, and the next one opens. Once finished, a step opened by Change goes back to the list. */
export function advance(progress: SetupProgress, steps: readonly SetupStepInfo[]): SetupProgress {
  const done = progress.done.includes(progress.at) ? progress.done : [...progress.done, progress.at];
  if (progress.finished || progress.at === 'ready') return { at: 'ready', done, finished: true };
  return { at: steps[indexOf(steps, progress.at) + 1]?.id ?? 'ready', done, finished: false };
}

export function goBack(progress: SetupProgress, steps: readonly SetupStepInfo[]): SetupProgress {
  if (progress.finished) return { ...progress, at: 'ready' };
  return { ...progress, at: steps[Math.max(0, indexOf(steps, progress.at) - 1)].id };
}

/** Change, on the finished list. */
export const change = (progress: SetupProgress, at: SetupStepId): SetupProgress => ({ ...progress, at });

/**
 * Where the assistant opens: where it was left, never past a required step nobody passed. `hasAgents`: a Tars set up
 * before the assistant existed opens on the finished list. `asked`: the step a button elsewhere leads to, which opens in
 * place of that list.
 */
export function resumeAt(kept: string | null, steps: readonly SetupStepInfo[], hasAgents: boolean, asked?: string | null): SetupProgress {
  const read = parse(kept);
  const listed = steps.find(s => s.id === asked)?.id ?? 'ready';
  if (!read) return hasAgents ? { at: listed, done: steps.map(s => s.id), finished: true } : startOver();
  if (read.finished) return { ...read, at: listed };
  const wanted = STEPS.findIndex(s => s.id === read.at);
  const missed = steps.find(s => s.need === 'required' && !read.done.includes(s.id));
  // The step it was left at, else the next one this Tars shows.
  const open = steps.find(s => STEPS.indexOf(s) >= wanted) ?? steps[steps.length - 1];
  return { ...read, at: missed && indexOf(steps, missed.id) < indexOf(steps, open.id) ? missed.id : open.id };
}

function parse(kept: string | null): SetupProgress | null {
  try {
    const read = JSON.parse(kept ?? 'null') as Partial<SetupProgress> | null;
    const known = (id: unknown): id is SetupStepId => STEPS.some(s => s.id === id);
    if (!read || !known(read.at) || !Array.isArray(read.done)) return null;
    return { at: read.at, done: read.done.filter(known), finished: read.finished === true };
  } catch {
    return null;
  }
}

/** Whether the assistant was gone through once, for the first run that opens it. */
export const setupFinished = (kept: string | null): boolean => parse(kept)?.finished === true;

const count = (n: number, word: string) => `${n} ${word}${n === 1 ? '' : 's'}`;

/** "2 projects · 1 agent", an orchestrator being its project's, as the first project's screen counts them. */
export function fleetLine(agents: ReadonlyArray<{ projectPath: string; role?: string }>): string {
  const projects = new Set(agents.map(a => a.projectPath)).size;
  const others = agents.filter(a => a.role !== 'orchestrator').length;
  return [projects ? count(projects, 'project') : '', others ? count(others, 'agent') : ''].filter(Boolean).join(' · ');
}

import * as fs from 'fs';
import * as path from 'path';
import { randomBytes } from 'crypto';
import { writeSecretFileSync } from '../utils/secret-file';
import { dueSince, nextTime, ruleProblem, zoneProblem, type ScheduleRule } from './schedule-times';

/**
 * Tars's own schedules (3.0.0): a text the user wrote in the window, given to one of their agents at an hour, whatever
 * CLI it runs on. The hour is schedule-times.ts's, the hand-over the caller's (services/schedules-runtime.ts).
 *
 * The one rule everything here serves: an hour is never given twice. Each run has a number of its own, on disk with the
 * next hour before anything is handed over. Hours missed while the computer slept or Tars was closed are caught up once,
 * the last one, and the agent is told. A run still open makes the next one skipped, never a second beside it.
 *
 * A task taken over from Hermes never runs in both: it is made paused, and starts only once Tars has read in Hermes that
 * it is stopped there, by the user's hand. Tars reads that again before each start, and changes nothing in Hermes: it is
 * handed a way to read, and no other.
 *
 * Kept in ~/.tars-private (0600), which no agent is handed; made and changed by the window alone. A file Tars cannot
 * read is left as it is, and nothing starts from it.
 */

export type RunOutcome =
  /** Its number is taken, and it waits for its agent's turn: nothing was handed over yet. */
  | 'waiting'
  | 'running'
  | 'done'
  /** Handed over to an agent whose CLI does not tell Tars how it ends. */
  | 'given'
  | 'failed'
  /** Cut short: by someone, or by Tars closing. */
  | 'stopped'
  /** The run before it was still open. */
  | 'skipped'
  /** Called off before anything was handed over. */
  | 'not-started';

export interface ScheduleRun {
  n: number;
  /** The hour it was planned for. */
  plannedAt: number;
  startedAt: number | null;
  endedAt: number | null;
  outcome: RunOutcome;
  /** Why it did not end well, a sentence. */
  why?: string;
  /** The task it was, in the task ledger. */
  taskId?: string;
  /** How many hours before it were missed, and not caught up. */
  missed?: number;
  byHand?: true;
  /** How many times its hour was put off before. */
  tries?: number;
}

export type PauseCode = 'you' | 'failures' | 'agent-removed' | 'hermes-running' | 'hermes-unreadable';
/** The computer that keeps the hour: this one, today the only one. */
export type ScheduleMachine = 'this-computer';

export interface Schedule {
  id: string;
  name: string;
  text: string;
  agentId: string;
  rule: ScheduleRule;
  timeZone: string;
  machine: ScheduleMachine;
  paused: { code: PauseCode; why: string; at: number } | null;
  /** Null while it is paused, or when no hour is left. */
  nextAt: number | null;
  /** An hour put off, nothing handed over for it yet: tried again at the next look, whatever `nextAt` says. */
  retry?: { plannedAt: number; missed: number; tries: number };
  /** Where an interval counts from: when it was made active. */
  since: number;
  nextRun: number;
  /** Paused by its failures, and its project's orchestrator not told yet: told at the next look that finds it. */
  untold?: true;
  /** Runs that failed in a row. */
  failures: number;
  createdAt: number;
  /** `stopped`: Tars has read, once, that it is stopped there. */
  hermes?: { jobId: string; profile?: string; address: string; stopped: boolean };
  /** The last hundred, the oldest first. */
  runs: ScheduleRun[];
}

/** `not-yet`: nothing was handed over, for a reason that may pass (a CLI still starting). It is tried again. */
export interface RunEnd { outcome: 'done' | 'given' | 'failed' | 'stopped' | 'not-started' | 'not-yet'; why?: string; taskId?: string }

/** Hermes's schedules as it lists them, and which Hermes; or why they could not be read. */
export type HermesRead = { address: string; jobs: unknown[] } | { error: string };

export interface ScheduleDeps {
  file: string;
  now(): number;
  /** An agent's name; undefined when there is no such agent. */
  agentName(id: string): string | undefined;
  /**
   * Hands the task to its agent, in its own mode, and follows it to its end. `beginning` is asked once its turn has come
   * and before anything is typed: the text to type, or null, and nothing is.
   */
  give(agentId: string, task: { title: string; beginning(): Promise<string | null> }): Promise<RunEnd>;
  /** Reads, and nothing else. */
  readHermes(): Promise<HermesRead>;
  changed(): void;
  /** Tars is closing: its agents read as free or gone from then on, and none of it is a run's end. */
  closing(): boolean;
  /**
   * Tells the orchestrator of this agent's project, in Tars's name, that a task paused itself. False: not now, asked
   * again at the next look. True: told, or there is none to tell, and the window alone says it.
   */
  tellLead(agentId: string, paused: { name: string; why: string; at: number }): Promise<boolean>;
  /** Why what waits for this agent's turn is held up, a sentence; undefined when nothing holds it. */
  heldUp(agentId: string): string | undefined;
}

export type Answer<T = object> = ({ success: true } & T) | { success: false; error: string };

export interface HermesOffer {
  jobId: string;
  profile?: string;
  name: string;
  text: string;
  /** Null when Tars has no such rule: it cannot be taken over. */
  rule: ScheduleRule | null;
  /** Null when Tars cannot read it. */
  running: boolean | null;
  /** What Hermes does for it and Tars does not. */
  leftOut: string[];
  takenOver: boolean;
}

export interface Schedules {
  list(): { schedules: Array<Schedule & { agentName: string | null }>; problem?: string };
  create(input: unknown): Answer<{ id: string }>;
  update(input: unknown): Answer;
  pause(id: unknown): Answer;
  resume(id: unknown): Promise<Answer>;
  runNow(id: unknown): Answer;
  remove(id: unknown): Answer;
  fromHermes(): Promise<Answer<{ jobs: HermesOffer[] }>>;
  takeOver(input: unknown): Promise<Answer<{ id: string }>>;
  /** What is due now is started: each minute, at launch, and when the computer wakes. */
  look(): void;
}

const VERSION = 1;
const RUNS_KEPT = 100;
const SCHEDULES_MAX = 200;
const NAME_MAX = 100;
const TEXT_MAX = 20_000;
const FAILURES_MAX = 3;
/** A start put off (Hermes not answering as the computer wakes, a CLI still starting) is tried at this many looks. */
const TRIES_MAX = 3;
/** Past this, a run is late, and its agent is told. */
const LATE_MS = 2 * 60_000;
const HERMES_EVERY_MS = 5 * 60_000;
/** Tars's own task in Hermes, for its overseer (services/overseer-turn.ts): never the user's to move. */
const OVERSEER_JOB = 'tars-overseer';

const isOpen = (r: ScheduleRun) => r.outcome === 'waiting' || r.outcome === 'running';
const NO_SUCH = { success: false as const, error: 'That scheduled task is not there any more.' };
const refused = (error: string) => ({ success: false as const, error });

/** What shows nowhere, or moves what does: controls but the tab and the end of a line, format characters but the two that
 *  join or part letters and emoji, tags and variation selectors but the emoji's own. */
const HIDDEN = /(?![\t\n\u200C\u200D])[\p{Cc}\p{Cf}\p{Zl}\p{Zp}\uFE00-\uFE0E\u{E0000}-\u{E01EF}]/u;
/** Lines ended as Windows, or Hermes, ends them. */
const lined = <T,>(v: T): T | string => (typeof v === 'string' ? v.replace(/\r\n?/g, '\n') : v);

function fieldsProblem(f: Partial<Record<keyof Schedule, unknown>>, agentName: ScheduleDeps['agentName']): string | null {
  if (typeof f.name !== 'string' || !f.name.trim()) return 'Give the task a name.';
  if (f.name.length > NAME_MAX || /[\t\n]/.test(f.name) || HIDDEN.test(f.name)) return `A name is one line of ${NAME_MAX} characters at most.`;
  if (typeof f.text !== 'string' || !f.text.trim()) return 'Write what the agent has to do.';
  if (f.text.length > TEXT_MAX || HIDDEN.test(f.text)) return `The text is ${TEXT_MAX} characters at most, with no hidden character.`;
  if (typeof f.agentId !== 'string' || agentName(f.agentId) === undefined) return 'Choose the agent that does it.';
  if (f.machine !== undefined && f.machine !== 'this-computer') return 'Only this computer can keep the hour today.';
  const zone = zoneProblem(f.timeZone);
  if (zone) return `${zone}.`;
  const rule = ruleProblem(f.rule, f.timeZone as string);
  return rule ? `${rule}.` : null;
}

const ruleOf = (r: ScheduleRule): ScheduleRule => (
  r.kind === 'cron' ? { kind: 'cron', expr: r.expr } : r.kind === 'every' ? { kind: 'every', minutes: r.minutes } : { kind: 'once', at: r.at }
);

const isTime = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v);
const isCount = (v: unknown): v is number => typeof v === 'number' && Number.isInteger(v) && v >= 0;
const OUTCOMES: readonly string[] = ['waiting', 'running', 'done', 'given', 'failed', 'stopped', 'skipped', 'not-started'] satisfies RunOutcome[];
const PAUSES: readonly string[] = ['you', 'failures', 'agent-removed', 'hermes-running', 'hermes-unreadable'] satisfies PauseCode[];

/** Whether an entry of the file is a schedule this Tars wrote: every field a start rests on is checked. */
function isSchedule(v: unknown): v is Schedule {
  if (!v || typeof v !== 'object') return false;
  const s = v as Record<string, unknown>;
  const paused = s.paused as Schedule['paused'] | undefined;
  const hermes = s.hermes as Schedule['hermes'] | undefined;
  const retry = s.retry as Schedule['retry'] | undefined;
  return typeof s.id === 'string' && !fieldsProblem(s as never, () => 'kept') && isTime(s.since) && isTime(s.createdAt)
    && (retry === undefined || (!!retry && isTime(retry.plannedAt) && isCount(retry.missed) && isCount(retry.tries)))
    && (s.untold === undefined || s.untold === true)
    && s.machine === 'this-computer' && isCount(s.nextRun) && isCount(s.failures) && (s.nextAt === null || isTime(s.nextAt))
    && (paused === null || (!!paused && typeof paused === 'object' && PAUSES.includes(paused.code) && typeof paused.why === 'string' && isTime(paused.at)))
    && (hermes === undefined || (!!hermes && typeof hermes.jobId === 'string' && typeof hermes.address === 'string' && typeof hermes.stopped === 'boolean'))
    && Array.isArray(s.runs) && s.runs.every((r: Partial<ScheduleRun> | null) => !!r && isCount(r.n) && isTime(r.plannedAt)
      && (r.missed === undefined || isCount(r.missed)) && (r.tries === undefined || isCount(r.tries))
      && (r.startedAt === null || isTime(r.startedAt)) && (r.endedAt === null || isTime(r.endedAt)) && OUTCOMES.includes(r.outcome as string));
}

type HermesJob = Record<string, unknown> & { id: string };
const jobsOf = (jobs: unknown[]): HermesJob[] => jobs.filter((j): j is HermesJob => !!j && typeof j === 'object' && typeof (j as HermesJob).id === 'string');
const text = (v: unknown): string => (typeof v === 'string' ? v : '');

/** Whether Hermes runs a task of its own: undefined when what it says is nothing Tars knows. */
function runsInHermes(job: HermesJob): boolean | undefined {
  if (job.state === 'running') return true;
  if (job.enabled === false || job.paused === true || job.state === 'paused') return false;
  return job.enabled === true ? true : undefined;
}

/** A Hermes schedule as a rule of Tars's: its cron expression, or its interval, written `every 30m`. */
function ruleOfJob(job: HermesJob): ScheduleRule | null {
  const s = job.schedule as { kind?: unknown; expr?: unknown; display?: unknown } | string | null | undefined;
  const written = (typeof s === 'string' ? s : text(s?.expr) || text(s?.display)).trim();
  const every = /^every (\d{1,6})\s?(m|h|d)$/.exec(written);
  const rule: ScheduleRule = every
    ? { kind: 'every', minutes: Number(every[1]) * { m: 1, h: 60, d: 1440 }[every[2] as 'm' | 'h' | 'd'] }
    : { kind: 'cron', expr: written };
  return ruleProblem(rule, 'UTC') ? null : rule;
}

const HERMES_ONLY = ['script', 'skill', 'skills', 'model', 'provider', 'deliver', 'context_from', 'workdir'] as const;
function leftOutOf(job: HermesJob): string[] {
  return HERMES_ONLY.filter((key) => {
    const v = job[key];
    if (v === undefined || v === null || v === '' || v === false) return false;
    return key === 'deliver' ? v !== 'local' : !Array.isArray(v) || v.length > 0;
  });
}

/** An hour on the wall of a zone, as the agent reads it. */
function wallText(at: number, zone: string): string {
  const parts: Record<string, string> = {};
  const format = new Intl.DateTimeFormat('en-US', { timeZone: zone, hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit' });
  for (const p of format.formatToParts(at)) parts[p.type] = p.value;
  return `${parts.year}-${parts.month}-${parts.day} ${parts.hour}:${parts.minute} (${zone})`;
}

/** What the agent reads: Tars's own line, then the user's text as it was written. */
function promptOf(s: Schedule, run: ScheduleRun, now: number): string {
  const planned = run.byHand ? 'started by the user now' : `planned for ${wallText(run.plannedAt, s.timeZone)}`;
  const late = !run.byHand && now - run.plannedAt > LATE_MS ? ' It starts late: its agent was at work, this computer was asleep, or Tars was closed.' : '';
  const missed = run.missed ? ` ${run.missed} earlier run${run.missed === 1 ? '' : 's'} went by and will not be caught up.` : '';
  return `Scheduled task ${JSON.stringify(s.name)}, run ${run.n}, ${planned}.${late}${missed} ${s.hermes ? 'What follows was copied from a task of the user\'s Hermes.' : 'The user wrote what follows in Tars ahead of time.'}\n\n${s.text}`;
}

export function createSchedules(deps: ScheduleDeps): Schedules {
  let all: Schedule[] = [];
  let problem: string | undefined;
  let hermesReadAt = -Infinity;
  let readingHermes = false;

  const find = (id: unknown) => all.find((s) => s.id === id);

  function save(): void {
    fs.mkdirSync(path.dirname(deps.file), { recursive: true, mode: 0o700 });
    writeSecretFileSync(deps.file, `${JSON.stringify({ version: VERSION, schedules: all }, null, 2)}\n`);
  }

  /** A change, kept only once it is on disk: false when it could not be written, and nothing changed. */
  function change(what: () => void): boolean {
    const before = JSON.stringify(all);
    what();
    try {
      save();
    } catch (err) {
      all = JSON.parse(before) as Schedule[];
      console.error('[schedules] could not be written, so nothing changed:', err);
      return false;
    }
    deps.changed();
    return true;
  }
  /** What has happened, true whether or not it can be written: the next write takes it. */
  function settle(what: () => void): void {
    what();
    try { save(); } catch (err) { console.error('[schedules] could not be written yet:', err); }
  }
  const answer = (written: boolean): Answer => (written ? { success: true } : refused('Tars could not write its schedules, so nothing changed. Is the disk full?'));

  function pauseFor(s: Schedule, code: PauseCode, why: string): void {
    s.paused = { code, why, at: deps.now() };
    s.nextAt = null;
    delete s.retry;
    delete s.untold;
  }
  /** The hour of a run nothing was handed over for, due again at the next look. */
  function putOff(s: Schedule, run: ScheduleRun, tries: number): void {
    if (!run.byHand && !s.paused) s.retry = { plannedAt: run.plannedAt, missed: run.missed ?? 0, tries };
  }
  /** Active from now on: no hour gone by is due. */
  function activate(s: Schedule): void {
    s.paused = null;
    s.failures = 0;
    delete s.retry;
    delete s.untold;
    s.since = deps.now();
    s.nextAt = nextTime(s.rule, s.timeZone, s.since, s.since);
  }

  function load(): void {
    let raw: string;
    try {
      raw = fs.readFileSync(deps.file, 'utf8');
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT') problem = `Tars could not read ${deps.file}, so no scheduled task starts: ${(err as Error).message}`;
      return;
    }
    try {
      const kept = JSON.parse(raw) as { version?: unknown; schedules?: unknown };
      if (kept?.version !== VERSION || !Array.isArray(kept.schedules) || !kept.schedules.every(isSchedule)) throw new Error('it is not one this Tars wrote');
      all = kept.schedules;
    } catch (err) {
      all = [];
      problem = `Tars could not read ${deps.file}, so no scheduled task starts, and the file is left as it is: ${(err as Error).message}`;
      return;
    }
    if (!all.some((s) => s.runs.some(isOpen))) return;
    settle(() => {
      for (const s of all) for (const run of s.runs.filter(isOpen)) {
        // Still waiting for its turn, nothing had been handed over: its hour was missed like any other.
        if (run.outcome === 'waiting') putOff(s, run, run.tries ?? 0);
        run.why = run.outcome === 'waiting' ? 'Tars was closed while it waited for its turn.' : 'Tars was closed while it ran.';
        run.outcome = run.outcome === 'waiting' ? 'not-started' : 'stopped';
        run.endedAt = deps.now();
      }
    });
  }

  const openRun = (id: string, n: number) => {
    const s = find(id);
    const run = s?.runs.find((r) => r.n === n);
    return s && run && isOpen(run) ? { s, run } : undefined;
  };

  /** How a run ended. One already closed (its task paused, removed) keeps its end. */
  function close(id: string, n: number, end: { outcome: Exclude<RunEnd['outcome'], 'not-yet'>; why?: string; taskId?: string }): void {
    const now = openRun(id, n);
    // Written open, a run that waited is caught up at the next start, and one that had begun is said cut there.
    if (!now || deps.closing()) return;
    const { s, run } = now;
    settle(() => {
      run.outcome = end.outcome;
      run.endedAt = deps.now();
      if (end.why) run.why = end.why;
      if (end.taskId) run.taskId = end.taskId;
      if (end.outcome === 'done' || end.outcome === 'given') s.failures = 0;
      if (end.outcome !== 'failed') return;
      s.failures += 1;
      if (s.failures < FAILURES_MAX || s.paused) return;
      pauseFor(s, 'failures', `It failed ${s.failures} times in a row. The last time: ${end.why ?? 'its agent said no reason'}`);
      s.untold = true;
    });
    deps.changed();
    tellLeads();
  }

  /** The tasks whose orchestrator is being told: a note may wait hours behind a draft, and holds up no other. */
  const telling = new Set<string>();
  /** A task its failures paused, told once to whoever leads its agent's project. */
  async function tellLeadOf({ id, agentId, name, paused }: Schedule): Promise<void> {
    if (!paused || telling.has(id)) return;
    telling.add(id);
    try {
      const told = await deps.tellLead(agentId, { name, why: paused.why, at: paused.at }).catch(() => false);
      const s = find(id);
      // Resumed meanwhile, or paused again since: that one is told, or not, for itself.
      if (told && s?.untold && s.paused?.at === paused.at) settle(() => { delete s.untold; });
    } finally {
      telling.delete(id);
    }
  }
  const tellLeads = () => { for (const s of all.filter((x) => x.untold)) void tellLeadOf(s); };

  /** A run nothing was handed over for, taken away: its hour is due again at the next look. */
  function putBack(id: string, n: number, tries: number): void {
    const now = openRun(id, n);
    if (!now || deps.closing()) return;
    const { s, run } = now;
    settle(() => {
      s.runs = s.runs.filter((r) => r !== run);
      putOff(s, run, tries);
    });
    deps.changed();
  }

  /** For a reason that may pass: tried again at the next looks, then said failed. */
  function tryAgain(id: string, n: number, why: string): void {
    const run = openRun(id, n)?.run;
    if (!run) return;
    const tries = (run.tries ?? 0) + 1;
    if (run.byHand || tries >= TRIES_MAX) close(id, n, { outcome: 'failed', why });
    else putBack(id, n, tries);
  }

  /** What Hermes says of a task taken over from it. */
  function readOf(s: Schedule, read: HermesRead): { state: 'stopped' } | { state: 'running' } | { state: 'unreadable'; why: string } {
    const link = s.hermes!;
    const unreadable = (why: string) => ({ state: 'unreadable' as const, why });
    if ('error' in read) return unreadable(`Tars could not read in Hermes that it is stopped there: ${read.error}`);
    if (read.address !== link.address) return unreadable('It comes from another Hermes than the one Tars is connected to, so Tars cannot read that it is stopped there.');
    const job = jobsOf(read.jobs).find((j) => j.id === link.jobId);
    // Removed there after Tars had read it stopped: it runs there no more.
    if (!job) return link.stopped ? { state: 'stopped' } : unreadable('Hermes does not list it any more, so Tars cannot read that it was stopped there. If you removed it, make it again in Tars.');
    const running = runsInHermes(job);
    if (running === undefined) return unreadable('Tars does not understand what Hermes says of it.');
    return { state: running ? 'running' : 'stopped' };
  }
  const RUNS_THERE = 'It runs in Hermes. Stop it there: Tars starts it here once it has read that it is stopped.';

  /** Paused, active, or paused for another reason, by what Hermes says of it. */
  function settleBy(s: Schedule, read: HermesRead): void {
    const found = readOf(s, read);
    if (found.state === 'stopped') {
      s.hermes!.stopped = true;
      activate(s);
    } else if (found.state === 'running') pauseFor(s, 'hermes-running', RUNS_THERE);
    else pauseFor(s, 'hermes-unreadable', found.why);
  }

  const readHermes = async (): Promise<HermesRead> => {
    try {
      return await deps.readHermes();
    } catch (err) {
      return { error: err instanceof Error ? err.message : String(err) };
    }
  };

  const waitsOnHermes = (s: Schedule) => !!s.hermes && (s.paused?.code === 'hermes-running' || s.paused?.code === 'hermes-unreadable');
  async function lookAtHermes(): Promise<void> {
    if (readingHermes || !all.some(waitsOnHermes) || deps.now() - hermesReadAt < HERMES_EVERY_MS) return;
    readingHermes = true;
    hermesReadAt = deps.now();
    try {
      const read = await readHermes();
      const waiting = all.filter(waitsOnHermes);
      if (waiting.length) change(() => { for (const s of all.filter(waitsOnHermes)) settleBy(s, read); });
    } finally {
      readingHermes = false;
    }
  }

  /**
   * Its agent's turn has come: the text to type, its start written first. Null when nothing is to be typed, the run's
   * state then settled here. Hermes is read at this very moment, not as the run joined its agent's line: hours may pass.
   */
  async function begin(id: string, n: number): Promise<string | null> {
    const waiting = () => {
      const now = openRun(id, n);
      return now && !deps.closing() && (!now.s.paused || now.run.byHand) ? now : undefined;
    };
    if (waiting()?.s.hermes) {
      const read = await readHermes();
      const now = waiting();
      if (!now) return null;
      const found = readOf(now.s, read);
      if (found.state === 'unreadable') {
        tryAgain(id, n, found.why);
        return null;
      }
      if (found.state === 'running') {
        close(id, n, { outcome: 'not-started', why: 'It runs in Hermes.' });
        // One the user paused stays theirs to resume.
        if (!now.s.paused) {
          settle(() => pauseFor(now.s, 'hermes-running', RUNS_THERE));
          deps.changed();
        }
        return null;
      }
    }
    const now = waiting();
    if (!now) return null;
    const prompt = promptOf(now.s, now.run, deps.now());
    const written = change(() => {
      const { run } = openRun(id, n)!;
      run.outcome = 'running';
      run.startedAt = deps.now();
    });
    if (written) return prompt;
    if (now.run.byHand) close(id, n, { outcome: 'not-started', why: 'Tars could not write that it began. Is the disk full?' });
    else putBack(id, n, now.run.tries ?? 0);
    return null;
  }

  /** A run whose number is on disk, handed to its agent. */
  async function start(id: string, n: number): Promise<void> {
    try {
      const { agentId, name } = find(id)!;
      const { outcome, ...end } = await deps.give(agentId, { title: `Scheduled: ${name}`, beginning: () => begin(id, n) });
      if (outcome === 'not-yet') tryAgain(id, n, end.why ?? 'its agent took no task');
      else close(id, n, { outcome, ...end });
    } catch (err) {
      close(id, n, { outcome: 'failed', why: err instanceof Error ? err.message : String(err) });
    }
  }

  /** The run's number and the next hour written, then its start; or why there is none, written. */
  function give(id: string, planned: { plannedAt: number; missed?: number; tries?: number; nextAt: number | null; byHand?: true }): boolean {
    let begins: number | undefined;
    const written = change(() => {
      const s = find(id)!;
      s.nextAt = planned.nextAt;
      if (deps.agentName(s.agentId) === undefined) {
        pauseFor(s, 'agent-removed', 'Its agent was removed. Choose another one.');
        return;
      }
      const busy = s.runs.some(isOpen);
      const run: ScheduleRun = {
        n: s.nextRun++, plannedAt: planned.plannedAt, startedAt: null, endedAt: busy ? deps.now() : null, outcome: busy ? 'skipped' : 'waiting',
        ...(busy ? { why: 'The run before it has not ended.' } : {}), ...(planned.missed ? { missed: planned.missed } : {}),
        ...(planned.byHand ? { byHand: true as const } : {}), ...(planned.tries ? { tries: planned.tries } : {}),
      };
      if (!busy && !planned.byHand) delete s.retry;
      // An open run is never let go: its end is still to come.
      s.runs = [...s.runs, run].filter((r, i, runs) => i >= runs.length - RUNS_KEPT || isOpen(r));
      if (!busy) begins = run.n;
    });
    if (written && begins !== undefined) void start(id, begins);
    return written;
  }

  function look(): void {
    if (problem || deps.closing()) return;
    const now = deps.now();
    for (const { id, paused, nextAt, rule, timeZone, since, retry, runs } of [...all]) {
      if (paused) continue;
      // However late it is: this is the one place that decides whether an hour gone by is still caught up.
      const due = nextAt === null ? null : dueSince(rule, timeZone, nextAt, now, since);
      if (retry && !runs.some(isOpen)) {
        // Another hour has come since: that one is given, and the one put off is one more missed.
        give(id, due ? { ...due, missed: due.missed + retry.missed + 1, tries: retry.tries } : { ...retry, nextAt });
      } else if (due) give(id, due);
    }
    void lookAtHermes();
    tellLeads();
  }

  function add(fields: Pick<Schedule, 'name' | 'text' | 'agentId' | 'rule' | 'timeZone'>, from?: { link: NonNullable<Schedule['hermes']>; read: HermesRead }): Answer<{ id: string }> {
    if (all.length >= SCHEDULES_MAX) return refused(`Tars keeps ${SCHEDULES_MAX} scheduled tasks at most.`);
    const now = deps.now();
    const id = `s-${randomBytes(4).toString('hex')}`;
    const s: Schedule = {
      id, name: fields.name.trim(), text: fields.text, agentId: fields.agentId, rule: ruleOf(fields.rule), timeZone: fields.timeZone,
      machine: 'this-computer', paused: null, nextAt: null, since: now, nextRun: 1, failures: 0, createdAt: now, runs: [],
      ...(from ? { hermes: from.link } : {}),
    };
    if (from) settleBy(s, from.read);
    else activate(s);
    if (!s.paused && s.nextAt === null) return refused('That date has gone by. Choose another.');
    const written = answer(change(() => { all.push(s); }));
    return written.success ? { success: true, id } : written;
  }

  load();

  return {
    look,

    list: () => ({
      schedules: (JSON.parse(JSON.stringify(all)) as Schedule[]).map((s) => {
        const why = s.runs.some((r) => r.outcome === 'waiting') ? deps.heldUp(s.agentId) : undefined;
        return { ...s, agentName: deps.agentName(s.agentId) ?? null, runs: s.runs.map((r) => (why && r.outcome === 'waiting' ? { ...r, why } : r)) };
      }),
      ...(problem ? { problem } : {}),
    }),

    create(input) {
      if (problem) return refused(problem);
      const f = { ...(input && typeof input === 'object' ? input : {}) } as Partial<Schedule>;
      f.text = lined(f.text);
      const wrong = fieldsProblem(f, deps.agentName);
      return wrong ? refused(wrong) : add(f as Schedule);
    },

    update(input) {
      const p = (input && typeof input === 'object' ? input : {}) as Partial<Schedule>;
      const s = find(p.id);
      if (!s) return NO_SUCH;
      const next = { ...s };
      for (const key of ['name', 'text', 'agentId', 'rule', 'timeZone', 'machine'] as const) if (p[key] !== undefined) Object.assign(next, { [key]: key === 'text' ? lined(p.text) : p[key] });
      const wrong = fieldsProblem(next, deps.agentName);
      if (wrong) return refused(wrong);
      const moved = next.timeZone !== s.timeZone || JSON.stringify(ruleOf(next.rule)) !== JSON.stringify(ruleOf(s.rule));
      const now = deps.now();
      const nextAt = s.paused ? null : moved ? nextTime(next.rule, next.timeZone, now, now) : s.nextAt;
      if (moved && !s.paused && nextAt === null) return refused('That date has gone by. Choose another.');
      return answer(change(() => {
        const kept = find(p.id)!;
        // One that waited in the line of the agent it had goes to the one it has now.
        const waiting = next.agentId !== kept.agentId ? kept.runs.find((r) => r.outcome === 'waiting') : undefined;
        if (waiting) {
          Object.assign(waiting, { outcome: 'not-started', why: 'It was given to another agent before it began.', endedAt: now });
          putOff(kept, waiting, 0);
        }
        if (moved) delete kept.retry;
        Object.assign(kept, { name: next.name.trim(), text: next.text, agentId: next.agentId, rule: ruleOf(next.rule), timeZone: next.timeZone, nextAt, ...(moved ? { since: now } : {}) });
      }));
    },

    pause(id) {
      if (!find(id)) return NO_SUCH;
      return answer(change(() => {
        const s = find(id)!;
        pauseFor(s, 'you', 'You paused it.');
        for (const run of s.runs) {
          if (run.outcome !== 'waiting') continue;
          run.outcome = 'not-started';
          run.why = 'It was paused before it began.';
          run.endedAt = deps.now();
        }
      }));
    },

    async resume(id) {
      const found = find(id);
      if (!found) return NO_SUCH;
      if (deps.agentName(found.agentId) === undefined) return refused('Its agent was removed. Choose another one.');
      const read = found.hermes ? await readHermes() : undefined;
      if (!find(id)) return NO_SUCH;
      if (!found.hermes && nextTime(found.rule, found.timeZone, deps.now(), deps.now()) === null) return refused('Its date has gone by. Choose another date.');
      const written = answer(change(() => {
        const s = find(id)!;
        if (read) settleBy(s, read);
        else activate(s);
      }));
      const why = find(id)?.paused?.why;
      return written.success && why ? refused(why) : written;
    },

    runNow(id) {
      const s = find(id);
      if (!s) return NO_SUCH;
      if (deps.agentName(s.agentId) === undefined) return refused('Its agent was removed. Choose another one.');
      if (s.runs.some(isOpen)) return refused('The run before it has not ended.');
      return answer(give(s.id, { plannedAt: deps.now(), nextAt: s.nextAt, byHand: true }));
    },

    remove(id) {
      if (!find(id)) return NO_SUCH;
      return answer(change(() => { all = all.filter((s) => s.id !== id); }));
    },

    async fromHermes() {
      const read = await readHermes();
      if ('error' in read) return refused(read.error);
      return {
        success: true,
        jobs: jobsOf(read.jobs).filter((j) => j.name !== OVERSEER_JOB).map((j) => ({
          jobId: j.id, ...(text(j.profile) ? { profile: text(j.profile) } : {}), name: text(j.name) || j.id, text: text(j.prompt), rule: ruleOfJob(j),
          running: runsInHermes(j) ?? null, leftOut: leftOutOf(j), takenOver: all.some((s) => s.hermes?.jobId === j.id && s.hermes.address === read.address),
        })),
      };
    },

    async takeOver(input) {
      if (problem) return refused(problem);
      const p = (input && typeof input === 'object' ? input : {}) as { jobId?: unknown; agentId?: unknown; timeZone?: unknown };
      const read = await readHermes();
      if ('error' in read) return refused(read.error);
      const job = jobsOf(read.jobs).find((j) => j.id === p.jobId && j.name !== OVERSEER_JOB);
      if (!job) return refused('Hermes does not list that task.');
      if (all.some((s) => s.hermes?.jobId === job.id && s.hermes.address === read.address)) return refused('Tars has taken that task over already.');
      const rule = ruleOfJob(job);
      if (!rule) return refused('Tars has no such schedule. Make the task again in Tars.');
      const fields = { name: Array.from((text(job.name) || job.id).replace(/\s+/g, ' ').trim()).slice(0, NAME_MAX).join(''), text: lined(text(job.prompt)), agentId: p.agentId, rule, timeZone: p.timeZone };
      const wrong = fieldsProblem(fields, deps.agentName);
      if (wrong) return refused(wrong);
      return add(fields as Schedule, { link: { jobId: job.id, ...(text(job.profile) ? { profile: text(job.profile) } : {}), address: read.address, stopped: false }, read });
    },
  };
}

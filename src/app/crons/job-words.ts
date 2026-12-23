import type { HermesCronRun } from '@/types/electron';
import type { ScheduleFields } from './schedule-text';

/**
 * What a schedule's row and its past runs say (10.01, 10.06, 10.13 and 10.21 of design/b/schedules.pen). Hermes is
 * another system: a field that is missing, or is not what it should be, says less and never breaks the row. Its failures
 * are listed, and pinned, in __tests__/components/crons-job-words.test.ts.
 */
export interface CronJob extends ScheduleFields {
  id: string;
  name?: string;
  title?: string;
  enabled?: boolean;
  paused?: boolean;
  paused_at?: string | null;
  state?: string;
  status?: string;
  next_run?: string | number | null;
  next_run_at?: string | number | null;
  last_run?: string | number | null;
  last_run_at?: string | number | null;
  last_status?: string | null;
  last_error?: string | null;
  command?: string;
  prompt?: string;
  profile?: string;
  profile_name?: string;
  /** Tars's own, when its engine gives them: Hermes's list has none of the three. */
  last_duration_ms?: number;
  runs_total?: number;
  running_since?: string;
}

const MINUTE = 60_000;
const DAY = 24 * 60 * MINUTE;
const pad = (n: number) => String(n).padStart(2, '0');

/** A date as Hermes sends it, an ISO string or a number of seconds; null for anything else. */
function dateOf(sent: unknown): Date | null {
  if ((typeof sent !== 'string' && typeof sent !== 'number') || sent === '') return null;
  const date = new Date(typeof sent === 'number' && sent < 1e12 ? sent * 1000 : sent);
  return Number.isNaN(date.getTime()) ? null : date;
}

const clock = (date: Date) => `${pad(date.getHours())}:${pad(date.getMinutes())}`;
const sameDay = (a: Date, b: Date) => a.toDateString() === b.toDateString();
const weekday = (date: Date) => date.toLocaleDateString('en-US', { weekday: 'short' });
const dated = (date: Date) => `${date.getDate()} ${date.toLocaleDateString('en-US', { month: 'short' })}`;

/** `Sun 20:00` within six days of now, `1 Jan 07:00` further: a weekday alone never names two days. */
const dayClock = (date: Date, now: Date) => `${Math.abs(date.getTime() - now.getTime()) < 6 * DAY ? weekday(date) : dated(date)} ${clock(date)}`;

export function jobsOf(payload: unknown): CronJob[] {
  if (Array.isArray(payload)) return payload as CronJob[];
  if (payload && typeof payload === 'object') {
    for (const key of ['jobs', 'items', 'results']) {
      const list = (payload as Record<string, unknown>)[key];
      if (Array.isArray(list)) return list as CronJob[];
    }
  }
  return [];
}

export const jobName = (job: CronJob): string => job.name || job.title || job.id;

export type JobState = 'active' | 'paused' | 'running';

/** One turned off without a pause never runs either, so it reads as paused. */
export function jobState(job: CronJob): JobState {
  if (job.running_since) return 'running';
  const paused = job.paused === true || job.enabled === false || !!job.paused_at || job.state === 'paused' || job.status === 'paused';
  return paused ? 'paused' : 'active';
}

/** The line over the title: `4 schedules · 3 active`. */
export function schedulesLine(jobs: readonly CronJob[]): string {
  const count = `${jobs.length} schedule${jobs.length === 1 ? '' : 's'}`;
  return jobs.length ? `${count} · ${jobs.filter(job => jobState(job) !== 'paused').length} active` : count;
}

/** `next in 16h 11m` within a day, else its day; nothing for a paused one or a date gone by. */
export function nextWords(job: CronJob, now: Date): string {
  const next = dateOf(job.next_run_at ?? job.next_run);
  if (!next || jobState(job) === 'paused' || next.getTime() < now.getTime()) return '';
  const minutes = Math.floor((next.getTime() - now.getTime()) / MINUTE);
  if (minutes < 60) return `next in ${minutes}m`;
  if (minutes < 24 * 60) return `next in ${Math.floor(minutes / 60)}h ${pad(minutes % 60)}m`;
  return `next ${dayClock(next, now)}`;
}

/** `52s`, `2m 01s`, `6m`, `1h 05m`. */
export function tookWords(ms: number): string {
  const seconds = Math.floor(ms / 1000);
  if (seconds < 60) return `${seconds}s`;
  const minutes = Math.floor(seconds / 60);
  if (minutes >= 60) return `${Math.floor(minutes / 60)}h ${pad(minutes % 60)}m`;
  return seconds % 60 ? `${minutes}m ${pad(seconds % 60)}s` : `${minutes}m`;
}

const firstLine = (text: string) => text.trim().split('\n')[0].trim();

/** Its last run: `last ok · 03:00 · 4m 10s`, or `last failed · 01:30 · NAS offline`; null for one that never ran. */
export function lastWords(job: CronJob, now: Date): { words: string; failed: boolean } | null {
  const last = dateOf(job.last_run_at ?? job.last_run);
  if (!last && !job.last_status) return null;
  const failed = job.last_status === 'error' || job.last_status === 'failed';
  const parts = [`last ${failed ? 'failed' : job.last_status || 'run'}`];
  if (last) parts.push(sameDay(last, now) ? clock(last) : dayClock(last, now));
  if (failed && job.last_error) parts.push(firstLine(job.last_error));
  else if (typeof job.last_duration_ms === 'number') parts.push(tookWords(job.last_duration_ms));
  return { words: parts.join(' · '), failed };
}

/** When a past run started: `today 10:30`, `Tue 10:30`, `1 Dec 10:30`. */
export function runWhen(run: HermesCronRun, now: Date): string {
  const at = dateOf(run.startedAt);
  if (!at) return '';
  return sameDay(at, now) ? `today ${clock(at)}` : dayClock(at, now);
}

const STATE_FIRST = /^(COMPLETED|FAILED|CANCELLED|MISSED)\b(\s*·\s*)?/;

/** How a past run ended, in Hermes's word: its field, else what it writes before the title, all that 0.21 does. */
export const runState = (run: HermesCronRun): string => run.status ?? STATE_FIRST.exec(run.title ?? '')?.[1].toLowerCase() ?? '';

export const runFailed = (run: HermesCronRun): boolean => ['failed', 'error'].includes(runState(run));

/** How long a past run took, or why it has no length; nothing when Hermes does not say. */
export function runTook(run: HermesCronRun, now: Date): string {
  const from = dateOf(run.startedAt);
  if (run.active) return from ? `running · ${tookWords(Math.max(0, now.getTime() - from.getTime()))}` : 'running';
  const state = runState(run);
  if (state === 'missed') return 'skipped';
  if (state === 'cancelled') return 'cancelled';
  const to = dateOf(run.finishedAt);
  return from && to ? tookWords(Math.max(0, to.getTime() - from.getTime())) : '';
}

/** What a past run answered, or why it failed: Hermes's own words, without the state it writes before a title. */
export const runText = (run: HermesCronRun): string =>
  run.preview?.trim() || (run.title ?? '').replace(STATE_FIRST, '').trim();

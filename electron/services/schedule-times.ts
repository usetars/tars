/**
 * When a scheduled task is due (services/schedules.ts): the hour on the wall of the task's own time zone, which daylight
 * saving time does not move. An hour that does not exist that day is due just after, as far past the change as it was
 * into it; one that exists twice, the first time only. No clock and no file here.
 */

export type ScheduleRule =
  /** Five fields, as cron reads them: minute, hour, day of the month, month, day of the week (0 or 7 is Sunday). */
  | { kind: 'cron'; expr: string }
  /** Every so many minutes, counted from the moment the task was made active. */
  | { kind: 'every'; minutes: number }
  /** One date, `YYYY-MM-DDTHH:MM`, on the wall. */
  | { kind: 'once'; at: string };

const MINUTE = 60_000;
const DAY = 24 * 60 * MINUTE;
/** A task of every minute would be an agent that never rests. */
export const EVERY_MIN_MINUTES = 5;
const EVERY_MAX_MINUTES = 366 * 24 * 60;
/** Eight years hold a February 29th even across a century year that has none. */
const DAYS_AHEAD = 8 * 366;
/** Hours missed are counted up to here. */
const MISSED_MAX = 1000;

interface CronFields { minutes: number[]; hours: number[]; days: Set<number>; months: Set<number>; weekdays: Set<number>; anyDay: boolean; anyWeekday: boolean }

/** One field: `*`, `a`, `a-b`, each with a step `/n`, in a list. Undefined when it is not one. */
function fieldOf(text: string, min: number, max: number): number[] | undefined {
  const out = new Set<number>();
  for (const part of text.split(',')) {
    const m = /^(?:(\*)|(\d{1,2})(?:-(\d{1,2}))?)(?:\/(\d{1,2}))?$/.exec(part);
    if (!m) return undefined;
    const from = m[1] ? min : Number(m[2]);
    const to = m[1] ? max : m[3] !== undefined ? Number(m[3]) : m[4] !== undefined ? max : from;
    const step = m[4] === undefined ? 1 : Number(m[4]);
    if (from < min || to > max || from > to || step < 1) return undefined;
    for (let v = from; v <= to; v += step) out.add(v);
  }
  return [...out].sort((a, b) => a - b);
}

function cronOf(expr: unknown): CronFields | undefined {
  if (typeof expr !== 'string' || expr.length > 200) return undefined;
  const parts = expr.trim().split(/\s+/);
  if (parts.length !== 5) return undefined;
  const [minutes, hours, days, months, weekdays] = [
    fieldOf(parts[0], 0, 59), fieldOf(parts[1], 0, 23), fieldOf(parts[2], 1, 31), fieldOf(parts[3], 1, 12), fieldOf(parts[4], 0, 7),
  ];
  if (!minutes || !hours || !days || !months || !weekdays) return undefined;
  return {
    minutes, hours, days: new Set(days), months: new Set(months), weekdays: new Set(weekdays.map((d) => d % 7)),
    anyDay: parts[2].startsWith('*'), anyWeekday: parts[4].startsWith('*'),
  };
}

const formats = new Map<string, Intl.DateTimeFormat>();
function formatOf(zone: string): Intl.DateTimeFormat {
  let format = formats.get(zone);
  if (!format) {
    format = new Intl.DateTimeFormat('en-US', {
      timeZone: zone, hourCycle: 'h23', year: 'numeric', month: 'numeric', day: 'numeric', hour: 'numeric', minute: 'numeric', second: 'numeric',
    });
    formats.set(zone, format);
  }
  return format;
}

/** The hour on the wall of a zone at a moment, written as if it were UTC: its difference with the moment is the offset. */
function wallOf(t: number, zone: string): number {
  const parts: Record<string, number> = {};
  for (const p of formatOf(zone).formatToParts(t)) if (p.type !== 'literal') parts[p.type] = Number(p.value);
  return Date.UTC(parts.year, parts.month - 1, parts.day, parts.hour, parts.minute, parts.second);
}

const offsetAt = (t: number, zone: string): number => wallOf(t, zone) - Math.floor(t / 1000) * 1000;

/** The moment a wall hour is, in a zone: the first when it exists twice, just after when it does not exist. */
function momentOf(wall: number, zone: string): number {
  const before = offsetAt(wall - DAY, zone);
  const after = offsetAt(wall + DAY, zone);
  if (before === after) return wall - before;
  const real = [wall - before, wall - after].filter((t) => wallOf(t, zone) === wall);
  return real.length ? Math.min(...real) : wall - before;
}

const WALL = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})$/;
function wallDate(at: unknown): number | undefined {
  const m = typeof at === 'string' ? WALL.exec(at) : null;
  if (!m) return undefined;
  const wall = Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3]), Number(m[4]), Number(m[5]));
  return new Date(wall).toISOString().slice(0, 16) === at ? wall : undefined;
}

function dayMatches(cron: CronFields, midnight: number): boolean {
  const d = new Date(midnight);
  if (!cron.months.has(d.getUTCMonth() + 1)) return false;
  const day = cron.days.has(d.getUTCDate());
  const weekday = cron.weekdays.has(d.getUTCDay());
  // As cron does: with both days set, either is enough.
  return cron.anyDay || cron.anyWeekday ? day && weekday : day || weekday;
}

/** Every moment of one day of the wall, in order, each once. */
function momentsOfDay(cron: CronFields, midnight: number, zone: string): number[] {
  const steady = offsetAt(midnight - DAY, zone) === offsetAt(midnight + 2 * DAY, zone) ? offsetAt(midnight, zone) : undefined;
  const out = new Set<number>();
  for (const h of cron.hours) {
    for (const m of cron.minutes) {
      const wall = midnight + (h * 60 + m) * MINUTE;
      out.add(steady !== undefined ? wall - steady : momentOf(wall, zone));
    }
  }
  return [...out].sort((a, b) => a - b);
}

const midnightOf = (t: number, zone: string) => Math.floor(wallOf(t, zone) / DAY) * DAY;

/** The first moment the rule is due strictly after `from`; null when there is none. `since`: where an interval counts from. */
export function nextTime(rule: ScheduleRule, zone: string, from: number, since: number): number | null {
  if (rule.kind === 'every') {
    const step = rule.minutes * MINUTE;
    return since + (Math.max(0, Math.floor((from - since) / step)) + 1) * step;
  }
  if (rule.kind === 'once') {
    const wall = wallDate(rule.at);
    const t = wall === undefined ? NaN : momentOf(wall, zone);
    return t > from ? t : null;
  }
  const cron = cronOf(rule.expr);
  if (!cron) return null;
  // From the day before: an hour that did not exist falls on the next one.
  const first = midnightOf(from, zone) - DAY;
  for (let i = 0; i <= DAYS_AHEAD; i++) {
    const midnight = first + i * DAY;
    if (!dayMatches(cron, midnight)) continue;
    const found = momentsOfDay(cron, midnight, zone).find((t) => t > from);
    if (found !== undefined) return found;
  }
  return null;
}

/** The last moment the rule was due at or before `now`, and how many there were from `nextAt` before it. */
function lastDue(rule: ScheduleRule, zone: string, nextAt: number, now: number, since: number): { plannedAt: number; missed: number } {
  if (rule.kind === 'every') {
    const step = rule.minutes * MINUTE;
    const missed = Math.floor((now - nextAt) / step);
    return { plannedAt: nextAt + missed * step, missed };
  }
  const cron = rule.kind === 'cron' ? cronOf(rule.expr) : undefined;
  if (!cron) return { plannedAt: nextAt, missed: 0 };
  let plannedAt: number | undefined;
  let missed = -1;
  // Backwards from today, so that months away cost no more than the count asks for.
  for (let midnight = midnightOf(now, zone); midnight >= midnightOf(nextAt, zone) - DAY && missed < MISSED_MAX; midnight -= DAY) {
    if (!dayMatches(cron, midnight)) continue;
    const due = momentsOfDay(cron, midnight, zone).filter((t) => t >= nextAt && t <= now);
    if (!due.length) continue;
    plannedAt ??= due[due.length - 1];
    missed += due.length;
  }
  return plannedAt === undefined ? { plannedAt: nextAt, missed: 0 } : { plannedAt, missed: Math.min(missed, MISSED_MAX) };
}

/** What a look at `now` finds due of a task whose next hour is `nextAt`: one run, the last hour's. Null when none is. */
export function dueSince(rule: ScheduleRule, zone: string, nextAt: number, now: number, since: number): { plannedAt: number; missed: number; nextAt: number | null } | null {
  if (nextAt > now) return null;
  return { ...lastDue(rule, zone, nextAt, now, since), nextAt: nextTime(rule, zone, now, since) };
}

export function zoneProblem(zone: unknown): string | null {
  if (typeof zone !== 'string' || !zone) return 'Choose a time zone';
  try {
    formatOf(zone);
    return null;
  } catch {
    return 'This computer does not know that time zone';
  }
}

/** Why no task may be kept on this rule, or null. */
export function ruleProblem(rule: unknown, zone: string): string | null {
  const r = rule as Partial<{ kind: string; expr: unknown; minutes: unknown; at: unknown }> | null;
  if (!r || typeof r !== 'object') return 'Choose when the task runs';
  if (r.kind === 'every') {
    return typeof r.minutes === 'number' && Number.isInteger(r.minutes) && r.minutes >= EVERY_MIN_MINUTES && r.minutes <= EVERY_MAX_MINUTES
      ? null : `Choose a whole number of minutes, ${EVERY_MIN_MINUTES} at least`;
  }
  if (r.kind === 'once') return wallDate(r.at) === undefined ? 'Choose a date and an hour' : null;
  if (r.kind !== 'cron') return 'Choose when the task runs';
  if (!cronOf(r.expr)) return 'Tars cannot read that schedule';
  return nextTime({ kind: 'cron', expr: r.expr as string }, zone, Date.UTC(2026, 0, 1), 0) === null ? 'No day matches that schedule' : null;
}

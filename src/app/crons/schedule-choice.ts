import { formatSchedule, scheduleExpression, type ScheduleFields } from './schedule-text';

/**
 * A schedule as the dialog's three choices say it (10.11 of design/b/schedules.pen), and as Hermes takes it. What the
 * three cannot say is null here, and is kept as it is: an edit of a schedule's name never moves its hour. Its failures
 * are listed, and pinned, in __tests__/components/crons-schedule-choice.test.ts.
 */
export type ScheduleChoice =
  | { kind: 'day'; time: string }
  /** `days` as cron counts them, Sunday 0, in order. */
  | { kind: 'week'; days: number[]; time: string }
  | { kind: 'minutes'; every: number };

const NAMES = ['sun', 'mon', 'tue', 'wed', 'thu', 'fri', 'sat'];
const FULL = ['Sundays', 'Mondays', 'Tuesdays', 'Wednesdays', 'Thursdays', 'Fridays', 'Saturdays'];

/** The week as the dialog and the rows write it, from Monday. */
export const WEEK = [1, 2, 3, 4, 5, 6, 0].map(day => ({ day, short: NAMES[day][0].toUpperCase() + NAMES[day].slice(1) }));

const pad = (n: number) => String(n).padStart(2, '0');

/** A time typed by hand, as 09:00; null when it is none. */
export function clockTime(typed: string): string | null {
  const parts = /^(\d{1,2}):(\d{2})$/.exec(typed.trim());
  if (!parts || Number(parts[1]) > 23 || Number(parts[2]) > 59) return null;
  return `${pad(Number(parts[1]))}:${parts[2]}`;
}

/** What Hermes takes for it; null when it says no schedule: no day, no time, less than a minute. */
export function expressionOf(choice: ScheduleChoice): string | null {
  if (choice.kind === 'minutes') return Number.isInteger(choice.every) && choice.every >= 1 ? `every ${choice.every}m` : null;
  const time = clockTime(choice.time);
  if (!time) return null;
  const [hour, minute] = time.split(':').map(Number);
  if (choice.kind === 'day') return `${minute} ${hour} * * *`;
  return choice.days.length ? `${minute} ${hour} * * ${[...choice.days].sort((a, b) => a - b).join(',')}` : null;
}

/** A plain number of a cron field, within its bounds; null for anything else. */
function numberIn(field: string, max: number): number | null {
  return /^\d{1,2}$/.test(field) && Number(field) <= max ? Number(field) : null;
}

/** One end of a day list, by its number or its name; 7 is Sunday, and stays 7 so that a range can end on it. */
function dayOf(word: string): number | null {
  const named = NAMES.indexOf(word.toLowerCase());
  return named >= 0 ? named : numberIn(word, 7);
}

function daysOf(field: string): number[] | null {
  const days = new Set<number>();
  for (const part of field.split(',')) {
    const ends = part.split('-').map(dayOf);
    if (ends.length > 2 || ends.includes(null)) return null;
    const [from, to = from] = ends as number[];
    if (from > to) return null;
    for (let day = from; day <= to; day += 1) days.add(day % 7);
  }
  return [...days].sort((a, b) => a - b);
}

/** Every how many minutes, for a schedule at even intervals: a step that does not divide the hour is not one. */
function intervalOf(expression: string): number | null {
  const every = /^every\s+(\d+)\s*(m|min|minutes?|h|hours?)$/i.exec(expression);
  if (every) return Number(every[1]) * (every[2][0].toLowerCase() === 'h' ? 60 : 1) || null;
  if (expression === '* * * * *') return 1;
  const step = /^\*\/(\d{1,2}) \* \* \* \*$/.exec(expression);
  return step && Number(step[1]) > 0 && 60 % Number(step[1]) === 0 ? Number(step[1]) : null;
}

/** The choice that says this schedule exactly; null when none of the three does. */
export function choiceOf(notation: string): ScheduleChoice | null {
  const expression = notation.trim().replace(/\s+/g, ' ');
  const every = intervalOf(expression);
  if (every) return { kind: 'minutes', every };
  const fields = expression.split(' ');
  if (fields.length !== 5 || fields[2] !== '*' || fields[3] !== '*') return null;
  const minute = numberIn(fields[0], 59);
  const hour = numberIn(fields[1], 23);
  if (minute === null || hour === null) return null;
  const time = `${pad(hour)}:${pad(minute)}`;
  if (fields[4] === '*') return { kind: 'day', time };
  const days = daysOf(fields[4]);
  if (!days) return null;
  return days.length === 7 ? { kind: 'day', time } : { kind: 'week', days, time };
}

function everyWords(minutes: number): string {
  if (minutes % 60 === 0) return minutes === 60 ? 'every hour' : `every ${minutes / 60} hours`;
  return minutes === 1 ? 'every minute' : `every ${minutes} minutes`;
}

function ordinal(n: number): string {
  if (n > 10 && n < 20) return `${n}th`;
  return `${n}${({ 1: 'st', 2: 'nd', 3: 'rd' } as Record<number, string>)[n % 10] ?? 'th'}`;
}

/** The two the dialog cannot say and the rows can: on the hour every few hours, and a day of the month. */
function keptWords(expression: string): string | null {
  if (expression === '0 * * * *') return 'every hour';
  const hours = /^0 \*\/(\d{1,2}) \* \* \*$/.exec(expression);
  if (hours && Number(hours[1]) > 0 && 24 % Number(hours[1]) === 0) return everyWords(Number(hours[1]) * 60);
  const month = /^(\d{1,2}) (\d{1,2}) (\d{1,2}) \* \*$/.exec(expression);
  if (!month) return null;
  const [minute, hour, day] = month.slice(1).map(Number);
  return minute < 60 && hour < 24 && day >= 1 && day <= 31 ? `on the ${ordinal(day)} of each month at ${pad(hour)}:${pad(minute)}` : null;
}

/** When a schedule runs, in the words of its row; Hermes's own notation when there are none for it. */
export function scheduleWords(job: ScheduleFields): string {
  if (typeof job.schedule_human === 'string' && job.schedule_human.trim()) return job.schedule_human;
  const expression = scheduleExpression(job).trim().replace(/\s+/g, ' ');
  const choice = choiceOf(expression);
  if (choice?.kind === 'day') return `every day at ${choice.time}`;
  if (choice?.kind === 'minutes') return everyWords(choice.every);
  if (choice?.kind === 'week') {
    const days = choice.days.length === 1 ? FULL[choice.days[0]] : WEEK.filter(one => choice.days.includes(one.day)).map(one => one.short).join(', ');
    return `${days} at ${choice.time}`;
  }
  return keptWords(expression) ?? formatSchedule(job);
}

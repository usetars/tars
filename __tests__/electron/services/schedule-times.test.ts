import { describe, it, expect } from 'vitest';
import { dueSince, nextTime, ruleProblem, zoneProblem, type ScheduleRule } from '../../../electron/services/schedule-times';

/**
 * When a scheduled task is due (services/schedule-times.ts). Every way it fails, written before the code:
 *
 * 1. The hour on the wall moves with daylight saving time: a task of 9:00 runs at 8:00 or at 10:00.
 * 2. An hour that does not exist (2:30 on the day the clocks go forward) is never due, or due twice with the one after.
 * 3. An hour that exists twice is due twice.
 * 4. The hour is the computer's, not the one of the task's own time zone.
 * 5. A rule nobody can meet (February 31st) is looked for with no end; or one that cannot be read is kept.
 * 6. Hours missed while the computer slept are due one by one: only the last is, with how many were before it.
 * 7. A cron expression is read otherwise than cron reads it: Sunday as 7, a step, a range, a list, or the day of the
 *    month and of the week, either of which is enough once both are set.
 * 8. An interval drifts by the time each run took, or starts again from the launch of Tars.
 * 9. The moment asked from is itself given as the next one: the same hour runs again.
 * 10. A task of one date is due again, or its date is read in the computer's zone.
 */

const PARIS = 'Europe/Paris';
const at = (iso: string) => Date.parse(iso);
const iso = (t: number | null) => (t === null ? null : new Date(t).toISOString());
const cron = (expr: string): ScheduleRule => ({ kind: 'cron', expr });
const next = (rule: ScheduleRule, from: string, zone = PARIS, since = '2026-01-01T00:00:00Z') => iso(nextTime(rule, zone, at(from), at(since)));
const many = (rule: ScheduleRule, from: string, count: number, zone = PARIS) => {
  const out: string[] = [];
  let t: number | null = at(from);
  while (out.length < count && (t = nextTime(rule, zone, t, 0)) !== null) out.push(iso(t)!);
  return out;
};

describe('an hour on the wall', () => {
  it('1. stays 9:00 across both changes of the clocks', () => {
    // Paris: forward on 28 March 2027, back on 31 October 2027.
    expect(many(cron('0 9 * * *'), '2027-03-26T12:00:00Z', 3)).toEqual(['2027-03-27T08:00:00.000Z', '2027-03-28T07:00:00.000Z', '2027-03-29T07:00:00.000Z']);
    expect(many(cron('0 9 * * *'), '2027-10-29T12:00:00Z', 3)).toEqual(['2027-10-30T07:00:00.000Z', '2027-10-31T08:00:00.000Z', '2027-11-01T08:00:00.000Z']);
  });

  it('2. one that does not exist is due just after, once', () => {
    expect(many(cron('30 2 * * *'), '2027-03-27T12:00:00Z', 2)).toEqual(['2027-03-28T01:30:00.000Z', '2027-03-29T00:30:00.000Z']);
    // 2:00 and 2:30 do not exist: they fall on 3:00 and 3:30, which are due themselves.
    expect(many(cron('*/30 1-3 * * *'), '2027-03-27T23:59:00Z', 5)).toEqual([
      '2027-03-28T00:00:00.000Z', '2027-03-28T00:30:00.000Z', '2027-03-28T01:00:00.000Z', '2027-03-28T01:30:00.000Z', '2027-03-28T23:00:00.000Z',
    ]);
  });

  it('3. one that exists twice is due the first time only', () => {
    expect(many(cron('30 2 * * *'), '2027-10-30T12:00:00Z', 2)).toEqual(['2027-10-31T00:30:00.000Z', '2027-11-01T01:30:00.000Z']);
    // Asked between the two, the second is not due either.
    expect(next(cron('30 2 * * *'), '2027-10-31T00:45:00Z')).toBe('2027-11-01T01:30:00.000Z');
  });

  it('4. is the one of its own time zone', () => {
    expect(next(cron('0 9 * * *'), '2026-12-23T12:00:00Z', 'America/New_York')).toBe('2026-12-23T14:00:00.000Z');
    expect(next(cron('0 9 * * *'), '2026-12-23T12:00:00Z', 'Asia/Kolkata')).toBe('2026-12-24T03:30:00.000Z');
    expect(next(cron('0 0 * * *'), '2026-12-23T12:00:00Z', 'Pacific/Kiritimati')).toBe('2026-12-24T10:00:00.000Z');
  });
});

describe('a rule', () => {
  it('5. nobody can meet, or read, is refused, and never looked for with no end', () => {
    for (const expr of ['0 0 31 2 *', '60 * * * *', '* 24 * * *', '* * 0 * *', '* * * 13 *', '* * * * 8', '5-1 * * * *', '*/0 * * * *', '* * * *', '* * * * * *', 'a * * * *', '1, * * * *', '', '1.5 * * * *', '-1 * * * *']) {
      expect(ruleProblem(cron(expr), PARIS), expr).toBeTruthy();
    }
    expect(next(cron('0 0 31 2 *'), '2026-12-23T12:00:00Z')).toBeNull();
    for (const minutes of [0, 4, -5, 5.5, NaN, 60 * 24 * 366 + 1, '30']) expect(ruleProblem({ kind: 'every', minutes } as never, PARIS), String(minutes)).toBeTruthy();
    for (const when of ['2026-13-01T09:00', '2026-02-30T09:00', '2026-12-24', '2026-12-24T09:00Z', '', 5]) expect(ruleProblem({ kind: 'once', at: when } as never, PARIS), String(when)).toBeTruthy();
    for (const rule of [null, 'daily', {}, { kind: 'daily' }, []]) expect(ruleProblem(rule, PARIS)).toBeTruthy();
    for (const rule of [cron('0 9 * * 1-5'), cron('0 0 29 2 *'), { kind: 'every', minutes: 5 }, { kind: 'once', at: '2026-12-24T09:00' }]) expect(ruleProblem(rule, PARIS)).toBeNull();
  });

  it('5. and so is a time zone the computer does not know', () => {
    expect(zoneProblem(PARIS)).toBeNull();
    for (const zone of ['Europe/Nowhere', '', undefined, 5]) expect(zoneProblem(zone)).toBeTruthy();
  });

  it('5. of a leap day is found, years away', () => {
    expect(next(cron('0 0 29 2 *'), '2026-12-23T12:00:00Z', 'UTC')).toBe('2028-02-29T00:00:00.000Z');
  });

  it('7. is read as cron reads it', () => {
    // 23 December 2026 is a Wednesday.
    const from = '2026-12-23T12:00:00Z';
    expect(next(cron('0 9 * * 7'), from, 'UTC')).toBe('2026-12-27T09:00:00.000Z');
    expect(next(cron('0 9 * * 0'), from, 'UTC')).toBe('2026-12-27T09:00:00.000Z');
    expect(next(cron('0 9 * * 5-7'), from, 'UTC')).toBe('2026-12-25T09:00:00.000Z');
    expect(next(cron('10-40/15 13 * * *'), from, 'UTC')).toBe('2026-12-23T13:10:00.000Z');
    expect(many(cron('5,50 13 * * *'), from, 2, 'UTC')).toEqual(['2026-12-23T13:05:00.000Z', '2026-12-23T13:50:00.000Z']);
    expect(next(cron('0 0 1 * *'), from, 'UTC')).toBe('2027-01-01T00:00:00.000Z');
    // Both days set: the 26th, a Saturday, or any Monday.
    expect(many(cron('0 0 26 * 1'), from, 2, 'UTC')).toEqual(['2026-12-26T00:00:00.000Z', '2026-12-28T00:00:00.000Z']);
  });

  it('8. of an interval is counted from its start, whatever its runs took', () => {
    const every: ScheduleRule = { kind: 'every', minutes: 30 };
    expect(next(every, '2026-12-23T12:07:31Z', PARIS, '2026-12-23T10:10:00Z')).toBe('2026-12-23T12:10:00.000Z');
    expect(next(every, '2026-12-23T10:10:00Z', PARIS, '2026-12-23T10:10:00Z')).toBe('2026-12-23T10:40:00.000Z');
    // Across the clocks going back, half an hour is half an hour.
    expect(next(every, '2027-10-31T00:30:00Z', PARIS, '2027-10-31T00:30:00Z')).toBe('2027-10-31T01:00:00.000Z');
  });

  it('9. never gives the moment asked from', () => {
    expect(next(cron('0 9 * * *'), '2026-12-23T08:00:00Z')).toBe('2026-12-24T08:00:00.000Z');
  });

  it('10. of one date is due once, in its own zone', () => {
    const once: ScheduleRule = { kind: 'once', at: '2026-12-24T09:00' };
    expect(next(once, '2026-12-23T12:00:00Z')).toBe('2026-12-24T08:00:00.000Z');
    expect(next(once, '2026-12-24T08:00:00Z')).toBeNull();
  });
});

describe('what is due at a look (6)', () => {
  it('is the last hour missed, with how many were before it, and the next to come', () => {
    const daily = cron('0 9 * * *');
    expect(dueSince(daily, 'UTC', at('2026-12-20T09:00:00Z'), at('2026-12-23T08:59:00Z'), 0)).toEqual({
      plannedAt: at('2026-12-22T09:00:00Z'), missed: 2, nextAt: at('2026-12-23T09:00:00Z'),
    });
    expect(dueSince(daily, 'UTC', at('2026-12-23T09:00:00Z'), at('2026-12-23T09:00:20Z'), 0)).toEqual({
      plannedAt: at('2026-12-23T09:00:00Z'), missed: 0, nextAt: at('2026-12-24T09:00:00Z'),
    });
    expect(dueSince(daily, 'UTC', at('2026-12-24T09:00:00Z'), at('2026-12-23T12:00:00Z'), 0), 'not yet').toBeNull();
  });

  it('is found at once after months away, for a task of every five minutes', () => {
    const every: ScheduleRule = { kind: 'every', minutes: 5 };
    const began = performance.now();
    expect(dueSince(every, 'UTC', at('2026-01-01T00:00:00Z'), at('2026-12-01T00:02:00Z'), at('2026-01-01T00:00:00Z'))).toEqual({
      plannedAt: at('2026-12-01T00:00:00Z'), missed: 334 * 288, nextAt: at('2026-12-01T00:05:00Z'),
    });
    const often = dueSince(cron('*/5 * * * *'), 'UTC', at('2026-01-01T00:00:00Z'), at('2026-12-01T00:02:00Z'), 0)!;
    expect(often).toMatchObject({ plannedAt: at('2026-12-01T00:00:00Z'), nextAt: at('2026-12-01T00:05:00Z') });
    // Counted up to a thousand: past that, the number tells nothing more.
    expect(often.missed).toBe(1000);
    expect(performance.now() - began).toBeLessThan(1500);
  });

  it('is nothing more to come for a date gone by', () => {
    expect(dueSince({ kind: 'once', at: '2026-12-24T09:00' }, 'UTC', at('2026-12-24T09:00:00Z'), at('2026-12-26T00:00:00Z'), 0)).toEqual({
      plannedAt: at('2026-12-24T09:00:00Z'), missed: 0, nextAt: null,
    });
  });
});

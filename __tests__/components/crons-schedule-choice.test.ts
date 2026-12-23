import { describe, expect, it } from 'vitest';
import { choiceOf, clockTime, expressionOf, scheduleWords, type ScheduleChoice } from '@/app/crons/schedule-choice';

/**
 * A schedule between Hermes's notation and the three choices of the dialog (10.11 of design/b/schedules.pen), both ways,
 * and the words of a row (10.01, 10.21).
 *
 * The ways this can fail, written before the code:
 * 1. a choice reaches Hermes as another schedule: Monday at nine is not `0 9 * * 1`, Sunday is sent as 7, which some
 *    readers of cron refuse, or the minutes of the time are dropped;
 * 2. a choice that says nothing, or says it wrong, is sent all the same: no day, 0 minutes, half a minute, 25:00;
 * 3. what was sent does not come back as the choice that was made, so an edit opens on another schedule;
 * 4. a schedule the three choices cannot say is bent into one of them, and an edit of the name moves its hour: the 1st
 *    of the month, a month, two times a day, a day of the month with a day of the week, every six hours on the hour,
 *    a one-shot;
 * 5. a day list written another way is not read: a range, names, 7 for Sunday, a list out of order;
 * 6. a time typed by hand is refused for its missing zero, or a wrong one is let through;
 * 7. the row shows the notation where the frame has words, or words that say another time than the notation;
 * 8. a notation it cannot read shows nothing, instead of the notation itself.
 */

const day = (time: string): ScheduleChoice => ({ kind: 'day', time });
const week = (days: number[], time: string): ScheduleChoice => ({ kind: 'week', days, time });
const minutes = (every: number): ScheduleChoice => ({ kind: 'minutes', every });

describe('from a choice to what Hermes takes', () => {
  it('writes each choice in its notation (1)', () => {
    expect(expressionOf(day('03:00'))).toBe('0 3 * * *');
    expect(expressionOf(day('18:45'))).toBe('45 18 * * *');
    expect(expressionOf(week([1], '09:00'))).toBe('0 9 * * 1');
    expect(expressionOf(week([1, 2, 3, 4, 5], '09:00'))).toBe('0 9 * * 1,2,3,4,5');
    expect(expressionOf(week([6, 0], '20:30'))).toBe('30 20 * * 0,6');
    expect(expressionOf(minutes(30))).toBe('every 30m');
    expect(expressionOf(minutes(90))).toBe('every 90m');
  });

  it('writes nothing for a choice that says no schedule (2)', () => {
    for (const choice of [week([], '09:00'), minutes(0), minutes(-5), minutes(0.5), minutes(NaN), day(''), day('25:00'), day('9'), week([1], '09:60')]) {
      expect(expressionOf(choice), JSON.stringify(choice)).toBeNull();
    }
  });

  it('reads back the choice it wrote (3)', () => {
    for (const choice of [day('03:00'), day('00:00'), day('23:59'), week([1], '09:00'), week([0], '20:00'), week([0, 6], '08:05'), week([1, 2, 3, 4, 5], '09:00'), minutes(1), minutes(30), minutes(90)]) {
      expect(choiceOf(expressionOf(choice)!), JSON.stringify(choice)).toEqual(choice);
    }
  });
});

describe('from what Hermes sends to a choice', () => {
  it('leaves alone what the three choices cannot say (4)', () => {
    for (const kept of ['0 7 1 * *', '0 7 1 1 *', '0 9,18 * * *', '0 9 1 * 1', '0 */6 * * *', '0 * * * *', '*/45 * * * *', '5-10 * * * *', '0 9 * * 1#1', 'once at 2027-01-01 09:00', 'once in 2h', '', 'hello', '0 9 * *', '99 9 * * *', '0 24 * * *', '0 9 * * 8']) {
      expect(choiceOf(kept), kept).toBeNull();
    }
  });

  it('reads a day list however it is written (5)', () => {
    expect(choiceOf('0 9 * * 1-5')).toEqual(week([1, 2, 3, 4, 5], '09:00'));
    expect(choiceOf('0 9 * * MON')).toEqual(week([1], '09:00'));
    expect(choiceOf('0 9 * * mon-wed,fri')).toEqual(week([1, 2, 3, 5], '09:00'));
    expect(choiceOf('0 9 * * 7')).toEqual(week([0], '09:00'));
    expect(choiceOf('0 9 * * 5,1,1')).toEqual(week([1, 5], '09:00'));
    expect(choiceOf('0 9 * * 5-7')).toEqual(week([0, 5, 6], '09:00'));
    expect(choiceOf('  0   9  *  * 1 ')).toEqual(week([1], '09:00'));
  });

  it('reads every day of the week as every day (5)', () => {
    expect(choiceOf('0 9 * * 0-6')).toEqual(day('09:00'));
  });

  it('reads an interval in minutes, in hours, or as a step that divides the hour', () => {
    expect(choiceOf('every 30m')).toEqual(minutes(30));
    expect(choiceOf('every 2h')).toEqual(minutes(120));
    expect(choiceOf('*/15 * * * *')).toEqual(minutes(15));
    expect(choiceOf('* * * * *')).toEqual(minutes(1));
    expect(choiceOf('every 0m')).toBeNull();
  });
});

describe('a time typed by hand (6)', () => {
  it('takes one with or without its first zero, and no other', () => {
    expect(clockTime('09:00')).toBe('09:00');
    expect(clockTime(' 9:05 ')).toBe('09:05');
    expect(clockTime('00:00')).toBe('00:00');
    for (const wrong of ['', '9', '24:00', '12:60', '12:5', '9h30', '9:00 pm', '-1:00']) expect(clockTime(wrong), wrong).toBeNull();
  });
});

describe('the words of a row (7, 8)', () => {
  it.each([
    ['0 3 * * *', 'every day at 03:00'],
    ['every 30m', 'every 30 minutes'],
    ['*/30 * * * *', 'every 30 minutes'],
    ['every 1m', 'every minute'],
    ['every 60m', 'every hour'],
    ['every 120m', 'every 2 hours'],
    ['every 90m', 'every 90 minutes'],
    ['0 * * * *', 'every hour'],
    ['0 */6 * * *', 'every 6 hours'],
    ['0 9 * * 1', 'Mondays at 09:00'],
    ['0 18 * * 5', 'Fridays at 18:00'],
    ['0 20 * * 0', 'Sundays at 20:00'],
    ['0 9 * * 1-5', 'Mon, Tue, Wed, Thu, Fri at 09:00'],
    ['0 8 * * 0,6', 'Sat, Sun at 08:00'],
    ['0 7 1 * *', 'on the 1st of each month at 07:00'],
    ['0 7 2 * *', 'on the 2nd of each month at 07:00'],
    ['0 7 3 * *', 'on the 3rd of each month at 07:00'],
    ['0 7 11 * *', 'on the 11th of each month at 07:00'],
    ['0 7 22 * *', 'on the 22nd of each month at 07:00'],
  ])('says %s as "%s"', (expression, words) => {
    expect(scheduleWords({ schedule: { kind: 'cron', expr: expression, display: expression } })).toBe(words);
  });

  it('shows a step that does not divide its unit as it is written: it does not run at even intervals', () => {
    expect(scheduleWords({ schedule: '*/45 * * * *' })).toBe('*/45 * * * *');
    expect(scheduleWords({ schedule: '0 */5 * * *' })).toBe('0 */5 * * *');
  });

  it('shows what it cannot read as Hermes wrote it, and a human wording first', () => {
    expect(scheduleWords({ schedule: '0 7 1 1 *' })).toBe('0 7 1 1 *');
    expect(scheduleWords({ schedule: { kind: 'once', display: 'once at 2027-01-01 09:00' } })).toBe('once at 2027-01-01 09:00');
    expect(scheduleWords({ schedule_human: 'each full moon', schedule: '0 3 * * *' })).toBe('each full moon');
    expect(scheduleWords({ schedule: {} })).toBe('no schedule');
  });
});

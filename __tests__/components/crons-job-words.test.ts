import { describe, expect, it } from 'vitest';
import { jobState, jobsOf, lastWords, nextWords, runFailed, runState, runText, runTook, runWhen, schedulesLine, tookWords, type CronJob } from '@/app/crons/job-words';

/**
 * What a schedule's row and its past runs say (10.01, 10.05, 10.06, 10.13 and 10.21 of design/b/schedules.pen).
 *
 * The ways this can fail, written before the code:
 * 1. a date Hermes sends is not one (a word, null, a number of seconds): the row says "Invalid Date" or "NaN";
 * 2. a paused schedule announces a next run, or is counted as active;
 * 3. a schedule Hermes turned off without a pause (`enabled: false`) reads as active: it never runs, and nothing says so;
 * 4. a run that failed reads as ok, or its reason is dropped, or a reason of many lines breaks the row;
 * 5. yesterday's run reads as today's: the time alone, with no day;
 * 6. a length is made up when Hermes gives none;
 * 7. a run that goes on has a length that ended, or one that never ran (missed) a length at all;
 * 8. the list comes in an envelope and the page shows none;
 * 9. a run says its state twice, or a failed one shows its title and not its reason;
 * 10. a Hermes that writes how a run ended in its title alone (0.21), and in no field, shows no failed run at all.
 */

// 23 December 2026 is a Wednesday. Local times, as the user reads them.
const now = new Date(2026, 11, 23, 10, 49, 0);
const at = (...parts: [number, number, number, number, number]) => new Date(...parts).toISOString();
const job = (more: Partial<CronJob> = {}): CronJob => ({ id: 'j1', state: 'scheduled', enabled: true, ...more });

describe('the state of a schedule', () => {
  it('is active, paused or running (2, 3)', () => {
    expect(jobState(job())).toBe('active');
    expect(jobState(job({ state: 'paused' }))).toBe('paused');
    expect(jobState(job({ paused_at: at(2026, 11, 20, 8, 0) }))).toBe('paused');
    expect(jobState(job({ enabled: false }))).toBe('paused');
    expect(jobState(job({ running_since: at(2026, 11, 23, 10, 48) }))).toBe('running');
  });

  it('is counted over the title, a running one among the active (2)', () => {
    const list = [job(), job({ id: 'j2', running_since: at(2026, 11, 23, 10, 48) }), job({ id: 'j3', enabled: false })];
    expect(schedulesLine(list)).toBe('3 schedules · 2 active');
    expect(schedulesLine([job()])).toBe('1 schedule · 1 active');
    expect(schedulesLine([])).toBe('0 schedules');
  });
});

describe('the next run', () => {
  it('says how long, then the day, then the date', () => {
    expect(nextWords(job({ next_run_at: at(2026, 11, 23, 11, 0) }), now)).toBe('next in 11m');
    expect(nextWords(job({ next_run_at: at(2026, 11, 24, 3, 0) }), now)).toBe('next in 16h 11m');
    expect(nextWords(job({ next_run_at: at(2026, 11, 27, 20, 0) }), now)).toBe('next Sun 20:00');
    expect(nextWords(job({ next_run_at: at(2027, 0, 1, 7, 0) }), now)).toBe('next 1 Jan 07:00');
  });

  it('says nothing for a paused one, a past one or no date (1, 2)', () => {
    expect(nextWords(job({ state: 'paused', next_run_at: at(2026, 11, 24, 3, 0) }), now)).toBe('');
    expect(nextWords(job({ next_run_at: at(2026, 11, 23, 10, 0) }), now)).toBe('');
    for (const odd of [null, undefined, '', 'soon', {}, NaN]) expect(nextWords(job({ next_run_at: odd as never }), now)).toBe('');
  });

  it('reads a number of seconds as Hermes counts them (1)', () => {
    expect(nextWords(job({ next_run_at: new Date(2026, 11, 23, 11, 0).getTime() / 1000 }), now)).toBe('next in 11m');
  });
});

describe('the last run', () => {
  it('says ok, when, and how long it took', () => {
    expect(lastWords(job({ last_status: 'ok', last_run_at: at(2026, 11, 23, 3, 0), last_duration_ms: 250_000 }), now)).toEqual({ words: 'last ok · 03:00 · 4m 10s', failed: false });
  });

  it('names the day of a run of another day (5)', () => {
    expect(lastWords(job({ last_status: 'ok', last_run_at: at(2026, 11, 22, 23, 0) }), now)?.words).toBe('last ok · Tue 23:00');
    expect(lastWords(job({ last_status: 'ok', last_run_at: at(2026, 11, 1, 7, 0) }), now)?.words).toBe('last ok · 1 Dec 07:00');
  });

  it('says a failure and its reason, on one line (4)', () => {
    expect(lastWords(job({ last_status: 'error', last_error: 'NAS offline\n  at backup.py:12', last_run_at: at(2026, 11, 23, 1, 30) }), now)).toEqual({ words: 'last failed · 01:30 · NAS offline', failed: true });
    expect(lastWords(job({ last_status: 'error', last_run_at: at(2026, 11, 23, 1, 30) }), now)).toEqual({ words: 'last failed · 01:30', failed: true });
  });

  it('keeps a word of Hermes it has no other for, and says nothing for one that never ran (6)', () => {
    expect(lastWords(job({ last_status: 'cancelled', last_run_at: at(2026, 11, 23, 1, 30) }), now)).toEqual({ words: 'last cancelled · 01:30', failed: false });
    expect(lastWords(job({ last_status: 'ok', last_run_at: at(2026, 11, 23, 3, 0) }), now)?.words).toBe('last ok · 03:00');
    expect(lastWords(job(), now)).toBeNull();
  });
});

describe('a length', () => {
  it('is written as the frames write it', () => {
    expect(tookWords(52_000)).toBe('52s');
    expect(tookWords(121_000)).toBe('2m 01s');
    expect(tookWords(180_000)).toBe('3m');
    expect(tookWords(3_900_000)).toBe('1h 05m');
    expect(tookWords(400)).toBe('0s');
  });
});

describe('a past run', () => {
  it('says today, the day, then the date (5)', () => {
    expect(runWhen({ id: 'r', startedAt: at(2026, 11, 23, 10, 30) }, now)).toBe('today 10:30');
    expect(runWhen({ id: 'r', startedAt: at(2026, 11, 22, 10, 30) }, now)).toBe('Tue 10:30');
    expect(runWhen({ id: 'r', startedAt: at(2026, 11, 1, 10, 30) }, now)).toBe('1 Dec 10:30');
    expect(runWhen({ id: 'r' }, now)).toBe('');
  });

  it('says how long it took, that it runs, or that it never did (6, 7)', () => {
    const from = at(2026, 11, 23, 10, 30);
    expect(runTook({ id: 'r', status: 'completed', startedAt: from, finishedAt: new Date(Date.parse(from) + 52_000).toISOString() }, now)).toBe('52s');
    expect(runTook({ id: 'r', active: true, startedAt: at(2026, 11, 23, 10, 48) }, now)).toBe('running · 1m');
    expect(runTook({ id: 'r', status: 'missed', startedAt: from, finishedAt: from }, now)).toBe('skipped');
    expect(runTook({ id: 'r', status: 'cancelled', startedAt: from }, now)).toBe('cancelled');
    expect(runTook({ id: 'r', status: 'completed', startedAt: from }, now)).toBe('');
  });
});

describe('how a past run ended', () => {
  it('is Hermes\'s field, else the word it writes before the title (10)', () => {
    expect(runState({ id: 'r', status: 'completed', title: 'FAILED · no' })).toBe('completed');
    expect(runState({ id: 'r', title: 'FAILED · The Docs board did not answer.' })).toBe('failed');
    expect(runState({ id: 'r', title: 'MISSED' })).toBe('missed');
    for (const title of [undefined, '', 'Triage sweep', 'FAILEDOVER · x']) expect(runState({ id: 'r', title })).toBe('');
    expect(runFailed({ id: 'r', title: 'FAILED · no' })).toBe(true);
    expect(runFailed({ id: 'r', title: 'COMPLETED · yes' })).toBe(false);
    expect(runTook({ id: 'r', title: 'MISSED · asleep' }, now)).toBe('skipped');
  });
});

describe('what a past run answered', () => {
  it('is its answer, else its title without the state Hermes writes first (9)', () => {
    expect(runText({ id: 'r', title: 'Triage sweep', preview: 'Triaged 3 tasks.' })).toBe('Triaged 3 tasks.');
    expect(runText({ id: 'r', title: 'FAILED · The Docs board did not answer.', preview: 'The Docs board did not answer.' })).toBe('The Docs board did not answer.');
    expect(runText({ id: 'r', title: 'COMPLETED · Script-only run' })).toBe('Script-only run');
    expect(runText({ id: 'r', title: 'MISSED' })).toBe('');
    expect(runText({ id: 'r' })).toBe('');
  });
});

describe('the list', () => {
  it('is read in each envelope Hermes used (8)', () => {
    const one = [{ id: 'a' }];
    expect(jobsOf(one)).toEqual(one);
    expect(jobsOf({ jobs: one })).toEqual(one);
    expect(jobsOf({ items: one })).toEqual(one);
    for (const none of [null, undefined, 'x', {}, { jobs: 'x' }]) expect(jobsOf(none)).toEqual([]);
  });
});

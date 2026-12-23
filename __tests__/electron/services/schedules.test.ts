import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { createSchedules, type HermesRead, type RunEnd, type ScheduleDeps, type Schedules } from '../../../electron/services/schedules';

/**
 * Tars's own schedules (services/schedules.ts, 3.0.0): what is kept, what is started, and when nothing may be. The real
 * file in a throwaway folder, the clock, the agents, the hand-over and Hermes's list given by the test. The hour itself
 * is schedule-times.test.ts. Every way it fails, written before the code (the numbers of the plan):
 *
 *  6. Three hours missed give three starts at the wake: one is given, the last hour's, with how many were missed.
 *  8. The clock goes back, and an hour already given is given again.
 *  9. Tars stops between a start and its writing, and the same hour starts again: its number and the next hour are on
 *     disk before anything is handed over.
 * 10. The writing fails, and the task starts all the same; or it is lost, rather than tried again at the next look.
 * 11. Two looks at once (the minute's and the wake's) give two starts.
 * 12. The run before it has not ended, and a second starts: it is written skipped, with why.
 * 13. A run left open when Tars closed keeps every later one from starting, or is lost: one still waiting for its turn
 *     is caught up, one that had started is not started again.
 * 16. Its agent is gone: another is given the task, or it fails every day in silence. It is paused, and says why.
 * 18. Its agent waits for a permission: the run is said done or failed while it is open.
 * 19. A run whose end Tars cannot see is said done: it is `given`.
 * 21. A task that fails goes on for ever: paused after three in a row, a run that ends well counting from nought again.
 * 22. The same task runs in Hermes and here: one taken over is made paused, and starts only once Hermes says it stopped.
 * 23. It is started again in Hermes afterwards: Hermes is read before each start.
 * 24. Hermes does not answer, or answers what Tars cannot read, and that is taken for stopped.
 * 25. Tars is connected to another Hermes, where the task is not, and that is taken for stopped.
 * 27. One task of Hermes is taken over twice; or the one Tars makes for its own overseer is offered.
 * 29. The file can be read by another account.
 * 30. The file is damaged, or a newer Tars's, and it is written over, or tasks start from half of it.
 * 31. A task paused or removed while it waited for its turn, or for Hermes, starts all the same.
 * 32. What the window sends is kept unread: no name, no text, an agent that does not exist, a rule or a machine Tars
 *     does not know.
 * 33. A task made active again, or given another hour, starts at once for every hour gone by meanwhile.
 * 34. A run asked for by hand moves the next hour, or starts a second one beside a run still open.
 * 42. Tars closes while a run waits: its agent reads as free, the run is said failed, and its hour is lost.
 * 43. Hermes is read as the run joins its agent's line, which may take hours, and not as it starts.
 * 44. The disk is full as Tars opens, or as a run begins: a run stays open for ever, or its hour is lost.
 * 45. A refusal that may pass (Hermes not answering as the computer wakes, a CLI still starting) costs the hour at once.
 * 46. The user's own pause becomes one that Hermes ends.
 * 47. A task saved again with nothing of its hour changed loses the hour just due; one given another text, or another
 *     agent, while it waited goes in as it was.
 * 51. An hour put off is given again beside a later one already written skipped, or the count of its tries is lost with
 *     Tars, or starts again at each later hour.
 * 52. The agent is told nothing of the hours missed when the last one is only just gone, or is told of a sleep there was not.
 * 54. A task its failures paused is told to nobody, or each minute, or lost when the orchestrator could not be told then.
 * 48. What waits behind a paused queue says nothing.
 * 49. A hidden character is kept, or a text whose lines end as Windows ends them is refused.
 */

const HOUR = 3_600_000;
const T0 = Date.parse('2026-12-23T08:30:00Z');
const NINE = Date.parse('2026-12-23T09:00:00Z');

let dir: string;
let file: string;
let now: number;
let agents: Set<string>;
let hermes: HermesRead;
let hermesReads: number;
type Given = { agentId: string; title: string; begin(): Promise<string | null>; end(e: RunEnd): Promise<void> };
let given: Given[];
let changed: number;
let closing: boolean;
let told: string[];
let hears: boolean;

const settle = async () => { for (let i = 0; i < 20; i++) await Promise.resolve(); };

function open(over: Partial<ScheduleDeps> = {}): Schedules {
  const s = createSchedules({
    file,
    now: () => now,
    agentName: (id) => (agents.has(id) ? `Agent ${id}` : undefined),
    give: (agentId, { title, beginning }) => new Promise((resolve) => {
      given.push({ agentId, title, begin: beginning, end: async (e) => { resolve(e); await settle(); } });
    }),
    readHermes: async () => { hermesReads++; return hermes; },
    changed: () => { changed++; },
    closing: () => closing,
    heldUp: () => undefined,
    tellLead: async (agentId, { name, why }) => { told.push(`${agentId}: ${name}: ${why}`); return hears; },
    ...over,
  });
  return s;
}

const DAILY = { kind: 'cron', expr: '0 9 * * *' } as const;
const daily = (over: Record<string, unknown> = {}) => ({ name: 'Morning review', text: 'Review what changed.', agentId: 'a', rule: DAILY, timeZone: 'UTC', ...over });
const make = (s: Schedules, over: Record<string, unknown> = {}): string => {
  const made = s.create(daily(over));
  if (!made.success) throw new Error(made.error);
  return made.id;
};
const one = (s: Schedules, id?: string) => { const all = s.list().schedules; return id ? all.find((x) => x.id === id)! : all[0]; };
const kept = () => JSON.parse(fs.readFileSync(file, 'utf8')) as { version: number; schedules: Array<Record<string, any>> };
const look = async (s: Schedules, at: number) => { now = at; s.look(); await settle(); };
const DONE: RunEnd = { outcome: 'done', taskId: 'task-1' };
/** The disk full, then with room again: a file stands where the folder was. */
const diskFull = () => {
  const parent = path.dirname(file);
  const raw = fs.existsSync(file) ? fs.readFileSync(file) : undefined;
  fs.rmSync(parent, { recursive: true, force: true });
  fs.writeFileSync(parent, 'a file where the folder was');
  vi.spyOn(console, 'error').mockImplementation(() => undefined);
  return () => {
    fs.rmSync(parent);
    fs.mkdirSync(parent);
    if (raw) fs.writeFileSync(file, raw);
  };
};

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tars-schedules-'));
  file = path.join(dir, 'private', 'schedules.json');
  now = T0;
  agents = new Set(['a', 'b']);
  given = [];
  changed = 0;
  closing = false;
  told = [];
  hears = true;
  hermesReads = 0;
  hermes = { address: 'http://hermes:1', jobs: [] };
});
afterEach(() => {
  vi.restoreAllMocks();
  fs.rmSync(dir, { recursive: true, force: true });
});

describe('a task at its hour', () => {
  it('is given to its agent once, followed to its end, and its next hour is written', async () => {
    const s = open();
    const id = make(s);
    await look(s, NINE - 1);
    expect(given).toEqual([]);
    await look(s, NINE + 20_000);
    await look(s, NINE + 80_000);
    expect(given).toHaveLength(1);
    expect(given[0].agentId).toBe('a');
    expect(given[0].title).toMatch(/Morning review/);
    expect(one(s).runs).toMatchObject([{ n: 1, plannedAt: NINE, outcome: 'waiting', startedAt: null }]);
    const prompt = await given[0].begin();
    expect(prompt).toMatch(/Morning review/);
    expect(prompt).toMatch(/2026-12-23 09:00 \(UTC\)/);
    expect(prompt).not.toMatch(/late|earlier/);
    expect(prompt!.endsWith('\n\nReview what changed.')).toBe(true);
    expect(one(s).runs[0]).toMatchObject({ outcome: 'running', startedAt: now });
    now += HOUR;
    await given[0].end(DONE);
    expect(one(s, id)).toMatchObject({ nextAt: NINE + 24 * HOUR, runs: [{ n: 1, outcome: 'done', taskId: 'task-1', endedAt: now }] });
    expect(kept().schedules[0].runs[0].outcome).toBe('done');
  });

  it('6. after three hours missed starts one run, the last hour\'s, and says so to the agent', async () => {
    const s = open();
    make(s);
    await look(s, NINE + 2 * 24 * HOUR + 5 * HOUR);
    expect(given).toHaveLength(1);
    expect(one(s).runs).toMatchObject([{ plannedAt: NINE + 2 * 24 * HOUR, missed: 2 }]);
    const prompt = await given[0].begin();
    expect(prompt).toMatch(/2026-12-25 09:00 \(UTC\)/);
    expect(prompt).toMatch(/late/);
    expect(prompt).toMatch(/2 earlier/);
  });

  it('8. gives an hour already given no second time when the clock goes back', async () => {
    const s = open();
    make(s);
    await look(s, NINE);
    await given[0].begin();
    await given[0].end(DONE);
    await look(s, NINE - HOUR);
    await look(s, NINE + 60_000);
    expect(given).toHaveLength(1);
  });

  it('9. is on disk, with its number and the next hour, before anything is handed over', async () => {
    let onDisk: Record<string, any> | undefined;
    const s = open({ give: async () => { onDisk = kept().schedules[0]; return DONE; } });
    make(s);
    await look(s, NINE);
    expect(onDisk).toMatchObject({ nextRun: 2, nextAt: NINE + 24 * HOUR, runs: [{ n: 1, plannedAt: NINE, outcome: 'waiting' }] });
  });

  it('10. does not start when that cannot be written, and is tried again at the next look', async () => {
    const s = open();
    make(s);
    const room = diskFull();
    await look(s, NINE);
    expect(given).toEqual([]);
    expect(one(s)).toMatchObject({ nextAt: NINE, runs: [] });
    room();
    await look(s, NINE + 60_000);
    expect(given).toHaveLength(1);
    expect(one(s).runs).toMatchObject([{ n: 1 }]);
  });

  it('11. starts once for two looks at once', async () => {
    const s = open();
    make(s);
    now = NINE;
    s.look();
    s.look();
    await settle();
    expect(given).toHaveLength(1);
  });

  it('12, 18. is skipped, with why, while the run before it is open', async () => {
    const s = open();
    make(s, { rule: { kind: 'every', minutes: 30 } });
    await look(s, T0 + 30 * 60_000);
    await given[0].begin();
    await look(s, T0 + 60 * 60_000);
    expect(given).toHaveLength(1);
    expect(one(s).runs).toMatchObject([{ n: 1, outcome: 'running' }, { n: 2, outcome: 'skipped', why: expect.stringContaining('has not ended') }]);
    await given[0].end(DONE);
    await look(s, T0 + 90 * 60_000);
    expect(given).toHaveLength(2);
    expect(one(s).runs.at(-1)).toMatchObject({ n: 3 });
  });

  it('19. is said given, never done, when its end cannot be seen', async () => {
    const s = open();
    make(s);
    await look(s, NINE);
    await given[0].begin();
    await given[0].end({ outcome: 'given', why: 'Amp does not tell Tars when it ends.' });
    expect(one(s)).toMatchObject({ failures: 0, runs: [{ outcome: 'given', why: 'Amp does not tell Tars when it ends.' }] });
  });

  it('keeps its last hundred runs', async () => {
    const s = open({ give: async (_id, { beginning }) => { await beginning(); return DONE; } });
    make(s, { rule: { kind: 'every', minutes: 5 } });
    for (let i = 1; i <= 103; i++) await look(s, T0 + i * 5 * 60_000);
    expect(one(s).runs).toHaveLength(100);
    expect(one(s).runs.at(-1)!.n).toBe(103);
  });
});

describe('Tars closed and opened again (13)', () => {
  it('a run still waiting for its turn is caught up, one that had started is not', async () => {
    const before = open();
    const waited = make(before);
    const started = make(before, { agentId: 'b', name: 'Started' });
    await look(before, NINE);
    await given.find((g) => g.agentId === 'b')!.begin();
    given = [];

    const after = open();
    await look(after, NINE + 10 * 60_000);
    expect(given.map((g) => g.agentId)).toEqual(['a']);
    expect(one(after, waited).runs).toMatchObject([{ n: 1, outcome: 'not-started' }, { n: 2, plannedAt: NINE, outcome: 'waiting' }]);
    expect(one(after, started).runs).toMatchObject([{ n: 1, outcome: 'stopped', why: expect.stringContaining('Tars was closed') }]);
    expect(one(after, started).nextAt).toBe(NINE + 24 * HOUR);
  });
});

describe('a run that did not begin', () => {
  it('42. Tars closing ends none: one that waited is caught up at the next start, with no failure', async () => {
    const before = open();
    make(before);
    await look(before, NINE + 24 * HOUR);
    closing = true;
    expect(await given[0].begin()).toBeNull();
    await given[0].end({ outcome: 'failed', why: 'Tars is quitting' });
    await look(before, NINE + 48 * HOUR);
    expect(given).toHaveLength(1);
    expect(kept().schedules[0]).toMatchObject({ failures: 0, runs: [{ n: 1, outcome: 'waiting' }] });
    closing = false;
    const after = open();
    await look(after, NINE + 25 * HOUR);
    expect(given).toHaveLength(2);
    expect(one(after).runs.at(-1)).toMatchObject({ n: 2, plannedAt: NINE + 24 * HOUR, missed: 1 });
  });

  it.skipIf(process.platform === 'win32')('44. the disk full as Tars opens leaves no run open: its hour is caught up once there is room', async () => {
    const before = open();
    make(before);
    await look(before, NINE);
    // The file is read, and what is written beside it first cannot be.
    const inTheWay = `${file}.tmp`;
    fs.mkdirSync(inTheWay);
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const after = open();
    fs.rmdirSync(inTheWay);
    expect(kept().schedules[0].runs[0].outcome, 'nothing was written').toBe('waiting');
    expect(one(after).runs).toMatchObject([{ outcome: 'not-started' }]);
    await look(after, NINE + 60_000);
    expect(one(after).runs.at(-1)).toMatchObject({ n: 2, plannedAt: NINE, outcome: 'waiting' });
  });

  it('44. a start that cannot be written is not typed, and its hour is due again', async () => {
    const s = open();
    make(s);
    await look(s, NINE);
    const room = diskFull();
    expect(await given[0].begin()).toBeNull();
    await given[0].end({ outcome: 'not-started' });
    expect(one(s)).toMatchObject({ retry: { plannedAt: NINE }, failures: 0, runs: [] });
    room();
    await look(s, NINE + 60_000);
    expect(one(s).retry).toBeUndefined();
    expect(await given[1].begin()).toContain('Review what changed.');
  });

  it('45. a CLI still starting is tried at three looks before the hour is said failed', async () => {
    const s = open();
    make(s);
    for (let i = 0; i < 3; i++) {
      await look(s, NINE + i * 60_000);
      await given[i].begin();
      await given[i].end({ outcome: 'not-yet', why: 'its CLI is still starting' });
      expect(one(s).failures, `look ${i + 1}`).toBe(i === 2 ? 1 : 0);
    }
    expect(one(s)).toMatchObject({ nextAt: NINE + 24 * HOUR, runs: [{ plannedAt: NINE, outcome: 'failed', why: 'its CLI is still starting' }] });
  });

  it('47. saved again with its hour as it was, the hour just due is kept; its new text is what goes in', async () => {
    const s = open();
    const id = make(s);
    now = NINE + 30_000;
    expect(s.update({ id, ...daily({ text: 'Another text.' }) })).toMatchObject({ success: true });
    await look(s, NINE + 60_000);
    expect(given).toHaveLength(1);
    s.update({ id, text: 'A last one.' });
    expect(await given[0].begin()).toMatch(/A last one\.$/);
  });

  it('47. given to another agent while it waited, it goes to that one, once', async () => {
    const s = open();
    const id = make(s);
    await look(s, NINE);
    s.update({ id, agentId: 'b' });
    expect(await given[0].begin()).toBeNull();
    await given[0].end({ outcome: 'not-started' });
    await look(s, NINE + 60_000);
    expect(given.map((g) => g.agentId)).toEqual(['a', 'b']);
    expect(one(s)).toMatchObject({ nextAt: NINE + 24 * HOUR, runs: [{ outcome: 'not-started' }, { plannedAt: NINE, outcome: 'waiting' }] });
  });

  it('47. given another hour and another agent while it waited, its new hour stands', async () => {
    const s = open();
    const id = make(s);
    await look(s, NINE);
    s.update({ id, agentId: 'b', rule: { kind: 'cron', expr: '0 12 * * *' } });
    expect(one(s).nextAt).toBe(NINE + 3 * HOUR);
  });

  it('51. a run that waited past hours written skipped is caught up as itself, and none of them starts', async () => {
    const before = open();
    make(before, { rule: { kind: 'every', minutes: 60 } });
    for (const h of [1, 2, 3]) await look(before, T0 + h * HOUR);
    const after = open();
    await look(after, T0 + 3 * HOUR + 60_000);
    expect(one(after).runs.map((r) => [r.plannedAt, r.outcome, r.missed])).toEqual([
      [T0 + HOUR, 'not-started', undefined], [T0 + 2 * HOUR, 'skipped', undefined], [T0 + 3 * HOUR, 'skipped', undefined], [T0 + HOUR, 'waiting', undefined],
    ]);
    expect(one(after).nextAt).toBe(T0 + 4 * HOUR);
  });

  it('51. its tries and what it missed are kept across a restart, and carried to the hour that comes after', async () => {
    const before = open();
    make(before);
    await look(before, NINE + 24 * HOUR);
    await given[0].begin();
    await given[0].end({ outcome: 'not-yet', why: 'its CLI is still starting' });
    const after = open();
    expect(one(after).retry).toEqual({ plannedAt: NINE + 24 * HOUR, missed: 1, tries: 1 });
    await look(after, NINE + 48 * HOUR);
    expect(one(after).runs).toMatchObject([{ plannedAt: NINE + 48 * HOUR, missed: 2, tries: 1 }]);
    await given[1].end({ outcome: 'not-yet', why: 'its CLI is still starting' });
    await look(after, NINE + 48 * HOUR + 60_000);
    await given[2].end({ outcome: 'not-yet', why: 'its CLI is still starting' });
    expect(one(after)).toMatchObject({ failures: 1, runs: [{ outcome: 'failed' }] });
    expect(one(after).retry).toBeUndefined();
  });

  it('51. one planned once is tried again though no hour is left', async () => {
    const s = open();
    make(s, { rule: { kind: 'once', at: '2026-12-23T09:00' } });
    await look(s, NINE);
    await given[0].end({ outcome: 'not-yet' });
    expect(one(s).nextAt).toBeNull();
    await look(s, NINE + 60_000);
    expect(given).toHaveLength(2);
    await given[1].end(DONE);
    await look(s, NINE + 120_000);
    expect(given).toHaveLength(2);
  });

  it('52. told of the hours missed though the last is only just gone, and of no sleep when its agent was at work', async () => {
    const s = open();
    make(s);
    await look(s, NINE + 48 * HOUR + 30_000);
    const prompt = await given[0].begin();
    expect(prompt).toMatch(/2 earlier runs went by/);
    expect(prompt).not.toMatch(/It starts late/);
    await given[0].end(DONE);
    await look(s, NINE + 72 * HOUR);
    now += 10 * 60_000;
    expect(await given[1].begin()).toMatch(/It starts late: its agent was at work, /);
  });

  it('48. behind a paused queue, it says so', async () => {
    const s = open({ heldUp: (id) => (id === 'a' ? 'Its queue is paused.' : undefined) });
    make(s);
    await look(s, NINE);
    expect(one(s).runs).toMatchObject([{ outcome: 'waiting', why: 'Its queue is paused.' }]);
    expect(kept().schedules[0].runs[0].why).toBeUndefined();
  });
});

describe('what stops a task', () => {
  it('16. its agent gone: paused, with why, and given to nobody', async () => {
    const s = open();
    make(s);
    agents.delete('a');
    await look(s, NINE);
    expect(given).toEqual([]);
    expect(one(s).paused).toMatchObject({ code: 'agent-removed' });
    await look(s, NINE + 48 * HOUR);
    expect(one(s).runs.length).toBeLessThanOrEqual(1);
  });

  it('21. three failures in a row pause it; one that ends well counts from nought again', async () => {
    const s = open();
    make(s);
    const outcomes: RunEnd[] = [{ outcome: 'failed', why: 'no key' }, { outcome: 'failed', why: 'no key' }, DONE, { outcome: 'failed', why: 'x' }, { outcome: 'stopped' }, { outcome: 'failed', why: 'x' }];
    for (const [i, end] of outcomes.entries()) {
      await look(s, NINE + i * 24 * HOUR);
      await given[i].begin();
      await given[i].end(end);
      expect(one(s).paused, `after ${i + 1}`).toBeNull();
    }
    await look(s, NINE + 6 * 24 * HOUR);
    await given[6].end({ outcome: 'failed', why: 'its CLI is not installed' });
    expect(one(s).paused).toMatchObject({ code: 'failures', why: expect.stringContaining('its CLI is not installed') });
    await look(s, NINE + 7 * 24 * HOUR);
    expect(given).toHaveLength(7);
    expect(await s.resume(one(s).id)).toMatchObject({ success: true });
    expect(one(s)).toMatchObject({ paused: null, failures: 0 });
  });

  it('54. its orchestrator is told once, with the last reason, and again at each look until it could be', async () => {
    const s = open();
    const id = make(s);
    hears = false;
    for (let i = 0; i < 3; i++) {
      await look(s, NINE + i * 24 * HOUR);
      expect(told, `before failure ${i + 1}`).toEqual([]);
      await given[i].end({ outcome: 'failed', why: `no key, day ${i + 1}` });
    }
    expect(told).toEqual([expect.stringMatching(/^a: Morning review: .*no key, day 3$/)]);
    expect(kept().schedules[0].untold).toBe(true);
    const after = open();
    hears = true;
    await look(after, NINE + 49 * HOUR);
    await look(after, NINE + 50 * HOUR);
    expect(told).toHaveLength(2);
    expect(kept().schedules[0].untold).toBeUndefined();
    expect(one(after).paused).toMatchObject({ code: 'failures' });
    // The user's own pause is told to nobody.
    await after.resume(id);
    after.pause(id);
    await look(after, NINE + 51 * HOUR);
    expect(told).toHaveLength(2);
  });

  it('54. a note that waits is sent once, and holds up no other project\'s', async () => {
    const asked: string[] = [];
    const s = open({ tellLead: (agentId) => { asked.push(agentId); return agentId === 'a' ? new Promise(() => undefined) : Promise.resolve(true); } });
    make(s);
    make(s, { agentId: 'b' });
    for (let i = 0; i < 3; i++) {
      await look(s, NINE + i * 24 * HOUR);
      for (const g of given.splice(0)) await g.end({ outcome: 'failed', why: 'no key' });
    }
    await look(s, NINE + 49 * HOUR);
    expect(asked.sort()).toEqual(['a', 'b']);
  });

  it('21. a hand-over that throws is a failure, not a run open for ever', async () => {
    const s = open({ give: async () => { throw new Error('no terminal left'); } });
    make(s);
    await look(s, NINE);
    expect(one(s)).toMatchObject({ failures: 1, runs: [{ outcome: 'failed', why: 'no terminal left' }] });
  });

  it('31. paused or removed while it waited for its turn, it does not start', async () => {
    const s = open();
    const paused = make(s);
    const removed = make(s, { agentId: 'b' });
    await look(s, NINE);
    s.pause(paused);
    s.remove(removed);
    expect(await Promise.all(given.map((g) => g.begin()))).toEqual([null, null]);
    for (const g of given) await g.end({ outcome: 'not-started' });
    expect(one(s, paused)).toMatchObject({ paused: { code: 'you' }, failures: 0, runs: [{ outcome: 'not-started' }] });
    expect(s.list().schedules).toHaveLength(1);
  });

  it('33. made active again, or given another hour, it starts for none of the hours gone by', async () => {
    const s = open();
    const id = make(s);
    s.pause(id);
    await look(s, NINE + 72 * HOUR);
    expect(await s.resume(id)).toMatchObject({ success: true });
    await look(s, NINE + 72 * HOUR + 60_000);
    expect(given).toEqual([]);
    expect(one(s).nextAt).toBe(NINE + 96 * HOUR);
    expect(s.update({ id, rule: { kind: 'cron', expr: '0 8 * * *' } })).toMatchObject({ success: true });
    await look(s, NINE + 72 * HOUR + 120_000);
    expect(given).toEqual([]);
    expect(one(s).nextAt).toBe(NINE + 95 * HOUR);
  });

  it('33. one whose only date has gone by is not made active again, and says why', async () => {
    const s = open();
    const id = make(s, { rule: { kind: 'once', at: '2026-12-23T09:00' } });
    s.pause(id);
    now = NINE + HOUR;
    expect(await s.resume(id)).toMatchObject({ success: false, error: expect.stringMatching(/date/) });
    expect(s.create(daily({ rule: { kind: 'once', at: '2026-12-01T09:00' } }))).toMatchObject({ success: false });
  });
});

describe('a run asked for by hand (34)', () => {
  it('starts now, keeps the next hour, and is refused beside an open one', async () => {
    const s = open();
    const id = make(s);
    expect(s.runNow(id)).toMatchObject({ success: true });
    await settle();
    expect(given).toHaveLength(1);
    expect(one(s)).toMatchObject({ nextAt: NINE, runs: [{ n: 1, plannedAt: T0, byHand: true }] });
    expect(s.runNow(id)).toMatchObject({ success: false, error: expect.stringContaining('has not ended') });
    await given[0].end(DONE);
    s.pause(id);
    expect(s.runNow(id), 'a paused task can be tried').toMatchObject({ success: true });
    await settle();
    expect(await given[1].begin()).toContain('started by the user now');
    expect(one(s).paused).toMatchObject({ code: 'you' });
  });
});

describe('what the window sends (32)', () => {
  it.each([
    ['no name', { name: '  ' }], ['a name on two lines', { name: 'a\nb' }], ['a name too long', { name: 'x'.repeat(101) }],
    ['no text', { text: ' ' }], ['a text too long', { text: 'x'.repeat(20_001) }], ['an unknown agent', { agentId: 'z' }],
    ['no agent', { agentId: undefined }], ['an unreadable rule', { rule: { kind: 'cron', expr: 'often' } }], ['no rule', { rule: undefined }],
    ['an unknown zone', { timeZone: 'Mars/Base' }], ['another machine', { machine: 'server-1' }],
  ])('%s is refused with why, and nothing is kept', (_what, over) => {
    const s = open();
    expect(s.create(daily(over))).toMatchObject({ success: false, error: expect.stringMatching(/\.$/) });
    expect(s.list().schedules).toEqual([]);
    const id = make(s);
    expect(s.update({ id, ...over }).success || Object.values(over)[0] === undefined).toBe(Object.values(over)[0] === undefined);
    expect(one(s)).toMatchObject({ name: 'Morning review', text: 'Review what changed.', agentId: 'a', machine: 'this-computer' });
  });

  it.each([['a tag character', '\u{E0041}'], ['a soft hyphen', '\u00AD'], ['a direction mark', '\u202E'], ['an escape', '\u001B[2J']])('49. %s is refused', (_what, hidden) => {
    expect(open().create(daily({ text: `Review${hidden} it.` }))).toMatchObject({ success: false, error: expect.stringContaining('hidden') });
  });

  it('49. an emoji and lines ended as Windows ends them are kept', () => {
    const s = open();
    make(s, { text: 'One \u{1F468}\u200D\u{1F4BB} \u2764\uFE0F\r\ntwo\tthree' });
    expect(one(s).text).toBe('One \u{1F468}\u200D\u{1F4BB} \u2764\uFE0F\ntwo\tthree');
  });

  it('an unknown id is refused by each', async () => {
    const s = open();
    for (const r of [s.update({ id: 's-0' }), s.pause('s-0'), await s.resume('s-0'), s.runNow('s-0'), s.remove('s-0')]) expect(r.success).toBe(false);
  });
});

describe('the file', () => {
  it.skipIf(process.platform === 'win32')('29. is its owner\'s alone', () => {
    make(open());
    expect((fs.statSync(file).mode & 0o777).toString(8)).toBe('600');
  });

  it.each([
    ['damaged', '{"version":1,"schedules":[{"id"'],
    ['a newer Tars\'s', JSON.stringify({ version: 2, schedules: [] })],
    ['holding a task of another shape', JSON.stringify({ version: 1, schedules: [{ id: 's-1', name: 'x' }] })],
  ])('30. %s is left as it is, starts nothing, and says so', async (_what, raw) => {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, raw);
    const s = open();
    expect(s.list()).toMatchObject({ schedules: [], problem: expect.stringContaining(file) });
    expect(s.create(daily())).toMatchObject({ success: false });
    await look(s, NINE);
    expect(given).toEqual([]);
    expect(fs.readFileSync(file, 'utf8')).toBe(raw);
  });
});

describe('a task of Hermes, taken over', () => {
  const job = (over: Record<string, unknown> = {}) => ({
    id: 'j1', name: 'Daily brief', prompt: 'Write the brief.', schedule: { kind: 'cron', expr: '0 9 * * *' }, enabled: true, profile: 'default', ...over,
  });
  const take = (s: Schedules) => s.takeOver({ jobId: 'j1', agentId: 'a', timeZone: 'UTC' });

  it('22. is made paused, says what to do, and starts once Hermes says it is stopped', async () => {
    hermes = { address: 'http://hermes:1', jobs: [job()] };
    const s = open();
    expect(await take(s)).toMatchObject({ success: true });
    expect(one(s)).toMatchObject({ name: 'Daily brief', text: 'Write the brief.', rule: DAILY, paused: { code: 'hermes-running' }, nextAt: null });
    await look(s, NINE);
    expect(given).toEqual([]);
    hermes = { address: 'http://hermes:1', jobs: [job({ enabled: false })] };
    await look(s, NINE + 6 * 60_000);
    expect(one(s)).toMatchObject({ paused: null, nextAt: NINE + 24 * HOUR });
    expect(given, 'the hour Hermes had is not given again').toEqual([]);
    await look(s, NINE + 24 * HOUR);
    expect(given).toHaveLength(1);
  });

  it('22. already stopped there, it is active at once', async () => {
    hermes = { address: 'http://hermes:1', jobs: [job({ state: 'paused' })] };
    const s = open();
    await take(s);
    expect(one(s)).toMatchObject({ paused: null, nextAt: NINE });
  });

  const active = async () => {
    hermes = { address: 'http://hermes:1', jobs: [job({ enabled: false })] };
    const s = open();
    await take(s);
    expect(one(s).paused).toBeNull();
    return s;
  };

  it('23. started again there, it is read before the start, paused, and given to nobody', async () => {
    const s = await active();
    hermes = { address: 'http://hermes:1', jobs: [job()] };
    await look(s, NINE);
    expect(await given[0].begin()).toBeNull();
    expect(one(s)).toMatchObject({ paused: { code: 'hermes-running' }, failures: 0, runs: [{ outcome: 'not-started' }] });
  });

  it('43. started again there while it waited for its agent\'s turn, it is read as it begins, and not typed', async () => {
    const s = await active();
    await look(s, NINE);
    hermes = { address: 'http://hermes:1', jobs: [job()] };
    now = NINE + 3 * HOUR;
    expect(await given[0].begin()).toBeNull();
    expect(one(s).paused).toMatchObject({ code: 'hermes-running' });
  });

  it('46. the user\'s own pause stays theirs, whatever Hermes says of a run they ask for', async () => {
    const s = await active();
    const id = one(s).id;
    s.pause(id);
    hermes = { address: 'http://hermes:1', jobs: [job()] };
    s.runNow(id);
    await settle();
    expect(await given[0].begin()).toBeNull();
    expect(one(s)).toMatchObject({ paused: { code: 'you' }, runs: [{ outcome: 'not-started' }] });
    hermes = { address: 'http://hermes:1', jobs: [job({ enabled: false })] };
    await look(s, NINE + HOUR);
    expect(one(s).paused).toMatchObject({ code: 'you' });
  });

  it('is said to come from Hermes, not to be the user\'s own words', async () => {
    const s = await active();
    await look(s, NINE);
    expect(await given[0].begin()).toMatch(/copied from a task of the user's Hermes/);
  });

  it.each([
    ['24. no answer', { error: 'Hermes did not answer.' }],
    ['24. a state Tars cannot read', { address: 'http://hermes:1', jobs: [{ id: 'j1', enabled: 'maybe' }] }],
    ['25. another Hermes', { address: 'http://other:1', jobs: [] }],
  ] as Array<[string, HermesRead]>)('%s: no start, tried at three looks, then failed with why, and paused after three', async (_what, read) => {
    const s = await active();
    hermes = read;
    for (let i = 0; i < 9; i++) {
      await look(s, NINE + Math.floor(i / 3) * 24 * HOUR + (i % 3) * 60_000);
      expect(await given[i].begin(), `look ${i + 1}`).toBeNull();
      await given[i].end({ outcome: 'not-started' });
      expect(one(s).runs.filter((r) => r.outcome === 'failed')).toHaveLength(Math.floor((i + 1) / 3));
    }
    expect(one(s).runs).toMatchObject([0, 1, 2].map((d) => ({ plannedAt: NINE + d * 24 * HOUR, outcome: 'failed', startedAt: null, why: expect.any(String) })));
    expect(one(s).paused).toMatchObject({ code: 'failures' });
  });

  it.each([
    ['24. unreachable', { error: 'Hermes did not answer.' }],
    ['24. not listing it', { address: 'http://hermes:1', jobs: [] }],
    ['25. another Hermes', { address: 'http://other:1', jobs: [] }],
  ] as Array<[string, HermesRead]>)('%s before it was ever read stopped: it stays paused, and says why', async (_what, read) => {
    hermes = { address: 'http://hermes:1', jobs: [job()] };
    const s = open();
    await take(s);
    hermes = read;
    await look(s, NINE + 6 * 60_000);
    expect(one(s).paused).toMatchObject({ code: 'hermes-unreadable' });
    expect(await s.resume(one(s).id)).toMatchObject({ success: false });
    expect(one(s).paused).not.toBeNull();
  });

  it('deleted there once it was read stopped, it goes on here', async () => {
    const s = await active();
    hermes = { address: 'http://hermes:1', jobs: [] };
    await look(s, NINE);
    expect(await given[0].begin()).toContain('Write the brief.');
  });

  it('31. paused while Hermes was read, it does not start', async () => {
    const s = await active();
    let answer: (r: HermesRead) => void = () => undefined;
    const slow = open({ readHermes: () => new Promise((r) => { answer = r; }) });
    expect(slow.list().schedules).toHaveLength(s.list().schedules.length);
    await look(slow, NINE);
    const begun = given[0].begin();
    slow.pause(one(slow).id);
    answer({ address: 'http://hermes:1', jobs: [job({ enabled: false })] });
    expect(await begun).toBeNull();
  });

  it('27. is offered once, never the overseer\'s, and says what does not come with it', async () => {
    hermes = { address: 'http://hermes:1', jobs: [
      job(), job({ id: 'j2', name: 'tars-overseer' }), job({ id: 'j3', schedule: { kind: 'interval', display: 'every 2h' }, skills: ['notes'], deliver: 'telegram' }),
      job({ id: 'j4', schedule: { kind: 'once' } }), job({ id: 'j5', prompt: '', script: 'run.sh' }),
    ] };
    const s = open();
    await take(s);
    const offered = await s.fromHermes();
    expect(offered).toMatchObject({ success: true, jobs: [
      { jobId: 'j1', takenOver: true, running: true },
      { jobId: 'j3', takenOver: false, rule: { kind: 'every', minutes: 120 }, leftOut: ['skills', 'deliver'] },
      { jobId: 'j4', rule: null }, { jobId: 'j5', text: '', leftOut: ['script'] },
    ] });
    expect(await take(s)).toMatchObject({ success: false });
    expect(await s.takeOver({ jobId: 'j2', agentId: 'a', timeZone: 'UTC' })).toMatchObject({ success: false });
    expect(await s.takeOver({ jobId: 'j4', agentId: 'a', timeZone: 'UTC' })).toMatchObject({ success: false });
    expect(s.list().schedules).toHaveLength(1);
  });

  it('asks Hermes nothing when no task comes from it, and not at each look when one waits', async () => {
    const s = open();
    make(s);
    await look(s, NINE);
    expect(hermesReads).toBe(0);
    hermes = { address: 'http://hermes:1', jobs: [job()] };
    await take(s);
    hermesReads = 0;
    for (let i = 0; i < 10; i++) await look(s, NINE + i * 60_000);
    expect(hermesReads).toBeLessThanOrEqual(3);
  });
});

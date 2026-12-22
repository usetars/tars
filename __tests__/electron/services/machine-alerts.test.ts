import { describe, it, expect } from 'vitest';
import {
  createMachineAlerts,
  type AlertReading,
  type MachineAlertsDeps,
  type MachineAlertsView,
} from '../../../electron/services/machine-alerts';
import { readMachine } from '../../../electron/services/health/machine';

/**
 * The machine's alerts and the view the window reads (3.0.0, BAC-643).
 *
 * How it fails, written before the code (22/12):
 * 1. No alert: while the readings stay above the levels, the view says nothing and no change is sent.
 * 2. One alert: a reading that crosses a level adds one alert to the view, carries the level in `said`, and sends
 *    the view to a listening window.
 * 3. The alert that ends: a later reading above the level plus its margin sets `endedAt`, clears `said`, and sends
 *    the new view.
 * 4. The same alert that does not fire twice: while the level stays said, and for a reading inside the margin that
 *    does not rearm it, no second alert is added; once it is rearmed, crossing again adds a new one.
 * 5. A reading that fails: null, a throw, or a figure the system cannot give (null) is no alert and never a zero;
 *    an open alert stays open and `said` stays as it was.
 * 6. The window opened after the alert: `status()` still returns the day's alert and the current `said` state, and
 *    a listener attached later hears the next change; its unsubscribe stops it.
 * 7. Swap: fast growth fires once, five calm minutes end it, and an unknown swap says nothing.
 * 8. Memory: under 10 % fires, under 5 % adds a deeper alert, and going above 15 % ends both.
 * 9. A disk that does not answer: the read runs off the event loop, at most one read at a time, and gives up after
 *    its wait, unknown then; it never blocks the main process or starts another read while the first hangs.
 * 10. Two callers of the disk at once: both await the read on its way and get its figure, not a made-up zero.
 *
 * The engine is the real one; its reading, its orchestrators and its log are fakes.
 */

const PROJECT = '/projects/harbor';
const OTHER = '/projects/lighthouse';
const noon = new Date();
noon.setHours(12, 0, 0, 0);
const T0 = noon.getTime();

function reading(at: number, over: Partial<AlertReading> = {}): AlertReading {
  return { at, diskFreeGb: 50, memFreePct: 40, swapUsedMb: 100, ...over };
}

function harness(over: Partial<MachineAlertsDeps> = {}) {
  const told: Array<{ project: string; text: string }> = [];
  const logs: string[] = [];
  const engine = createMachineAlerts({
    read: async () => null,
    projects: () => [PROJECT, OTHER],
    tell: async (project, text) => { told.push({ project, text }); return 'typed'; },
    orchestratorName: (project) => (project === PROJECT ? 'Orion' : 'Vela'),
    log: (line) => logs.push(line),
    ...over,
  });
  return { engine, told, logs };
}

const flush = () => new Promise<void>(resolve => setTimeout(resolve, 0));

describe('machine alerts', () => {
  it('1. no alert while the readings stay above the levels', async () => {
    const h = harness({ read: async () => reading(T0) });
    const seen: MachineAlertsView[] = [];
    h.engine.onChanged(view => seen.push(view));
    await h.engine.pass();
    await flush();
    const view = h.engine.status();
    expect(view.said).toEqual({ diskGb: null, memoryPct: null, swap: false });
    expect(view.startFloorGb).toBe(2);
    expect(view.alerts).toEqual([]);
    expect(seen).toEqual([]);
    expect(h.told).toEqual([]);
  });

  it('2. one alert when a reading crosses a level, sent to a listening window', async () => {
    const h = harness({ read: async () => reading(T0, { diskFreeGb: 5.5 }) });
    const seen: MachineAlertsView[] = [];
    h.engine.onChanged(view => seen.push(view));
    await h.engine.pass();
    await flush();
    const view = h.engine.status();
    expect(view.said.diskGb).toBe(6);
    expect(view.alerts).toHaveLength(1);
    expect(view.alerts[0]).toMatchObject({ at: new Date(T0).toISOString(), signal: 'disk', level: 6, value: 5.5 });
    expect(view.alerts[0].told.map(t => [t.project, t.agentName])).toEqual([[PROJECT, 'Orion'], [OTHER, 'Vela']]);
    expect(seen.length).toBeGreaterThanOrEqual(1);
    expect(seen[seen.length - 1].alerts).toHaveLength(1);
    expect(h.told.map(t => t.project)).toEqual([PROJECT, OTHER]);
    expect(h.told[0].text).toContain('GB free');
  });

  it('3. an alert ends when a later reading goes back above its level plus its margin', async () => {
    let current = reading(T0, { diskFreeGb: 9 });
    const h = harness({ read: async () => current });
    await h.engine.pass();
    await flush();
    expect(h.engine.status().said.diskGb).toBe(10);
    expect(h.engine.status().alerts[0].endedAt).toBeUndefined();
    const seen: MachineAlertsView[] = [];
    h.engine.onChanged(view => seen.push(view));
    current = reading(T0 + 60_000, { diskFreeGb: 12.5 });
    await h.engine.pass();
    await flush();
    const view = h.engine.status();
    expect(view.said.diskGb).toBeNull();
    expect(view.alerts).toHaveLength(1);
    expect(view.alerts[0].endedAt).toBe(new Date(T0 + 60_000).toISOString());
    expect(seen[seen.length - 1].alerts[0].endedAt).toBe(new Date(T0 + 60_000).toISOString());
  });

  it('4. the same alert does not fire twice while the level stays said, and a reading in the margin does not rearm it', async () => {
    let current = reading(T0, { diskFreeGb: 9 });
    const h = harness({ read: async () => current });
    await h.engine.pass();
    await flush();
    current = reading(T0 + 30_000, { diskFreeGb: 10.5 });
    await h.engine.pass();
    await flush();
    expect(h.engine.status().alerts).toHaveLength(1);
    expect(h.engine.status().alerts[0].endedAt).toBeUndefined();
    expect(h.engine.status().said.diskGb).toBe(10);
    current = reading(T0 + 60_000, { diskFreeGb: 12.5 });
    await h.engine.pass();
    await flush();
    expect(h.engine.status().alerts).toHaveLength(1);
    expect(h.engine.status().alerts[0].endedAt).toBe(new Date(T0 + 60_000).toISOString());
    current = reading(T0 + 90_000, { diskFreeGb: 9 });
    await h.engine.pass();
    await flush();
    const view = h.engine.status();
    expect(view.alerts).toHaveLength(2);
    expect(view.alerts[1]).toMatchObject({ signal: 'disk', level: 10, value: 9 });
    expect(view.alerts[1].endedAt).toBeUndefined();
  });

  it('5. a reading that fails is no alert and never a zero', async () => {
    const empty = harness({ read: async () => null });
    await empty.engine.pass();
    await flush();
    expect(empty.engine.status().said).toEqual({ diskGb: null, memoryPct: null, swap: false });
    expect(empty.engine.status().alerts).toEqual([]);

    let current: AlertReading | null = reading(T0, { diskFreeGb: 9 });
    let fail = false;
    const h = harness({ read: async () => { if (fail) throw new Error('unreadable'); return current; } });
    await h.engine.pass();
    await flush();
    expect(h.engine.status().alerts).toHaveLength(1);
    fail = true;
    await h.engine.pass();
    await flush();
    let view = h.engine.status();
    expect(view.alerts).toHaveLength(1);
    expect(view.alerts[0].endedAt).toBeUndefined();
    expect(view.said).toEqual({ diskGb: 10, memoryPct: null, swap: false });
    fail = false;
    current = null;
    await h.engine.pass();
    await flush();
    view = h.engine.status();
    expect(view.alerts).toHaveLength(1);
    expect(view.alerts[0].endedAt).toBeUndefined();
    expect(view.said.diskGb).toBe(10);
    current = { at: T0 + 60_000, diskFreeGb: null, memFreePct: null, swapUsedMb: null };
    await h.engine.pass();
    await flush();
    view = h.engine.status();
    expect(view.alerts).toHaveLength(1);
    expect(view.alerts[0].endedAt).toBeUndefined();
    expect(view.said).toEqual({ diskGb: 10, memoryPct: null, swap: false });
    expect(h.told).toHaveLength(2);
  });

  it('6. a window opened after the alert still sees it, and its unsubscribe stops the changes', async () => {
    let current = reading(T0, { diskFreeGb: 9 });
    const h = harness({ read: async () => current });
    await h.engine.pass();
    await flush();
    const late: MachineAlertsView[] = [];
    const off = h.engine.onChanged(view => late.push(view));
    const view = h.engine.status();
    expect(view.alerts).toHaveLength(1);
    expect(view.alerts[0]).toMatchObject({ signal: 'disk', level: 10, value: 9 });
    expect(view.said.diskGb).toBe(10);
    expect(late).toEqual([]);
    current = reading(T0 + 60_000, { diskFreeGb: 12.5 });
    await h.engine.pass();
    await flush();
    expect(late).toHaveLength(1);
    expect(late[0].alerts[0].endedAt).toBe(new Date(T0 + 60_000).toISOString());
    off();
    current = reading(T0 + 90_000, { diskFreeGb: 9 });
    await h.engine.pass();
    await flush();
    expect(late).toHaveLength(1);
  });

  it('7. swap: fast growth fires once, five calm minutes end it, and an unknown swap says nothing', async () => {
    let current = reading(T0, { swapUsedMb: 100 });
    const h = harness({ read: async () => current });
    await h.engine.pass();
    await flush();
    expect(h.engine.status().said.swap).toBe(false);
    current = reading(T0 + 60_000, { swapUsedMb: 1100 });
    await h.engine.pass();
    await flush();
    let view = h.engine.status();
    expect(view.said.swap).toBe(true);
    expect(view.alerts).toHaveLength(1);
    expect(view.alerts[0]).toMatchObject({ signal: 'swap', level: 1000, value: 1000 });
    current = reading(T0 + 120_000, { swapUsedMb: 2200 });
    await h.engine.pass();
    await flush();
    expect(h.engine.status().alerts).toHaveLength(1);
    for (const dt of [180_000, 240_000, 300_000, 360_000, 420_000, 480_000]) {
      current = reading(T0 + dt, { swapUsedMb: 2200 });
      await h.engine.pass();
      await flush();
    }
    view = h.engine.status();
    expect(view.said.swap).toBe(false);
    expect(view.alerts).toHaveLength(1);
    expect(view.alerts[0].endedAt).toBe(new Date(T0 + 480_000).toISOString());
    const w = harness({ read: async () => ({ at: T0, diskFreeGb: 50, memFreePct: 40, swapUsedMb: null }) });
    await w.engine.pass();
    await flush();
    expect(w.engine.status().said.swap).toBe(false);
    expect(w.engine.status().alerts).toEqual([]);
  });

  it('8. memory: under 10 % fires, under 5 % adds a deeper alert, and going above 15 % ends both', async () => {
    let current = reading(T0, { memFreePct: 9 });
    const h = harness({ read: async () => current });
    await h.engine.pass();
    await flush();
    let view = h.engine.status();
    expect(view.said.memoryPct).toBe(10);
    expect(view.alerts.map(a => [a.signal, a.level])).toEqual([['memory', 10]]);
    current = reading(T0 + 60_000, { memFreePct: 4 });
    await h.engine.pass();
    await flush();
    view = h.engine.status();
    expect(view.said.memoryPct).toBe(5);
    expect(view.alerts.map(a => [a.signal, a.level])).toEqual([['memory', 10], ['memory', 5]]);
    current = reading(T0 + 120_000, { memFreePct: 16 });
    await h.engine.pass();
    await flush();
    view = h.engine.status();
    expect(view.said.memoryPct).toBeNull();
    expect(view.alerts.every(a => a.endedAt)).toBe(true);
  });
});

describe('the disk reading', () => {
  it('9. a disk that does not answer is given up after its wait, and never read twice at once', async () => {
    let calls = 0;
    let answer: (s: { bavail: number; bsize: number }) => void = () => undefined;
    const statfs = () => {
      calls++;
      return new Promise<{ bavail: number; bsize: number }>(res => { answer = res; });
    };
    const started = Date.now();
    const first = await readMachine({ platform: 'win32', statfs, diskWaitMs: 50 });
    expect(first.diskFreeGb).toBeNull();
    expect(Date.now() - started).toBeLessThan(2_000);
    expect((await readMachine({ platform: 'win32', statfs, diskWaitMs: 50 })).diskFreeGb).toBeNull();
    expect(calls).toBe(1);
    answer({ bavail: 10 * 1024 * 1024, bsize: 1024 });
    await new Promise(res => setImmediate(res));
    const next = await readMachine({
      platform: 'win32', diskWaitMs: 50,
      statfs: async () => { calls++; return { bavail: 5 * 1024 * 1024, bsize: 1024 }; },
    });
    expect(next.diskFreeGb).toBe(5);
    expect(calls).toBe(2);
  });

  it('10. two callers of the disk at once get the figure of the one read on its way', async () => {
    let calls = 0;
    const statfs = () => {
      calls++;
      return new Promise<{ bavail: number; bsize: number }>(res => setTimeout(() => res({ bavail: 7 * 1024 * 1024, bsize: 1024 }), 20));
    };
    const [a, b] = await Promise.all([
      readMachine({ platform: 'win32', statfs, diskWaitMs: 2_000 }),
      readMachine({ platform: 'win32', statfs, diskWaitMs: 2_000 }),
    ]);
    expect([a.diskFreeGb, b.diskFreeGb]).toEqual([7, 7]);
    expect(calls).toBe(1);
  });
});

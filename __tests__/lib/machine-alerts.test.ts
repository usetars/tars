import { describe, expect, it } from 'vitest';
import { bandOf, dayOf } from '../../src/lib/machine-alerts';
import type { MachineAlert, MachineAlertsView } from '../../src/types/electron';

/**
 * What the window says of the machine's alerts: the band above the page and the day's list it opens (4.76 to 4.82 of
 * design/b/shell-home.pen), from what main says now and since midnight.
 *
 * Written before src/lib/machine-alerts.ts. The ways it can fail:
 * 1. a band stays once no level is said any more, or none comes while one is;
 * 2. the deepest level (3 GB, 5 %) reads as the first ones do, or does not say that Tars starts no agent under 2 GB;
 * 3. two signals said at once: the lesser one leads, or the other is not named;
 * 4. an alert said before midnight has no line today: the band goes, or makes a figure up;
 * 5. the band says one time for two orchestrators told at two times, or a name breaks the line;
 * 6. an orchestrator that was not told is counted as told, or does not say why; one still owed the note reads as refused;
 * 7. the list is oldest first; an alert that ended, or that a deeper one replaced, reads as still there; an alert that
 *    came again after it ended is taken for a deeper one that replaced it;
 * 8. the swap's figure is said in MB past a gigabyte.
 */

const DAY = '2026-12-10T';
const at = (clock: string) => new Date(`${DAY}${clock}:00`).toISOString();
const orion = (clock: string) => ({ project: '/w/atlas-api', agentName: 'Orion', at: at(clock) });
const alert = (o: Partial<MachineAlert> & Pick<MachineAlert, 'signal' | 'level' | 'value'>, clock: string): MachineAlert => ({ at: at(clock), told: [orion(clock)], ...o });
const view = (said: Partial<MachineAlertsView['said']>, ...alerts: MachineAlert[]): MachineAlertsView => ({
  said: { diskGb: null, memoryPct: null, swap: false, ...said }, startFloorGb: 2, alerts,
});

const disk10 = alert({ signal: 'disk', level: 10, value: 9.4 }, '09:30');
const disk6 = alert({ signal: 'disk', level: 6, value: 5.8 }, '10:41');
const memory10 = alert({ signal: 'memory', level: 10, value: 8.2 }, '09:58');
const swap = alert({ signal: 'swap', level: 1000, value: 1400 }, '08:12');

describe('bandOf', () => {
  it('is there while a level is said, and only then (1)', () => {
    expect(bandOf(null)).toBeNull();
    expect(bandOf(view({}, disk10))).toBeNull();
    expect(bandOf(view({ diskGb: 10 }, disk10))).toEqual({ signal: 'disk', tone: 'warning', text: 'The disk is filling: 9.4 GB free, under 10 GB · told Orion at 09:30' });
    expect(bandOf(view({ memoryPct: 10 }, memory10))?.text).toBe('Memory is nearly full: 8 % free, under 10 % · told Orion at 09:58');
  });

  it('says the deepest level as such (2)', () => {
    expect(bandOf(view({ diskGb: 3 }, disk6, alert({ signal: 'disk', level: 3, value: 2.7 }, '11:02')))).toEqual({
      signal: 'disk', tone: 'danger', text: 'The disk is nearly full: 2.7 GB free, under 3 GB · under 2 GB Tars starts no agent · told Orion at 11:02',
    });
    expect(bandOf(view({ memoryPct: 5 }, alert({ signal: 'memory', level: 5, value: 4 }, '10:06')))).toEqual({
      signal: 'memory', tone: 'danger', text: 'Memory is full: 4 % free, under 5 % · told Orion at 10:06',
    });
  });

  it('leads with the worst, then the disk, and names the others (3)', () => {
    expect(bandOf(view({ diskGb: 6, memoryPct: 10 }, disk10, memory10, disk6))?.text).toBe('The disk is filling: 5.8 GB free, under 6 GB · and memory: 8 % free');
    const full = bandOf(view({ diskGb: 6, memoryPct: 5, swap: true }, swap, disk6, alert({ signal: 'memory', level: 5, value: 4 }, '10:50')));
    expect(full).toEqual({ signal: 'memory', tone: 'danger', text: 'Memory is full: 4 % free, under 5 % · and disk: 5.8 GB free · and swap: 1.4 GB in a minute' });
  });

  it('keeps the band of an alert said before midnight, with no figure it does not have (4)', () => {
    expect(bandOf(view({ diskGb: 10 }))?.text).toBe('The disk is filling: under 10 GB free');
    expect(bandOf(view({ memoryPct: 5 }))?.text).toBe('Memory is full: under 5 % free');
    expect(bandOf(view({ swap: true }))?.text).toBe('Swapping fast');
    expect(bandOf(view({ diskGb: 10, memoryPct: 10 }, disk10))?.text).toBe('The disk is filling: 9.4 GB free, under 10 GB · and memory: under 10 % free');
  });

  it('says who was told, and when, on one line (5, 6)', () => {
    const told = (...list: MachineAlert['told']) => bandOf(view({ diskGb: 10 }, { ...disk10, told: list }))?.text.split(' · ')[1];
    const editor = { project: '/w/lighthouse-docs', agentName: 'Editor', at: at('09:30') };
    expect(told(orion('09:30'), editor)).toBe('told Orion and Editor at 09:30');
    expect(told(orion('09:30'), { ...editor, at: at('09:33'), afterTurn: true })).toBe('told Orion at 09:30 and Editor at 09:33');
    expect(told(orion('09:30'), editor, { project: '/w/c', agentName: 'Vega', at: at('09:31') })).toBe('told 3 orchestrators');
    expect(told(orion('09:30'), { project: '/w/b', agentName: 'Docs Writer', why: 'not-running' })).toBe('told Orion at 09:30');
    expect(told({ project: '/w/b', agentName: 'Docs Writer', why: 'not-running' }, { project: '/w/c', agentName: 'Vega' })).toBeUndefined();
    expect(told({ project: '/w/b', agentName: 'Or\u202Eion\nx', at: at('09:30') })).toBe('told Or ion x at 09:30');
  });

  it('says the swap in gigabytes past one (8)', () => {
    expect(bandOf(view({ swap: true }, swap))?.text).toBe('Swapping fast: the swap grew 1.4 GB in a minute, past 1 GB · told Orion at 08:12');
  });
});

describe('dayOf', () => {
  const nobody = (project: string, agentName: string | null, why: 'no-orchestrator' | 'not-running') => ({ project, agentName, why } as const);
  const today = view({ diskGb: 6, memoryPct: 10 },
    { ...swap, endedAt: at('08:20') },
    disk10,
    { ...memory10, told: [orion('09:58'), nobody('/w/quarry-data', null, 'no-orchestrator')] },
    { ...disk6, told: [orion('10:41'), { project: '/w/lighthouse-docs', agentName: 'Editor', at: at('10:44'), afterTurn: true }, nobody('/w/harbor-billing', 'Docs Writer', 'not-running')] });

  it('lists the day, the latest first, with whom each reached (6, 7, 8)', () => {
    expect(dayOf(today)).toEqual([
      { key: expect.any(String), clock: '10:41', tone: 'warning', title: 'Free disk under 6 GB: 5.8 GB', told: 'Orion (atlas-api) told at 10:41 · Editor (lighthouse-docs) told at 10:44, after its turn · Docs Writer (harbor-billing) not told: not running' },
      { key: expect.any(String), clock: '09:58', tone: 'warning', title: 'Free memory under 10 %: 8 %', told: 'Orion told at 09:58 · quarry-data not told: no orchestrator' },
      { key: expect.any(String), clock: '09:30', tone: null, title: 'Free disk under 10 GB: 9.4 GB', told: 'Orion told at 09:30 · replaced by the 6 GB alert at 10:41' },
      { key: expect.any(String), clock: '08:12', tone: null, title: 'Swap grew 1.4 GB in a minute', told: 'Orion told at 08:12 · ended at 08:20' },
    ]);
  });

  it('says a note still owed, and one that never went (6)', () => {
    const told = (o: MachineAlert['told'][number]) => dayOf(view({ diskGb: 10 }, { ...disk10, told: [o] }))[0].told;
    expect(told({ project: '/w/a', agentName: 'Orion' })).toBe('Orion will be told after its turn');
    expect(told({ project: '/w/a', agentName: 'Orion', why: 'busy' })).toBe('Orion not told: at work all along');
    expect(dayOf(view({ diskGb: 10 }, { ...disk10, told: [] }))[0].told).toBe('no project to tell');
  });

  it('an alert that ended and came again was not replaced (7)', () => {
    const rows = dayOf(view({ diskGb: 6 }, { ...disk10, endedAt: at('09:50') }, disk6));
    expect(rows[1].told).toBe('Orion told at 09:30 · ended at 09:50');
    const again = dayOf(view({ diskGb: 10 }, { ...disk6, at: at('08:00'), endedAt: at('08:30') }, disk10));
    expect(again.map(r => r.tone)).toEqual(['warning', null]);
  });

  it('the deepest level keeps its colour in the list (2)', () => {
    expect(dayOf(view({ diskGb: 3 }, alert({ signal: 'disk', level: 3, value: 2.7 }, '11:02')))[0].tone).toBe('danger');
  });
});

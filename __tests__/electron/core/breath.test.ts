import { describe, it, expect } from 'vitest';
import { breatheIfDue } from '../../../electron/core/breath';
import { HOLD_MAX_MS, steadyHold } from '../../setup/longest-hold';

/**
 * Long pieces of work share the main process with the rest of Tars, however many run at once (BAC-1241).
 *
 * How it fails, written before the code:
 * 1. Each piece of work counts its own slice: thirty turns that begin together take thirty slices in one turn of the
 *    loop, and the window waits for all of them.
 * 2. Over-correction: a piece of work that waits its turn never gets it, or a short one waits for the long ones to end.
 * 3. One piece of work alone no longer hands the loop back.
 */

const busy = (ms: number) => { const end = performance.now() + ms; while (performance.now() < end) { /* the work */ } };
const work = async (items: number, ms = 1) => {
  for (let i = 0; i < items; i++) {
    busy(ms);
    await breatheIfDue();
  }
};

describe('the slices of long work', () => {
  it('1. sixty pieces of work at once hold the loop no longer than one', async () => {
    expect(await steadyHold(() => {}, () => Promise.all(Array.from({ length: 60 }, () => work(30))))).toBeLessThan(HOLD_MAX_MS);
  }, 60_000);

  it('2. each gets its turn, and a short one ends long before the long ones', async () => {
    const ended: string[] = [];
    const long = Array.from({ length: 10 }, (_, i) => work(100).then(() => { ended.push(`long ${i}`); }));
    await Promise.all([...long, work(3).then(() => { ended.push('short'); })]);
    expect(ended).toHaveLength(11);
    expect(ended[0]).toBe('short');
  }, 60_000);

  it('3. one alone hands the loop back', async () => {
    expect(await steadyHold(() => {}, () => work(600))).toBeLessThan(HOLD_MAX_MS);
  }, 60_000);
});

import { describe, it, expect } from 'vitest';
import type { Terminal } from 'xterm';
import { showLastRows } from '../../src/lib/terminal';

/**
 * The last written rows of a terminal larger than the box that shows it, brought to the bottom of that box: while an
 * agent's question is open its terminal keeps its size, whatever room a view has, and a program puts its choices last.
 * Written before the code. How it can fail:
 * 1. the empty rows under what the program wrote are the ones shown;
 * 2. a terminal that fits its box is moved;
 * 3. a box already scrolled is scrolled from there, and goes past the last rows, or short of them;
 * 4. a terminal not drawn yet throws;
 * 5. the screen is read from the top of the history, not from the screen the program draws on.
 */

const ROW = 20;

/** A terminal of `rows` rows of 20 px, `written` in them from `base`, in a box of `height` px scrolled to `at`. */
function drawn({ rows, written, height, base = 0, at = 0 }: { rows: number; written: number; height: number; base?: number; at?: number }) {
  const box = { scrollTop: at, clientHeight: height, getBoundingClientRect: () => ({ top: 100 }) };
  const screen = { getBoundingClientRect: () => ({ top: 100 - box.scrollTop, height: rows * ROW }) };
  const term = {
    rows,
    element: { querySelector: () => screen },
    buffer: { active: { baseY: base, getLine: (n: number) => ({ translateToString: () => (n >= base && n < base + written ? 'text' : '') }) } },
  };
  return { box: box as unknown as HTMLElement, term: term as unknown as Terminal };
}

describe('showLastRows', () => {
  it('brings the last written row to the bottom, not the empty ones under it (1)', () => {
    const { box, term } = drawn({ rows: 40, written: 30, height: 200 });
    showLastRows(box, term);
    expect(box.scrollTop).toBeGreaterThanOrEqual(30 * ROW - 200);
    expect(box.scrollTop).toBeLessThan(31 * ROW - 200);
  });

  it('leaves a terminal that fits where it is (2)', () => {
    const { box, term } = drawn({ rows: 10, written: 9, height: 400 });
    showLastRows(box, term);
    expect(box.scrollTop).toBe(0);
  });

  it('ends at the same place wherever the box was (3)', () => {
    const places = [0, 90, 700].map((at) => {
      const { box, term } = drawn({ rows: 40, written: 40, height: 200, at });
      showLastRows(box, term);
      return box.scrollTop;
    });
    expect(new Set(places).size).toBe(1);
  });

  it('does nothing before the terminal is drawn (4)', () => {
    const { box, term } = drawn({ rows: 40, written: 40, height: 200, at: 7 });
    showLastRows(box, { ...term, element: undefined } as unknown as Terminal);
    expect(box.scrollTop).toBe(7);
  });

  it('reads the screen under the history (5)', () => {
    const { box, term } = drawn({ rows: 40, written: 12, height: 200, base: 500 });
    showLastRows(box, term);
    expect(box.scrollTop).toBeLessThan(13 * ROW - 200);
    expect(box.scrollTop).toBeGreaterThanOrEqual(12 * ROW - 200);
  });
});

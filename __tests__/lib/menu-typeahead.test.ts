import { describe, expect, it } from 'vitest';
import { typeaheadIndex } from '../../src/lib/menu-typeahead';

/**
 * Typing the start of a row's word goes to it (3.0.0, L5). How it can fail, written before the code:
 * 1. the case of the letter, or of the word, matters;
 * 2. the same letter again stays on the first row that starts with it instead of going round them;
 * 3. a second, different letter starts over instead of narrowing, and leaves the row it is already on;
 * 4. nothing starts with it, and the focus moves anyway;
 * 5. from no row at all (the menu opened with the mouse), the first match is skipped.
 */

const ROWS = ['Agents', 'Review', 'Resources', 'Usage', 'Settings', "What's New"];
const at = (word: string) => ROWS.indexOf(word);

describe('typeaheadIndex', () => {
  it.each([
    ['u', 'Agents', 'Usage', 1],
    ['W', 'Agents', "What's New", 1],
    ['r', 'Agents', 'Review', 2],
    ['rr', 'Review', 'Resources', 2],
    ['rrr', 'Resources', 'Review', 2],
    ['re', 'Review', 'Review', 3],
    ['res', 'Review', 'Resources', 3],
  ])('%s from %s goes to %s (failure %i)', (typed, from, to) => {
    expect(ROWS[typeaheadIndex(ROWS, at(from), typed)]).toBe(to);
  });

  it('goes nowhere when no row starts with it (4)', () => {
    expect(typeaheadIndex(ROWS, 0, 'z')).toBe(-1);
    expect(typeaheadIndex([], -1, 'a')).toBe(-1);
  });

  it('finds the first row from no row (5)', () => {
    expect(typeaheadIndex(ROWS, -1, 'a')).toBe(0);
  });
});

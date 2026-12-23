import { afterEach, describe, expect, it, vi } from 'vitest';
import type { ReactElement, ReactNode } from 'react';
import { Button, type ButtonProps } from '../../src/components/ui/Button';
import { Toggle } from '../../src/components/ui/Toggle';
import { elements, mount, ofType, textOf, type Mount } from './hook-runtime';

vi.mock('react', async (importOriginal) => ({
  ...(await importOriginal<typeof import('react')>()),
  ...(await import('./hook-runtime')).hooks,
}));

/**
 * A button at work (3.0.0, L4; the loading cells of rows 1 and 2 of design/b/components.pen: same width, aria-busy, a
 * second press ignored). How it can fail, written before the code:
 * 1. it is disabled natively or greyed: the focus is lost, and work under way looks like a button that cannot act;
 * 2. nothing tells a screen reader it works;
 * 3. a second press acts, or submits its form again;
 * 4. its width follows the word on it, so what stands beside it moves: both words must take the one place, one seen;
 * 5. at rest, the busy word is read out, or the spinner already runs;
 * 6. a button with no busy word changes.
 * And the toggle (row 9), which moves to ui/:
 * 7. one can be written with no label, and a screen reader hears "switch";
 * 8. it animates everything, not its colours and its knob's place.
 */

let page: Mount<ReactElement> | null = null;
afterEach(() => { page?.unmount(); page = null; });

const draw = (props: ButtonProps) => {
  page = mount(() => (Button as unknown as { render: (p: ButtonProps, ref: null) => ReactElement }).render(props, null));
  const button = ofType(page.result, 'button')[0];
  const words = elements(button).filter(el => el.props['data-word']);
  return { button: button.props as ButtonProps & Record<string, unknown>, words, classes: String(button.props.className).split(/\s+/) };
};
const seen = (el: ReactElement<Record<string, unknown>>) => !String(el.props.className).split(/\s+/).includes('invisible');

describe('a button at work', () => {
  it('keeps the focus and its full colour, and says it works (1, 2)', () => {
    const { button, classes } = draw({ busy: true, busyLabel: 'Saving', disabled: true, children: 'Save' });
    expect(button.disabled).toBeFalsy();
    expect(button['aria-busy']).toBe(true);
    expect(button['aria-disabled']).toBe(true);
    expect(classes.filter(c => c.includes('opacity-40'))).toEqual([]);
  });

  it('ignores a second press (3)', () => {
    const onClick = vi.fn();
    const press = { preventDefault: vi.fn(), stopPropagation: vi.fn() };
    (draw({ busy: true, busyLabel: 'Saving', onClick, children: 'Save' }).button.onClick as unknown as (e: unknown) => void)(press);
    expect(onClick).not.toHaveBeenCalled();
    expect(press.preventDefault).toHaveBeenCalled();
  });

  it.each([[true, 'Saving'], [false, 'Save']])('busy %s: both words hold the one place, and %s is the one seen and read (4, 5)', (busy, word) => {
    const { words } = draw({ busy, busyLabel: 'Saving', children: 'Save' });
    expect(words).toHaveLength(2);
    for (const el of words) expect(String(el.props.className)).toMatch(/\bcol-start-1 row-start-1\b/);
    expect(words.filter(seen).map(el => textOf(el as ReactNode))).toEqual([word]);
    expect(words.filter(el => !seen(el)).map(el => el.props['aria-hidden'])).toEqual([true]);
    expect(elements(words).filter(el => typeof el.type === 'function')).toHaveLength(busy ? 1 : 0);
  });

  it('changes nothing for a button with no busy word (6)', () => {
    const { button, words } = draw({ disabled: true, children: 'Save' });
    expect(words).toEqual([]);
    expect(button.disabled).toBe(true);
    expect(button['aria-busy']).toBeUndefined();
    expect(button.children).toBe('Save');
  });
});

describe('the toggle', () => {
  it('cannot be written without its label (7)', () => {
    // @ts-expect-error label is required: tsc fails here the day it is not.
    page = mount(() => Toggle({ enabled: true, onChange: () => {} }));
    expect(ofType(page.result, 'button')[0].props.role).toBe('switch');
  });

  it('moves its knob and its colours, nothing else (8)', () => {
    page = mount(() => Toggle({ enabled: true, onChange: () => {}, label: 'Keep awake' }));
    const all = elements(page.result).flatMap(el => String(el.props.className ?? '').split(/\s+/));
    expect(all).not.toContain('transition-all');
    expect(all).toEqual(expect.arrayContaining(['transition-colors', 'transition-[left,background-color]']));
  });
});

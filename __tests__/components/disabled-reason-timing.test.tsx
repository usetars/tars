import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ReactNode } from 'react';
import { FloatingPanel } from '../../src/components/ui/FloatingPanel';
import { useDisabledReason } from '../../src/components/ui/Tooltip';
import { mount, ofType, type Mount } from './hook-runtime';

vi.mock('react', async (importOriginal) => ({
  ...(await importOriginal<typeof import('react')>()),
  ...(await import('./hook-runtime')).hooks,
}));

/**
 * When a greyed control's reason shows (row 21 of design/b/components.pen: after 500 ms of hover, at once on keyboard
 * focus). How it can fail, written before the code:
 * 1. it shows as soon as the pointer crosses the control, or never;
 * 2. it shows after a pointer that left before the 500 ms;
 * 3. keyboard focus waits, or a mouse press, which focuses too, shows it;
 * 4. it stays once the pointer or the focus left, or after Escape;
 * 5. the press goes through: the greyed control acts, or submits its form;
 * 6. the caller's own handlers are lost;
 * 7. the reason goes while it shows, and comes back later already open.
 */

type Props = Record<string, ((e: unknown) => void) | undefined>;
let page: Mount<{ control: Props; tip: ReactNode }> | null = null;
const keys: Array<(e: unknown) => void> = [];
let reason: string | undefined;
const own = { onClick: vi.fn(), onMouseEnter: vi.fn(), onFocus: vi.fn(), onBlur: vi.fn(), onMouseLeave: vi.fn() };

const open = () => { page = mount(() => useDisabledReason(own as object, reason) as unknown as { control: Props; tip: ReactNode }); };
const shown = () => ofType(page!.result.tip, FloatingPanel).length === 1;
const fire = (name: string, event: object = {}) => page!.result.control[name]!({ currentTarget: { matches: () => false }, ...event });

beforeEach(() => {
  vi.useFakeTimers();
  reason = 'Add a project first.';
  keys.length = 0;
  vi.stubGlobal('window', {
    addEventListener: (type: string, fn: (e: unknown) => void) => { if (type === 'keydown') keys.push(fn); },
    removeEventListener: (_type: string, fn: (e: unknown) => void) => { const i = keys.indexOf(fn); if (i >= 0) keys.splice(i, 1); },
  });
  open();
});
afterEach(() => { page?.unmount(); vi.useRealTimers(); vi.unstubAllGlobals(); vi.clearAllMocks(); });

describe('a greyed control\'s reason', () => {
  it('waits 500 ms of hover, then shows until the pointer leaves (1, 4)', () => {
    fire('onMouseEnter');
    vi.advanceTimersByTime(499);
    expect(shown()).toBe(false);
    vi.advanceTimersByTime(1);
    expect(shown()).toBe(true);
    fire('onMouseLeave');
    expect(shown()).toBe(false);
  });

  it('does not show for a pointer that left early (2)', () => {
    fire('onMouseEnter');
    vi.advanceTimersByTime(300);
    fire('onMouseLeave');
    vi.advanceTimersByTime(1000);
    expect(shown()).toBe(false);
  });

  it('shows at once on keyboard focus and goes with it; a mouse press shows nothing (3, 4)', () => {
    fire('onFocus');
    expect(shown()).toBe(false);
    fire('onFocus', { currentTarget: { matches: (s: string) => s === ':focus-visible' } });
    expect(shown()).toBe(true);
    fire('onBlur');
    expect(shown()).toBe(false);
  });

  it('goes on Escape (4)', () => {
    fire('onFocus', { currentTarget: { matches: () => true } });
    keys.slice().forEach(fn => fn({ key: 'Escape' }));
    expect(shown()).toBe(false);
  });

  it('swallows the press (5)', () => {
    const press = { preventDefault: vi.fn(), stopPropagation: vi.fn() };
    fire('onClick', press);
    expect(press.preventDefault).toHaveBeenCalled();
    expect(own.onClick).not.toHaveBeenCalled();
  });

  it('keeps the caller\'s own handlers (6)', () => {
    for (const name of ['onMouseEnter', 'onMouseLeave', 'onFocus', 'onBlur'] as const) {
      fire(name);
      expect(own[name], name).toHaveBeenCalledTimes(1);
    }
  });

  it('is closed when the reason comes back (7)', () => {
    fire('onFocus', { currentTarget: { matches: () => true } });
    reason = undefined;
    page!.rerender();
    expect(page!.result.tip).toBeNull();
    expect(page!.result.control.onClick).toBe(own.onClick);
    reason = 'Add a project first.';
    page!.rerender();
    expect(shown()).toBe(false);
  });
});

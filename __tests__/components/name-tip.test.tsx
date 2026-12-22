import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ReactNode } from 'react';
import { FloatingPanel } from '../../src/components/ui/FloatingPanel';
import { useNameTip } from '../../src/components/ui/Tooltip';
import { mount, ofType, type Mount } from './hook-runtime';

vi.mock('react', async (importOriginal) => ({
  ...(await importOriginal<typeof import('react')>()),
  ...(await import('./hook-runtime')).hooks,
}));

/**
 * The name of a control drawn as an icon alone (row 16 of design/b/components.pen; the pages at the sidebar's foot).
 * How it can fail:
 * 1. a screen reader hears no name, or hears the keys as part of it;
 * 2. the tip does not come on hover after 500 ms, nor at once on keyboard focus, or it stays;
 * 3. the press is swallowed, as a greyed control's is, or leaves the tip over what it opened;
 * 4. the caller's own handlers are lost.
 */

type Props = Record<string, unknown>;
let page: Mount<{ control: Props; tip: ReactNode }>;
const own = { onClick: vi.fn(), onMouseEnter: vi.fn(), onMouseLeave: vi.fn(), onFocus: vi.fn(), onBlur: vi.fn() };
const tips = () => ofType(page.result.tip, FloatingPanel);
const fire = (name: keyof typeof own, visible = false) =>
  (page.result.control[name] as (e: unknown) => void)({ currentTarget: { matches: () => visible } });

beforeEach(() => {
  vi.useFakeTimers();
  vi.stubGlobal('window', { addEventListener: () => {}, removeEventListener: () => {} });
  page = mount(() => useNameTip(own as object, 'Kanban', 'Ctrl 3') as unknown as { control: Props; tip: ReactNode });
});
afterEach(() => { page.unmount(); vi.useRealTimers(); vi.unstubAllGlobals(); vi.clearAllMocks(); });

describe('the name of an icon', () => {
  it('is the control\'s own, without the keys (1)', () => {
    expect(page.result.control['aria-label']).toBe('Kanban');
  });

  it('shows after 500 ms of hover and goes with the pointer (2)', () => {
    fire('onMouseEnter');
    vi.advanceTimersByTime(499);
    expect(tips()).toHaveLength(0);
    vi.advanceTimersByTime(1);
    expect(tips()).toHaveLength(1);
    expect(JSON.stringify(tips()[0].props)).toMatch(/Kanban.*Ctrl 3/);
    fire('onMouseLeave');
    expect(tips()).toHaveLength(0);
  });

  it('shows at once on keyboard focus and goes with it (2)', () => {
    fire('onFocus', true);
    expect(tips()).toHaveLength(1);
    fire('onBlur');
    expect(tips()).toHaveLength(0);
  });

  it('acts on a press, and is put away by it (3)', () => {
    fire('onFocus', true);
    fire('onClick');
    expect(own.onClick).toHaveBeenCalledTimes(1);
    expect(tips()).toHaveLength(0);
  });

  it('does not come after a press made before the 500 ms (3)', () => {
    fire('onMouseEnter');
    fire('onClick');
    vi.advanceTimersByTime(1000);
    expect(tips()).toHaveLength(0);
  });

  it('keeps the caller\'s own handlers (4)', () => {
    for (const name of ['onMouseEnter', 'onMouseLeave', 'onFocus', 'onBlur'] as const) {
      fire(name);
      expect(own[name], name).toHaveBeenCalledTimes(1);
    }
  });
});

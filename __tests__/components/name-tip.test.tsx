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
 * The tip that names an icon (row 16 of design/b/components.pen), in the sidebar, which is drawn again each time an
 * agent moves. How it can fail, written before the code:
 * 1. what holds the icon is drawn again within the 500 ms of hover, and the tip never comes;
 * 2. one icon holds the keyboard and the pointer rests on its neighbour: two tips, one over the other;
 * 3. the first one's focus leaves once the second shows, and takes the second one's tip with it.
 */

type Tip = { control: Record<string, (e: unknown) => void>; tip: ReactNode };
const pages: Array<Mount<Tip>> = [];
const icon = (name: string, keys: string) => {
  const page = mount(() => useNameTip({}, name, keys) as unknown as Tip);
  pages.push(page);
  return {
    page,
    shown: () => ofType(page.result.tip, FloatingPanel).length === 1,
    fire: (event: string, focusVisible = false) => page.result.control[event]({ currentTarget: { matches: () => focusVisible } }),
  };
};

beforeEach(() => {
  vi.useFakeTimers();
  vi.stubGlobal('window', { addEventListener: () => {}, removeEventListener: () => {} });
});
afterEach(() => { pages.splice(0).forEach(page => page.unmount()); vi.useRealTimers(); vi.unstubAllGlobals(); });

describe('the tip that names an icon', () => {
  it('comes after 500 ms of hover, its holder drawn again meanwhile (1)', () => {
    const kanban = icon('Kanban', '⌘2');
    kanban.fire('onMouseEnter');
    vi.advanceTimersByTime(300);
    kanban.page.rerender();
    vi.advanceTimersByTime(200);
    expect(kanban.shown()).toBe(true);
  });

  it('is alone: the last one shown puts the other away, whose leaving changes nothing (2, 3)', () => {
    const kanban = icon('Kanban', '⌘2');
    const schedules = icon('Schedules', '⌘3');
    kanban.fire('onFocus', true);
    expect(kanban.shown()).toBe(true);
    schedules.fire('onMouseEnter');
    vi.advanceTimersByTime(500);
    expect([kanban.shown(), schedules.shown()]).toEqual([false, true]);
    kanban.fire('onBlur');
    expect(schedules.shown()).toBe(true);
  });
});

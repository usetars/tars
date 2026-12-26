import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import type { ReactNode } from 'react';
import { mount, settle, type Mount } from './hook-runtime';
import { TaskCosts } from '../../src/components/Usage/TaskCosts';

vi.mock('react', async (importOriginal) => ({
  ...(await importOriginal<typeof import('react')>()),
  ...(await import('./hook-runtime')).hooks,
}));

const page = vi.hoisted(() => ({ data: null as object | null }));
vi.mock('../../src/hooks/useClaude', () => ({ useClaude: () => ({ data: page.data }) }));

/**
 * What the Usage page asks main for when it lists the tasks. Written before the code. How it can fail:
 * 1. it asks for a number of days back from now, not for the window's first moment: main reads tasks the page then
 *    drops;
 * 2. two readings of one window are two questions, the days counted from two clocks: main, which gives one answer to
 *    those who ask the same thing while it reads (usage-tasks-one-reading.test.ts), reads twice;
 * 3. another window is asked with the first one's start.
 */
const START = new Date(2026, 11, 13);
const NOW = new Date(2026, 11, 26, 9, 30);

let view: Mount<ReactNode> | null = null;
let start = START;
const tasks = vi.fn(() => new Promise(() => undefined));
const TaskCostsBody = (TaskCosts as unknown as { type: (p: { start: Date; length: string; control: string }) => ReactNode }).type;

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'], now: NOW });
  start = START;
  page.data = {};
  tasks.mockClear();
  vi.stubGlobal('window', { electronAPI: { usage: { tasks } }, localStorage: { getItem: () => null, setItem: () => undefined } });
  view = mount(() => TaskCostsBody({ start, length: '14 DAYS', control: '14 days' }));
});
afterEach(() => { view?.unmount(); view = null; vi.unstubAllGlobals(); vi.useRealTimers(); });

describe('the window the tasks are asked for', () => {
  it('is its first moment (1), the same question a minute later (2)', async () => {
    await settle();
    vi.setSystemTime(NOW.getTime() + 60_000);
    page.data = {};
    view!.rerender();
    await settle();
    expect(tasks.mock.calls).toEqual([[{ since: START.getTime() }], [{ since: START.getTime() }]]);
  });

  it('is the new one once the timeframe moves (3)', async () => {
    await settle();
    start = new Date(2026, 11, 25, 10);
    view!.rerender();
    await settle();
    expect(tasks.mock.calls.at(-1)).toEqual([{ since: start.getTime() }]);
  });
});

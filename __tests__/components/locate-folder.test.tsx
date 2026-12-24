import { afterEach, describe, expect, it, vi } from 'vitest';
import type { ReactElement } from 'react';
import { Button } from '../../src/components/ui';
import { runOf, RunButton } from '../../src/components/AgentsPage/AgentRow';
import { LocateDialog, MissingFolder, useLocate } from '../../src/components/Projects/LocateFolder';
import { CloseButton } from '../../src/components/Projects/ProjectMenu';
import type { ProjectLine } from '../../src/lib/projects-page';
import type { AgentStatus } from '../../src/types/electron';
import { mount, ofType, textOf, type Mount } from './hook-runtime';

vi.mock('react', async (importOriginal) => ({
  ...(await importOriginal<typeof import('react')>()),
  ...(await import('./hook-runtime')).hooks,
}));

/**
 * A project whose folder was moved, found again from its page (8.14, 8.35 to 8.37 of design/b/projects.pen). How it can
 * fail, written before the code:
 * 1. while it moves, nothing says so: the button keeps its word, and the cross looks as if it could close the window;
 * 2. an agent that works cannot be stopped because its folder is missing, though its project waits for that;
 * 3. an agent is offered a start in a folder that is not there;
 * 4. told that the folder is there after all, the page still says it is missing, and why it was not moved;
 * 5. an agent the move waits for offers a grey Start and no Stop, from its row, its menu or its detail: at rest with a
 *    draft or a timer; open in a worktree that is still there; or a terminal with no program in it, which cannot be read
 *    on Windows;
 * 6. an agent at rest whose folder is there offers Stop in place of Start, or one with nothing open is said to stop;
 * 7. (8.42, 8.43) the line that says conversations may start over has the grey square of the others, or another line has
 *    its yellow one;
 * 8. (8.35, 8.38) behind the question the page still has a second orange button, or has none once the question is closed.
 */

let page: Mount<unknown> | null = null;
afterEach(() => { page?.unmount(); page = null; vi.unstubAllGlobals(); });
const draw = <R,>(body: () => R): Mount<R> => { const one = mount(body); page = one; return one; };

const line = { path: '/p/atlas', name: 'atlas', programs: ['codex'], team: [{}], missing: true, missingSince: Infinity } as unknown as ProjectLine;
type Locate = ReturnType<typeof useLocate>;
const locate = (o: Partial<Locate>): Locate => ({ picked: '/p/new', busy: false, pick: async () => {}, use: async () => {}, cancel: () => {}, refused: null, moved: null, dismiss: () => {}, ...o });

describe('while the folder is being found again', () => {
  const shown = (busy: boolean) => {
    const { result } = draw(() => LocateDialog({ line, locate: locate({ busy }) }) as ReactElement<Record<string, ReactElement>>);
    const buttons = ofType(result.props.footerRight, Button);
    return { cross: ofType(result.props.headerRight, CloseButton)[0].props, cancel: buttons[0].props, use: buttons[1].props };
  };

  it('says it moves, and nothing can close the window (1)', () => {
    expect(shown(true)).toMatchObject({ use: { busy: true, busyLabel: 'Moving' }, cancel: { disabled: true }, cross: { disabled: true } });
    const { result } = draw(() => CloseButton({ onClose: () => { throw new Error('closed'); }, disabled: true }));
    const cross = ofType(result, 'button')[0].props as { 'aria-disabled'?: boolean; onClick: (e: unknown) => void };
    expect(cross['aria-disabled']).toBe(true);
    expect(() => cross.onClick({ preventDefault() {}, stopPropagation() {} })).not.toThrow();
  });

  it('at rest, all three can be pressed', () => {
    const { use, cancel, cross } = shown(false);
    expect([use.busy, cancel.disabled, cross.disabled]).toEqual([false, false, false]);
  });
});

describe('the question', () => {
  it('marks in yellow only the line that tells of a loss (7)', () => {
    const { result } = draw(() => LocateDialog({ line, locate: locate({}) }) as ReactElement);
    const rows = ofType(result, 'li').map(row => [textOf(row), ofType(row, 'span').some(span => String((span.props as { className?: string }).className).includes('bg-status-waiting'))]);
    expect(rows).toEqual([['/p/new', false], ['Its agents, memory, tasks and MCP servers will follow.', false], ['Its conversations may start over.', true], ['Nothing is deleted.', false]]);
  });

  it('has the only orange button while it is open (8)', () => {
    const behind = (picked: string | null) => {
      const { result } = draw(() => MissingFolder({ line, locate: locate({ picked }), now: new Date(), onRemove: () => {} }) as ReactElement);
      return ofType(result, Button).map(button => [textOf(button), button.props.variant === 'primary']);
    };
    expect(behind('/p/new')).toEqual([['Remove the project', false], ['Locate the folder', false]]);
    expect(behind(null)).toEqual([['Remove the project', false], ['Locate the folder', true]]);
  });
});

describe('an agent whose folder is missing', () => {
  const button = (o: Partial<AgentStatus>) => {
    const agent = { id: 'a', name: 'Ana', projectPath: '/p/atlas', pathMissing: true, ...o } as AgentStatus;
    const { result } = draw(() => RunButton({ agent, actions: { run: () => {}, running: new Set() } }) as ReactElement<Record<string, unknown>>);
    return { word: textOf(result), reason: result.props.disabledReason, disabled: result.props.disabled };
  };

  it('can be stopped (2), and neither started nor woken (3)', () => {
    for (const status of ['running', 'waiting'] as const) expect(button({ status }), status).toEqual({ word: 'Stop', reason: false, disabled: false });
    for (const [status, word] of [['idle', 'Start'], ['asleep', 'Wake']] as const) expect(button({ status }), status).toMatchObject({ word, reason: 'Its folder is gone: /p/atlas' });
  });

  it('can be stopped whenever the move may wait for it, at rest too (5)', () => {
    const stop = { word: 'Stop', reason: false, disabled: false };
    // After its turn, with a draft in its field: at rest for its status, at work for the move.
    for (const status of ['idle', 'completed', 'error'] as const) expect(button({ status, ptyId: 't', cliRunning: true }), status).toEqual(stop);
    expect(button({ status: 'idle', ptyId: 't', cliRunning: false }), 'a terminal with no program').toEqual(stop);
    expect(button({ status: 'idle', pathMissing: false, projectMissingSince: '2026-12-06T18:02:00.000Z', worktreePath: '/w/fix', ptyId: 't', cliRunning: true }), 'its worktree is there').toEqual(stop);
  });

  it('is started or woken as before when nothing of it is open, or its folder is there (6)', () => {
    const run = (o: Partial<AgentStatus>) => runOf({ id: 'a', projectPath: '/p/atlas', ...o } as AgentStatus);
    for (const status of ['idle', 'completed', 'error', 'stopped'] as const) {
      expect(run({ status, pathMissing: true, cliRunning: false }), `${status}, nothing open`).toBe('start');
      expect(run({ status, pathMissing: false, ptyId: 't', cliRunning: true }), `${status}, its folder there`).toBe('start');
    }
    expect(run({ status: 'asleep', pathMissing: true, cliRunning: false })).toBe('wake');
  });
});

describe('a folder that is there after all (4)', () => {
  const ask = async (missing: Array<{ path: string; added: boolean }>) => {
    const read = vi.fn(async () => missing);
    vi.stubGlobal('window', { electronAPI: {
      dialog: { openFolder: async () => '/p/new' },
      projects: { locate: async () => ({ success: false, code: 'there', error: '/p/atlas is still there.' }), missing: read },
    } });
    const hook = draw(() => useLocate(line, () => { throw new Error('moved'); }));
    await hook.result.pick();
    await hook.result.use();
    return { read, refused: hook.result.refused };
  };

  it('is asked of the disk again, and nothing is said once the page no longer says it is missing', async () => {
    const { read, refused } = await ask([]);
    expect(read).toHaveBeenCalledTimes(1);
    expect(refused).toBeNull();
  });

  it('says why when the disk still says it is missing', async () => {
    expect((await ask([{ path: '/p/atlas', added: true }])).refused).toBe('Not moved: /p/atlas is still there.');
  });
});

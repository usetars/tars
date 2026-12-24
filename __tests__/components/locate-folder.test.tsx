import { afterEach, describe, expect, it, vi } from 'vitest';
import type { ReactElement } from 'react';
import { Button } from '../../src/components/ui';
import { RunButton } from '../../src/components/AgentsPage/AgentRow';
import { LocateDialog, useLocate } from '../../src/components/Projects/LocateFolder';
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
 * 4. told that the folder is there after all, the page still says it is missing, and why it was not moved.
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


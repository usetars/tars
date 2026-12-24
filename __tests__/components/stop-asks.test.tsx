import type { ReactElement } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { StopDialog, useStopAsk } from '../../src/components/AgentsPage/StopDialog';
import { CloseButton } from '../../src/components/Projects/ProjectMenu';
import { Button, DialogShell } from '../../src/components/ui';
import type { AgentStatus } from '../../src/types/electron';
import { mount, ofType, textOf, type Mount } from './hook-runtime';

vi.mock('react', async (importOriginal) => ({
  ...(await importOriginal<typeof import('react')>()),
  ...(await import('./hook-runtime')).hooks,
}));

/**
 * Stop asks before text left in an agent's field is lost (8.50 of design/b/projects.pen), wherever it is pressed: the row,
 * its menu, the agent's page. How it can fail, written before the code:
 * 1. the text is lost with nothing asked, whether the agent rests or works;
 * 2. something is asked with no text left, or before a start or a wake;
 * 3. text Tars is not sure of is said to be there;
 * 4. Cancel, or the cross, stops it all the same; or Stop does not, or leaves the window open;
 * 5. (8.53) one at rest is stopped with nothing asked where Tars cannot tell whether it has finished, or where nobody
 *    answers that question;
 * 6. something is asked of one at rest that Tars knows to have finished, or to work; or main is asked of one that works;
 * 7. pressed twice while main looks, it is stopped twice;
 * 8. text that main knows of and the window does not yet is said to be only possible.
 */

const agent = (o: Partial<AgentStatus>) => ({ id: 'fe', name: 'Frontend', status: 'running', ptyId: 'pty-1', cliRunning: true, projectPath: '/p/atlas', ...o }) as AgentStatus;

let page: Mount<ReturnType<typeof useStopAsk>> | null = null;
afterEach(() => { page?.unmount(); page = null; vi.unstubAllGlobals(); });

const press = (by: AgentStatus) => {
  const ran: string[] = [];
  const run = (a: AgentStatus) => { ran.push(a.id); };
  const m = page = mount(() => useStopAsk(run));
  m.result.run(by);
  const shown = () => {
    const [asked] = ofType(m.result.dialog, StopDialog);
    if (!asked) return null;
    const shell = StopDialog(asked.props as Parameters<typeof StopDialog>[0]) as ReactElement<Record<string, never>>;
    expect(shell.type).toBe(DialogShell);
    const [cancel, stop] = ofType(shell.props.footerRight, Button).map(b => b.props as { onClick: () => void });
    return { title: textOf(shell.props.title), says: textOf(shell.props.children), cancel, stop, cross: ofType(shell.props.headerRight, CloseButton)[0].props as { onClose: () => void } };
  };
  return { ran, shown, asking: () => m.result.asking };
};

describe('stopping an agent whose field holds text', () => {
  it.each([['at work', 'running'], ['at rest, its folder missing', 'idle']] as const)('asks first when it is %s (1)', (_when, status) => {
    const { ran, shown, asking } = press(agent({ status, fieldText: 'text', projectMissingSince: '2026-12-10T09:47:00.000Z' }));
    expect(ran).toEqual([]);
    expect(asking()).toBe(true);
    expect(shown()).toMatchObject({ title: 'Stop Frontend?', says: 'The text left in its field will be lost.' });
  });

  it('says no more than Tars knows (3)', () => {
    expect(press(agent({ fieldText: 'unsure' })).shown()).toMatchObject({ says: 'Text left in its field may be lost.' });
  });

  it('asks nothing with no text left, nor before a start or a wake (2)', () => {
    for (const by of [agent({}), agent({ status: 'idle', fieldText: 'text' }), agent({ status: 'asleep', fieldText: 'text' })]) {
      const { ran, shown } = press(by);
      expect(ran, by.status).toEqual(['fe']);
      expect(shown()).toBeNull();
      page?.unmount();
    }
  });

  it('stops it on Stop alone, and closes either way (4)', () => {
    for (const leave of ['cancel', 'cross'] as const) {
      const { ran, shown } = press(agent({ fieldText: 'text' }));
      const now = shown()!;
      if (leave === 'cancel') now.cancel.onClick(); else now.cross.onClose();
      expect([ran, shown()], leave).toEqual([[], null]);
      page?.unmount();
    }
    const { ran, shown } = press(agent({ fieldText: 'text' }));
    shown()!.stop.onClick();
    expect([ran, shown()]).toEqual([['fe'], null]);
  });
});

describe('stopping an agent at rest whose field shows no text', () => {
  const looked: string[] = [];
  const main = (heldBack?: (id: string) => Promise<unknown>) => {
    looked.length = 0;
    vi.stubGlobal('window', { electronAPI: { agent: heldBack ? { heldBack: (id: string) => { looked.push(id); return heldBack(id); } } : {} } });
  };
  const resting = (o: Partial<AgentStatus> = {}) => agent({ status: 'idle', projectMissingSince: '2026-12-10T09:47:00.000Z', ...o });
  const settle = () => new Promise(resolve => { setTimeout(resolve, 0); });

  it.each<[string, ((id: string) => Promise<unknown>) | undefined]>([
    ['Tars cannot tell what runs there', async () => 'unread'],
    ['Tars lost track of its field', async () => 'unsure'],
    ['the look fails', async () => { throw new Error('no answer'); }],
    ['the answer is not one', async () => 'something else'],
    ['nobody can be asked', undefined],
  ])('asks first when %s (5)', async (_when, heldBack) => {
    main(heldBack);
    const { ran, shown } = press(resting());
    await settle();
    expect(ran).toEqual([]);
    expect(shown()).toMatchObject({ title: 'Stop Frontend?', says: 'Text left in its field may be lost.' });
    shown()!.stop.onClick();
    expect([ran, shown()]).toEqual([['fe'], null]);
  });

  it.each([null, 'works'])('stops it with nothing asked when main answers %s (6)', async answer => {
    main(async () => answer);
    const { ran, shown } = press(resting());
    await settle();
    expect([looked, ran, shown()]).toEqual([['fe'], ['fe'], null]);
  });

  it('asks main nothing of one that works, or that asks something itself (6)', () => {
    main(async () => 'unread');
    for (const by of [agent({}), agent({ status: 'waiting' })]) {
      expect(press(by).ran, by.status).toEqual(['fe']);
      page?.unmount();
    }
    expect(looked).toEqual([]);
  });

  it('looks once, however often it is pressed, and again the next time (7)', async () => {
    main(async () => null);
    const { ran } = press(resting());
    page!.result.run(resting());
    await settle();
    expect([looked, ran]).toEqual([['fe'], ['fe']]);
    page!.result.run(resting());
    await settle();
    expect(ran).toEqual(['fe', 'fe']);
  });

  it('says for sure the text main knows of (8)', async () => {
    main(async () => 'text');
    const { shown } = press(resting());
    await settle();
    expect(shown()).toMatchObject({ says: 'The text left in its field will be lost.' });
  });
});

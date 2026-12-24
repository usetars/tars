import Link from 'next/link';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { RunButton } from '../../src/components/AgentsPage/AgentRow';
import { StateMark } from '../../src/components/NewShell/SidebarRow';
import { ProjectChat } from '../../src/components/Projects/ProjectChat';
import type { SidebarRow } from '../../src/lib/sidebar-rows';
import type { AgentStatus } from '../../src/types/electron';
import { mount, ofType, textOf, type Mount } from './hook-runtime';

vi.mock('react', async (importOriginal) => ({
  ...(await importOriginal<typeof import('react')>()),
  ...(await import('./hook-runtime')).hooks,
}));

/**
 * A chat's row on its project's page (8.07 and 8.48 of design/b/projects.pen). How it can fail, written before the code:
 * 1. the agent that runs a chat holds back a folder to be found again, and its row neither says that it works nor stops it;
 * 2. a row has a button with the folder there, or for an agent with nothing open: the frames have one nowhere else;
 * 3. the orchestrator has one here too, beside its own in the team;
 * 4. the button is inside the link: pressed, it opens the chat; or it stops another agent;
 * 5. what Stop asks, or says when it fails, names the agent and not the chat, which the page does not show;
 * 6. text left in its agent's field holds the folder back, and the row does not say so (8.49).
 */

const NOW = new Date(2026, 11, 10, 10, 49);
const agent = (o: Partial<AgentStatus>) => ({ id: 'r', name: 'Orion · Release notes', status: 'running', kind: 'chat', role: 'worker', projectPath: '/p/atlas', ptyId: 'pty-1', pathMissing: true, projectMissingSince: '2026-12-10T09:47:00.000Z', ...o }) as AgentStatus;
const row = { kind: 'chat', id: 'chat:c', title: 'Release notes', chat: { id: 'c', lastActivityAt: new Date(2026, 11, 1, 18, 2).toISOString() } } as unknown as SidebarRow;

let page: Mount<unknown> | null = null;
afterEach(() => { page?.unmount(); page = null; });
const pressed: string[] = [];
const draw = (by: AgentStatus | undefined) => {
  page?.unmount();
  const { result } = page = mount(() => ProjectChat({ row, agent: by, now: NOW, actions: { run: a => { pressed.push(a.id); }, running: new Set() } }));
  const [link] = ofType(result, Link);
  return { button: ofType(result, RunButton), inLink: ofType(link, RunButton), state: ofType(result, StateMark).map(s => s.props.state), says: textOf(link as never) };
};

describe('a chat of a project whose folder is missing', () => {
  it('says that its agent works, and stops that one, beside the link and not in it (1, 4)', () => {
    const { button, inLink, state, says } = draw(agent({}));
    expect(state).toEqual(['working']);
    expect(button).toHaveLength(1);
    expect(inLink).toEqual([]);
    expect(button[0].props).toMatchObject({ agent: { id: 'r' }, size: 'sm' });
    (button[0].props.actions as { run: (a: AgentStatus) => void }).run(button[0].props.agent as AgentStatus);
    expect(pressed).toEqual(['r']);
    expect(says, 'its state in place of its date').not.toContain('1 Dec');
  });

  it('names it by its chat when it is stopped (5)', () => {
    expect(draw(agent({})).button[0].props.agent).toMatchObject({ id: 'r', name: 'Release notes' });
  });

  it('says that text is left in its field (6)', () => {
    expect(draw(agent({ status: 'idle', fieldText: 'text' })).says).toContain('Text left in its field');
    expect(draw(agent({ fieldText: 'text' })).says).not.toContain('Text left');
  });

  it('stops one at rest too, whose terminal is open (1)', () => {
    expect(draw(agent({ status: 'idle' })).button).toHaveLength(1);
  });

  it.each<[string, AgentStatus | undefined]>([
    ['its folder is there', agent({ pathMissing: false, projectMissingSince: undefined })],
    ['nothing of its agent is open', agent({ status: 'stopped', ptyId: undefined })],
    ['its agent sleeps', agent({ status: 'asleep' })],
    ['the orchestrator runs it', agent({ kind: undefined, role: 'orchestrator' })],
    ['nobody runs it yet', undefined],
  ])('has its date and no button when %s (2, 3)', (_when, by) => {
    const { button, state, says } = draw(by);
    expect([button.length, state.length]).toEqual([0, 0]);
    expect(says).toContain('1 Dec');
  });
});

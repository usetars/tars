import { describe, expect, it } from 'vitest';
import type { AgentStatus } from '@/types/electron';
import {
  activityOf, boardOf, countLine, dayTime, doneWords, filterTasks, holderOf, kindOf, plainWords, projectOf, workOf, type HermesTask,
} from '@/components/KanbanBoard/board-words';

/**
 * What the cards of a Hermes board say, and who works on them (chapter 9 of design/b/kanban.pen).
 *
 * The ways this can fail, written before the code:
 * 1. the gateway's columns are an array, and read as a map the board is empty (measured on a live 0.20);
 * 2. a column a newer Hermes adds is dropped with its cards, or the archived ones are shown;
 * 3. a payload that is not a board breaks the page;
 * 4. a card held by an agent of Tars does not find it: Hermes stores the lane in lower case;
 * 5. a card nobody took on Tars's lane reads as held by someone;
 * 6. a card says "working" while its agent rests, or after it is done, or says nothing while the agent works;
 * 7. a Hermes profile's card says "working" outside the running column;
 * 8. a filter hides everything when nothing is chosen, or cannot find the cards nobody holds;
 * 9. a card an agent filed reads as the user's: the gateway records every creation as `dashboard`;
 * 10. a comment is out of order among the moves, or an event with no words breaks the list;
 * 11. a day is lost: yesterday's 10:31 reads as today's;
 * 12. Hermes's own sentence brings a long dash to the screen.
 */

const now = new Date(2026, 11, 23, 10, 49, 0);
const at = (...parts: [number, number, number, number, number]) => Math.floor(new Date(...parts).getTime() / 1000);
const card = (more: Partial<HermesTask> = {}): HermesTask => ({ id: 't_1', title: 'A card', status: 'ready', ...more });
const agent = (more: Partial<AgentStatus> = {}) => ({ id: 'AbC-1', name: 'Editor', status: 'idle', ...more }) as AgentStatus;

describe('the board', () => {
  it('is read from the gateway\'s array, its eight columns first (1, 2)', () => {
    const board = boardOf({
      columns: [{ name: 'ready', tasks: [card()] }, { name: 'parked', tasks: [card({ id: 't_2', status: 'parked' })] }, { name: 'archived', tasks: [card({ id: 't_3' })] }],
      assignees: ['writer', 'tars:abc-1', 'tars:unclaimed'],
    });
    expect(board.columns).toEqual(['triage', 'todo', 'scheduled', 'ready', 'running', 'blocked', 'review', 'done', 'parked']);
    expect(board.tasks.map(task => [task.id, task.status])).toEqual([['t_1', 'ready'], ['t_2', 'parked']]);
    expect(board.profiles).toEqual(['writer']);
    expect(kindOf('review')).toBe('doing');
    expect(kindOf('parked')).toBe('other');
  });

  it('is empty, and stands, for what is no board (3)', () => {
    for (const odd of [null, undefined, 'x', {}, { columns: {} }, { columns: [null, { name: 3 }, { name: 'todo' }] }]) {
      expect(boardOf(odd).tasks).toEqual([]);
      expect(boardOf(odd).columns).toHaveLength(8);
    }
  });

  it('counts its cards, the filtered ones among them', () => {
    expect(countLine(12, 12)).toBe('12 tasks');
    expect(countLine(1, 1)).toBe('1 task');
    expect(countLine(6, 12)).toBe('6 of 12 tasks');
    expect(countLine(0, 0)).toBe('0 tasks');
  });
});

describe('who holds a card', () => {
  it('is an agent of Tars, a profile of Hermes, or nobody (4, 5)', () => {
    const editor = agent();
    expect(holderOf('tars:abc-1', [editor])).toEqual({ name: 'Editor', agent: editor });
    expect(holderOf('writer', [editor])).toEqual({ name: 'writer', profile: true });
    expect(holderOf('tars:gone', [editor])).toEqual({ name: 'tars:gone' });
    for (const nobody of [null, undefined, '', 'tars:unclaimed']) expect(holderOf(nobody, [editor])).toBeNull();
  });

  it('works on it or not (6, 7)', () => {
    const held = (status: AgentStatus['status'], more: Partial<AgentStatus> = {}) => holderOf('tars:abc-1', [agent({ status, ...more })]);
    expect(workOf(card(), held('running'))).toBe('working');
    expect(workOf(card(), held('error'))).toBe('error');
    expect(workOf(card(), held('idle'))).toBeNull();
    expect(workOf(card({ status: 'done' }), held('running'))).toBeNull();
    expect(workOf(card({ status: 'running', assignee: 'writer' }), holderOf('writer', []))).toBe('working');
    expect(workOf(card({ assignee: 'writer' }), holderOf('writer', []))).toBeNull();
    expect(workOf(card({ status: 'running' }), null)).toBeNull();
  });

  it('is named once the card is done, with the hour when it is of today (11)', () => {
    const writer = holderOf('writer', []);
    expect(doneWords(card({ status: 'done', completed_at: at(2026, 11, 23, 10, 31) }), writer, now)).toBe('done by writer · 10:31');
    expect(doneWords(card({ status: 'done', completed_at: at(2026, 11, 22, 10, 31) }), writer, now)).toBe('done by writer');
    expect(doneWords(card({ status: 'done' }), null, now)).toBe('');
    expect(doneWords(card(), writer, now)).toBe('');
  });
});

describe('the filters', () => {
  const list = [card({ id: 'a', status: 'todo', assignee: 'writer' }), card({ id: 'b', status: 'running' }), card({ id: 'c', status: 'done', assignee: 'tars:unclaimed' })];
  it('keep everything while nothing is chosen, and add up (8)', () => {
    expect(filterTasks(list, { kinds: [], holders: [] }, [])).toHaveLength(3);
    expect(filterTasks(list, { kinds: ['doing', 'done'], holders: [] }, []).map(task => task.id)).toEqual(['b', 'c']);
    expect(filterTasks(list, { kinds: [], holders: [''] }, []).map(task => task.id)).toEqual(['b', 'c']);
    expect(filterTasks(list, { kinds: ['todo'], holders: ['writer'] }, []).map(task => task.id)).toEqual(['a']);
  });
});

describe('what happened to a card', () => {
  it('is told newest first, comments among the moves (9, 10)', () => {
    const task = card({ status: 'running', assignee: 'writer', created_by: 'dashboard', created_at: at(2026, 11, 7, 18, 4) });
    const told = activityOf({
      task,
      comments: [{ id: 1, author: 'dashboard', body: 'Use the light theme.', created_at: at(2026, 11, 23, 10, 30) }],
      events: [
        { id: 1, kind: 'created', created_at: at(2026, 11, 7, 18, 4) },
        { id: 2, kind: 'promoted', payload: null, created_at: at(2026, 11, 23, 10, 29) },
        { id: 3, kind: 'claim_extended', created_at: at(2026, 11, 23, 10, 31) },
        { id: 4, kind: 'commented', created_at: at(2026, 11, 23, 10, 30) },
        { id: 5, kind: 'claimed', created_at: at(2026, 11, 23, 10, 31) },
      ],
    }, holderOf('writer', []), now);
    expect(told.map(({ who, what, when }) => [who, what, when])).toEqual([
      ['writer', 'took it, running', '10:31'],
      ['You', 'Use the light theme.', '10:30'],
      ['Hermes', 'moved it to ready', '10:29'],
      ['You', 'created it', 'Dec 7 · 18:04'],
    ]);
  });

  it('names the agent that filed the card, and who moved it (9)', () => {
    const task = card({ created_by: 'dashboard', body: 'Fix it\n\nFiled by Orion (Tars agent abc-1).' });
    const told = activityOf({ task, events: [
      { id: 1, kind: 'created', created_at: 10 },
      { id: 2, kind: 'status', payload: { status: 'todo' }, created_at: 20 },
      { id: 3, kind: 'completed', run_id: 4, created_at: 30 },
    ] }, holderOf('writer', []), now);
    expect(told.map(({ who, what }) => [who, what])).toEqual([['writer', 'moved it to done'], ['Tars', 'moved it to todo'], ['Orion', 'created it']]);
  });

  it('puts the later of two in the same second first (10)', () => {
    const told = activityOf({ task: card(), events: [{ id: 1, kind: 'created', created_at: 10 }, { id: 2, kind: 'status', payload: { status: 'todo' }, created_at: 10 }] }, null, now);
    expect(told.map(({ who, what }) => [who, what])).toEqual([['You', 'moved it to todo'], ['You', 'created it']]);
  });

  it('is nothing, and stands, for a detail with no list (3)', () => {
    expect(activityOf({ task: card() }, null, now)).toEqual([]);
  });
});

describe('the small words', () => {
  it('say the hour today, else the day too (11)', () => {
    expect(dayTime(at(2026, 11, 23, 9, 5), now)).toBe('09:05');
    expect(dayTime(at(2026, 11, 7, 18, 4), now)).toBe('Dec 7 · 18:04');
    expect(dayTime(undefined, now)).toBe('');
  });

  it('name the project of a card an agent filed by its folder', () => {
    expect(projectOf(card({ tenant: '/Users/me/code/lighthouse-docs/' }))).toBe('lighthouse-docs');
    expect(projectOf(card({ tenant: 'C:\\code\\atlas-api' }))).toBe('atlas-api');
    expect(projectOf(card({ tenant: 'ops' }))).toBe('ops');
    expect(projectOf(card())).toBe('');
  });

  it('show Hermes\'s sentence without its long dash (12)', () => {
    expect(plainWords('Cannot move to \'ready\': blocked by parent(s) not done \u2014 \'Glossary\'')).toBe('Cannot move to \'ready\': blocked by parent(s) not done: \'Glossary\'');
    expect(plainWords('HTTP 502')).toBe('HTTP 502');
  });
});

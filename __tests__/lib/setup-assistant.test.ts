// The setup assistant's steps and where the user stopped (3.0.0, DES-198; frames 1.19 to 1.86 of
// design/b/first-launch.pen). How it fails, written before the code:
// 1. The steps are not the owner's six, in the owner's order, or a required one is said optional.
// 2. A step this Tars has no engine for is shown all the same, with nothing it can do; or its going leaves a hole in
//    the numbers.
// 3. The left panel disagrees with the page: the step on screen is not the marked one, or one passed is not "done".
// 4. Continue skips a step, or marks another one than the one on screen.
// 5. Back loses what was done, or leaves the first step.
// 6. Reopened, the assistant starts again from Welcome, or opens past a required step nobody passed.
// 7. What was kept is damaged, or names a step this Tars does not show: the assistant does not open.
// 8. The end is not kept: Tars opens on the assistant again.
// 9. Change, from the list Settings opens, walks through every step again instead of coming back to the list.
// 10. A Tars that already has agents, and never saw the assistant, is sent to Welcome when Settings opens it.
// 11. "Your agents" in New agent opens the list of what Tars has, not the programs; or it steps over what a first start
//     has not passed yet; or an address nobody writes opens a page that is not there.
import { describe, expect, it } from 'vitest';
import {
  advance, change, fleetLine, goBack, kicker, resumeAt, shownSteps, startOver, stepRows, type SetupProgress,
} from '../../src/lib/setup-assistant';

const ALL = shownSteps({ account: true, dictation: true });
const TODAY = shownSteps({ account: false, dictation: false });
const at = (step: SetupProgress['at'], done: SetupProgress['done'] = [], finished = false): SetupProgress => ({ at: step, done, finished });

describe('the steps', () => {
  it('are the six, in order, with what each needs (1)', () => {
    expect(ALL.map(s => [s.title, s.need])).toEqual([
      ['Welcome', ''], ['Tars account', 'optional'], ['Agents', 'required'], ['First project', 'required'], ['Dictation', 'optional'], ['Ready', ''],
    ]);
  });
  it('leave out the ones without an engine, and count what is left (2)', () => {
    expect(TODAY.map(s => s.id)).toEqual(['welcome', 'agents', 'project', 'ready']);
    expect(kicker(at('project'), TODAY)).toBe('2 / 3  ·  First project');
    expect(stepRows(at('welcome'), TODAY).map(r => r.text)).toEqual(['[>] 0  Welcome', '[ ] 1  Agents', '[ ] 2  First project', '[ ] 3  Ready']);
  });
  it('are named above the page as in the frames (3)', () => {
    expect(kicker(at('welcome'), ALL)).toBe('Before you start');
    expect(kicker(at('project'), ALL)).toBe('3 / 5  ·  First project');
  });
  it('mark the one on screen, and the ones passed (3)', () => {
    expect(stepRows(at('agents', ['welcome', 'account']), ALL).map(r => [r.text, r.word, r.current])).toEqual([
      ['[x] 0  Welcome', 'done', false], ['[x] 1  Tars account', 'done', false], ['[>] 2  Agents', 'required', true],
      ['[ ] 3  First project', 'required', false], ['[ ] 4  Dictation', 'optional', false], ['[ ] 5  Ready', '', false],
    ]);
  });
  it('are all passed on the list reopened from Settings (3)', () => {
    expect(stepRows(at('ready', ALL.map(s => s.id), true), ALL).every(r => r.word === 'done' && r.text.startsWith('[x]') && !r.current)).toBe(true);
  });
});

describe('from one step to the next', () => {
  it('goes one at a time, and marks the one left (4)', () => {
    let p = at('welcome');
    const seen: string[] = [];
    for (let i = 0; i < 5; i++) { p = advance(p, ALL); seen.push(p.at); }
    expect(seen).toEqual(['account', 'agents', 'project', 'dictation', 'ready']);
    expect(p).toEqual(at('ready', ['welcome', 'account', 'agents', 'project', 'dictation']));
  });
  it('marks a step once, however often it is passed (4)', () => {
    expect(advance(at('welcome', ['welcome']), ALL).done).toEqual(['welcome']);
  });
  it('ends after Ready, and stays ended (8)', () => {
    const end = advance(at('ready', ['welcome', 'agents', 'project']), TODAY);
    expect(end).toEqual(at('ready', ['welcome', 'agents', 'project', 'ready'], true));
    expect(resumeAt(JSON.stringify(end), TODAY, true)).toEqual(end);
  });
  it('goes back keeping what was done, never before Welcome (5)', () => {
    expect(goBack(at('project', ['welcome', 'agents']), TODAY)).toEqual(at('agents', ['welcome', 'agents']));
    expect(goBack(at('welcome'), TODAY)).toEqual(at('welcome'));
  });
  it('comes back to the list after a Change (9)', () => {
    const list = at('ready', TODAY.map(s => s.id), true);
    const opened = change(list, 'project');
    expect(opened).toEqual({ ...list, at: 'project' });
    expect(advance(opened, TODAY)).toEqual(list);
    expect(goBack(opened, TODAY)).toEqual(list);
  });
});

describe('where the user stopped', () => {
  it('is where the assistant opens (6)', () => {
    const kept = at('project', ['welcome', 'agents']);
    expect(resumeAt(JSON.stringify(kept), TODAY, false)).toEqual(kept);
  });
  it('is never past a required step nobody passed (6)', () => {
    expect(resumeAt(JSON.stringify(at('ready', ['welcome'])), TODAY, false).at).toBe('agents');
    expect(resumeAt(JSON.stringify(at('dictation', ['welcome', 'agents'])), ALL, false).at).toBe('project');
  });
  it.each([null, '', '{', 'null', '[]', '{"at":"elsewhere","done":[]}', '{"at":"agents"}', '{"at":"agents","done":"all"}'])('starts at Welcome from %j (7)', kept => {
    expect(resumeAt(kept, TODAY, false)).toEqual(startOver());
  });
  it('steps over one this Tars does not show any more (7)', () => {
    expect(resumeAt(JSON.stringify(at('account', ['welcome'])), TODAY, false).at).toBe('agents');
    expect(resumeAt(JSON.stringify(at('dictation', ['welcome', 'agents', 'project'])), TODAY, false).at).toBe('ready');
  });
  it('is the list, for a Tars that has agents and never saw it (10)', () => {
    expect(resumeAt(null, TODAY, true)).toEqual(at('ready', ['welcome', 'agents', 'project', 'ready'], true));
    // In the middle of it, the agents just made do not end it.
    expect(resumeAt(JSON.stringify(at('project', ['welcome', 'agents'])), TODAY, true).finished).toBe(false);
  });
  it('is the step asked for, once the assistant was gone through (11)', () => {
    const list = at('ready', TODAY.map(s => s.id), true);
    expect(resumeAt(JSON.stringify(list), TODAY, true, 'agents')).toEqual({ ...list, at: 'agents' });
    expect(resumeAt(null, TODAY, true, 'agents')).toEqual({ ...list, at: 'agents' });
    expect(resumeAt(JSON.stringify(at('welcome')), TODAY, false, 'agents').at).toBe('welcome');
    expect(resumeAt(JSON.stringify(list), TODAY, true, 'dictation').at).toBe('ready');
    expect(resumeAt(JSON.stringify(list), TODAY, true, 'elsewhere').at).toBe('ready');
  });
});

describe('what Tars has', () => {
  it('counts the projects and the agents as the first project does, its orchestrators apart (3)', () => {
    const agent = (projectPath: string, role?: string) => ({ projectPath, role });
    expect(fleetLine([agent('/a', 'orchestrator'), agent('/a'), agent('/b', 'orchestrator')])).toBe('2 projects · 1 agent');
    expect(fleetLine([agent('/a', 'orchestrator')])).toBe('1 project');
    expect(fleetLine([])).toBe('');
  });
});

/**
 * A project whose folder the user moved, found again from its page (electron/services/project-locate.ts): what is asked
 * before anything moves, git told of the worktrees' new place, then everything kept under the path
 * (core/project-move). The folder itself is the user's: never moved, never written in, but for git's own links.
 *
 * How it fails, written before the code:
 * 1. A folder still there is given up for another; or a path that is no project of Tars's is moved.
 * 2. The new folder is not one: gone, a file, the home, a folder of Tars's own, one with credentials.
 * 3. It is another project's, holds one, or is inside one: two projects would then be one.
 * 4. An agent of it works, or is starting, meanwhile: it writes under the old name while that name goes. It is named.
 *    One at rest is no reason to refuse: Tars closes it, and opens it again on its conversation once all has followed.
 * 5. An agent starts between the question and the move.
 * 6. Two moves at once.
 * 7. The worktrees keep pointing at the old folder: git says "not a git repository" in each.
 * 8. git cannot do it, and the rest moves all the same.
 * 9. A path the window sends is taken as it comes: relative, with a last slash, not text at all.
 * 10. A refusal changes something, or says nothing of why.
 * 11. The worktrees nobody runs an agent in are forgotten: their conversations stay under the old name.
 * 12. The project was reached through a link, and git names its worktrees by their real path: git is told nothing, or an
 *     agent there runs through the move.
 * 13. A worktree outside the project's folder still looks for the repository where it was.
 * 14. A folder left where a worktree was, no longer one, makes git refuse every time.
 * 15. The reason git gives is hidden behind the command Tars ran.
 * 17. git was told already, by a first try or by the user: the worktrees it names where they are now are forgotten.
 * 18. The project is in Tars twice, under a link's name and its own: one of the two is lost.
 * 19. The project is a link, whose folder moved: it is said to be there still.
 * 20. An agent is closed for a move that is refused all the same, or before the user could be told to stop another.
 * 21. The move fails once they are closed: each is opened in a folder that is not there, and fails; or nothing says that
 *     they are closed.
 * 24. One that could not be closed is said to work and to be asleep, both at once.
 * 25. Those closed for a move that failed stay asleep once a later one goes through, or once the folder is back where it
 *     was, said by the page or not; one that was woken where there was no folder, and failed, is forgotten; or one the user
 *     has stopped or opened since is opened with them. A folder that cannot be looked at is not one that is back.
 * 22. One cannot be opened again: the project that moved is said not to have.
 * 23. The new folder was only added to Tars, no agent in it: it is refused, with nothing the user can do.
 * 26. (8.48) one that runs a chat is named as the agents are, by its orchestrator and its chat, and not as the page names it.
 * 27. (8.49) one at rest with text left in its field is said to work; or with several held back for different reasons, one
 *     reason is said of all.
 * 28. (8.52) what Tars cannot tell, work or text, is said for sure, or in two ways.
 * 16. git is told first, then the move is refused: what it changed stays.
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { createProjectLocate, type LocateAgent, type ProjectLocateDeps } from '../../../electron/services/project-locate';
import type { HeldBack } from '../../../electron/services/agent-sleep';
import type { MoveRequest } from '../../../electron/core/project-move/move';

let home: string;
let from: string;
let to: string;
let fleet: LocateAgent[];
let listed: string[];
let git: string[][];
let done: string[];
/** Why each that runs is held back, when it is not by work. */
let held: Map<string, HeldBack>;
let moves: Array<MoveRequest & { folders: string[]; projects: string[] }>;

const worktree = (name: string) => {
  fs.mkdirSync(path.join(to, '.git', 'worktrees', name), { recursive: true });
  fs.writeFileSync(path.join(to, '.git', 'worktrees', name, 'gitdir'), `${path.join(from, '.worktrees', name, '.git')}\n`);
  fs.mkdirSync(path.join(to, '.worktrees', name), { recursive: true });
  fs.writeFileSync(path.join(to, '.worktrees', name, '.git'), `gitdir: ${path.join(from, '.git', 'worktrees', name)}\n`);
};
const locator = (over: Partial<ProjectLocateDeps> = {}) => createProjectLocate({
  projects: () => listed,
  agents: () => fleet,
  sessionFolders: () => [],
  open: a => ['running', 'open'].includes(a.status),
  working: async list => list.flatMap(a => (a.status === 'running' ? [{ id: a.id, why: held.get(a.id) ?? 'works' as const }] : [])),
  close: async a => { done.push(`close ${a.id}`); fleet.find(x => x.id === a.id)!.status = 'asleep'; },
  reopen: async a => { done.push(`open ${a.id}`); },
  notAProject: folder => (folder === home ? 'it is the home folder itself' : null),
  problem: () => null,
  check: () => null,
  repair: async (folder, worktrees) => { git.push([folder, ...worktrees]); },
  move: (request, folders, projects) => { done.push('move'); moves.push({ ...request, folders, projects }); return { ok: true, conversations: 1 }; },
  ...over,
});
const locate = (over: Partial<ProjectLocateDeps> = {}, params: unknown = { path: from, to }) => locator(over).locate(params);

beforeEach(() => {
  home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'tars-locate-')));
  from = path.join(home, 'projects', 'atlas');
  to = path.join(home, 'code', 'Atlas API');
  fs.mkdirSync(to, { recursive: true });
  listed = [from];
  fleet = [{ id: 'a', name: 'Ana', projectPath: from, status: 'idle' }];
  git = [];
  done = [];
  held = new Map();
  moves = [];
});
afterEach(() => { fs.rmSync(home, { recursive: true, force: true }); });

describe('a project found again', () => {
  it('moves what is kept under its path, and says where it is', async () => {
    expect(await locate()).toEqual({ success: true, path: to });
    expect(moves).toEqual([{ from, to, folders: [], projects: [from] }]);
    expect(git, 'no repository, no git').toEqual([]);
  });

  it('9. takes a last slash off, and nothing that is not a path', async () => {
    expect(await locate({}, { path: `${from}/`, to: `${to}/` })).toMatchObject({ success: true });
    expect(moves[0]).toMatchObject({ from, to });
    for (const params of [undefined, null, {}, { path: from }, { path: 'atlas', to }, { path: from, to: 'code' }, { path: 1, to: 2 }]) {
      expect(await locate({}, params), JSON.stringify(params)).toMatchObject({ success: false, code: 'invalid' });
    }
    expect(moves).toHaveLength(1);
  });

  it('7, 11. tells git where its worktrees are, and every worktree is one whose conversations follow', async () => {
    worktree('fix one');
    fs.mkdirSync(path.join(to, '.claude', 'worktrees', 'old'), { recursive: true });
    fleet[0].worktreePath = path.join(from, '.worktrees', 'ana');
    expect(await locate({ sessionFolders: () => [path.join(from, 'packages', 'api'), path.join(home, 'elsewhere')] })).toMatchObject({ success: true });
    expect(git).toEqual([[to, path.join(to, '.worktrees', 'fix one')]]);
    expect(moves[0].folders.sort()).toEqual([
      path.join(from, '.claude', 'worktrees', 'old'), path.join(from, '.worktrees', 'ana'),
      path.join(from, '.worktrees', 'fix one'), path.join(from, 'packages', 'api'),
    ].sort());
  });

  it('12. by their real path too, when a link led to the project', async () => {
    if (process.platform === 'win32') return;
    worktree('fix');
    fs.symlinkSync(path.join(home, 'projects'), path.join(home, 'link'));
    fs.mkdirSync(path.join(home, 'projects'), { recursive: true });
    const linked = path.join(home, 'link', 'atlas');
    listed = [linked];
    fleet = [{ id: 'a', name: 'Ana', projectPath: linked, worktreePath: path.join(from, '.worktrees', 'fix'), status: 'idle' }];
    expect(await locate({}, { path: linked, to })).toMatchObject({ success: true });
    expect(git).toEqual([[to, path.join(to, '.worktrees', 'fix')]]);
    fleet = [{ id: 'b', name: 'Ben', projectPath: path.join(home, 'other'), worktreePath: path.join(from, '.worktrees', 'fix'), status: 'running' }];
    expect(await locate({}, { path: linked, to })).toMatchObject({ success: false, error: expect.stringMatching(/^Ben is still working/) });
  });

  it('17. once git knows, its worktrees are still the project\'s', async () => {
    const x = path.join(to, 'wt', 'x');
    fs.mkdirSync(x, { recursive: true });
    fs.writeFileSync(path.join(x, '.git'), 'gitdir: x\n');
    fs.mkdirSync(path.join(to, '.git', 'worktrees', 'x'), { recursive: true });
    fs.writeFileSync(path.join(to, '.git', 'worktrees', 'x', 'gitdir'), `${path.join(x, '.git')}\n`);
    expect(await locate()).toMatchObject({ success: true });
    expect(moves[0].folders).toEqual([path.join(from, 'wt', 'x')]);
  });

  it('4. its agents at rest are closed first, and opened again once all has followed', async () => {
    fleet = [
      { id: 'a', name: 'Ana', projectPath: from, status: 'open' }, { id: 'b', name: 'Ben', projectPath: from, status: 'idle' },
      { id: 'w', name: 'Wes', projectPath: path.join(home, 'other'), worktreePath: path.join(from, '.worktrees', 'w'), status: 'open' },
      { id: 'o', name: 'Oz', projectPath: `${from}-hermes`, status: 'open' },
    ];
    expect(await locate()).toMatchObject({ success: true });
    expect(done).toEqual(['close a', 'close w', 'move', 'open a', 'open w']);
  });

  it('22. one that cannot be opened again leaves the project moved', async () => {
    fleet[0].status = 'open';
    expect(await locate({ reopen: async () => { throw new Error('no'); } })).toEqual({ success: true, path: to });
  });

  it('23. to a folder added to Tars, where no agent is', async () => {
    listed = [from, to];
    expect(await locate()).toMatchObject({ success: true });
    expect(moves[0].projects, 'one project, not two').toEqual([from]);
  });

  it('19. a link that leads nowhere any more is a project that moved', async () => {
    if (process.platform === 'win32') return;
    fs.mkdirSync(path.dirname(from), { recursive: true });
    fs.symlinkSync(path.join(home, 'gone'), from);
    expect(await locate()).toMatchObject({ success: true });
  });

  it('13, 14. tells git of a worktree elsewhere, and names it none that is no longer one', async () => {
    worktree('left');
    fs.rmSync(path.join(to, '.worktrees', 'left', '.git'));
    fs.mkdirSync(path.join(to, '.git', 'worktrees', 'far'), { recursive: true });
    fs.writeFileSync(path.join(to, '.git', 'worktrees', 'far', 'gitdir'), `${path.join(home, 'far', '.git')}\n`);
    expect(await locate()).toMatchObject({ success: true });
    expect(git).toEqual([[to]]);
  });

  it('14. nor one that is a repository of its own', async () => {
    worktree('clone');
    fs.rmSync(path.join(to, '.worktrees', 'clone', '.git'));
    fs.mkdirSync(path.join(to, '.worktrees', 'clone', '.git'));
    expect(await locate()).toMatchObject({ success: true });
    expect(git).toEqual([[to]]);
  });
});

describe('what stops it, before anything moves', () => {
  const refused = async (why: RegExp, over: Partial<ProjectLocateDeps> = {}, params?: unknown) => {
    expect(await locate(over, params ?? { path: from, to })).toMatchObject({ success: false, error: expect.stringMatching(why) });
    expect(moves).toEqual([]);
  };

  it('1. its folder is still there', async () => {
    fs.mkdirSync(from, { recursive: true });
    await refused(/atlas is still there\.$/);
    expect(await locate(), 'for the page to look again').toMatchObject({ code: 'there' });
  });
  it('1. it is no project of Tars\'s', async () => {
    await refused(/not a project of Tars/, {}, { path: path.join(home, 'projects', 'other'), to });
  });
  it('2. the new one is no folder, or none a project may be', async () => {
    await refused(/is not a folder\.$/, {}, { path: from, to: path.join(home, 'nowhere') });
    fs.writeFileSync(path.join(home, 'a-file'), '');
    await refused(/is not a folder\.$/, {}, { path: from, to: path.join(home, 'a-file') });
    await refused(/home folder itself/, {}, { path: from, to: home });
  });
  it('3. another project is there, around it, or inside', async () => {
    for (const other of [to, path.dirname(to), path.join(to, 'packages', 'web')]) {
      fleet = [fleet[0], { id: 'b', name: 'Ben', projectPath: other, status: 'idle' }];
      await refused(/already a project of Tars|holds another project|is inside another project/);
    }
    fleet = [fleet[0]];
    listed = [from, path.join(to, 'packages', 'web')];
    await refused(/holds another project/);
  });
  it('3. but one whose name only starts the same is not', async () => {
    fleet.push({ id: 'b', name: 'Ben', projectPath: `${to}-2`, status: 'idle' });
    expect(await locate()).toMatchObject({ success: true });
    expect(moves[0].projects).toEqual([from, `${to}-2`]);
  });
  it('18. Tars has it twice, by a link and by its own path', async () => {
    if (process.platform === 'win32') return;
    fs.mkdirSync(path.join(home, 'projects'), { recursive: true });
    fs.symlinkSync(path.join(home, 'projects'), path.join(home, 'link'));
    const linked = path.join(home, 'link', 'atlas');
    listed = [from, linked];
    await refused(/^Tars has it twice, as .*projects\/atlas and .*link\/atlas\. Remove one of the two first\.$/);
    await refused(/^Tars has it twice/, {}, { path: linked, to });
  });
  it('4. an agent of it is working, by its name', async () => {
    fleet[0].status = 'running';
    await refused(/^Ana is still working\. Stop it first\.$/);
    fleet.push({ id: 'b', name: 'Ben', projectPath: from, status: 'running' });
    await refused(/^Ana and Ben are still working\. Stop them first\.$/);
    fleet.push({ id: 'c', name: 'Cleo', projectPath: from, status: 'running' });
    await refused(/^Ana and 2 more are still working\. Stop them first\.$/);
  });
  it('27, 28. says why each is held back, and only what is known', async () => {
    const one = async (why: HeldBack, says: RegExp) => { held.set('a', why); fleet[0].status = 'running'; await refused(says); };
    await one('text', /^Ana has text left in its field\. Stop it first\.$/);
    await one('unsure', /^Ana may not be finished\. Stop it first\.$/);
    await one('unread', /^Ana may not be finished\. Stop it first\.$/);
    fleet.push({ id: 'b', name: 'Ben', projectPath: from, status: 'running' });
    held.set('a', 'text').set('b', 'text');
    await refused(/^Ana and Ben have text left in their fields\. Stop them first\.$/);
    held.set('a', 'unread').set('b', 'unsure');
    await refused(/^Ana and Ben may not be finished\. Stop them first\.$/);
    held.delete('b');
    await refused(/^Ben is still working\. Ana may not be finished\. Stop them first\.$/);
    held.set('a', 'text');
    await refused(/^Ben is still working\. Ana has text left in its field\. Stop them first\.$/);
  });
  it('26. one that runs a chat is named by its chat', async () => {
    fleet = [{ id: 'r', name: 'Orion · Release notes', chat: 'Release notes', projectPath: from, status: 'running' }];
    await refused(/^Release notes is still working\. Stop it first\.$/);
  });
  it('20. nobody is closed for a move that is refused', async () => {
    worktree('fix');
    fleet = [{ id: 'a', name: 'Ana', projectPath: from, status: 'open' }, { id: 'b', name: 'Ben', projectPath: from, status: 'running' }];
    await refused(/^Ben is still working\. Stop it first\.$/);
    fleet[1].status = 'idle';
    await refused(/^taken\.$/, { check: () => 'taken.' });
    await refused(/^git could not/, { repair: async () => { throw new Error('fatal: no'); } });
    expect(done).toEqual([]);
  });
  it('4. another project\'s may run', async () => {
    fleet.push({ id: 'b', name: 'Ben', projectPath: `${from}-hermes`, status: 'running' });
    expect(await locate()).toMatchObject({ success: true });
  });
  it('5. one starts while git works', async () => {
    worktree('fix');
    await refused(/^Ana is still working/, { repair: async () => { fleet[0].status = 'running'; } });
  });
  it('5. one starts while the others close', async () => {
    fleet = [{ id: 'a', name: 'Ana', projectPath: from, status: 'open' }, { id: 'b', name: 'Ben', projectPath: from, status: 'idle' }];
    await refused(/^Ben is still working\. Stop it first\. Ana is asleep until the folder is found\.$/, {
      close: async a => { fleet.find(x => x.id === a.id)!.status = 'asleep'; fleet[1].status = 'open'; },
    });
    expect(done, 'nor opened where there is no folder').toEqual([]);
  });
  it('8. git could not', async () => {
    worktree('fix');
    await refused(/^git could not find its worktrees again: fatal: no\.$/, { repair: async () => { throw new Error('fatal: no'); } });
  });
  it('15. git\'s own reason, not the command', async () => {
    worktree('fix');
    const err = Object.assign(new Error('Command failed: git -c core.fsmonitor=false worktree repair\nerror: x'), { stderr: 'repair: gitdir incorrect: /a\nerror: unable to locate repository; .git is broken: /b\n' });
    await refused(/^git could not find its worktrees again: error: unable to locate repository; \.git is broken: \/b\.$/, { repair: async () => { throw err; } });
  });
  it('16. what the move would refuse, before git is told anything', async () => {
    worktree('fix');
    await refused(/^Claude Code already keeps/, { check: () => 'Claude Code already keeps conversations there.' });
    expect(git).toEqual([]);
  });
  it('10. the agents or the chats are not read yet', async () => {
    await refused(/^its agents could not be read\.$/, { problem: () => 'its agents could not be read.' });
  });
  it('6. another move is under way', async () => {
    worktree('fix');
    let go: () => void = () => undefined;
    const l = locator({ repair: () => new Promise(resolve => { go = () => resolve(); }) });
    const first = l.locate({ path: from, to });
    expect(await l.locate({ path: from, to })).toMatchObject({ success: false, code: 'busy' });
    go();
    expect(await first).toMatchObject({ success: true });
    expect(moves).toHaveLength(1);
  });
  it('21. the move fails once its agents are closed: they stay asleep, and that is said', async () => {
    fleet = ['a', 'b', 'c'].map((id, i) => ({ id, name: ['Ana', 'Ben', 'Cleo'][i], projectPath: from, status: 'open' }));
    const failing = { move: () => ({ ok: false as const, code: 'failed' as const, error: 'the disk is full. Everything is back as it was.' }) };
    expect(await locate(failing)).toEqual({ success: false, code: 'failed', error: 'the disk is full. Everything is back as it was. Ana and 2 more are asleep until the folder is found.' });
    expect(done).toEqual(['close a', 'close b', 'close c']);
  });
  it('25. those a first try closed are opened by the one that goes through', async () => {
    fleet = ['a', 'b', 'c', 'd'].map((id, i) => ({ id, name: ['Ana', 'Ben', 'Cleo', 'Dan'][i], projectPath: from, status: 'open' }));
    let fails = true;
    const one = locator({ move: () => { done.push('move'); return fails ? { ok: false, code: 'failed', error: 'no.' } : { ok: true, conversations: 1 }; } });
    expect(await one.locate({ path: from, to })).toMatchObject({ code: 'failed' });
    // Ben stopped since, Cleo woken where there was no folder, as its folder found leaves it; Dan opened elsewhere.
    [fleet[1].status, fleet[2].status, fleet[3].status] = ['stopped', 'idle', 'open'];
    fleet[3].projectPath = path.join(home, 'other');
    [fails, done] = [false, []];
    expect(await one.locate({ path: from, to })).toMatchObject({ success: true });
    expect(done).toEqual(['move', 'open a', 'open c']);
  });
  it('25. or by the folder being back', async () => {
    fleet[0].status = 'open';
    const one = locator({ close: async () => { fleet[0].status = 'asleep'; fs.mkdirSync(from, { recursive: true }); } });
    expect(await one.locate({ path: from, to })).toEqual({ success: false, code: 'there', error: `${from} is still there.` });
    expect(done).toEqual(['open a']);
  });
  it('25. or by the folder being back with nobody asking, once', async () => {
    fleet[0].status = 'open';
    const one = locator({ move: () => ({ ok: false, code: 'failed', error: 'no.' }) });
    expect(await one.locate({ path: from, to })).toMatchObject({ code: 'failed' });
    done = [];
    one.lookedAgain();
    expect(done, 'still missing').toEqual([]);
    fs.mkdirSync(from, { recursive: true });
    one.lookedAgain();
    one.lookedAgain();
    expect(done).toEqual(['open a']);
  });
  it('24. one that could not be closed is not said to be asleep', async () => {
    fleet = ['a', 'b'].map((id, i) => ({ id, name: ['Ana', 'Ben'][i], projectPath: from, status: 'open' }));
    await refused(/^Ben is still working\. Stop it first\. Ana is asleep until the folder is found\.$/, {
      close: async a => { if (a.id === 'b') throw new Error('no'); fleet[0].status = 'asleep'; },
    });
  });
  it('10. what the move itself says is said', async () => {
    expect(await locate({ move: () => ({ ok: false, code: 'refused', error: 'Claude Code already keeps conversations there.' }) }))
      .toEqual({ success: false, code: 'refused', error: 'Claude Code already keeps conversations there.' });
  });
});

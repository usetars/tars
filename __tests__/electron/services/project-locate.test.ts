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
 * 5. An agent starts between the question and the move.
 * 6. Two moves at once.
 * 7. The worktrees keep pointing at the old folder: git says "not a git repository" in each.
 * 8. git cannot do it, and the rest moves all the same.
 * 9. A path the window sends is taken as it comes: relative, with a last slash, not text at all.
 * 10. A refusal changes something, or says nothing of why.
 * 11. The worktrees nobody runs an agent in are forgotten: their conversations stay under the old name.
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { createProjectLocate, type LocateAgent, type ProjectLocateDeps } from '../../../electron/services/project-locate';
import type { MoveRequest } from '../../../electron/core/project-move/move';

let home: string;
let from: string;
let to: string;
let fleet: LocateAgent[];
let listed: string[];
let git: string[][];
let moves: Array<MoveRequest & { folders: string[]; others: string[] }>;

const worktree = (name: string) => {
  fs.mkdirSync(path.join(to, '.git', 'worktrees', name), { recursive: true });
  fs.writeFileSync(path.join(to, '.git', 'worktrees', name, 'gitdir'), `${path.join(from, '.worktrees', name, '.git')}\n`);
  fs.mkdirSync(path.join(to, '.worktrees', name), { recursive: true });
};
const locator = (over: Partial<ProjectLocateDeps> = {}) => createProjectLocate({
  projects: () => listed,
  agents: () => fleet,
  sessionFolders: () => [],
  running: a => a.status === 'running',
  notAProject: folder => (folder === home ? 'it is the home folder itself' : null),
  problem: () => null,
  repair: async (folder, worktrees) => { git.push([folder, ...worktrees]); },
  move: (request, folders, others) => { moves.push({ ...request, folders, others }); return { ok: true, conversations: 1 }; },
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
  moves = [];
});
afterEach(() => { fs.rmSync(home, { recursive: true, force: true }); });

describe('a project found again', () => {
  it('moves what is kept under its path, and says where it is', async () => {
    expect(await locate()).toEqual({ success: true, path: to });
    expect(moves).toEqual([{ from, to, folders: [], others: [] }]);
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
});

describe('what stops it, before anything moves', () => {
  const refused = async (why: RegExp, over: Partial<ProjectLocateDeps> = {}, params?: unknown) => {
    expect(await locate(over, params ?? { path: from, to })).toMatchObject({ success: false, error: expect.stringMatching(why) });
    expect(moves).toEqual([]);
  };

  it('1. its folder is still there', async () => {
    fs.mkdirSync(from, { recursive: true });
    await refused(/projects\/atlas is still there\.$/);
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
    listed = [from, to];
    await refused(/already a project of Tars/);
  });
  it('3. but one whose name only starts the same is not', async () => {
    fleet.push({ id: 'b', name: 'Ben', projectPath: `${to}-2`, status: 'idle' });
    expect(await locate()).toMatchObject({ success: true });
    expect(moves[0].others).toEqual([`${to}-2`]);
  });
  it('4. an agent of it is running, by its name', async () => {
    fleet[0].status = 'running';
    await refused(/^Ana is still running\. Stop it first\.$/);
    fleet.push({ id: 'b', name: 'Ben', projectPath: from, status: 'running' });
    await refused(/^Ana and Ben are still running\. Stop them first\.$/);
    fleet.push({ id: 'c', name: 'Cleo', projectPath: from, status: 'running' });
    await refused(/^Ana and 2 more are still running\. Stop them first\.$/);
  });
  it('4. another project\'s may run', async () => {
    fleet.push({ id: 'b', name: 'Ben', projectPath: `${from}-hermes`, status: 'running' });
    expect(await locate()).toMatchObject({ success: true });
  });
  it('5. one starts while git works', async () => {
    worktree('fix');
    await refused(/^Ana is still running/, { repair: async () => { fleet[0].status = 'running'; } });
  });
  it('8. git could not', async () => {
    worktree('fix');
    await refused(/^git could not find its worktrees again: fatal: no\. Nothing was changed\.$/, { repair: async () => { throw new Error('fatal: no'); } });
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
  it('10. what the move itself says is said', async () => {
    expect(await locate({ move: () => ({ ok: false, code: 'refused', error: 'Claude Code already keeps conversations there.' }) }))
      .toEqual({ success: false, code: 'refused', error: 'Claude Code already keeps conversations there.' });
  });
});

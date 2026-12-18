import * as fs from 'fs';
import * as path from 'path';
import { safeGitSync } from '../utils/safe-git';
import { worktreeFolderOf } from '../utils/worktree-path';
import { isUnder, samePath } from '../platform/path-compare';
import { worktreeBeingRemoved } from './agent-remove';
import { gitRefusal } from './chat-slots';
import { cloneDependencies, logDependencies } from '../services/worktree-deps';

/**
 * An agent's own worktree, for the window (agent:create, agent:update and its preview agent:worktree-check) and for
 * update_agent alike (BAC-927, the owner's 2.1.0 of 18/12). The value names a folder under the project's `.worktrees`
 * (utils/worktree-path.ts worktreeFolderOf). Then:
 * - a folder there that is a git checkout's top (a clone the owner made, a worktree) is taken as it is: nothing is
 *   written into it, not even a node_modules;
 * - a folder there that is not (an old `.worktrees/feat` holding others, a link leading out) is refused;
 * - no folder there: a new git worktree is made, on that branch, only when the call says so (`create`). On 2.1.0 a
 *   name that matched no folder made one in the project's own .git without a word, and the owner, who had typed the
 *   name of the clone he made for the agent, a little wrong, got a worktree and a branch he never asked for.
 * The answer says which, so the window can say it in words before a save and update_agent after one.
 */

export type WorktreeRefusalCode = 'worktree_outside' | 'worktree_invalid' | 'worktree_not_checkout' | 'worktree_missing' | 'worktree_busy' | 'worktree_git';

export type WorktreeRefusal = { error: string; code: WorktreeRefusalCode };

/** What a save would do with the value: the folder taken as it is, or none there. Nothing is written to find out. */
export type WorktreeLook =
  | { outcome: 'existing'; worktreePath: string; branchName: string }
  | { outcome: 'missing'; worktreePath: string; branchName: string };

export type SettledWorktree = { outcome: 'existing' | 'created'; worktreePath: string; branchName: string };

const C_LOCALE = { env: { LC_ALL: 'C' } };

/** The folder's own path, its links followed; undefined when it cannot be read. */
function realOf(p: string): string | undefined {
  try {
    return fs.realpathSync.native(p);
  } catch {
    return undefined;
  }
}

/** Read-only: what the value names in the project, and what is there. */
export function lookAtWorktree(projectPath: string, value: string): WorktreeLook | WorktreeRefusal {
  if (typeof value !== 'string') return { code: 'worktree_invalid', error: 'An agent\'s worktree is named by a string: its folder\'s name under .worktrees, or its full path.' };
  const named = worktreeFolderOf(projectPath, value);
  if ('code' in named) return named;
  const { folder, name } = named;
  // A folder git is deleting for an agent just removed would be taken below, and its files go with the removal (BAC-647).
  if (worktreeBeingRemoved(folder)) return { code: 'worktree_busy', error: `The worktree at ${folder} is still being deleted: set it again once it is gone.` };
  let stat: fs.Stats;
  try {
    stat = fs.lstatSync(folder);
  } catch {
    return { outcome: 'missing', worktreePath: folder, branchName: name };
  }
  // A link, or a folder under one, that leads out of the project's .worktrees: its target is where the agent would
  // write, and the name only says where the link is.
  const root = realOf(path.resolve(projectPath, '.worktrees'));
  const real = realOf(folder);
  if (stat.isSymbolicLink() || !root || !real || !isUnder(real, root)) {
    return { code: 'worktree_outside', error: `${folder} leads outside ${path.join(projectPath, '.worktrees')}: an agent's worktree is a folder inside it.` };
  }
  if (!stat.isDirectory()) return { code: 'worktree_not_checkout', error: `${folder} is a file, not a folder.` };
  // A git checkout's top: git names this very folder. An old folder holding others (`.worktrees/feat`) is inside the
  // project's own checkout, whose top is the project.
  let top: string | undefined;
  try {
    top = realOf(safeGitSync(folder, ['rev-parse', '--show-toplevel'], C_LOCALE).trim());
  } catch {
    top = undefined;
  }
  if (!top || !samePath(top, real)) {
    return {
      code: 'worktree_not_checkout',
      error: `${folder} is a folder, but not a git checkout of its own (a clone or a worktree): Tars does not hand an agent a folder like this one. Name the clone or the worktree itself.`,
    };
  }
  let branch = '';
  try {
    branch = safeGitSync(folder, ['rev-parse', '--abbrev-ref', 'HEAD'], C_LOCALE).trim();
  } catch {
    branch = '';
  }
  // Detached, or a checkout with no commit yet: the folder's name stands for it, as the record's note.
  return { outcome: 'existing', worktreePath: folder, branchName: branch && branch !== 'HEAD' ? branch : name };
}

/**
 * The worktree a save sets: the folder there, taken as it is, or, with `create`, a new git worktree on that branch.
 * Refused, nothing is written.
 */
export async function settleWorktree(projectPath: string, value: string, opts: { create?: boolean } = {}): Promise<SettledWorktree | WorktreeRefusal> {
  const look = lookAtWorktree(projectPath, value);
  if ('code' in look) return look;
  if (look.outcome === 'existing') return look;
  const { worktreePath, branchName } = look;
  if (!opts.create) {
    return {
      code: 'worktree_missing',
      error: `There is no folder ${worktreePath}, so nothing was set and nothing was made. To take a clone or a worktree that exists, name its folder under .worktrees exactly. To make a new git worktree there, on the branch ${branchName}, ask again with create.`,
    };
  }
  try {
    fs.mkdirSync(path.join(projectPath, '.worktrees'), { recursive: true });
    // argv, not a shell string, in the C locale: gitRefusal reads git's "fatal:". An existing branch is checked out
    // there, a new one is made: only the add that applies runs, so a refusal is git's reason for it.
    const git = (args: string[]) => safeGitSync(projectPath, args, C_LOCALE);
    let exists = true;
    try { git(['rev-parse', '--verify', '--quiet', `refs/heads/${branchName}`]); } catch { exists = false; }
    git(exists ? ['worktree', 'add', worktreePath, branchName] : ['worktree', 'add', '-b', branchName, worktreePath]);
    // Its dependencies, cloned from the project's where they were installed for this lock (JeanBrasse's choice 17,
    // 05/10): only into a worktree Tars has just made, never a folder it took.
    await logDependencies(worktreePath, await cloneDependencies(projectPath, worktreePath));
    return { outcome: 'created', worktreePath, branchName };
  } catch (err) {
    console.error('Failed to create an agent worktree:', err);
    const stderr = String((err as { stderr?: unknown }).stderr ?? '').trim();
    return { code: 'worktree_git', error: `The worktree could not be made: ${stderr ? gitRefusal(stderr) : (err as Error).message}` };
  }
}

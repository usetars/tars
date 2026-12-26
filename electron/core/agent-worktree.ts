import * as fs from 'fs';
import * as path from 'path';
import { safeGit, safeGitSync } from '../utils/safe-git';
import { worktreeFolderOf } from '../utils/worktree-path';
import { isUnder, samePath } from '../platform/path-compare';
import { worktreeBeingRemoved } from './worktree-removing';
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

/** What git says there, while the rest of Tars runs; undefined when it cannot say. */
async function askGit(folder: string, args: string[]): Promise<string | undefined> {
  try {
    return (await safeGit(folder, args, C_LOCALE)).stdout.trim();
  } catch {
    return undefined;
  }
}

/** Read-only: what the value names in the project, and what is there. */
export async function lookAtWorktree(projectPath: string, value: string): Promise<WorktreeLook | WorktreeRefusal> {
  return (await lookWithBranch(projectPath, value)).look;
}

/** The same, and the branch a checkout there is on: none when detached or unread. */
async function lookWithBranch(projectPath: string, value: string): Promise<{ look: WorktreeLook | WorktreeRefusal; branch?: string }> {
  if (typeof value !== 'string') return { look: { code: 'worktree_invalid', error: 'An agent\'s worktree is named by a string: its folder\'s name under .worktrees, or its full path.' } };
  const named = worktreeFolderOf(projectPath, value);
  if ('code' in named) return { look: named };
  const { folder, name } = named;
  // A folder git is deleting for an agent just removed would be taken below, and its files go with the removal (BAC-647).
  const busy = (): { look: WorktreeRefusal } => ({ look: { code: 'worktree_busy', error: `The worktree at ${folder} is still being deleted: try again once it is gone.` } });
  if (worktreeBeingRemoved(folder)) return busy();
  let stat: fs.Stats;
  try {
    stat = fs.lstatSync(folder);
  } catch {
    return { look: { outcome: 'missing', worktreePath: folder, branchName: name } };
  }
  // A link, or a folder under one, that leads out of the project's .worktrees: its target is where the agent would
  // write, and the name only says where the link is.
  const root = realOf(path.resolve(projectPath, '.worktrees'));
  const real = realOf(folder);
  if (stat.isSymbolicLink() || !root || !real || !isUnder(real, root)) {
    return { look: { code: 'worktree_outside', error: `${folder} leads outside ${path.join(projectPath, '.worktrees')}: an agent's worktree is a folder inside it.` } };
  }
  if (!stat.isDirectory()) return { look: { code: 'worktree_not_checkout', error: `${folder} is a file, not a folder.` } };
  // A git checkout's top: git names this very folder. An old folder holding others (`.worktrees/feat`) is inside the
  // project's own checkout, whose top is the project.
  const said = await askGit(folder, ['rev-parse', '--show-toplevel']);
  const top = said ? realOf(said) : undefined;
  if (!top || !samePath(top, real)) {
    return {
      look: {
        code: 'worktree_not_checkout',
        error: `${folder} is a folder, but not a git checkout of its own (a clone or a worktree): Tars does not hand an agent a folder like this one. Name the clone or the worktree itself.`,
      },
    };
  }
  const head = await askGit(folder, ['rev-parse', '--abbrev-ref', 'HEAD']);
  const branch = head && head !== 'HEAD' ? head : undefined;
  // Asked again: its removal may have begun while git answered.
  if (worktreeBeingRemoved(folder)) return busy();
  // As the disk spells it: on a Mac's disk, which ignores case, a name typed in another case is the same folder, and
  // the record, which samePath compares by case there, must say it the one way (the Audit's Low 1 on #952).
  const spelled = path.join(path.resolve(projectPath, '.worktrees'), path.relative(root, real));
  // Detached, or a checkout with no commit yet: the folder's name stands for it, as the record's note.
  return { look: { outcome: 'existing', worktreePath: spelled, branchName: branch ?? name }, branch };
}

/**
 * The worktree a save sets: the folder there, taken as it is, or, with `create`, a new git worktree on that branch.
 * Refused, nothing is written.
 */
export async function settleWorktree(projectPath: string, value: string, opts: { create?: boolean } = {}): Promise<SettledWorktree | WorktreeRefusal> {
  const look = await lookAtWorktree(projectPath, value);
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

/** A folder of a project's .worktrees, as the window's worktree field offers it (agent:worktree-folders). */
export interface WorktreeFolder {
  /** Its name under .worktrees, which the field and update_agent take as it is. */
  name: string;
  worktreePath: string;
  /**
   * worktree: a git worktree of the project's own repository; clone: a checkout with a .git of its own; folder: a
   * plain folder, no checkout of its own (refused as an agent's worktree, worktree_not_checkout); link: a link,
   * refused (worktree_outside).
   */
  kind: 'worktree' | 'clone' | 'folder' | 'link';
  /** The branch it is on (a worktree or a clone); absent when detached or unread. */
  branch?: string;
  /** The agents that have it as their worktree, by id. */
  usedBy: string[];
}

/** Whether a folder holds folders and nothing else (names starting with a dot aside). */
function holdsFoldersOnly(folder: string): boolean {
  try {
    return fs.readdirSync(folder, { withFileTypes: true }).every(e => e.name.startsWith('.') || e.isDirectory());
  } catch {
    return false;
  }
}

/** How deep a name under .worktrees goes (feat/x is 2): beyond, nothing is listed. */
const LIST_DEPTH = 3;

/**
 * The folders of a project's .worktrees, for the window to offer before a save, and for the route: each checkout's
 * top (a worktree of the project's repository, or a clone) with its branch, each plain folder on the way to them, and
 * each link. Never inside a checkout; names starting with a dot (Tars's own lock and log) are left out. Read only.
 */
export async function listWorktreeFolders(projectPath: string, agentsInProject: Array<{ id: string; worktreePath?: string }> = []): Promise<WorktreeFolder[]> {
  const root = path.resolve(projectPath, '.worktrees');
  if (!fs.existsSync(root)) return [];
  // The project's own worktrees, with their branches, in one git call.
  const ofProject = new Map<string, string | undefined>();
  // No repository there: every checkout is a clone or a folder.
  const listed = await askGit(projectPath, ['worktree', 'list', '--porcelain']) ?? '';
  let at: string | undefined;
  for (const line of listed.split('\n')) {
    if (line.startsWith('worktree ')) {
      at = realOf(line.slice('worktree '.length).trim());
      if (at) ofProject.set(at, undefined);
    } else if (line.startsWith('branch ') && at) {
      ofProject.set(at, line.slice('branch '.length).trim().replace(/^refs\/heads\//, ''));
    }
  }
  const found: WorktreeFolder[] = [];
  const usedBy = (folder: string) => agentsInProject.filter(a => a.worktreePath && samePath(a.worktreePath, folder)).map(a => a.id);
  const walk = async (dir: string, depth: number): Promise<void> => {
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name))) {
      if (entry.name.startsWith('.')) continue;
      const folder = path.join(dir, entry.name);
      const name = path.relative(root, folder).split(path.sep).join('/');
      if (entry.isSymbolicLink()) {
        found.push({ name, worktreePath: folder, kind: 'link', usedBy: usedBy(folder) });
        continue;
      }
      if (!entry.isDirectory()) continue;
      const real = realOf(folder);
      if (real && ofProject.has(real)) {
        const branch = ofProject.get(real);
        found.push({ name, worktreePath: folder, kind: 'worktree', ...(branch ? { branch } : {}), usedBy: usedBy(folder) });
        continue;
      }
      // A checkout's top that is not one of the project's worktrees: a clone (its own .git folder), or a worktree of
      // another repository (a .git file).
      const { look, branch } = await lookWithBranch(projectPath, folder);
      if ('outcome' in look && look.outcome === 'existing') {
        let ownGit = false;
        try { ownGit = fs.lstatSync(path.join(folder, '.git')).isDirectory(); } catch { ownGit = false; }
        found.push({ name, worktreePath: folder, kind: ownGit ? 'clone' : 'worktree', ...(branch ? { branch } : {}), usedBy: usedBy(folder) });
        continue;
      }
      found.push({ name, worktreePath: folder, kind: 'folder', usedBy: usedBy(folder) });
      // Down only through a folder that holds folders alone (feat/ holding feat/x): one with files of its own is an old
      // copy, whose every subfolder would be read and listed (the Audit's Low 3 on #952).
      if (depth < LIST_DEPTH && holdsFoldersOnly(folder)) await walk(folder, depth + 1);
    }
  };
  await walk(root, 1);
  return found;
}

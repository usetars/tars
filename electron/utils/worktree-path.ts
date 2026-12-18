import * as path from 'path';
import { isUnsafePathSegment } from '../platform/windows-names';
import { isUnder } from '../platform/path-compare';

/**
 * Where an agent's git worktree is allowed to live.
 *
 * A branch name reaches here from the new-agent form, from the edit form, and
 * from a template - and templates can be imported from a file, so this is not
 * only the user's own typing.
 *
 * The old check was `/^[a-zA-Z0-9._\-\/]+$/`, which admits both `.` and `/`
 * and therefore admits `..` and `../../..`. `path.join(project, '.worktrees',
 * branch)` then resolved outside the project; when that path happened to
 * exist, the caller took the `worktree already exists, reusing it` branch,
 * never invoked git at all, and spawned the agent with its cwd there.
 * `../../../etc` was enough.
 *
 * git's own rules (git check-ref-format) forbid `..`, a leading or trailing
 * `/`, a trailing `.lock`, and `@{`; matching them keeps us from generating
 * commands git would reject anyway.
 */
const BRANCH_SHAPE = /^[A-Za-z0-9][A-Za-z0-9._/-]*$/;

/**
 * On Windows, also no segment Win32 would rewrite: a device name (`feat/nul`
 * opens NUL) or a trailing dot or space (`a./b` is the folder `a/b` to git and
 * Explorer). See platform/windows-names.ts.
 */
export function isValidBranchName(branch: string, platform: NodeJS.Platform = process.platform): boolean {
  if (!branch || branch.length > 200) return false;
  if (!BRANCH_SHAPE.test(branch)) return false;
  if (branch.includes('..')) return false;
  if (branch.includes('//')) return false;
  if (branch.endsWith('/') || branch.endsWith('.') || branch.endsWith('.lock')) return false;
  if (branch.includes('@{')) return false;
  if (branch.split('/').some(segment => isUnsafePathSegment(segment, platform))) return false;
  return true;
}

/**
 * Resolve the worktree directory for a branch, or undefined if the branch name
 * is not usable or the result would land outside the project's `.worktrees`.
 *
 * The containment check is done on resolved paths rather than on the string,
 * so it holds even if the shape check above is ever loosened.
 */
export function resolveWorktreePath(projectPath: string, branch: string): string | undefined {
  if (!isValidBranchName(branch)) return undefined;

  const root = path.resolve(projectPath, '.worktrees');
  const candidate = path.resolve(root, branch);

  if (candidate !== root && !candidate.startsWith(root + path.sep)) return undefined;
  return candidate;
}

export type WorktreeValueRefusal = { code: 'worktree_outside' | 'worktree_invalid'; error: string };

/**
 * The folder an agent's worktree setting names (BAC-927): a branch name or a folder's name under the project's
 * `.worktrees`, or an absolute path inside it, as the owner pastes the clone he made; trimmed. Or why not, before
 * anything is read on disk: a value that leaves `.worktrees` (`..`, an absolute path elsewhere, `.worktrees` itself),
 * or a name git or a shell would read otherwise. What is on disk there (a link pointing out, a folder that is no
 * checkout) is core/agent-worktree.ts's to read.
 */
export function worktreeFolderOf(projectPath: string, value: string): { folder: string; name: string } | WorktreeValueRefusal {
  const outside = (): WorktreeValueRefusal => ({
    code: 'worktree_outside',
    error: `An agent's worktree is a folder inside ${path.join(projectPath, '.worktrees')}, named by its name there or its full path: ${JSON.stringify(value.trim())} is not.`,
  });
  const v = value.trim();
  const root = path.resolve(projectPath, '.worktrees');
  let name = v;
  if (path.isAbsolute(v)) {
    const abs = path.resolve(v);
    if (!isUnder(abs, root)) return outside();
    name = path.relative(root, abs).split(path.sep).join('/');
  } else if (v.split(/[\\/]/).includes('..')) {
    return outside();
  }
  if (!isValidBranchName(name)) {
    return {
      code: 'worktree_invalid',
      error: `${JSON.stringify(v)} is not a name a worktree can have: letters, digits, . _ - and /, starting with a letter or a digit, with no space, no .. and no / at its end.`,
    };
  }
  const folder = resolveWorktreePath(projectPath, name);
  return folder ? { folder, name } : outside();
}

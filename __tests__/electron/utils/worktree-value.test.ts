import { describe, it, expect } from 'vitest';
import * as path from 'path';
import { worktreeFolderOf } from '../../../electron/utils/worktree-path';

/**
 * worktreeFolderOf: the folder an agent's worktree setting names, a branch name or a folder's name under the project's
 * `.worktrees` (BAC-927), or an absolute path inside it, as the owner pastes it; or why not, before anything is read
 * on disk. Written before the code. The ways it can fail:
 * 1. `..` or an absolute path elsewhere lands outside `.worktrees` and is taken: must be worktree_outside.
 * 2. `.worktrees` itself, or the project, named by an absolute path, is taken as a worktree: worktree_outside.
 * 3. An absolute path inside `.worktrees` is refused, though it names the clone the owner made: must be taken, as the
 *    name relative to `.worktrees`.
 * 4. A name git would refuse, or a shell would read (a space, `;`), is passed on: worktree_invalid.
 * 5. Spaces around a pasted value make another folder: trimmed.
 * 6. An empty value names `.worktrees` itself: worktree_invalid.
 * 7. A path that starts with `.worktrees` as a string but is a sibling (`.worktrees-old/x`) is taken: worktree_outside.
 */

const PROJECT = path.resolve('/Users/someone/proj');
const ROOT = path.join(PROJECT, '.worktrees');

describe('worktreeFolderOf', () => {
  it('names the folder under .worktrees of a branch or folder name', () => {
    expect(worktreeFolderOf(PROJECT, 'Tars-Backend-8-tars')).toEqual({ folder: path.join(ROOT, 'Tars-Backend-8-tars'), name: 'Tars-Backend-8-tars' });
    expect(worktreeFolderOf(PROJECT, 'feat/backend-8')).toEqual({ folder: path.join(ROOT, 'feat', 'backend-8'), name: 'feat/backend-8' });
  });

  it('takes an absolute path inside .worktrees as its name there (3)', () => {
    expect(worktreeFolderOf(PROJECT, path.join(ROOT, 'Tars-Backend-8-tars'))).toEqual({ folder: path.join(ROOT, 'Tars-Backend-8-tars'), name: 'Tars-Backend-8-tars' });
    expect(worktreeFolderOf(PROJECT, path.join(ROOT, 'feat', 'x'))).toEqual({ folder: path.join(ROOT, 'feat', 'x'), name: 'feat/x' });
  });

  it('trims a pasted value (5)', () => {
    expect(worktreeFolderOf(PROJECT, '  Tars-Backend-2-tars \n')).toEqual({ folder: path.join(ROOT, 'Tars-Backend-2-tars'), name: 'Tars-Backend-2-tars' });
  });

  it('refuses what leaves .worktrees (1, 2, 7)', () => {
    for (const out of ['../..', '../../etc', 'a/../../x', path.resolve('/tmp/elsewhere'), PROJECT, ROOT, `${ROOT}-old${path.sep}x`, path.join(PROJECT, 'src')]) {
      expect(worktreeFolderOf(PROJECT, out), out).toMatchObject({ code: 'worktree_outside' });
    }
  });

  it('refuses a name git or a shell would read otherwise, and an empty one (4, 6)', () => {
    for (const bad of ['', '   ', 'a b', 'a;b', 'a$(id)', 'x.lock', '-dash', 'trailing/']) {
      expect(worktreeFolderOf(PROJECT, bad), JSON.stringify(bad)).toMatchObject({ code: 'worktree_invalid' });
    }
  });
});

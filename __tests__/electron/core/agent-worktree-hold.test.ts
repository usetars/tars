import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { execFileSync } from 'child_process';
import { listWorktreeFolders, lookAtWorktree, settleWorktree } from '../../../electron/core/agent-worktree';
import { markRemoving } from '../../../electron/core/worktree-removing';
import { HOLD_MAX_MS, longestHold } from '../../setup/longest-hold';

/**
 * The folders of a project's .worktrees, and what one of them is, are asked of git while the rest of Tars runs
 * (BAC-1241): git is asked twice per clone, and answers late on a busy machine.
 *
 * How it fails, written before the code:
 * 1. git is waited for with the main process kept, once per clone.
 * 2. The list says something else than it did: a worktree, a clone, a plain folder, a link or a branch is lost, a
 *    checkout on no branch is given one, or the order changes.
 * 3. A folder whose removal begins while git answers is handed to an agent.
 * Each git here takes 100 ms more, so the measure does not depend on the machine's.
 */

const REASON = 'the late git is a #!/bin/sh script; the calls are the same on Windows';
let base: string;
let project: string;
let pathWas: string | undefined;
const git = (cwd: string, ...args: string[]) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.com', '-c', 'commit.gpgSign=false', ...args], { cwd, stdio: 'pipe' });
const at = (...names: string[]) => path.join(project, '.worktrees', ...names);

beforeEach(() => {
  base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'tars-worktree-hold-')));
  project = path.join(base, 'project');
  fs.mkdirSync(project);
  git(project, 'init', '-q', '-b', 'main');
  git(project, 'commit', '-q', '--allow-empty', '-m', 'one');
  git(project, 'worktree', 'add', '-q', '-b', 'side', at('side'));
  for (const name of ['clone-a', 'clone-b', 'clone-c']) git(base, 'clone', '-q', project, at(name));
  git(at('clone-c'), 'checkout', '-q', '--detach');
  fs.mkdirSync(at('feat'));
  git(base, 'clone', '-q', '-b', 'main', project, at('feat', 'x'));
  fs.symlinkSync(project, at('link'));
  pathWas = process.env.PATH;
});
afterEach(() => {
  process.env.PATH = pathWas;
  fs.rmSync(base, { recursive: true, force: true });
});

/** From now on, each git answers 100 ms late. */
function lateGit(): void {
  const real = (pathWas ?? '').split(path.delimiter).map(dir => path.join(dir, 'git')).find(file => fs.existsSync(file))!;
  const bin = path.join(base, 'bin');
  fs.mkdirSync(bin);
  fs.writeFileSync(path.join(bin, 'git'), `#!/bin/sh\nsleep 0.1\nexec '${real}' "$@"\n`, { mode: 0o755 });
  process.env.PATH = `${bin}${path.delimiter}${pathWas ?? ''}`;
}

describe.skipIf(process.platform === 'win32')(`a project's worktree folders (not on Windows: ${REASON})`, () => {
  it('1 and 2. are listed without keeping the main process, and are the same', async () => {
    lateGit();
    let folders: Awaited<ReturnType<typeof listWorktreeFolders>> = [];
    expect(await longestHold(async () => { folders = await listWorktreeFolders(project, [{ id: 'a', worktreePath: at('clone-a') }]); })).toBeLessThan(HOLD_MAX_MS);
    expect(folders.map(f => [f.name, f.kind, f.branch, f.usedBy])).toEqual([
      ['clone-a', 'clone', 'main', ['a']],
      ['clone-b', 'clone', 'main', []],
      ['clone-c', 'clone', undefined, []],
      ['feat', 'folder', undefined, []],
      ['feat/x', 'clone', 'main', []],
      ['link', 'link', undefined, []],
      ['side', 'worktree', 'side', []],
    ]);
  }, 30_000);

  it('2. one looked at says what it is', async () => {
    expect(await lookAtWorktree(project, 'clone-a')).toEqual({ outcome: 'existing', worktreePath: at('clone-a'), branchName: 'main' });
    expect(await lookAtWorktree(project, 'clone-c')).toEqual({ outcome: 'existing', worktreePath: at('clone-c'), branchName: 'clone-c' });
    expect(await lookAtWorktree(project, 'none')).toEqual({ outcome: 'missing', worktreePath: at('none'), branchName: 'none' });
    expect(await lookAtWorktree(project, 'feat')).toMatchObject({ code: 'worktree_not_checkout' });
  }, 30_000);

  it('3. one whose removal begins while git answers is not handed over', async () => {
    lateGit();
    const settled = settleWorktree(project, 'clone-a');
    const done = markRemoving(at('clone-a'));
    try {
      expect(await settled).toMatchObject({ code: 'worktree_busy' });
    } finally {
      done();
    }
  }, 30_000);
});

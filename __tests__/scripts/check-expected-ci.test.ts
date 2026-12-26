import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { execFileSync, spawnSync } from 'node:child_process';

/**
 * `npm run check:expected-ci`, run in throwaway repositories and never on this one: a commit that says
 * `Expected-CI: red` is a witness, and is not merged.
 *
 * How it can fail, written before the script (25/12):
 * 1. The last commit carries the line and the check passes.
 * 2. The line is read otherwise than the CI watch reads it (EXPECTED_LINE, electron/services/ci-watch.ts): the red is
 *    silenced there and passes here, or a sentence that only names the line fails here.
 * 3. The line of an older commit, repaired since, fails.
 * 4. Nothing could be read and it passes: no repository, no commit, an unknown commit, a file that is missing, empty,
 *    cut after its first line or with no commit named in it, or the CI watch's rule not found.
 * 5. The tree is a copy inside another repository, and that repository's last commit is the one read.
 * 6. A mistyped option is ignored, and the check passes on something else than what was asked.
 * 7. It does not say which commit it read, so nobody can compare it with the head under the gate.
 * 8. A message file with CRLF or CR line endings hides the witness line and passes.
 */

const ROOT = path.join(__dirname, '../..');
const RULE = path.join('electron', 'services', 'ci-watch.ts');
const SHA = 'a'.repeat(40);
const made: string[] = [];
let dir: string;

/** Without git's own variables, so the throwaway repository is the one git sees. */
const env = Object.fromEntries(Object.entries(process.env).filter(([name]) => !name.startsWith('GIT_')));
const git = (cwd: string, ...args: string[]) =>
  execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.invalid', '-c', 'commit.gpgsign=false', ...args], { cwd, env, encoding: 'utf8' }).trim();
const commit = (message: string, cwd = dir) => { git(cwd, 'commit', '-q', '--allow-empty', '-m', message); return git(cwd, 'rev-parse', 'HEAD'); };

/** A tree with the script and the CI watch's source, and no repository. */
function tree(at = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'tars expected ci-')))): string {
  made.push(at);
  for (const file of [path.join('scripts', 'check-expected-ci.mjs'), RULE]) {
    fs.mkdirSync(path.dirname(path.join(at, file)), { recursive: true });
    fs.copyFileSync(path.join(ROOT, file), path.join(at, file));
  }
  return at;
}
function check(args: string[] = [], cwd = dir) {
  const r = spawnSync(process.execPath, [path.join(cwd, 'scripts', 'check-expected-ci.mjs'), ...args], { cwd, env, encoding: 'utf8' });
  return { code: r.status, said: `${r.stdout}${r.stderr}` };
}
const saved = (text: string) => { const file = path.join(dir, 'message.txt'); fs.writeFileSync(file, text); return ['--message', file]; };

beforeEach(() => { dir = tree(); git(dir, 'init', '-q', '-b', 'main'); });
afterAll(() => { for (const at of made) fs.rmSync(at, { recursive: true, force: true }); });

describe('check:expected-ci', () => {
  // Each message, and what the CI watch's rule makes of it.
  it.each([
    ['the line, last', 'a witness\n\nExpected-CI: red', 1],
    ['the line, among others', 'a witness\n\nExpected-CI: red\nCo-Authored-By: t <t@example.invalid>', 1],
    ['in another case, with more spaces', 'a witness\n\nexpected-ci:   RED  ', 1],
    ['with no space', 'a witness\n\nExpected-CI:red', 1],
    ['no line', 'a change', 0],
    ['a sentence that names it', 'say what "Expected-CI: red" does', 0],
    ['another value', 'a change\n\nExpected-CI: green', 0],
    ['more after it', 'a change\n\nExpected-CI: red for now', 0],
  ])('1, 2, 7. %s, from git and from a file', (_name, message, code) => {
    const head = commit(message);
    for (const args of [[], saved(`${head}\n${message}\n`)]) {
      const r = check(args);
      expect(r, args.join(' ')).toMatchObject({ code });
      expect(r.said).toContain(head);
    }
  });

  it('3. reads the last commit only, or the one asked for', () => {
    const witness = commit('a witness\n\nExpected-CI: red');
    commit('repaired');
    expect(check().code).toBe(0);
    expect(check(['--commit', witness]).code).toBe(1);
  });

  it.each([['Windows CRLF', '\r\n'], ['CR', '\r']])('8. a message file with %s line endings still finds the witness line', (_name, eol) => {
    const head = SHA;
    const r = check(saved(`${head}${eol}${eol}a witness${eol}${eol}Expected-CI: red${eol}`));
    expect(r).toMatchObject({ code: 1 });
    expect(r.said).toContain(head);
  });

  it('4. no commit yet, an unknown one, or no repository: not checked', () => {
    expect(check()).toMatchObject({ code: 2, said: expect.stringContaining('NOT CHECKED') });
    commit('a change');
    expect(check(['--commit', SHA])).toMatchObject({ code: 2, said: expect.stringContaining('NOT CHECKED') });
    expect(check([], tree())).toMatchObject({ code: 2, said: expect.stringContaining('NOT CHECKED') });
  });

  it.each([
    ['empty', ''], ['only the commit', `${SHA}\n`], ['only the commit, then blank lines', `${SHA}\n\n  \n`],
    ['a message with no commit', 'a change\n'], ['a short commit', `${SHA.slice(0, 10)}\na change\n`],
  ])('4. a file that is %s: not checked', (_name, text) => {
    expect(check(saved(text))).toMatchObject({ code: 2, said: expect.stringContaining('NOT CHECKED') });
  });

  it('4. a file that is not there, or the rule not found in the CI watch: not checked', () => {
    commit('a change');
    expect(check(['--message', path.join(dir, 'gone.txt')]).code).toBe(2);
    fs.writeFileSync(path.join(dir, RULE), 'export {};\n');
    expect(check()).toMatchObject({ code: 2, said: expect.stringContaining('NOT CHECKED') });
    fs.rmSync(path.join(dir, RULE));
    expect(check().code).toBe(2);
  });

  it('5. a copy inside another repository does not read that one\'s commit', () => {
    commit('a change');
    const copy = tree(path.join(dir, 'copy'));
    expect(check([], copy)).toMatchObject({ code: 2, said: expect.stringContaining('NOT CHECKED') });
  });

  it.each([[['--mesage', 'x']], [['--message']], [['--commit']], [['HEAD']], [['--commit', 'HEAD', '--message', 'x']], [['--commit', '--all']]])('6. %j: not checked', (args) => {
    commit('a change');
    expect(check(args)).toMatchObject({ code: 2, said: expect.stringContaining('NOT CHECKED') });
  });
});

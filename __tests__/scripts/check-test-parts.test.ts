import { describe, it, expect, afterAll } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { spawnSync } from 'node:child_process';

/**
 * scripts/check-test-parts.mjs: CI runs the unit tests in parts, one machine each, and this check says whether the
 * parts together played every test file of the repository, once. Run on throwaway repositories and reports, never on
 * the repository's own.
 *
 * How it can fail, written before the script (2026-12-25):
 *  1. Every part is there and green, every file played once, and it is refused; or it passes without saying how much
 *     it read.
 *  2. A part left no report (its machine was stopped, its job skipped or cancelled) and it passes.
 *  3. A test file of the repository was played by no part and it passes: a list written by hand would hide it.
 *  4. A file was played by two parts and it passes.
 *  5. A report cut in the middle, or that is not a vitest report, is read as an empty or a green one.
 *  6. A part that played no file at all passes.
 *  7. A part whose tests ended red passes: a failed test, or vitest ending in error with every test green (an
 *     unhandled rejection), which its report does not say. How the step ended is kept beside the report for that.
 *  8. How a part ended is not known, and it passes.
 *  9. A report beyond the number of parts expected is ignored: the workflow and the check no longer agree.
 * 10. A file played that the repository does not hold is ignored: vitest's include and this check no longer agree.
 * 11. A report made on Windows (D:/a/..., or backslashes) is matched with no file of the repository.
 * 12. The two systems' reports are mixed: a file missing on one is found in the other's.
 * 13. It is asked for no part, or for something that is not a number, and passes having checked nothing.
 */

const SCRIPT = path.join(__dirname, '../../scripts/check-test-parts.mjs');
const made: string[] = [];

afterAll(() => {
  for (const dir of made) fs.rmSync(dir, { recursive: true, force: true });
});

const FILES = ['__tests__/a.test.ts', '__tests__/lib/b.test.tsx', '__tests__/lib/c.test.ts'];

/** A repository holding these test files, a helper that is no test, and the script where it sits. */
function repo(files = FILES): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'tars-test-parts-'));
  made.push(root);
  for (const file of [...files, '__tests__/lib/helper.ts', 'src/not-a-test.ts']) {
    fs.mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
    fs.writeFileSync(path.join(root, file), '');
  }
  fs.mkdirSync(path.join(root, 'scripts'));
  fs.copyFileSync(SCRIPT, path.join(root, 'scripts', 'check-test-parts.mjs'));
  for (const args of [['init', '-q'], ['add', '.']]) {
    const r = spawnSync('git', args, { cwd: root, encoding: 'utf8' });
    if (r.status !== 0) throw new Error(`git ${args.join(' ')}: ${r.stderr}`);
  }
  fs.mkdirSync(path.join(root, 'reports'));
  return root;
}

/** What vitest's json reporter writes for these files, as far as the check reads it. */
function report(files: string[], { failed = [] as string[], at = '/home/runner/work/tars/tars/' } = {}) {
  return JSON.stringify({
    numTotalTests: files.length * 2, numPassedTests: files.length * 2 - failed.length, numPendingTests: 0,
    success: failed.length === 0,
    testResults: files.map((file) => ({ name: at + file, status: failed.includes(file) ? 'failed' : 'passed', assertionResults: [] })),
  });
}

function part(root: string, n: number, content: string, { ended = 'success' as string | null, system = 'linux' } = {}) {
  fs.writeFileSync(path.join(root, 'reports', `vitest-${system}-${n}.json`), content);
  if (ended !== null) fs.writeFileSync(path.join(root, 'reports', `vitest-${system}-${n}.outcome`), `${ended}\n`);
}

function check(root: string, args = ['reports', 'linux', '2']) {
  const r = spawnSync(process.execPath, [path.join(root, 'scripts', 'check-test-parts.mjs'), ...args], { cwd: root, encoding: 'utf8' });
  return { status: r.status, out: `${r.stdout}${r.stderr}` };
}

describe('check-test-parts', () => {
  it('1. passes when the parts played every file once, and says how many it read', () => {
    const root = repo();
    part(root, 1, report([FILES[0], FILES[2]]));
    part(root, 2, report([FILES[1]]));

    const r = check(root);

    expect(r.status, r.out).toBe(0);
    expect(r.out).toContain('3 test files');
    expect(r.out).toContain('2 parts');
    expect(r.out).toContain('6 tests');
  });

  it('2. refuses a part that left no report, and names it', () => {
    const root = repo();
    // The other part played everything: only the missing report can make it red.
    part(root, 1, report(FILES));

    const r = check(root);

    expect(r.status, r.out).toBe(1);
    expect(r.out).toContain('part 2 left no report');
  });

  it.each<[string, (root: string) => void]>([
    ['the folder is empty', () => {}],
    ['there is no folder', (root: string) => fs.rmdirSync(path.join(root, 'reports'))],
    ['only the other system left reports', (root: string) => part(root, 1, report(FILES), { system: 'windows' })],
  ])('2. refuses when no part left anything: %s', (_what, leave) => {
    const root = repo();
    leave(root);

    const r = check(root);

    expect(r.status, r.out).toBe(1);
    expect(r.out).toContain('part 1 left no report');
    expect(r.out).toContain('part 2 left no report');
  });

  it('3. refuses a file of the repository no part played, and names it', () => {
    const root = repo();
    part(root, 1, report([FILES[0]]));
    part(root, 2, report([FILES[1]]));

    const r = check(root);

    expect(r.status, r.out).toBe(1);
    expect(r.out).toContain(`${FILES[2]} was played by no part`);
    expect(r.out).not.toContain(`${FILES[0]} was`);
  });

  it('4. refuses a file two parts played, and names both', () => {
    const root = repo();
    part(root, 1, report([FILES[0], FILES[2]]));
    part(root, 2, report([FILES[1], FILES[2]]));

    const r = check(root);

    expect(r.status, r.out).toBe(1);
    expect(r.out).toContain(`${FILES[2]} was played 2 times, by parts 1, 2`);
  });

  it.each([
    ['cut in the middle', report([FILES[1]]).slice(0, -20)],
    ['empty', ''],
    ['of another kind', '{"suites":[]}'],
    ['not an object', 'null'],
    ['with a file that has no name', '{"success":true,"testResults":[{"status":"passed"}]}'],
  ])('5. refuses a report %s', (_what, content) => {
    const root = repo();
    part(root, 1, report(FILES));
    part(root, 2, content);

    const r = check(root);

    expect(r.status, r.out).toBe(1);
    expect(r.out).toContain('the report of part 2 cannot be read');
  });

  it('6. refuses a part that played no file', () => {
    const root = repo();
    part(root, 1, report(FILES));
    part(root, 2, JSON.stringify({ success: true, testResults: [] }));

    const r = check(root);

    expect(r.status, r.out).toBe(1);
    expect(r.out).toContain('part 2 played no test file');
  });

  it('7. refuses a part with a failed test, and names its file', () => {
    const root = repo();
    part(root, 1, report([FILES[0], FILES[2]], { failed: [FILES[2]] }));
    part(root, 2, report([FILES[1]]));

    const r = check(root);

    expect(r.status, r.out).toBe(1);
    expect(r.out).toContain(`${FILES[2]} failed in part 1`);
  });

  it('7. refuses a part that ended red though its report says every test passed', () => {
    const root = repo();
    part(root, 1, report([FILES[0], FILES[2]]), { ended: 'failure' });
    part(root, 2, report([FILES[1]]));

    const r = check(root);

    expect(r.status, r.out).toBe(1);
    expect(r.out).toContain('part 1 ended: failure');
  });

  it('8. refuses a part whose end is not known', () => {
    const root = repo();
    part(root, 1, report([FILES[0], FILES[2]]), { ended: null });
    part(root, 2, report([FILES[1]]));

    const r = check(root);

    expect(r.status, r.out).toBe(1);
    expect(r.out).toContain('part 1 ended: unknown');
  });

  it('9. refuses a report beyond the parts expected', () => {
    const root = repo();
    part(root, 1, report([FILES[0]]));
    part(root, 2, report([FILES[1]]));
    part(root, 3, report([FILES[2]]));

    const r = check(root);

    expect(r.status, r.out).toBe(1);
    expect(r.out).toContain('vitest-linux-3.json is not one of the 2 parts');
  });

  it('10. refuses a file played that the repository does not hold', () => {
    const root = repo();
    part(root, 1, report([FILES[0], FILES[2]]));
    part(root, 2, report([FILES[1], 'src/elsewhere.test.ts']));

    const r = check(root);

    expect(r.status, r.out).toBe(1);
    expect(r.out).toContain('src/elsewhere.test.ts was played, and is no test file of the repository');
  });

  it('11. reads the paths of a report made on Windows', () => {
    const root = repo();
    part(root, 1, report([FILES[0], FILES[2]], { at: 'D:/a/tars/tars/' }), { system: 'windows' });
    const backslashes = JSON.parse(report([FILES[1]], { at: 'D:/a/tars/tars/' }));
    backslashes.testResults[0].name = backslashes.testResults[0].name.replaceAll('/', '\\');
    part(root, 2, JSON.stringify(backslashes), { system: 'windows' });

    const r = check(root, ['reports', 'windows', '2']);

    expect(r.status, r.out).toBe(0);
  });

  it('12. never takes the other system\'s reports for its own', () => {
    const root = repo();
    part(root, 1, report([FILES[0], FILES[2]]));
    part(root, 2, report([FILES[1]]), { system: 'windows' });

    const r = check(root);

    expect(r.status, r.out).toBe(1);
    expect(r.out).toContain('part 2 left no report');
    expect(r.out).toContain(`${FILES[1]} was played by no part`);
  });

  it.each([
    ['no part', ['reports', 'linux', '0']],
    ['parts that are no number', ['reports', 'linux', 'four']],
    ['a number missing', ['reports', 'linux']],
  ])('13. refuses to check %s', (_what, args) => {
    const root = repo();

    const r = check(root, args);

    expect(r.status, r.out).toBe(2);
    expect(r.out).toContain('Usage');
  });
});

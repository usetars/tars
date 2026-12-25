import { describe, it, expect, afterAll } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { spawnSync } from 'node:child_process';
import { SKIPPED_WHOLE } from '../../scripts/test-files-skipped.mjs';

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
 *
 * Added the same day, before the script read the tests themselves (it read the files' state alone, and was green on a
 * report that names every file and played nothing):
 * 14. A part played no test, and it passes: every one skipped, only todos, or files said green with no test in them.
 * 15. The report's own words are not read: vitest does not say it succeeded, it counts a failed test, its totals are
 *     absent, zero or not those of its detail, or a test never ended.
 * 16. A damaged report that names the right files passes.
 * 17. A file whose tests were all skipped passes in silence, among others that played.
 * 18. A file skipped whole for a known reason (scripts/test-files-skipped.mjs) is refused on the system the reason is
 *     about; or passes on the other; or passes with no reason given.
 * 19. A name stays in that list for nothing: the file plays there again, or is gone.
 * 20. The tests skipped or left to do are not said.
 */

const SCRIPT = path.join(__dirname, '../../scripts/check-test-parts.mjs');
const made: string[] = [];

afterAll(() => {
  for (const dir of made) fs.rmSync(dir, { recursive: true, force: true });
});

const FILES = ['__tests__/a.test.ts', '__tests__/lib/b.test.tsx', '__tests__/lib/c.test.ts'];

type Skipped = Array<{ on: string[]; why?: string; files: string[] }>;

/** A repository holding these test files, a helper that is no test, the script where it sits, and its list of files. */
function repo(files = FILES, skipped: Skipped = []): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'tars-test-parts-'));
  made.push(root);
  for (const file of [...files, '__tests__/lib/helper.ts', 'src/not-a-test.ts']) {
    fs.mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
    fs.writeFileSync(path.join(root, file), '');
  }
  fs.mkdirSync(path.join(root, 'scripts'));
  fs.copyFileSync(SCRIPT, path.join(root, 'scripts', 'check-test-parts.mjs'));
  fs.writeFileSync(path.join(root, 'scripts', 'test-files-skipped.mjs'), `export const SKIPPED_WHOLE = ${JSON.stringify(skipped)};\n`);
  for (const args of [['init', '-q'], ['add', '.']]) {
    const r = spawnSync('git', args, { cwd: root, encoding: 'utf8' });
    if (r.status !== 0) throw new Error(`git ${args.join(' ')}: ${r.stderr}`);
  }
  fs.mkdirSync(path.join(root, 'reports'));
  return root;
}

/**
 * What vitest's json reporter writes for these files, as far as the check reads it: two tests passed in each, or the
 * ones `tests` gives, by how each ended.
 */
function report(files: string[], { failed = [] as string[], at = '/home/runner/work/tars/tars/', tests = {} as Record<string, string[]> } = {}) {
  const testResults = files.map((file) => ({
    name: at + file,
    status: failed.includes(file) ? 'failed' : 'passed',
    assertionResults: (tests[file] ?? ['passed', failed.includes(file) ? 'failed' : 'passed']).map((status, i) => ({ title: `test ${i}`, fullName: `test ${i}`, status })),
  }));
  const ended = (...how: string[]) => testResults.flatMap((f) => f.assertionResults).filter((t) => how.includes(t.status)).length;
  return JSON.stringify({
    numTotalTests: testResults.flatMap((f) => f.assertionResults).length,
    numPassedTests: ended('passed'), numFailedTests: ended('failed'), numPendingTests: ended('skipped', 'pending'), numTodoTests: ended('todo'),
    success: failed.length === 0,
    testResults,
  });
}

/** The same report, some of its words changed; one set to undefined is left out. */
function reworded(content: string, words: Record<string, unknown>): string {
  return JSON.stringify({ ...JSON.parse(content), ...words });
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

  it.each<[string, string[]]>([
    ['every test is skipped', ['skipped', 'skipped']],
    ['there are only todos', ['todo', 'todo']],
    ['there are only skipped tests and todos', ['skipped', 'todo']],
    ['its files hold no test', []],
  ])('14. refuses a part that played no test: %s', (_what, ended) => {
    // Its files are excused: the part itself still has to play something.
    const root = repo(FILES, [{ on: ['linux'], why: 'a reason', files: [FILES[1]] }]);
    part(root, 1, report([FILES[0], FILES[2]]));
    part(root, 2, report([FILES[1]], { tests: { [FILES[1]]: ended } }));

    const r = check(root);

    expect(r.status, r.out).toBe(1);
    expect(r.out).toContain('part 2 played no test');
  });

  it('14. refuses when no part played a test, every file named and green', () => {
    const root = repo();
    const none = Object.fromEntries(FILES.map((file) => [file, []]));
    part(root, 1, report([FILES[0], FILES[2]], { tests: none }));
    part(root, 2, report([FILES[1]], { tests: none }));

    const r = check(root);

    expect(r.status, r.out).toBe(1);
    expect(r.out).toContain('part 1 played no test');
    expect(r.out).toContain('part 2 played no test');
    for (const file of FILES) expect(r.out).toContain(`${file} is reported with no test`);
  });

  it.each<[string, Record<string, unknown>, string]>([
    ['does not say it succeeded', { success: undefined }, 'part 2 is not said a success'],
    ['says it did not succeed', { success: false }, 'part 2 is not said a success'],
    ['says it succeeded in another word', { success: 'true' }, 'part 2 is not said a success'],
    ['counts a failed test', { numFailedTests: 1 }, 'part 2 counts 1 failed tests, and details 0'],
    ['does not count the failed tests', { numFailedTests: undefined }, 'part 2 counts undefined failed tests, and details 0'],
    ['has no total', { numTotalTests: undefined }, 'part 2 counts undefined tests, and details 2'],
    ['has a total of zero', { numTotalTests: 0 }, 'part 2 counts 0 tests, and details 2'],
    ['counts more tests than it details', { numTotalTests: 900 }, 'part 2 counts 900 tests, and details 2'],
    ['counts fewer passed tests than it details', { numPassedTests: 1 }, 'part 2 counts 1 passed tests, and details 2'],
  ])('15. refuses a report that %s', (_what, words, said) => {
    const root = repo();
    part(root, 1, report([FILES[0], FILES[2]]));
    part(root, 2, reworded(report([FILES[1]]), words));

    const r = check(root);

    expect(r.status, r.out).toBe(1);
    expect(r.out).toContain(said);
  });

  it('15. refuses a failed test in a file said green', () => {
    const root = repo();
    part(root, 1, report([FILES[0], FILES[2]]));
    part(root, 2, reworded(report([FILES[1]], { tests: { [FILES[1]]: ['passed', 'failed'] } }), { success: true }));

    const r = check(root);

    expect(r.status, r.out).toBe(1);
    expect(r.out).toContain(`${FILES[1]} failed in part 2`);
  });

  it('15. refuses a test that never ended', () => {
    const root = repo();
    part(root, 1, report([FILES[0], FILES[2]]));
    part(root, 2, report([FILES[1]], { tests: { [FILES[1]]: ['passed', 'pending'] } }));

    const r = check(root);

    expect(r.status, r.out).toBe(1);
    expect(r.out).toContain(`${FILES[1]}: 1 of its tests never ended`);
  });

  it.each<[string, (file: Record<string, unknown>) => void]>([
    ['with no detail of the tests', (file) => { delete file.assertionResults; }],
    ['whose detail is no list', (file) => { file.assertionResults = 'two tests'; }],
    ['whose detail holds no test', (file) => { file.assertionResults = [null]; }],
    ['with a test that ended in no way vitest knows', (file) => { file.assertionResults = [{ title: 'a', status: 'fine' }]; }],
    ['with a test that does not say how it ended', (file) => { file.assertionResults = [{ title: 'a' }]; }],
  ])('16. refuses a damaged report of the right files: %s', (_what, damage) => {
    const root = repo();
    part(root, 1, report([FILES[0], FILES[2]]));
    const damaged = JSON.parse(report([FILES[1]]));
    damage(damaged.testResults[0]);
    part(root, 2, JSON.stringify(damaged));

    const r = check(root);

    expect(r.status, r.out).toBe(1);
    expect(r.out).toContain('the report of part 2 cannot be read');
  });

  it('17. refuses a file whose tests were all skipped, among others that played', () => {
    const root = repo();
    part(root, 1, report([FILES[0], FILES[2]], { tests: { [FILES[2]]: ['skipped', 'todo'] } }));
    part(root, 2, report([FILES[1]]));

    const r = check(root);

    expect(r.status, r.out).toBe(1);
    expect(r.out).toContain(`${FILES[2]} played none of its 2 tests`);
    expect(r.out).not.toContain(`${FILES[0]} played`);
  });

  const EXCUSED: Skipped = [{ on: ['linux'], why: 'Windows only', files: [FILES[2]] }];

  it('18. accepts a file skipped whole on the system its reason is about', () => {
    const root = repo(FILES, EXCUSED);
    part(root, 1, report([FILES[0], FILES[2]], { tests: { [FILES[2]]: ['skipped'] } }));
    part(root, 2, report([FILES[1]]));

    const r = check(root);

    expect(r.status, r.out).toBe(0);
    expect(r.out).toContain('1 file skipped whole');
  });

  it('18. refuses it on the other system', () => {
    const root = repo(FILES, EXCUSED);
    part(root, 1, report([FILES[0], FILES[2]], { tests: { [FILES[2]]: ['skipped'] } }), { system: 'windows' });
    part(root, 2, report([FILES[1]]), { system: 'windows' });

    const r = check(root, ['reports', 'windows', '2']);

    expect(r.status, r.out).toBe(1);
    expect(r.out).toContain(`${FILES[2]} played none of its 1 tests`);
  });

  it.each([['no reason', undefined], ['an empty reason', '  ']])('18. refuses a file excused with %s', (_what, why) => {
    const root = repo(FILES, [{ on: ['linux'], why, files: [FILES[2]] }]);
    part(root, 1, report([FILES[0], FILES[2]], { tests: { [FILES[2]]: ['skipped'] } }));
    part(root, 2, report([FILES[1]]));

    const r = check(root);

    expect(r.status, r.out).toBe(1);
    expect(r.out).toContain(`${FILES[2]} is in scripts/test-files-skipped.mjs with no reason`);
  });

  it('19. refuses a name whose file plays there again', () => {
    const root = repo(FILES, EXCUSED);
    part(root, 1, report([FILES[0], FILES[2]], { tests: { [FILES[2]]: ['skipped', 'passed'] } }));
    part(root, 2, report([FILES[1]]));

    const r = check(root);

    expect(r.status, r.out).toBe(1);
    expect(r.out).toContain(`${FILES[2]} plays on linux: take it out of scripts/test-files-skipped.mjs`);
  });

  it('19. refuses a name whose file is gone', () => {
    const root = repo(FILES, [{ on: ['linux'], why: 'Windows only', files: ['__tests__/gone.test.ts'] }]);
    part(root, 1, report([FILES[0], FILES[2]]));
    part(root, 2, report([FILES[1]]));

    const r = check(root);

    expect(r.status, r.out).toBe(1);
    expect(r.out).toContain('__tests__/gone.test.ts is in scripts/test-files-skipped.mjs, and is no test file of the repository');
  });

  it('19. the list of this repository names files it holds, once per system, each with a reason', () => {
    const root = path.join(__dirname, '../..');
    const names = SKIPPED_WHOLE.flatMap(({ on, files }) => on.flatMap((system) => files.map((file) => `${system} ${file}`)));

    expect(names.length).toBeGreaterThan(0);
    expect(names.filter((name, i) => names.indexOf(name) !== i)).toEqual([]);
    for (const { on, why, files } of SKIPPED_WHOLE) {
      expect(why.trim()).not.toBe('');
      for (const system of on) expect(['linux', 'windows']).toContain(system);
      expect(files.filter((file) => !fs.existsSync(path.join(root, file)))).toEqual([]);
    }
  });

  it('20. says how many tests played, were skipped, and are left to do', () => {
    const root = repo();
    part(root, 1, report([FILES[0], FILES[2]], { tests: { [FILES[0]]: ['passed', 'skipped', 'skipped'], [FILES[2]]: ['passed', 'todo'] } }));
    part(root, 2, report([FILES[1]]));

    const r = check(root);

    expect(r.status, r.out).toBe(0);
    expect(r.out).toContain('4 tests played, 2 skipped, 1 todo');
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

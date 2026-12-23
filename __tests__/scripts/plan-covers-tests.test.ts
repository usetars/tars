import { describe, it, expect } from 'vitest';
import { cover, readPasses, vitestLog } from '../../scripts/plan-covers-tests.mjs';

/**
 * Before a version, the plans of its test runs are compared with the repository (BAC-1117). On 22 December a plan
 * announced as whole played 27 of the 312 spec files, and the gap was found by hand.
 *
 * A wrong green here ships an untested version, so a doubt is always red. The ways it can be wrong, written before it:
 *  1. a test file no plan plays is not named, or a kind of test file nobody thought of is not looked at (.tsx, a bench);
 *  2. a pass with a patch, a witness, counts as the version tested;
 *  3. a pass that replays only what failed counts for its whole files;
 *  4. a part counts for the whole: `-g`, `file.spec.ts:12`, a shard without the others, `--exclude`;
 *  5. "every spec" is taken to hold the ones its Playwright project leaves out: the matrix, the benches;
 *  6. a run on another commit counts as if it had played the version;
 *  7. a spec that skips itself without a real CLI, a package or another system counts, though the plan gives it none;
 *  8. in a run, a file whose every test was skipped counts as played;
 *  9. a test skipped with no reason, or never started after a failure, says nothing;
 * 10. a red counts as played, or a red played again to green on the same head is hidden;
 * 11. a pass of the plan the run never reached counts as played;
 * 12. a skip on purpose passes with no reason, for a file that is gone, or for one that is played;
 * 13. a file named in a plan and absent from the version (a typing error, a rename) passes in silence;
 * 14. the same test twice for nothing is not said, or two passes that differ by a patch or an environment are said to be;
 * 15. a plan that cannot be read, or an empty one, is read as nothing to say;
 * 16. a file split between `H` and `H-ALONE`, as in the four-lane plans, is said to be missing or doubled;
 * 17. an unknown option that changes what a pass plays is passed over.
 */

const FILES: Record<string, string> = {
  'e2e/board.spec.ts': "test('board', () => {});",
  'e2e/vault.spec.ts': "test('vault', () => {});",
  'e2e/codex.live.spec.ts': "test('real', () => { test.skip(process.env.E2E_LIVE !== '1', 'live: E2E_LIVE=1'); test.skip(!BIN, 'TARS_HARNESS_CODEX names no codex'); });",
  'e2e/shell.win32.spec.ts': "test.skip(process.platform !== 'win32', 'Windows only');\ntest('shell', () => {});",
  'e2e/heap.bench.spec.ts': "test('heap', () => {});",
  'e2e/known-errors.spec.ts': "test('known', () => {});",
  'e2e/cli-matrix.spec.ts': "test('matrix', () => {});",
  '__tests__/a.test.ts': '',
  '__tests__/ui/b.test.tsx': '',
};
const SKIPS = ['# skip: e2e/shell.win32.spec.ts | Windows only, no Windows machine', '# skip: e2e/heap.bench.spec.ts | a measure, played on demand'];
const WHOLE = [
  ...SKIPS, '# codex: 0.178.0',
  'build|L|-|unset|(VITEST_MAX_WORKERS=8 npm test > out/npm-test.log 2>&1; echo $? > rc) & wait||',
  'e2e|H|-|unset||--ignore-snapshots|',
  'e2e|LIVE|-|unset|e2e/codex.live.spec.ts||E2E_LIVE=1',
  'e2e|M|-|unset||--project=matrix|E2E_MATRIX=1',
];
const plan = (lines: string[], more = {}) => ({ name: 'plan', same: true, passes: lines.join('\n'), ...more });
const ask = (...plans: object[]) => cover({ files: FILES, plans: plans as never });
const without = (start: string, ...instead: string[]) => [...WHOLE.filter(l => !l.startsWith(start)), ...instead];

type Case = { title?: string; status?: string; reason?: string | null };
const report = (files: Record<string, Case[]>) => ({
  suites: Object.entries(files).map(([file, cases]) => ({
    file, specs: cases.map(({ title = 'one', status = 'passed', reason = null }) => ({
      title, file, tests: [{ projectName: '', annotations: status === 'skipped' && reason !== null ? [{ type: 'skip', description: reason }] : [], results: status === 'none' ? [] : [{ status }] }],
    })),
  })),
});
const E2E_ONLY = Object.fromEntries(Object.entries(FILES).filter(([f]) => ['e2e/board.spec.ts', 'e2e/vault.spec.ts'].includes(f)));
const run = (passes: string[], results: Record<string, object>, more = {}) => ({ name: 'run', run: true, same: true, commit: 'aaaaaaaaaa', passes: passes.join('\n'), results, units: {}, ...more });
const askRun = (...plans: object[]) => cover({ files: E2E_ONLY, plans: plans as never });
const H = 'e2e|H|-|unset|||';

describe('a plan compared with the repository', () => {
  it('is green when every file is played or left out with its reason', () => {
    const c = ask(plan(WHOLE));
    expect(c.red).toEqual([]);
    expect(c.missing).toEqual([]);
    expect(c.left).toEqual({ 'e2e/shell.win32.spec.ts': 'Windows only, no Windows machine', 'e2e/heap.bench.spec.ts': 'a measure, played on demand' });
  });

  it('1. names each file no plan plays, unit files, .tsx and benches included', () => {
    expect(ask(plan(['e2e|H|-|unset|e2e/board.spec.ts||'])).missing).toEqual(Object.keys(FILES).filter(f => f !== 'e2e/board.spec.ts').sort());
  });

  it('2. a pass with a patch covers nothing', () => {
    expect(ask(plan(without('e2e|M', 'e2e|M|mutant|unset||--project=matrix|E2E_MATRIX=1'))).missing).toEqual(['e2e/cli-matrix.spec.ts']);
    expect(ask(plan(without('build|', 'build|L|mutant|unset|npm test||'))).missing).toEqual(['__tests__/a.test.ts', '__tests__/ui/b.test.tsx']);
  });

  it('3. a replay of the failures covers nothing', () => {
    expect(ask(plan(without('e2e|H', 'e2e|H|-|unset|e2e/board.spec.ts||', 'e2e|R|-|unset|@failed:H||'))).missing).toEqual(['e2e/known-errors.spec.ts', 'e2e/vault.spec.ts']);
  });

  it.each([
    ['-g', 'e2e|H|-|unset|e2e/vault.spec.ts|-g one|'],
    ['--grep=', 'e2e|H|-|unset|e2e/vault.spec.ts|--grep=one|'],
    ['a line', 'e2e|H|-|unset|e2e/vault.spec.ts:12||'],
    ['one shard', 'e2e|H|-|unset||--shard=1/2|'],
    ['one shard twice', 'e2e|H|-|unset||--shard=1/2|\ne2e|H2|-|unset||--shard=1/2|'],
  ])('4. a part is not the whole: %s', (_what, line) => {
    expect(ask(plan(without('e2e|H', line))).missing).toContain('e2e/vault.spec.ts');
  });

  it('4. every shard together is the whole, across two plans', () => {
    expect(ask(plan(without('e2e|H', 'e2e|H1|-|unset||--shard=1/2|')), plan(['e2e|H2|-|unset||--shard=2/2|'])).red).toEqual([]);
  });

  it('4. a unit file left out by --exclude, or a unit pass of some files, is named', () => {
    expect(ask(plan(without('build|', 'build|V|-|unset|npx vitest run --exclude __tests__/a.test.ts --maxWorkers=8||'))).missing).toEqual(['__tests__/a.test.ts']);
    expect(ask(plan(without('build|', 'units|U|-|unset|__tests__/a.test.ts||'))).missing).toEqual(['__tests__/ui/b.test.tsx']);
    expect(ask(plan(without('build|', 'build|V|-|unset|npx vitest run -t one||'))).missing).toHaveLength(2);
  });

  it('5. every spec holds neither the matrix nor the benches, and the matrix needs its variable', () => {
    expect(ask(plan(without('e2e|M'))).missing).toEqual(['e2e/cli-matrix.spec.ts']);
    expect(ask(plan(without('e2e|M', 'e2e|M|-|unset||--project=matrix|'))).missing).toEqual(['e2e/cli-matrix.spec.ts']);
    expect(ask(plan(without('e2e|M', 'e2e|M|-|unset|e2e/cli-matrix.spec.ts||'))).missing).toEqual(['e2e/cli-matrix.spec.ts']);
  });

  it('6. a plan for another commit covers nothing, and the commit and what changed are said', () => {
    const c = ask(plan(WHOLE, { same: false, commit: 'bbbbbbbbbbcc', changed: ['electron/main.ts'] }));
    expect(c.missing).toContain('e2e/board.spec.ts');
    expect(c.elsewhere['e2e/board.spec.ts']).toEqual(['bbbbbbbbbb']);
    expect(c.red.join('\n')).toContain('electron/main.ts');
  });

  it('7. a spec that needs what the plan does not give is named, with what it needs', () => {
    expect(ask(plan(without('e2e|LIVE'))).needs).toEqual({ 'e2e/codex.live.spec.ts': ['E2E_LIVE'] });
    expect(ask(plan(WHOLE.filter(l => l !== '# codex: 0.178.0'))).needs).toEqual({ 'e2e/codex.live.spec.ts': ['TARS_HARNESS_CODEX'] });
    expect(ask(plan(WHOLE.filter(l => !l.includes('win32')))).needs).toEqual({ 'e2e/shell.win32.spec.ts': ['win32'] });
    expect(ask(plan(without('e2e|LIVE'))).red).not.toEqual([]);
  });

  it('12. a skip on purpose needs a reason, a file that exists, and a file nothing plays', () => {
    expect(ask(plan([...WHOLE.filter(l => !l.includes('bench')), '# skip: e2e/heap.bench.spec.ts | '])).red.join('\n')).toContain('e2e/heap.bench.spec.ts');
    expect(ask(plan([...WHOLE, '# skip: e2e/gone.spec.ts | was slow'])).red.join('\n')).toContain('e2e/gone.spec.ts');
    expect(ask(plan([...WHOLE, '# skip: e2e/board.spec.ts | slow'])).red.join('\n')).toContain('e2e/board.spec.ts');
  });

  it('13. a file the version does not have is named', () => {
    expect(ask(plan([...WHOLE, 'e2e|X|-|unset|e2e/bord.spec.ts||'])).red.join('\n')).toContain('e2e/bord.spec.ts');
  });

  it('14. the same test twice is said, and is not red', () => {
    const c = ask(plan([...WHOLE, 'e2e|AGAIN|-|unset|e2e/board.spec.ts|--ignore-snapshots --workers=4|']));
    expect(c.twice).toEqual({ 'e2e/board.spec.ts': ['plan H', 'plan AGAIN'] });
    expect(c.red).toEqual([]);
  });

  it('14. a witness, another environment or a repeat on purpose is not twice', () => {
    expect(ask(plan([...WHOLE, 'e2e|MUT|mutant|unset|e2e/board.spec.ts|--ignore-snapshots|', 'e2e|FR|-|unset|e2e/board.spec.ts|--ignore-snapshots|LANG=fr_FR.UTF-8',
      'e2e|TEN|-|unset|e2e/board.spec.ts|--ignore-snapshots --repeat-each=10|'])).twice).toEqual({});
  });

  it('15. an empty plan, an unknown kind of pass and a line cut short are red', () => {
    expect(ask(plan(WHOLE), plan(['# nothing'])).red).not.toEqual([]);
    expect(ask(plan([...WHOLE, 'e2f|H|-|unset|||'])).red.join('\n')).toContain('e2f|H');
    expect(ask(plan([...WHOLE, 'e2e|H'])).red.join('\n')).toContain('e2e|H');
    expect(() => cover({ files: FILES, plans: [] })).toThrow();
    expect(() => cover({ files: {}, plans: [plan(WHOLE)] as never })).toThrow();
  });

  it('16. a pass split in two, the second alone in its lane, is whole and not doubled', () => {
    const c = ask(plan(without('e2e|H', 'e2e|H|-|unset|e2e/board.spec.ts|--workers=4|', 'e2e|H-ALONE|-|unset|e2e/vault.spec.ts e2e/known-errors.spec.ts||')));
    expect([c.red, c.twice]).toEqual([[], {}]);
  });

  it('17. an option it does not know is red, and the pass covers nothing', () => {
    const c = ask(plan(without('e2e|H', 'e2e|H|-|unset||--last-failed|')));
    expect(c.red.join('\n')).toContain('--last-failed');
    expect(c.missing).toContain('e2e/board.spec.ts');
  });

  it('reads a line whose last fields are missing', () => {
    expect(readPasses('e2e|H|-|unset|e2e/a.spec.ts').passes).toEqual([{ type: 'e2e', name: 'H', patch: '-', specs: 'e2e/a.spec.ts', args: '', env: '' }]);
  });
});

describe('a run compared with the repository', () => {
  const green = report({ 'board.spec.ts': [{}], 'vault.spec.ts': [{}] });

  it('is green when every file passed on the version', () => expect(askRun(run([H], { H: green })).red).toEqual([]));

  it('6. a green on another commit is not the version’s', () => {
    const c = askRun(run([H], { H: green }, { same: false, commit: 'bbbbbbbbbb', changed: ['src/a.ts'] }));
    expect(c.missing).toEqual(['e2e/board.spec.ts', 'e2e/vault.spec.ts']);
    expect(c.elsewhere['e2e/vault.spec.ts']).toEqual(['bbbbbbbbbb']);
  });

  it('8. a file whose every test was skipped is named with its reason, unless it is left out on purpose', () => {
    const skipped = report({ 'board.spec.ts': [{}], 'vault.spec.ts': [{ status: 'skipped', reason: 'E2E_CLAUDE names no claude binary' }] });
    const c = askRun(run([H], { H: skipped }));
    expect(c.missing).toEqual(['e2e/vault.spec.ts']);
    expect(c.skipped['e2e/vault.spec.ts']).toEqual(['E2E_CLAUDE names no claude binary']);
    expect(askRun(run(['# skip: e2e/vault.spec.ts | no real CLI in this run', H], { H: skipped })).red).toEqual([]);
  });

  it('9. one test skipped with a reason is said, one without is red', () => {
    const one = (reason: string | null, status = 'skipped') => askRun(run([H], { H: report({ 'board.spec.ts': [{}], 'vault.spec.ts': [{}, { title: 'two', status, reason }] }) }));
    expect(one('Windows only').red).toEqual([]);
    expect(one('Windows only').skipped['e2e/vault.spec.ts']).toEqual(['Windows only']);
    expect(one(null).red.join('\n')).toContain('two');
    expect(one('').red.join('\n')).toContain('two');
    expect(one(null, 'none').red.join('\n')).toContain('two');
  });

  it('10. a red is named, and a later green on the same head covers it but keeps it said', () => {
    const red = run([H], { H: report({ 'board.spec.ts': [{}], 'vault.spec.ts': [{ status: 'failed' }] }) });
    expect(askRun(red).red.join('\n')).toContain('e2e/vault.spec.ts');
    const c = askRun(red, run(['e2e|V|-|unset|e2e/vault.spec.ts||'], { V: report({ 'vault.spec.ts': [{}] }) }, { name: 'again' }));
    expect(c.red).toEqual([]);
    expect(c.redOnce).toEqual(['e2e/vault.spec.ts: one (run H)']);
  });

  it('4. the results of a pass with -g do not cover the file', () => {
    expect(askRun(run(['e2e|H|-|unset|e2e/board.spec.ts||', 'e2e|G|-|unset|e2e/vault.spec.ts|-g one|'], { H: report({ 'board.spec.ts': [{}] }), G: report({ 'vault.spec.ts': [{}] }) })).missing).toEqual(['e2e/vault.spec.ts']);
  });

  it('11. a pass without its results is red and covers nothing', () => {
    const c = askRun(run([H], {}));
    expect(c.red.join('\n')).toContain('run H');
    expect(c.missing).toHaveLength(2);
  });

  it('8. reads the unit files from the log: passed, skipped whole, failed', () => {
    const log = ' \u001b[32m✓\u001b[39m __tests__/a.test.ts \u001b[2m(\u001b[22m3 tests | 1 skipped) 4ms\n ↓ __tests__/w.test.ts (31 tests | 31 skipped)\n ❯ __tests__/f.test.ts (2 tests | 1 failed) 9ms\n Test Files  1 passed';
    expect(vitestLog(log)).toEqual({ '__tests__/a.test.ts': 'passed', '__tests__/w.test.ts': 'skipped', '__tests__/f.test.ts': 'failed' });
    const files = { '__tests__/a.test.ts': '', '__tests__/w.test.ts': '', '__tests__/f.test.ts': '' };
    const c = cover({ files, plans: [run(['build|L|-|unset|npm test||'], {}, { units: { L: vitestLog(log) } })] as never });
    expect(c.missing).toEqual(['__tests__/f.test.ts', '__tests__/w.test.ts']);
  });
});

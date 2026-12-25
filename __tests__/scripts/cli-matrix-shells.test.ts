import { describe, it, expect, afterEach, vi } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { spawnSync } from 'node:child_process';

/**
 * The CLI matrix's two shells (e2e/cli-matrix.spec.ts), played one at a time on a machine each
 * (`E2E_MATRIX_SHELL=classic` or `new`) or both at once on one (`npm run e2e:matrix -- --workers=2`). Playwright is
 * asked for the list of what it would play: no app is started.
 *
 * How it can fail, written before the change (2026-12-25):
 * 1. The two shells played apart are not the matrix: a test is in neither, in both, or under another name.
 * 2. A shell misspelt in E2E_MATRIX_SHELL plays nothing, and the run is green: only the live tests are left, skipped.
 * 3. Two apps open at once meet on a port. Each takes its own and the two after it (the bridge, the endpoint proxy),
 *    so bases side by side are not enough. The live twin is in the same project: with two workers it can be open too.
 * 4. Two workers are asked for and the shells still wait for each other: they are two tests of one file, which
 *    Playwright keeps in one worker unless the file says otherwise.
 * 5. The live twin's two shells are played at once with them: each puts back the codex sign-in it refreshed, and two
 *    at a time would sign the real codex out.
 *
 * Added the same day, before the change: a matrix that played nothing was green.
 * 6. E2E_MATRIX_ONLY names a CLI the matrix does not have, or leaves one alone: there is no pair, no cell, no red.
 * 7. One of the two shells is skipped, and the other's green stands for both. Playwright ends at 0 on a skipped test.
 * 8. Every test is skipped (the live twin is, unless asked for), and the run is green.
 * 9. The rule is lost when the command names a reporter of its own; or it turns red a matrix that did play, its live
 *    twin skipped, or a mere list of the tests.
 * 10. The rule exists and the matrix's project does not have it; or the default suite gets it, whose specs skip
 *     themselves for reasons of their own.
 */

const REPO = path.resolve(__dirname, '..', '..');
const SPEC = 'e2e/cli-matrix.spec.ts';
const LIVE = 'e2e/cli-matrix.live.spec.ts';

/** The titles Playwright would play in the matrix's project, or the error it stops on. */
function list(args: string[], shell?: string, only?: string): { status: number | null; titles: string[]; out: string } {
  const env: NodeJS.ProcessEnv = { ...process.env, E2E_MATRIX: '1', E2E_RUN_DIR: path.join(os.tmpdir(), 'tars-matrix-list') };
  delete env.E2E_MATRIX_SHELL;
  delete env.E2E_MATRIX_ONLY;
  if (shell !== undefined) env.E2E_MATRIX_SHELL = shell;
  if (only !== undefined) env.E2E_MATRIX_ONLY = only;
  const cli = path.join(REPO, 'node_modules', '@playwright', 'test', 'cli.js');
  const r = spawnSync(process.execPath, [cli, 'test', '--project=matrix', ...args, '--list', '--reporter=json'], { cwd: REPO, env, encoding: 'utf8' });
  const titles: string[] = [];
  type Suite = { specs?: Array<{ title: string }>; suites?: Suite[] };
  const walk = (s: Suite) => { titles.push(...(s.specs ?? []).map(x => x.title)); (s.suites ?? []).forEach(walk); };
  try { (JSON.parse(r.stdout).suites as Suite[]).forEach(walk); } catch { /* the output says why, below */ }
  return { status: r.status, titles: titles.sort(), out: `${r.stdout}${r.stderr}` };
}

describe('the CLI matrix, one shell per process', () => {
  it('1. the two shells apart are the whole matrix, each test once', () => {
    const whole = list([SPEC]);
    const classic = list([SPEC], 'classic');
    const fresh = list([SPEC], 'new');

    expect(whole.titles, whole.out).toHaveLength(2);
    expect(classic.titles, classic.out).toHaveLength(1);
    expect(fresh.titles, fresh.out).toHaveLength(1);
    expect([...classic.titles, ...fresh.titles].sort()).toEqual(whole.titles);
  }, 120_000);

  it('2. refuses a shell it does not know, and names the two it does', () => {
    const r = list([], 'clasic');

    expect(r.status, r.out).not.toBe(0);
    expect(r.out).toContain('E2E_MATRIX_SHELL must be classic or new');
  }, 60_000);

  it('3. the two shells and the live twin never take the same port', () => {
    const bases = (file: string) => [...fs.readFileSync(path.join(REPO, file), 'utf8').matchAll(/apiPort\(([^)]*)\)/g)]
      .flatMap(([, call]) => [...call.matchAll(/\b\d{5}\b/g)].map(([base]) => Number(base)));
    const ports = (base: number) => [base, base + 1, base + 2];
    const shells = bases(SPEC);
    const live = bases(LIVE);

    expect(shells).toHaveLength(2);
    expect(live).toHaveLength(2);
    // The live twin's own two share theirs: they never run together (5).
    expect(ports(shells[0]).filter(p => ports(shells[1]).includes(p))).toEqual([]);
    expect(shells.flatMap(ports).filter(p => live.flatMap(ports).includes(p))).toEqual([]);
  });

  it('4. the two shells can be played at once: Playwright splits the file between two processes', () => {
    // A file it keeps whole goes to one shard, and leaves the other with nothing.
    const first = list([SPEC, '--shard=1/2']);
    const second = list([SPEC, '--shard=2/2']);

    expect(first.titles, first.out).toHaveLength(1);
    expect(second.titles, second.out).toHaveLength(1);
    expect(first.titles).not.toEqual(second.titles);
  }, 120_000);

  it('5. the live twin\'s two shells stay in one process, one after the other', () => {
    const parts = [list([LIVE, '--shard=1/2']), list([LIVE, '--shard=2/2'])].map(p => p.titles.length);

    expect(parts.sort()).toEqual([0, 2]);
  }, 120_000);
});

describe('a matrix that played nothing', () => {
  it.each([
    ['a CLI it does not have', 'claud', 'no CLI of the matrix: claud'],
    ['one it has and one it does not', 'claude,codx', 'no CLI of the matrix: codx'],
    ['one CLI alone', 'claude', 'takes two CLIs at least'],
  ])('6. is refused when asked for %s', (_what, only, said) => {
    const r = list([SPEC], undefined, only);

    expect(r.status, r.out).not.toBe(0);
    expect(r.out).toContain(said);
  }, 60_000);

  it('6. plays the pair asked for', () => {
    const r = list([SPEC], undefined, 'claude,codex');

    expect(r.status, r.out).toBe(0);
    expect(r.titles).toHaveLength(2);
  }, 60_000);

  const RULE = path.join(REPO, 'e2e', 'matrix-played.mjs');
  const made: string[] = [];
  afterEach(() => { for (const dir of made.splice(0)) fs.rmSync(dir, { recursive: true, force: true }); });

  /** Real Playwright, on two files named as the matrix's whose tests open nothing, with the matrix's rule. */
  function play(shells: Array<'plays' | 'is skipped'>, args: string[] = []): { status: number | null; out: string } {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'tars-matrix-played-'));
    made.push(root);
    fs.symlinkSync(path.join(REPO, 'node_modules'), path.join(root, 'node_modules'), 'junction');
    fs.writeFileSync(path.join(root, 'playwright.config.js'), "module.exports = { testDir: '.', testIgnore: '**/node_modules/**', reporter: 'list' };\n");
    const test = (title: string, how: string) => `test${how === 'plays' ? '' : '.skip'}('${title}', () => {});\n`;
    const head = "const { test } = require('@playwright/test');\n";
    fs.writeFileSync(path.join(root, 'cli-matrix.spec.js'), head + shells.map((how, i) => test(`shell ${i + 1}`, how)).join(''));
    fs.writeFileSync(path.join(root, 'cli-matrix.live.spec.js'), head + test('live', 'is skipped'));
    const cli = path.join(REPO, 'node_modules', '@playwright', 'test', 'cli.js');
    const r = spawnSync(process.execPath, [cli, 'test', ...args], { cwd: root, env: { ...process.env, PW_TEST_REPORTER: RULE }, encoding: 'utf8' });
    return { status: r.status, out: `${r.stdout}${r.stderr}` };
  }

  it('7. is red when one of the two shells was skipped, and names it', () => {
    const r = play(['plays', 'is skipped']);

    expect(r.status, r.out).toBe(1);
    expect(r.out).toContain('[matrix] played nothing: shell 2');
    expect(r.out).not.toContain('played nothing: shell 1');
  }, 60_000);

  it('8. is red when every test was skipped', () => {
    const both = play(['is skipped', 'is skipped']);
    const liveOnly = play(['plays'], ['cli-matrix.live.spec.js']);

    expect(both.status, both.out).toBe(1);
    expect(liveOnly.status, liveOnly.out).toBe(1);
    expect(liveOnly.out).toContain('[matrix] no test was played');
  }, 60_000);

  it('9. is red whatever reporter the command names', () => {
    const r = play(['plays', 'is skipped'], ['--reporter=dot']);

    expect(r.status, r.out).toBe(1);
  }, 60_000);

  it('9. is no red for a matrix that played, its live twin skipped, nor for a list', () => {
    const played = play(['plays', 'plays']);
    const listed = play(['plays', 'is skipped'], ['--list']);

    expect(played.status, played.out).toBe(0);
    expect(listed.status, listed.out).toBe(0);
  }, 60_000);

  it('10. the matrix has the rule, and the default suite does not', async () => {
    const before = { ...process.env };
    const ruleOf = async (matrix?: string) => {
      delete process.env.PW_TEST_REPORTER;
      if (matrix === undefined) delete process.env.E2E_MATRIX; else process.env.E2E_MATRIX = matrix;
      vi.resetModules();
      await import('../../playwright.config');
      return process.env.PW_TEST_REPORTER;
    };
    try {
      expect(await ruleOf('1')).toBe(RULE);
      expect(await ruleOf()).toBeUndefined();
    } finally {
      for (const name of ['PW_TEST_REPORTER', 'E2E_MATRIX', 'E2E_RUN_DIR']) {
        if (before[name] === undefined) delete process.env[name]; else process.env[name] = before[name];
      }
      vi.resetModules();
    }
  });
});

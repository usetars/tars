#!/usr/bin/env node
/**
 * Did the unit tests run in parts play every test file of the repository, once, and its tests?
 *
 *   node scripts/check-test-parts.mjs <folder> <system> <parts>
 *   node scripts/check-test-parts.mjs reports linux 4
 *
 * CI runs `npm test` in parts, one machine each (.github/workflows/ci.yml, `vitest --shard`), and this is the check
 * that ends them. A part is two files in the folder: vitest-<system>-<n>.json, vitest's own json report, and
 * vitest-<system>-<n>.outcome, how its test step ended, since vitest can end in error with every test green.
 *
 * What was played is set against the test files git tracks, never against a list somebody keeps: a file no part
 * played, or two did, is refused, and so is a part that is missing, cut, empty or red. Every problem is listed.
 *
 * Playing is having a test that ran to its end, passed or failed: a part with none is refused, whatever its report
 * says of itself, and so is a file with none, unless test-files-skipped.mjs names it for this system with the reason.
 * The report's totals are set against its own detail. Tests skipped or left to do are counted, and said.
 *
 * Exit 0 when nothing is missing, 1 with what is, 2 when it was not asked properly.
 * Tested in __tests__/scripts/check-test-parts.test.ts.
 */
import { spawnSync } from 'node:child_process';
import { readdirSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { SKIPPED_WHOLE } from './test-files-skipped.mjs';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
/** vitest.config.mts `include`. Were the two to differ, a file would show as unknown or as played by no part. */
const TEST_FILE = /^__tests__\/.*\.test\.tsx?$/;

const [folder, system, count] = process.argv.slice(2);
const parts = Number(count);
if (!folder || !/^[a-z]+$/.test(system ?? '') || !Number.isInteger(parts) || parts < 1) {
  console.error('Usage: node scripts/check-test-parts.mjs <folder> <system> <number of parts>');
  process.exit(2);
}

const dir = resolve(folder);
const problems = [];
const LIST = 'scripts/test-files-skipped.mjs';

/** The path in the repository of a file named by a report, which gives it whole, as the machine that played it had it. */
function inRepository(name) {
  const path = name.replaceAll('\\', '/');
  const at = path.indexOf('/__tests__/');
  return at < 0 ? path : path.slice(at + 1);
}

function read(file) {
  try { return readFileSync(join(dir, file), 'utf8'); } catch (e) {
    if (e.code === 'ENOENT') return null;
    throw e;
  }
}

/** How vitest's json reporter says a test ended. `pending` is one that never did. */
const ENDS = ['passed', 'failed', 'skipped', 'todo', 'pending'];

/** How many of these tests ended each way. */
function howEnded(tests) {
  const ended = Object.fromEntries(ENDS.map((end) => [end, 0]));
  for (const { status } of tests) {
    if (!ENDS.includes(status)) throw new Error(`a test ended ${status}`);
    ended[status]++;
  }
  return ended;
}

/** A whole vitest report, its files with how the tests of each ended, or null when it is not one. */
function parse(text) {
  try {
    const report = JSON.parse(text);
    const files = report.testResults.map((f) => {
      if (!Array.isArray(f.assertionResults)) throw new Error('no detail of the tests');
      const ended = howEnded(f.assertionResults);
      return { path: inRepository(f.name), ended, tests: f.assertionResults.length, failed: f.status !== 'passed' || ended.failed > 0 };
    });
    return { ...report, files };
  } catch { return null; }
}

const tracked = spawnSync('git', ['ls-files', '-z', '--', '__tests__'], { cwd: ROOT, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
const expected = (tracked.stdout ?? '').split('\0').filter((f) => TEST_FILE.test(f));
if (tracked.status !== 0 || expected.length === 0) {
  problems.push(`git lists no test file in ${ROOT}: ${tracked.stderr || tracked.error?.message || 'nothing under __tests__'}`);
}

/** The files that may be skipped whole on this system. */
const excused = new Set();
for (const { on, why, files } of SKIPPED_WHOLE) {
  if (!on.includes(system)) continue;
  for (const file of files) {
    excused.add(file);
    if (!why?.trim()) problems.push(`${file} is in ${LIST} with no reason`);
    if (!expected.includes(file)) problems.push(`${file} is in ${LIST}, and is no test file of the repository`);
  }
}

/** Each file reported, with the parts that did. */
const played = new Map(expected.map((file) => [file, []]));
const all = Object.fromEntries(ENDS.map((end) => [end, 0]));
let whole = 0;
for (let n = 1; n <= parts; n++) {
  const text = read(`vitest-${system}-${n}.json`);
  if (text === null) { problems.push(`part ${n} left no report: it did not run to its end`); continue; }
  const outcome = read(`vitest-${system}-${n}.outcome`)?.trim() || 'unknown';
  if (outcome !== 'success') problems.push(`part ${n} ended: ${outcome}`);
  const report = parse(text);
  if (!report) { problems.push(`the report of part ${n} cannot be read`); continue; }
  if (report.files.length === 0) problems.push(`part ${n} played no test file`);

  const part = Object.fromEntries(ENDS.map((end) => [end, 0]));
  for (const { path, ended, tests, failed } of report.files) {
    played.set(path, [...(played.get(path) ?? []), n]);
    if (failed) problems.push(`${path} failed in part ${n}`);
    if (ended.pending) problems.push(`${path}: ${ended.pending} of its tests never ended`);
    if (tests === 0) problems.push(`${path} is reported with no test`);
    else if (ended.passed + ended.failed > 0) {
      if (excused.has(path)) problems.push(`${path} plays on ${system}: take it out of ${LIST}`);
    } else if (excused.has(path)) whole++;
    else problems.push(`${path} played none of its ${tests} tests, and ${LIST} gives no reason for it on ${system}`);
    for (const end of ENDS) { part[end] += ended[end]; all[end] += ended[end]; }
  }
  if (part.passed + part.failed === 0) problems.push(`part ${n} played no test`);

  // What the report says of itself: absent or zero, it is no proof, whatever its files are said to be.
  if (report.success !== true) problems.push(`part ${n} is not said a success by vitest`);
  const detailed = ENDS.reduce((sum, end) => sum + part[end], 0);
  for (const [what, said, seen] of [
    ['tests', report.numTotalTests, detailed],
    ['passed tests', report.numPassedTests, part.passed],
    ['failed tests', report.numFailedTests, part.failed],
  ]) {
    if (said !== seen) problems.push(`part ${n} counts ${said} ${what}, and details ${seen}`);
  }
}

const known = new Set(expected);
for (const [file, by] of played) {
  if (!known.has(file)) problems.push(`${file} was played, and is no test file of the repository`);
  if (by.length === 0) problems.push(`${file} was played by no part`);
  if (by.length > 1) problems.push(`${file} was played ${by.length} times, by parts ${by.join(', ')}`);
}

let found = [];
try { found = readdirSync(dir); } catch { /* no folder: every part above is said missing */ }
for (const file of found) {
  const n = new RegExp(`^vitest-${system}-(.+)\\.json$`).exec(file)?.[1];
  if (n !== undefined && !(/^[1-9]\d*$/.test(n) && Number(n) <= parts)) problems.push(`${file} is not one of the ${parts} parts expected`);
}

if (problems.length) {
  console.error(`The unit tests in ${parts} parts (${system}) are not whole and green:`);
  for (const problem of problems) console.error(`  - ${problem}`);
  process.exit(1);
}
console.log(`The ${expected.length} test files of the repository were each run once, in ${parts} parts (${system}): `
  + `${all.passed} tests played, ${all.skipped} skipped, ${all.todo} todo. `
  + `${whole} file${whole === 1 ? '' : 's'} skipped whole, each for a reason ${LIST} gives.`);

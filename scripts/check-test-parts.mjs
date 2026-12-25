#!/usr/bin/env node
/**
 * Did the unit tests run in parts play every test file of the repository, once?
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
 * Exit 0 when nothing is missing, 1 with what is, 2 when it was not asked properly.
 * Tested in __tests__/scripts/check-test-parts.test.ts.
 */
import { spawnSync } from 'node:child_process';
import { readdirSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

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

/** A report's files, how each ended, and its totals, or null when it is not a whole vitest report. */
function parse(text) {
  try {
    const { testResults, numTotalTests = 0, numPendingTests = 0 } = JSON.parse(text);
    return { files: testResults.map((f) => ({ path: inRepository(f.name), failed: f.status !== 'passed' })), numTotalTests, numPendingTests };
  } catch { return null; }
}

const tracked = spawnSync('git', ['ls-files', '-z', '--', '__tests__'], { cwd: ROOT, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
const expected = (tracked.stdout ?? '').split('\0').filter((f) => TEST_FILE.test(f));
if (tracked.status !== 0 || expected.length === 0) {
  problems.push(`git lists no test file in ${ROOT}: ${tracked.stderr || tracked.error?.message || 'nothing under __tests__'}`);
}

/** Each file played, with the parts that played it. */
const played = new Map(expected.map((file) => [file, []]));
let tests = 0;
let skipped = 0;
for (let n = 1; n <= parts; n++) {
  const text = read(`vitest-${system}-${n}.json`);
  if (text === null) { problems.push(`part ${n} left no report: it did not run to its end`); continue; }
  const outcome = read(`vitest-${system}-${n}.outcome`)?.trim() || 'unknown';
  if (outcome !== 'success') problems.push(`part ${n} ended: ${outcome}`);
  const report = parse(text);
  if (!report) { problems.push(`the report of part ${n} cannot be read`); continue; }
  if (report.files.length === 0) problems.push(`part ${n} played no test file`);
  for (const { path, failed } of report.files) {
    played.set(path, [...(played.get(path) ?? []), n]);
    if (failed) problems.push(`${path} failed in part ${n}`);
  }
  tests += report.numTotalTests;
  skipped += report.numPendingTests;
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
console.log(`The ${expected.length} test files of the repository were each played once, in ${parts} parts (${system}): ${tests} tests, ${skipped} skipped.`);

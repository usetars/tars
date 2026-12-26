#!/usr/bin/env node
/**
 * The E2E suite in parts, each played by one machine or one worktree at the same time as the others.
 *
 *   npm run e2e:part -- 3/8                 plays the third of eight parts
 *   npm run e2e:part -- 3/8 --files         prints that part's files and plays nothing
 *   npm run e2e:part -- --check 8           the names of the whole suite against those of the eight parts, plays nothing
 *   npm run e2e:part -- --final 8 reports   the reports the eight parts left, gathered in a folder, against the whole suite
 *
 * Whatever follows 3/8 is handed to Playwright. Every spec file is in one part and one only, `workers: 1` as ever
 * inside it: the suite takes the time of its longest part.
 *
 * Playwright ends with 0 when every test was skipped. So a part reads the report of its own run
 * (test-results/parts/part-3-of-8.json) and is green only if each test Playwright lists for it is there once, was
 * played or skipped, and at least one was played. A skipped test is named with its reason. The count is always
 * Playwright's own list of the suite, never this file's: a spec file it lists and no part holds is refused.
 *
 * Not Playwright's own --shard, for two reasons. It cuts the list in order, whatever the files' durations. And it can
 * part surfaces.spec.ts from chat-rooms.spec.ts: known-errors.spec.ts judges only a run in which both recorded, so its
 * two tests would then skip themselves in every part, with nothing red.
 *
 * e2e/durations.json gives each file's seconds in a default run, on Linux with 16 cores (a file that skips itself
 * without a variable counts for 1). It only balances the parts: a file it does not know counts as an average one and
 * is named, so a new spec needs no entry.
 */
import { spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
import { npmCommand } from '../scripts/npm-command.mjs';

/** What the default project leaves out (playwright.config.ts, testIgnore): the benches, the CLI matrix, the teardown. */
export const SUITE_LEAVES_OUT = /(known-errors|\.bench|cli-matrix(\.live)?)\.spec\.ts$/;

/** What Playwright plays by default (its testMatch): .spec or .test, in any of its languages. */
const PLAYED = /\.(spec|test)\.[cm]?[jt]sx?$/i;

/** The suites that record page errors (RECORDING_SUITES, surfaces.mjs), which known-errors.spec.ts judges together. */
export const TOGETHER = ['chat-rooms.spec.ts', 'surfaces.spec.ts'];

/**
 * Between two parts' ports: every suite's port is within 1000 of the others' (ports.mjs moves them all). Down, away
 * from 32768, where Linux starts lending ports to any connection.
 */
const PORT_STEP = -1000;

/** Every spec file of the default suite, as paths from e2e/, sorted. */
export function suiteFiles(root) {
  return fs.readdirSync(path.join(root, 'e2e'), { recursive: true })
    .map(file => String(file).replaceAll('\\', '/'))
    .filter(file => PLAYED.test(file) && !SUITE_LEAVES_OUT.test(file))
    .sort();
}

/** The seconds recorded for each file. */
export function durations(root) {
  return JSON.parse(fs.readFileSync(path.join(root, 'e2e', 'durations.json'), 'utf8'));
}

const isTimed = (file, seconds) => Number.isFinite(seconds[file]) && seconds[file] >= 0;

/** The files whose seconds nobody recorded: each counts as an average one. */
export function untimed(files, seconds) {
  return files.filter(file => !isTimed(file, seconds));
}

/** `files` in `count` parts of about the same duration: the longest first, each to the lightest part so far. */
export function partsOf(files, seconds, count) {
  const timed = files.filter(file => isTimed(file, seconds)).map(file => seconds[file]);
  const average = timed.length ? timed.reduce((a, b) => a + b, 0) / timed.length : 1;
  const weigh = file => (isTimed(file, seconds) ? seconds[file] : average);

  const together = files.filter(file => TOGETHER.includes(file)).sort();
  const units = files.filter(file => !TOGETHER.includes(file)).map(file => [file]);
  if (together.length) units.push(together);
  if (units.length < count) throw new Error(`${count} parts of ${units.length} files that can be shared out: one would play nothing`);

  const weighed = units.map(unit => ({ unit, weight: unit.reduce((sum, file) => sum + weigh(file), 0) }));
  weighed.sort((a, b) => b.weight - a.weight || (a.unit[0] < b.unit[0] ? -1 : 1));
  const parts = Array.from({ length: count }, () => ({ files: [], weight: 0 }));
  for (const { unit, weight } of weighed) {
    // An empty part first, so that none stays empty whatever the weights, 0 included.
    const lightest = parts.reduce((a, b) => {
      if (!a.files.length !== !b.files.length) return a.files.length ? b : a;
      return b.weight < a.weight ? b : a;
    });
    lightest.files.push(...unit);
    lightest.weight += weight;
  }
  return parts.map(part => part.files.sort());
}

/** `3/8` read. Anything else is refused: a part that does not exist would play nothing. */
export function readAsked(asked) {
  const [, part, count] = /^(\d+)\/(\d+)$/.exec(asked ?? '')?.map(Number) ?? [];
  if (!part || !count || part > count) throw new Error(`which part? 3/8 is the third of eight, not ${JSON.stringify(asked)}`);
  return { part, count };
}

/** The files of one part. */
export function partOf(root, { part, count }) {
  return partsOf(suiteFiles(root), durations(root), count)[part - 1];
}

/** The ports and the run directory of a part, so that parts on one machine never meet. What the caller set is kept. */
export function settingsOf({ part, count }, env, stamp) {
  return {
    E2E_PORT_OFFSET: env.E2E_PORT_OFFSET || String((part - 1) * PORT_STEP),
    E2E_RUN_DIR: env.E2E_RUN_DIR || path.join('test-results', 'runs', `${stamp}-part-${part}-of-${count}`),
  };
}

const isKnownErrors = name => name.startsWith('[known-errors]');

/**
 * What the parts' test names have that the whole suite's do not, and the reverse. Each is in one part and one only, but
 * those of known-errors.spec.ts, the suite's teardown, which run behind every part.
 */
export function whatDiffers(whole, parts) {
  if (!whole.some(name => !isKnownErrors(name))) return ['the whole suite lists no test'];
  if (!whole.some(isKnownErrors)) return ['the whole suite does not list known-errors.spec.ts'];
  const said = [];
  for (const name of whole) {
    const times = parts.filter(part => part.includes(name)).length;
    if (isKnownErrors(name)) {
      if (times !== parts.length) said.push(`behind ${times} of ${parts.length} parts: ${name}`);
    } else if (times === 0) said.push(`in no part: ${name}`);
    else if (times > 1) said.push(`in ${times} parts: ${name}`);
  }
  const all = new Set(whole);
  for (const name of new Set(parts.flat())) if (!all.has(name)) said.push(`not in the whole suite: ${name}`);
  return said;
}

function playwright(args, options) {
  const npx = npmCommand('npx', ['playwright', 'test', ...args]);
  return spawnSync(npx.command, npx.args, options);
}

const asFilters = files => files.map(file => `e2e/${file}`);

/** How a test ended, from its own results: Playwright's count calls skipped a test it never started or gave up. */
function endOf({ results = [], expectedStatus, status, annotations = [] }) {
  const last = results.at(-1);
  if (!last || results.some(r => r.status === 'interrupted') || (last.status === 'skipped' && expectedStatus !== 'skipped')) return { end: 'never played' };
  if (status !== 'skipped') return { end: status === 'expected' ? 'played' : 'failed' };
  const why = annotations.filter(a => (a.type === 'skip' || a.type === 'fixme') && a.description).map(a => a.description);
  return { end: 'skipped', why: why.join('; ') || 'no reason given' };
}

/** The tests of a JSON report of Playwright's, each by its project, its file and its titles, and how it ended. */
export function testsIn(report) {
  if (!Array.isArray(report?.suites)) throw new Error('it holds no list of tests');
  const tests = [];
  const walk = (suite, file, titles) => {
    for (const spec of suite.specs ?? []) {
      for (const test of spec.tests) {
        tests.push({
          name: [`[${test.projectName}] ${spec.file}`, ...titles, spec.title].join(' > '),
          file, known: test.projectName === 'known-errors', ...endOf(test),
        });
      }
    }
    for (const inner of suite.suites ?? []) walk(inner, file, [...titles, inner.title]);
  };
  for (const suite of report.suites) walk(suite, suite.file, []);
  return tests;
}

/** The tests Playwright lists for these arguments. */
function listed(root, args) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tars-e2e-names-'));
  try {
    const out = path.join(dir, 'list.json');
    const r = playwright([...args, '--list', '--reporter=json'], {
      cwd: root, stdio: ['ignore', 'ignore', 'inherit'], env: { ...process.env, PLAYWRIGHT_JSON_OUTPUT_FILE: out },
    });
    if (r.status !== 0) throw new Error(`playwright test --list ended with ${r.status}`);
    return testsIn(JSON.parse(fs.readFileSync(out, 'utf8')));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

/** The files of the whole list that no part holds. */
export function filesNotCut(whole, files) {
  return [...new Set(whole.filter(test => !test.known && !files.includes(test.file)).map(test => test.file))];
}

/** The whole suite as Playwright lists it, refused when it plays a file the parts do not hold. */
function wholeSuite(tests, files) {
  const lost = filesNotCut(tests, files);
  if (lost.length) throw new Error(`Playwright plays files that are in no part: ${lost.join(', ')}`);
  return tests;
}

/** The file a part leaves its report in. */
export const reportName = ({ part, count }) => `part-${part}-of-${count}.json`;

/** The tests of a part, read in its report, and what is wrong with them against the whole suite's list. */
function readPart(file, whole, files) {
  if (!fs.existsSync(file)) return { tests: [], wrong: [`no report of what it played (${path.basename(file)})`] };
  let report;
  let tests;
  try {
    report = JSON.parse(fs.readFileSync(file, 'utf8'));
    tests = testsIn(report);
  } catch (err) {
    return { tests: [], wrong: [`its report cannot be read (${path.basename(file)}): ${err.message}`] };
  }
  const left = new Map();
  for (const test of whole) if (test.known || files.includes(test.file)) left.set(test.name, (left.get(test.name) ?? 0) + 1);
  for (const { name } of tests) left.set(name, (left.get(name) ?? 0) - 1);
  const wrong = (report.errors ?? []).map(error => `an error outside any test: ${error.message ?? error.value}`);
  for (const [name, times] of left) {
    if (times > 0) wrong.push(`listed for it, and not in its report: ${name}`);
    if (times < 0) wrong.push(`in its report, and not listed for it: ${name}`);
  }
  for (const { name, end } of tests) if (end === 'failed' || end === 'never played') wrong.push(`${end}: ${name}`);
  if (!tests.some(test => !test.known && (test.end === 'played' || test.end === 'failed'))) wrong.push('no test was played');
  return { tests, wrong };
}

/** The reports of every part, in one folder, against the whole suite: what is wrong, how many played, and the skipped. */
export function finalOf(folder, whole, parts) {
  const names = parts.map((_, i) => reportName({ part: i + 1, count: parts.length }));
  const there = fs.existsSync(folder) ? fs.readdirSync(folder) : [];
  const wrong = there.filter(file => !names.includes(file)).map(file => `the report of none of the ${parts.length} parts: ${file}`);
  const read = parts.map((files, i) => readPart(path.join(folder, names[i]), whole, files));
  read.forEach((part, i) => wrong.push(...part.wrong.map(line => `part ${i + 1}: ${line}`)));
  if (read.every(part => part.tests.length)) wrong.push(...whatDiffers(whole.map(t => t.name), read.map(part => part.tests.map(t => t.name))));

  // Each test counts once: known-errors.spec.ts runs behind every part, and skips itself in those it cannot judge.
  const ends = new Map();
  for (const test of read.flatMap(part => part.tests)) {
    if (!ends.has(test.name) || ends.get(test.name).end === 'skipped') ends.set(test.name, test);
  }
  const ended = end => [...ends.values()].filter(test => test.end === end);
  const skipped = ended('skipped');
  for (const { name, known } of skipped) if (known) wrong.push(`judged behind no part: ${name}`);
  const played = ended('played').length;
  const failed = ended('failed').length;
  const sum = played + failed + skipped.length;
  if (sum !== whole.length) wrong.push(`${played} played, ${failed} failed and ${skipped.length} skipped make ${sum}, and the whole suite is ${whole.length}`);
  return { wrong, played, skipped: skipped.map(({ name, why }) => `${name}: ${why}`) };
}

/** Says which files have no recorded duration: the parts' times are then partly a guess. */
function sayUntimed(files, seconds, say) {
  const guessed = untimed(files, seconds);
  if (guessed.length) say(`[parts] no recorded duration, each counted as an average file: ${guessed.join(', ')}`);
}

function check(root, count) {
  const files = suiteFiles(root);
  sayUntimed(files, durations(root), console.log);
  const names = args => listed(root, args).map(test => test.name);
  const whole = wholeSuite(listed(root, []), files).map(test => test.name);
  const parts = partsOf(files, durations(root), count).map(part => names(asFilters(part)));
  parts.forEach((part, i) => console.log(`[parts] ${i + 1}/${count}: ${part.length} tests`));
  const said = whatDiffers(whole, parts);
  for (const line of said) console.error(`[parts] ${line}`);
  console.log(`[parts] the whole suite: ${whole.length} tests. ${said.length ? `${said.length} differ` : `The ${count} parts hold the same names`}.`);
  return said.length ? 1 : 0;
}

function checkFinal(root, count, folder) {
  if (!folder) throw new Error(`which folder holds the ${count} reports? --final ${count} reports`);
  const files = suiteFiles(root);
  sayUntimed(files, durations(root), console.log);
  const whole = wholeSuite(listed(root, []), files);
  const { wrong, played, skipped } = finalOf(path.resolve(root, folder), whole, partsOf(files, durations(root), count));
  for (const line of skipped) console.log(`[parts] skipped: ${line}`);
  for (const line of wrong) console.error(`[parts] ${line}`);
  console.log(`[parts] the whole suite: ${whole.length} tests, ${played} played, ${skipped.length} skipped. ${wrong.length ? `Refused, ${wrong.length} reasons above` : `The ${count} parts make it whole`}.`);
  return wrong.length ? 1 : 0;
}

/** Plays a part and reads what it left. `list`, `run` and `say` are Playwright and the terminal, but for the tests. */
export function playPart(root, asked, args, { list = listed, run = playwright, say = console.log } = {}) {
  const all = suiteFiles(root);
  const files = partOf(root, asked);
  const whole = wholeSuite(list(root, args), all);
  const settings = settingsOf(asked, process.env, new Date().toISOString().replace(/[:.]/g, '-'));
  const report = path.join(root, 'test-results', 'parts', reportName(asked));
  // An earlier run's would pass for this one's.
  fs.rmSync(report, { force: true });
  say(`[parts] ${asked.part}/${asked.count}: ${files.length} spec files, port offset ${settings.E2E_PORT_OFFSET}, ${settings.E2E_RUN_DIR}`);
  sayUntimed(files, durations(root), say);
  const r = run([...asFilters(files), ...args], {
    // PLAYWRIGHT_JSON_OUTPUT_FILE, set by the caller, would send the report elsewhere.
    cwd: root, stdio: 'inherit', env: { ...process.env, ...settings, E2E_PART_REPORT: report, PLAYWRIGHT_JSON_OUTPUT_FILE: undefined },
  });
  if (r.error) throw r.error;

  const { tests, wrong } = readPart(report, whole, files);
  const skipped = tests.filter(test => test.end === 'skipped');
  for (const { name, why } of skipped) say(`[parts] skipped: ${name}: ${why}`);
  for (const line of wrong) say(`[parts] ${line}`);
  say(`[parts] ${asked.part}/${asked.count}: ${tests.filter(test => test.end === 'played').length} played, ${skipped.length} skipped${wrong.length ? `. Refused, ${wrong.length} reasons above` : ''}.`);
  return r.status === 0 && wrong.length === 0 ? 0 : r.status || 1;
}

function main(argv, root) {
  if (argv[0] === '--check') return check(root, readAsked(`1/${argv[1]}`).count);
  if (argv[0] === '--final') return checkFinal(root, readAsked(`1/${argv[1]}`).count, argv[2]);
  const asked = readAsked(argv[0]);
  if (argv.includes('--files')) {
    console.log(partOf(root, asked).join('\n'));
    return 0;
  }
  return playPart(root, asked, argv.slice(1));
}

// Only when run as a command, so that the cut can be imported and tested.
if (process.argv[1] && fileURLToPath(import.meta.url) === path.resolve(process.argv[1])) {
  try {
    process.exitCode = main(process.argv.slice(2), path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..'));
  } catch (err) {
    console.error(`[parts] ${err.message}`);
    process.exitCode = 1;
  }
}

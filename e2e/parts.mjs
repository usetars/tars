#!/usr/bin/env node
/**
 * The E2E suite in parts, each played by one machine or one worktree at the same time as the others.
 *
 *   npm run e2e:part -- 3/8                 plays the third of eight parts
 *   npm run e2e:part -- 3/8 --files         prints that part's files and plays nothing
 *   npm run e2e:part -- --check 8           the names of the whole suite against those of the eight parts, plays nothing
 *
 * Whatever follows 3/8 is handed to Playwright. Every spec file is in one part and one only, `workers: 1` as ever
 * inside it: the suite takes the time of its longest part.
 *
 * Not Playwright's own --shard, for two reasons. It cuts the list in order, whatever the files' durations. And it can
 * part surfaces.spec.ts from chat-rooms.spec.ts: known-errors.spec.ts judges only a run in which both recorded, so its
 * two tests would then skip themselves in every part, with nothing red.
 *
 * e2e/durations.json gives each file's seconds in a default run, on Linux with 16 cores (a file that skips itself
 * without a variable counts for 1). It only balances the parts: a file it does not know counts as an average one, so a
 * new spec needs no entry.
 */
import { spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
import { npmCommand } from '../scripts/npm-command.mjs';

/** What the default project leaves out (playwright.config.ts, testIgnore): the benches, the CLI matrix, the teardown. */
export const SUITE_LEAVES_OUT = /(known-errors|\.bench|cli-matrix(\.live)?)\.spec\.ts$/;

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
    .filter(file => file.endsWith('.spec.ts') && !SUITE_LEAVES_OUT.test(file))
    .sort();
}

/** The seconds recorded for each file. */
export function durations(root) {
  return JSON.parse(fs.readFileSync(path.join(root, 'e2e', 'durations.json'), 'utf8'));
}

/** `files` in `count` parts of about the same duration: the longest first, each to the lightest part so far. */
export function partsOf(files, seconds, count) {
  const timed = files.map(file => seconds[file]).filter(s => Number.isFinite(s) && s >= 0);
  const average = timed.length ? timed.reduce((a, b) => a + b, 0) / timed.length : 1;
  const weigh = file => (Number.isFinite(seconds[file]) && seconds[file] >= 0 ? seconds[file] : average);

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

/** The tests Playwright lists for these arguments, each by its project, its file and its titles. */
function namesListed(root, args) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tars-e2e-names-'));
  try {
    const out = path.join(dir, 'list.json');
    const r = playwright([...args, '--list', '--reporter=json'], {
      cwd: root, stdio: ['ignore', 'ignore', 'inherit'], env: { ...process.env, PLAYWRIGHT_JSON_OUTPUT_FILE: out },
    });
    if (r.status !== 0) throw new Error(`playwright test --list ended with ${r.status}`);
    const names = [];
    const walk = (suite, titles) => {
      for (const spec of suite.specs ?? []) {
        for (const test of spec.tests) names.push([`[${test.projectName}] ${spec.file}`, ...titles, spec.title].join(' > '));
      }
      for (const inner of suite.suites ?? []) walk(inner, [...titles, inner.title]);
    };
    for (const file of JSON.parse(fs.readFileSync(out, 'utf8')).suites) walk(file, []);
    return names;
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

function check(root, count) {
  const whole = namesListed(root, []);
  const parts = partsOf(suiteFiles(root), durations(root), count).map(files => namesListed(root, asFilters(files)));
  parts.forEach((names, i) => console.log(`[parts] ${i + 1}/${count}: ${names.length} tests`));
  const said = whatDiffers(whole, parts);
  for (const line of said) console.error(`[parts] ${line}`);
  console.log(`[parts] the whole suite: ${whole.length} tests. ${said.length ? `${said.length} differ` : `The ${count} parts hold the same names`}.`);
  return said.length ? 1 : 0;
}

function main(argv, root) {
  if (argv[0] === '--check') return check(root, readAsked(`1/${argv[1]}`).count);
  const asked = readAsked(argv[0]);
  const files = partOf(root, asked);
  if (argv.includes('--files')) {
    console.log(files.join('\n'));
    return 0;
  }
  const settings = settingsOf(asked, process.env, new Date().toISOString().replace(/[:.]/g, '-'));
  console.log(`[parts] ${asked.part}/${asked.count}: ${files.length} spec files, port offset ${settings.E2E_PORT_OFFSET}, ${settings.E2E_RUN_DIR}`);
  const r = playwright([...asFilters(files), ...argv.slice(1)], { cwd: root, stdio: 'inherit', env: { ...process.env, ...settings } });
  if (r.error) throw r.error;
  return r.status ?? 1;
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

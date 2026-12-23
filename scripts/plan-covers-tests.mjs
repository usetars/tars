#!/usr/bin/env node
/**
 * Before a version, says which tests of the repository its runs leave out (BAC-1117). It plays nothing and starts no
 * run: it reads.
 *
 *   node scripts/plan-covers-tests.mjs --head <the version's commit> <folder>[@<commit>]...
 *
 * A folder is a plan (passes.txt) or a run (passes.txt, manifest and its results). A plan says what will play, on the
 * version unless `@<commit>` says otherwise; only a run says what passed. One pass a line:
 *
 *   type|name|patch|xdg|specs|args|env      type: e2e, units (unit files) or build (a command)
 *   # skip: <test file> | <why this version does without it>
 *
 * It exits 1 when a test file is neither played on the version nor left out with a reason, and for any doubt. The ways
 * it can be wrong are listed in __tests__/scripts/plan-covers-tests.test.ts.
 */

import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const isTest = f => /^e2e\/.*\.spec\.ts$/.test(f) || /^__tests__\/.*\.test\.tsx?$/.test(f);
const isUnit = f => f.startsWith('__tests__/');

/** The Playwright project a spec is in, as playwright.config.ts shares them out. known-errors plays after ''. */
const projectOf = f => (/\.bench\.spec\.ts$/.test(f) ? 'bench' : /cli-matrix(\.live)?\.spec\.ts$/.test(f) ? 'matrix' : '');
const PROJECT_NEEDS = { matrix: 'E2E_MATRIX', bench: 'TARS_HEAP_BENCH' };

/** What a plan's own lines install, and the variable that names it to the specs. */
const INSTALLED = { claude: 'E2E_CLAUDE', codex: 'TARS_HARNESS_CODEX', qwen: 'E2E_QWEN' };
/** Playwright options that change no test played; `--repeat-each` is a repeat on purpose. */
const HARMLESS = /^--(ignore-snapshots|retries|workers|max-failures|repeat-each|trace|reporter|timeout)(=.*)?$/;

export function readPasses(text) {
  const passes = [];
  const skips = [];
  const given = new Set();
  const problems = [];
  for (const line of text.split('\n').map(l => l.trim()).filter(Boolean)) {
    if (line.startsWith('#')) {
      const skip = /^# skip: ([^|\s]+)\s*(?:\|(.*))?$/.exec(line);
      if (skip) skips.push({ file: skip[1], reason: (skip[2] ?? '').trim() });
      const cli = /^# (claude|codex|qwen): \d+\.\d+\.\d+$/.exec(line);
      if (cli) given.add(INSTALLED[cli[1]]);
      continue;
    }
    const [type, name, patch, , specs = '', args = '', env = ''] = line.split('|');
    if (!['e2e', 'units', 'build'].includes(type) || !name || !patch) problems.push(`a line it cannot read: ${line.slice(0, 120)}`);
    else passes.push({ type, name, patch, specs, args, env });
  }
  return { passes, skips, given, problems };
}

/** Each unit file of a vitest log, with how it ended. A file the log does not name is not in it. */
export function vitestLog(log) {
  const files = {};
  // eslint-disable-next-line no-control-regex
  for (const line of log.replace(/\u001b\[[0-9;]*m/g, '').split('\n')) {
    const m = /^\s+([✓↓❯×])\s+(__tests__\/\S+\.test\.tsx?)\s/.exec(line);
    if (m) files[m[2]] = m[1] === '✓' ? 'passed' : m[1] === '↓' ? 'skipped' : 'failed';
  }
  return files;
}

/** The unit files a command plays whole, or null when it plays none. Any option that narrows a file covers nothing. */
function unitFilesOf(command, units) {
  const played = new Set();
  let any = false;
  for (const part of command.split(/[;&()]+/)) {
    const m = /\b(?:npm (?:run )?test|vitest run)(?=\s|$)(.*)$/.exec(part.trim());
    if (!m) continue;
    const words = m[1].replace(/\d?>\S*\s*\S*/g, ' ').split(/\s+/).filter(w => w && w !== '--');
    const names = [];
    const out = new Set();
    let narrowed = false;
    for (let i = 0; i < words.length; i++) {
      if (words[i] === '--exclude') out.add(words[++i]);
      else if (words[i].startsWith('--exclude=')) out.add(words[i].slice('--exclude='.length));
      else if (!words[i].startsWith('-')) names.push(words[i]);
      else if (!/^--(maxWorkers|reporter|outputFile|testTimeout)\b/.test(words[i])) narrowed = true;
    }
    if (narrowed || [...out].some(o => !units.includes(o))) continue;
    any = true;
    for (const f of units) if (!out.has(f) && (names.length === 0 || names.some(n => f === n || f.startsWith(`${n.replace(/\/$/, '')}/`)))) played.add(f);
  }
  return any ? played : null;
}

/** What a spec skips itself without: the variables its skips name, and a system the whole file is for. */
function needsOf(text) {
  const needs = new Set();
  for (const m of text.matchAll(/\b(?:test|describe)(?:\.describe)?\.skip\(/g)) {
    let i = m.index + m[0].length;
    for (let open = 1; open && i < text.length; i++) open += text[i] === '(' ? 1 : text[i] === ')' ? -1 : 0;
    const call = text.slice(m.index, i);
    for (const v of call.match(/\b(?:E2E|TARS)_[A-Z0-9_]+/g) ?? []) needs.add(v);
    const system = /process\.platform !== '(\w+)'/.exec(call);
    if (system && system[1] !== 'linux' && (m.index === 0 || text[m.index - 1] === '\n')) needs.add(system[1]);
  }
  return [...needs];
}

/** Every test of a Playwright report: its file, its title, how it ended, and why it was skipped. */
function testsOf(report) {
  const found = [];
  const walk = (suite, titles) => {
    for (const spec of suite.specs ?? []) {
      for (const t of spec.tests) {
        const last = t.results.at(-1)?.status ?? 'skipped';
        const reason = [...(t.annotations ?? []), ...(t.results.at(-1)?.annotations ?? [])].filter(a => a.type === 'skip' || a.type === 'fixme').map(a => a.description).find(Boolean);
        found.push({ file: `e2e/${spec.file}`, title: [...titles, spec.title].join(' › '), status: last, reason });
      }
    }
    for (const inner of suite.suites ?? []) walk(inner, [...titles, inner.title]);
  };
  for (const s of report.suites ?? []) walk(s, []);
  return found;
}

/**
 * @param files each test file of the version, with its text.
 * @param plans `{ name, passes, same, commit, changed }`, and for a run `{ run: true, results, units }`: the Playwright
 *   report and the unit files of each pass, by the pass's name. `same`: it plays the version's own tree.
 */
export function cover({ files, plans }) {
  const all = Object.keys(files).sort();
  if (all.length === 0) throw new Error('no test file at the version: wrong commit, or wrong folder');
  if (plans.length === 0) throw new Error('no plan and no run to compare');
  const units = all.filter(isUnit);
  const specs = all.filter(f => !isUnit(f));
  const red = [];
  const played = new Map();
  const elsewhere = {};
  const needs = {};
  const left = {};
  const skipped = {};
  const skips = [];
  const cases = new Map();
  const twice = new Map();
  const shards = new Map();
  const note = (map, key, value) => map.set(key, [...(map.get(key) ?? []), value]);

  const plays = (file, plan, pass, key) => {
    if (!plan.same) {
      const at = (plan.commit ?? '?').slice(0, 10);
      if (!elsewhere[file]?.includes(at)) (elsewhere[file] ??= []).push(at);
      return;
    }
    note(played, file, `${plan.name} ${pass.name}`);
    if (key !== null) note(twice, `${file}\n${key}`, `${plan.name} ${pass.name}`);
  };

  for (const plan of plans) {
    const { passes, skips: said, given, problems } = readPasses(plan.passes);
    skips.push(...said);
    for (const p of problems) red.push(`${plan.name}: ${p}`);
    if (passes.length === 0 && said.length === 0) red.push(`${plan.name}: no pass in it`);
    if (!plan.same) red.push(`${plan.name} plays ${(plan.commit ?? '?').slice(0, 10)}, not the version. Changed since: ${(plan.changed ?? []).join(', ') || 'unknown'}`);

    for (const pass of passes) {
      const where = `${plan.name} ${pass.name}`;
      if (pass.type !== 'e2e') {
        const names = pass.specs.split(/\s+/).filter(Boolean);
        const whole = pass.type === 'build' ? unitFilesOf(pass.specs, units) : new Set(names.filter(n => units.includes(n)));
        if (pass.type === 'units') for (const n of names) if (isTest(n) && !all.includes(n)) red.push(`${where}: the version has no ${n}`);
        if (pass.patch !== '-' || !whole?.size) continue;
        const ended = plan.units?.[pass.name];
        if (plan.run && !ended) { red.push(`${where}: no unit result in the run`); continue; }
        for (const f of whole) {
          if (!plan.run || ended[f] === 'passed') plays(f, plan, pass, `units ${pass.env}`);
          else if (ended[f] === 'failed' && plan.same) red.push(`${where}: ${f} is red`);
          else if (plan.same) skipped[f] = ['the log says no more'];
        }
        continue;
      }

      if (pass.patch !== '-' || pass.specs.startsWith('@failed:')) continue;
      const words = pass.args.split(/\s+/).filter(Boolean);
      const env = pass.env.split(/\s+/).filter(Boolean);
      const has = new Set([...given, ...env.map(e => e.split('=')[0])]);
      let project = '';
      let shard = null;
      let part = false;
      let unknown = null;
      for (let i = 0; i < words.length; i++) {
        if (words[i].startsWith('--project=')) project = words[i].slice('--project='.length);
        else if (/^--shard=\d+\/\d+$/.test(words[i])) shard = words[i].slice('--shard='.length);
        else if (/^(-g|--grep|--grep-invert)(=|$)/.test(words[i])) { part = true; break; }
        else if (!HARMLESS.test(words[i])) { unknown = words[i]; break; }
      }
      if (unknown) { red.push(`${where}: it does not know the option ${unknown}, so the pass covers nothing`); continue; }
      const named = pass.specs.split(/\s+/).filter(Boolean);
      const wanted = [];
      for (const n of named) {
        const file = n.replace(/:\d+(:\d+)?$/, '');
        if (!all.includes(file)) red.push(`${where}: the version has no ${file}`);
        else if (file === n) wanted.push(file);
      }
      const inProject = f => projectOf(f) === project && (!PROJECT_NEEDS[project] || has.has(PROJECT_NEEDS[project]));
      const whole = part ? [] : (named.length ? wanted : specs).filter(inProject);
      const key = words.some(w => w.startsWith('--repeat-each')) ? null
        : [project, ...env, ...words.filter(w => !/^--(workers|shard|retries|max-failures)/.test(w))].sort().join(' ');

      if (plan.run) {
        const report = plan.results?.[pass.name];
        if (!report) { red.push(`${where}: no result in the run, it was not played to its end`); continue; }
        const seen = new Set();
        const tests = testsOf(report);
        for (const t of tests) {
          if (!plan.same) { if (t.status === 'passed' && whole.includes(t.file)) seen.add(t.file); continue; }
          if (whole.includes(t.file)) seen.add(t.file);
          note(cases, `${t.file}\n${t.title}`, { ...t, where });
        }
        // Played again after a red is not for nothing, nor is a file that skipped itself.
        const green = f => tests.some(t => t.file === f && t.status === 'passed') && tests.every(t => t.file !== f || ['passed', 'skipped'].includes(t.status));
        for (const f of seen) plays(f, plan, pass, green(f) ? key : null);
        continue;
      }
      if (shard && !part) {
        const [at, of] = shard.split('/').map(Number);
        const id = JSON.stringify([plan.same, plan.commit ?? '', project, key, of, whole]);
        const got = shards.get(id) ?? new Set();
        shards.set(id, got.add(at));
        if (got.size < of) continue;
      }
      for (const f of whole) {
        const lacking = needsOf(files[f]).filter(v => !has.has(v));
        if (lacking.length) needs[f] = needs[f]?.length <= lacking.length ? needs[f] : lacking;
        else plays(f, plan, pass, key);
      }
    }
  }

  // A run's tests, one by one: green once on the version is green, and a red before it stays said.
  const redOnce = [];
  const passed = new Set();
  const bad = new Set();
  for (const ends of cases.values()) {
    const { file, title } = ends[0];
    const reds = ends.filter(e => !['passed', 'skipped'].includes(e.status));
    if (ends.some(e => e.status === 'passed')) {
      passed.add(file);
      for (const e of reds) redOnce.push(`${file}: ${title} (${e.where})`);
    } else if (reds.length) {
      bad.add(file);
      red.push(`${file} is red: ${title} (${reds.map(e => e.where).join(', ')})`);
    } else {
      const reason = ends.map(e => e.reason).find(Boolean);
      if (reason) { if (!skipped[file]?.includes(reason)) (skipped[file] ??= []).push(reason); }
      else if (!skips.some(s => s.file === file && s.reason)) red.push(`${file}: ${title} was skipped or never started, with no reason (${ends.map(e => e.where).join(', ')})`);
    }
  }
  const byPlan = new Set(plans.filter(p => !p.run).map(p => p.name));
  const covered = f => (played.get(f) ?? []).some(w => isUnit(f) || passed.has(f) || byPlan.has(w.slice(0, w.lastIndexOf(' '))));

  for (const { file, reason } of skips) {
    if (!files[file] && files[file] !== '') red.push(`left out on purpose, but the version has no ${file}`);
    else if (!reason) red.push(`left out with no reason: ${file}`);
    else if (covered(file)) red.push(`left out on purpose, and played: ${file}`);
    else left[file] = reason;
  }
  const missing = all.filter(f => !covered(f) && !left[f]);
  for (const f of missing) {
    const why = bad.has(f) ? 'red' : needs[f] ? `it would skip itself without ${needs[f].join(', ')}` : skipped[f] ? `every test of it was skipped: ${skipped[f].join('; ')}`
      : elsewhere[f] ? `only on ${elsewhere[f].join(', ')}` : 'in no pass';
    red.push(`not played: ${f} (${why})`);
  }
  for (const f of Object.keys(needs)) if (covered(f) || left[f]) delete needs[f];
  const doubled = Object.fromEntries([...twice].filter(([, w]) => w.length > 1).map(([k, w]) => [k.split('\n')[0], w]));
  return { total: all.length, covered: all.filter(covered), missing, left, needs, elsewhere, skipped, redOnce, twice: doubled, red };
}

const git = (...args) => execFileSync('git', args, { encoding: 'utf8', maxBuffer: 256 * 1024 * 1024 });
const readOr = (file, otherwise) => (fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : otherwise);

/** Each file's text at a commit, in one git process: "<oid> blob <size>", the bytes, a line end. */
function textsAt(commit, names) {
  const out = execFileSync('git', ['cat-file', '--batch'], { input: names.map(f => `${commit}:${f}\n`).join(''), maxBuffer: 256 * 1024 * 1024 });
  const files = {};
  let at = 0;
  for (const f of names) {
    const end = out.indexOf('\n', at);
    const size = Number(/ blob (\d+)$/.exec(out.toString('utf8', at, end))?.[1] ?? NaN);
    if (Number.isNaN(size)) throw new Error(`${f}: git cannot read it at ${commit}`);
    files[f] = out.toString('utf8', end + 1, end + 1 + size);
    at = end + size + 2;
  }
  return files;
}

/** A plan or a run, from its folder. */
function load(argument, head) {
  const [, folder, at] = /^(.*?)(?:@([0-9a-f]{7,40}))?$/.exec(argument);
  const passes = readOr(path.join(folder, 'passes.txt'), null);
  if (passes === null) throw new Error(`${folder} has no passes.txt: not a plan, or a run that never started`);
  const manifest = readOr(path.join(folder, 'manifest'), null);
  const commit = manifest === null ? at ?? head : /^sha ([0-9a-f]{40})$/m.exec(manifest)?.[1];
  if (!commit) throw new Error(`${folder}: its manifest names no commit`);
  const same = git('rev-parse', `${commit}^{tree}`) === git('rev-parse', `${head}^{tree}`);
  const plan = { name: path.basename(path.resolve(folder)), passes, commit, same, changed: same ? [] : git('diff', '--name-only', '--no-renames', commit, head).split('\n').filter(Boolean) };
  if (manifest === null) return plan;
  const results = {};
  const units = {};
  for (const { type, name } of readPasses(passes).passes) {
    const report = readOr(path.join(folder, `P-${name}-results.json`), null);
    if (report) results[name] = JSON.parse(report);
    const log = type === 'units' ? readOr(path.join(folder, `U-${name}-vitest.log`), null) : type === 'build' ? readOr(path.join(folder, 'common', 'npm-test.log'), null) ?? readOr(path.join(folder, `B-${name}.log`), null) : null;
    if (log && Object.keys(vitestLog(log)).length) units[name] = vitestLog(log);
  }
  return { ...plan, run: true, results, units };
}

function main() {
  const args = process.argv.slice(2);
  const at = args.indexOf('--head');
  if (at < 0 || !args[at + 1] || args.length < 3) throw new Error('--head <the version\'s commit> <plan or run folder>[@<commit>]...');
  const head = git('rev-parse', '--verify', `${args[at + 1]}^{commit}`).trim();
  const names = git('ls-tree', '-r', '--name-only', head, 'e2e', '__tests__').split('\n').filter(isTest);
  const files = textsAt(head, names);
  const c = cover({ files, plans: args.filter((_, i) => i !== at && i !== at + 1).map(a => load(a, head)) });
  const say = (title, lines) => { if (lines.length) console.log(`\n${title} (${lines.length})\n${lines.map(l => `  ${l}`).join('\n')}`); };
  say('left out on purpose', Object.entries(c.left).map(([f, r]) => `${f}: ${r}`));
  say('tests skipped while the file played', Object.entries(c.skipped).filter(([f]) => c.covered.includes(f)).map(([f, r]) => `${f}: ${r.join('; ')}`));
  say('red, then green on the same head', c.redOnce);
  say('played twice for nothing', Object.entries(c.twice).map(([f, w]) => `${f}: ${w.join(', ')}`));
  say('RED', c.red);
  console.log(`\n[plan] ${head.slice(0, 10)}: ${c.covered.length} of ${c.total} test files played, ${Object.keys(c.left).length} left out on purpose, ${c.missing.length} missing`);
  process.exitCode = c.red.length ? 1 : 0;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) main();

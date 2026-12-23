#!/usr/bin/env node
/**
 * Which tests a pull request's changed files can break (BAC-1123):
 *
 *   node scripts/choose-tests.mjs --base origin/train/3.0.0 [--json]
 *
 * For a pull request only. The whole suite is played on each train's head and before each version, and the whole matrix
 * before each version: on `main` and on a `train/` branch the answer is everything.
 *
 * It plays nothing, it says what to play. The direction is scope-checks.mjs's: a file is left out of a run only when
 * something says it cannot matter there, and whatever nothing classifies plays everything. The ways it can be wrong are
 * at the head of __tests__/scripts/choose-tests.test.ts.
 *
 * How a file is read:
 * - Imports, written out or in a mock, are followed. A test that finds files another way (a folder walk, a path of the
 *   repository, an import built at run time) always plays, since nothing says what it reads.
 * - A file of the app that only one page or one IPC handler reaches (OWNERS) plays the specs that name that page, and
 *   the surfaces. A handler also counts for every page that calls its channels, read from the preload bridge.
 * - An API route is its page's when the MCP server of the same name is the only one to call it.
 * - A file whose program is the same without its comments and its types plays no spec: the types are always checked.
 * - Everything else of the app, and what is run or read by its path, plays everything.
 */

import { execFileSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { decide } from './scope-checks.mjs';

const ts = createRequire(import.meta.url)('typescript');

/**
 * The files of the app nothing else reaches it by: a page, which the shell only mounts, or a handler, which main.ts only
 * registers. Each with the words a spec that opens it cannot do without. A page or a handler that is not here plays
 * everything: the dashboard and the agents page, which nearly every spec opens, are left out on purpose.
 */
export const OWNERS = {
  'src/app/chat/page.tsx': /chat/i,
  'src/app/crons/page.tsx': /cron/i,
  'src/app/kanban/page.tsx': /kanban/i,
  'src/app/load-window/page.tsx': /load/i,
  'src/app/logs/page.tsx': /\blogs\b/i,
  'src/app/memory/page.tsx': /memory|brain/i,
  'src/app/project/page.tsx': /project/i,
  'src/app/projects/page.tsx': /project/i,
  'src/app/resources/page.tsx': /resource/i,
  'src/app/review/page.tsx': /review/i,
  'src/app/settings/page.tsx': /settings/i,
  'src/app/skills/page.tsx': /skill|extension|plugin/i,
  'src/app/traces/page.tsx': /trace/i,
  'src/app/usage/page.tsx': /usage|cost|budget/i,
  'src/app/vault/page.tsx': /vault/i,
  'src/app/whats-new/page.tsx': /whats-new|what's new/i,
  // Its content alone: a broken entry stops the types and the surfaces, which show the page.
  'src/data/changelog.ts': /whats-new/i,
  'electron/handlers/gws-handlers.ts': /gws|google/i,
  'electron/handlers/load-handlers.ts': /load/i,
  'electron/handlers/memory-handlers.ts': /memory|brain/i,
  'electron/handlers/obsidian-handlers.ts': /obsidian|vault/i,
  'electron/handlers/review-handlers.ts': /review/i,
  'electron/handlers/team-template-handlers.ts': /template|team/i,
  'electron/handlers/template-handlers.ts': /template/i,
  'electron/handlers/vault-handlers.ts': /vault/i,
  'electron/handlers/vault-project-files-handlers.ts': /vault/i,
  'electron/services/api-routes/kanban-routes.ts': /kanban/i,
  'electron/services/api-routes/vault-routes.ts': /vault/i,
};

/** The CLIs whose own files (its provider, its hooks) matter to no other. Claude Code's are every key provider's too. */
const CLIS = { 'agy|antigravity': /\bagy\b|antigravity/i, amp: /\bamp\b/i, codex: /codex/i, gemini: /gemini/i, grok: /grok/i, kilo: /kilo/i, opencode: /opencode/i, pi: /\bpi\b/i, 'qwen-code': /qwen/i };

/** A CLI whose test with the real program is played from outside the repository: named, so that it is asked for. */
export const OUTSIDE = { kilo: 'e2e/kilo-real.live.spec.ts' };

/**
 * The tests with a real CLI that need an account, spend tokens or need another program's installation: due before each
 * version, not on a pull request. Every other one runs against a model in the test itself. One not named here is asked for.
 */
export const WITH_AN_ACCOUNT = {
  'e2e/chrome-without-asking.live.spec.ts': 'a claude.ai account and Chrome',
  'e2e/cli-matrix.live.spec.ts': 'the real matrix, real models',
  'e2e/codex-real.live.spec.ts': 'a Codex account',
  'e2e/hermes-webhook.live.spec.ts': 'a Hermes installation',
  'e2e/kanban-hermes.live.spec.ts': 'a Hermes installation',
  'e2e/qwen-code.live.spec.ts': 'a real model',
  'e2e/tars-rules-read-first.live.spec.ts': 'a real model',
};

/** What no running code reads. The interface's inventory is checked by e2e:guard, which every choice plays. */
const DOCUMENTS = /^([^/]+\.md|(design|screenshots|landing|hermes-plugins|\.github)\/.*|\.(gitignore|gitattributes|editorconfig|nvmrc|eslintignore|prettierignore))$/;

const CODE = /\.(tsx?|mts|cts|mjs|cjs|js)$/;
const SURFACES = 'e2e/surfaces.spec.ts';
const MATRIX = 'e2e/cli-matrix.spec.ts';
/** The helpers nearly every spec loads: what they seed says nothing of what a spec opens. */
const EVERY_SPEC = new Set(['e2e/fixture.mjs', 'e2e/ports.mjs']);
const isUnit = f => /^__tests__\/.*\.test\.tsx?$/.test(f);
const isLive = f => /^e2e\/.*\.live\.spec\.ts$/.test(f);
const isSpec = f => /^e2e\/.*\.spec\.ts$/.test(f) && f !== MATRIX && !isLive(f);
const isApp = f => /^(src|electron)\//.test(f);

/** A test that finds files another way than by an import: a path of the repository, or a name made at run time. */
const FINDS_FILES = /__dirname|__filename|import\.meta|process\.cwd\(\)|\b(?:import|require)\(\s*[^'"\s)]|\bgit\b.*ls-files|(?:readFileSync|readdirSync|existsSync|path\.resolve|path\.join)\(\s*['"`][\w.@-]/;

/** Always played: together they take less than choosing among them would save. */
const ALWAYS = ['npx tsc --noEmit', 'npx tsc -p electron/tsconfig.json', 'npm run lint', 'npm run lint:design', 'npm run check:dashes', 'npm run check:names', 'npm run e2e:guard'];
const CONTRACT = 'node __tests__/mcp/contracts/mcp-servers.contract.mjs';

/** The files, and who imports whom. A mock's path counts as an import: the test stands on that file's shape. */
export function readTree({ files, read }) {
  const names = new Set(files);
  const texts = new Map();
  const kept = f => {
    if (!texts.has(f)) texts.set(f, read(f));
    return texts.get(f);
  };
  const text = f => (CODE.test(f) ? kept(f) : '');
  const imports = new Map();
  const importers = new Map();
  for (const f of files) {
    if (!CODE.test(f) || f.startsWith('landing/')) continue;
    const named = ts.preProcessFile(text(f), true, true).importedFiles.map(i => i.fileName);
    for (const m of text(f).matchAll(/\b(?:mock|unmock|doMock|importActual|importOriginal|resolve)(?:<[^>]*>)?\(\s*['"`]((?:\.|@\/)[^'"`]+)['"`]/g)) named.push(m[1]);
    const found = new Set();
    for (const name of named) {
      if (!/^(\.|@\/)/.test(name)) continue;
      const at = name.startsWith('@/') ? `src/${name.slice(2)}` : path.posix.join(path.posix.dirname(f), name);
      const file = [at, ...['.ts', '.tsx', '.d.ts', '.mjs', '.js', '.cjs', '.json', '/index.ts', '/index.tsx'].map(e => at + e), at.replace(/\.js$/, '.ts')].find(x => names.has(x));
      if (file) found.add(file);
    }
    imports.set(f, found);
    for (const file of found) {
      if (!importers.has(file)) importers.set(file, new Set());
      importers.get(file).add(f);
    }
  }
  return { files, names, text, kept, imports, importers, reached: new Map() };
}

function reachedFrom(tree, start) {
  if (tree.reached.has(start)) return tree.reached.get(start);
  const seen = new Set([start]);
  const next = [start];
  while (next.length) for (const f of tree.imports.get(next.pop()) ?? []) if (!seen.has(f)) { seen.add(f); next.push(f); }
  tree.reached.set(start, seen);
  return seen;
}

/** What a spec says it opens: its own words, and those of the helpers it does not share with every other spec. */
function words(tree, spec) {
  return [...reachedFrom(tree, spec)].filter(f => f.startsWith('e2e/') && !EVERY_SPEC.has(f)).map(tree.text).join('\n');
}

/** The pages and handlers a file of the app is only reached by, or null when something else reaches it. */
function ownersOf(tree, file) {
  const owners = new Set();
  const seen = new Set([file]);
  const next = [file];
  while (next.length) {
    const f = next.pop();
    if (OWNERS[f]) { owners.add(f); continue; }
    const above = [...(tree.importers.get(f) ?? [])].filter(isApp);
    if (above.length === 0) return null;
    for (const a of above) if (!seen.has(a)) { seen.add(a); next.push(a); }
  }
  return owners;
}

/** The names a channel has in the preload bridge, outermost first: 'vault:list' is ['vault', 'list']. */
function bridge(tree) {
  const channels = new Map();
  const file = 'electron/preload.ts';
  if (!tree.names.has(file)) return channels;
  const visit = (node, at) => {
    const here = ts.isPropertyAssignment(node) ? [...at, node.name.getText(source).replace(/['"]/g, '')] : at;
    if (ts.isStringLiteralLike(node) && here.length) channels.set(node.text, [...(channels.get(node.text) ?? []), here]);
    ts.forEachChild(node, child => visit(child, here));
  };
  const source = ts.createSourceFile(file, tree.text(file), ts.ScriptTarget.Latest, true);
  visit(source, []);
  return channels;
}

/** The files of the window that call a handler, or null when one of its channels is not in the bridge. */
function callersOf(tree, handler) {
  const text = tree.text(handler);
  const channels = bridge(tree);
  const handled = [...text.matchAll(/ipcMain\.\w+\(\s*([^,\s)]+)/g)].map(m => /^(['"`])([^'"`$]+)\1$/.exec(m[1])?.[2]);
  if (handled.length === 0 || handled.some(c => !c || !channels.has(c))) return null;
  // What it sends to the window, by any helper, is a name of the bridge too.
  const sent = [...text.matchAll(/['"`]([\w-]+:[\w:-]+)['"`]/g)].map(m => m[1]).filter(c => channels.has(c));
  const ways = [...new Set([...handled, ...sent])].flatMap(c => channels.get(c)).map(way => way.map(n => new RegExp(`\\b${n}\\b`)));
  return tree.files.filter(f => f.startsWith('src/') && CODE.test(f) && ways.some(way => way.every(n => n.test(tree.text(f)))));
}

/** A file's program: what runs, without its comments and its types. */
const program = (file, text) => ts.transpileModule(text, { fileName: file, compilerOptions: { removeComments: true, target: ts.ScriptTarget.ESNext, module: ts.ModuleKind.ESNext, jsx: ts.JsxEmit.Preserve, allowJs: true } }).outputText;

/** Whether the MCP server of its name is the only one to call a route's addresses. */
function onlyItsServerCalls(tree, route) {
  const name = path.posix.basename(route).replace('-routes.ts', '');
  const address = `/api/${name}`;
  const shipped = f => /^(src|electron|hooks|mods|scripts|mcp-[^/]+)\//.test(f) && /\.(tsx?|mts|cts|mjs|cjs|js|sh|ps1|cmd|py|json|md)$/.test(f);
  const names = text => text.replaceAll('\\/', '/').includes(address);
  return !tree.files.some(f => f !== route && !f.startsWith(`mcp-${name}/`) && shipped(f) && names(tree.kept(f)) && (!CODE.test(f) || names(program(f, tree.text(f)))));
}

/** Whether a file runs the same as before: its program, without its comments and its types. */
function runsTheSame(file, before, after) {
  if (file.endsWith('.d.ts')) return true;
  if (before === null || before === undefined || !CODE.test(file)) return false;
  if ([before, after].some(t => /webpack[A-Z]|turbopack|@vite|@jsx/.test(t))) return false;
  return program(file, before) === program(file, after);
}

/** The specs a file only pages or handlers reach can break, or null for all of them. */
function specsOf(tree, file, specs) {
  const owners = ownersOf(tree, file);
  if (!owners) return null;
  for (const handler of [...owners].filter(o => o.startsWith('electron/'))) {
    if (handler.includes('/api-routes/')) {
      if (!onlyItsServerCalls(tree, handler)) return null;
      continue;
    }
    const callers = callersOf(tree, handler);
    if (!callers) return null;
    for (const caller of callers) {
      const pages = ownersOf(tree, caller);
      if (!pages) return null;
      for (const p of pages) owners.add(p);
    }
  }
  const chosen = new Set([SURFACES]);
  for (const owner of owners) {
    const named = specs.filter(s => OWNERS[owner].test(words(tree, s)));
    if (named.length === 0 && owner !== 'src/data/changelog.ts') return null;
    for (const s of named) chosen.add(s);
  }
  return chosen;
}

/**
 * What to play for these changed files. `branch` is the branch they are on; `before(file)` is a file's text before the
 * change, null when it was not there. Without it, no change is read as words alone.
 * @returns the commands every choice plays, the unit files, the specs, the matrix, the tests with real CLIs (`live`:
 *          `files` to play now, those kept `outside` the repository, those left for `later`, the version, and the CLIs
 *          that have `none`), the changed tests whose types no other command reads, and why each file plays what it plays.
 */
export function choose(changed, tree, { branch = '', before = () => null } = {}) {
  const files = [...new Set(changed.filter(Boolean))].sort();
  const units = tree.files.filter(isUnit);
  const specs = tree.files.filter(isSpec);
  const lives = tree.files.filter(isLive);
  const unit = { all: false, files: new Set() };
  const e2e = { all: false, files: new Set() };
  const live = { files: new Set(), outside: new Set(), later: new Set(), none: new Set() };
  const types = new Set();
  const why = [];
  let matrix = false;
  let contract = false;

  /** Only a real CLI says whether it still understands what Tars tells it: every one, or the only one a file is for. */
  const realClis = cli => {
    const its = lives.filter(f => !cli || CLIS[cli].test(tree.text(f)));
    for (const f of its) (WITH_AN_ACCOUNT[f] ? live.later : live.files).add(f);
    for (const c of Object.keys(OUTSIDE)) if (!cli || cli === c) live.outside.add(OUTSIDE[c]);
    if (cli && its.length === 0 && !OUTSIDE[cli]) live.none.add(cli);
  };
  const everything = (file, reason, cli) => {
    unit.all = e2e.all = matrix = contract = true;
    realClis(cli);
    why.push({ file, plays: 'everything', reason });
  };

  if (files.length === 0) everything('', 'nothing to compare, so nothing can be ruled out');
  if (/^(main$|train\/)/.test(branch)) everything('', `${branch} is no pull request's branch: everything plays there`);

  const unitReach = new Map(units.map(t => [t, reachedFrom(tree, t)]));
  const specReach = new Map([...specs, MATRIX, ...lives].filter(t => tree.names.has(t)).map(t => [t, reachedFrom(tree, t)]));
  const suite = reachedFrom(tree, 'playwright.config.ts');
  const runner = reachedFrom(tree, 'vitest.config.mts');
  if (files.length) {
    for (const [t, reach] of unitReach) if ([...reach].some(f => f.startsWith('__tests__/') && FINDS_FILES.test(tree.text(f)))) unit.files.add(t);
  }

  for (const file of files) {
    const here = tree.names.has(file);
    const name = path.posix.basename(file);
    if (isUnit(file) && !here) { why.push({ file, plays: 'nothing', reason: 'a test taken away' }); continue; }

    if (here && !isUnit(file) && !DOCUMENTS.test(file) && runsTheSame(file, before(file), tree.text(file))) {
      if (/^(e2e|__tests__)\//.test(file)) types.add(file);
      why.push({ file, plays: 'the unit files that read the repository', reason: 'only its comments or its types changed' });
      continue;
    }

    // Whoever imports it, tests and specs alike, whatever it is.
    for (const [t, reach] of unitReach) if (reach.has(file)) unit.files.add(t);
    if (/^(e2e|__tests__)\/.*\.[cm]?tsx?$/.test(file) && here) types.add(file);
    if (DOCUMENTS.test(file)) { why.push({ file, plays: 'the unit files that read the repository', reason: 'no running code reads it' }); continue; }
    if (/^mcp-[^/]+\//.test(file) || file.startsWith('__tests__/mcp/contracts/')) contract = true;

    if (suite.has(file) || file.startsWith('e2e/__screenshots__/')) {
      e2e.all = matrix = true;
      why.push({ file, plays: 'every spec', reason: "the suite's own configuration, or its pictures" });
      continue;
    }
    if (runner.has(file) || file.startsWith('__tests__/setup/')) {
      unit.all = true;
      why.push({ file, plays: 'every unit file', reason: "the unit suite's own configuration" });
      continue;
    }

    if (/^(e2e|__tests__|scripts)\//.test(file)) {
      const hit = [...specReach].filter(([t, reach]) => reach.has(file) || (t !== file && words(tree, t).includes(name))).map(([t]) => t);
      for (const t of hit) {
        if (t === MATRIX) matrix = true;
        else (isLive(t) ? live : e2e).files.add(t);
      }
      if (file.startsWith('e2e/') && !here && !/\.spec\.ts$/.test(file)) everything(file, 'a helper of the specs, taken away');
      else why.push({ file, plays: 'the tests that use it', reason: `${hit.length} spec(s)` });
      continue;
    }

    if (/^mcp-[^/]+\//.test(file)) {
      const server = file.split('/')[0];
      const hit = specs.filter(s => words(tree, s).includes(server));
      if (hit.length === 0) { everything(file, `no spec names ${server}`); continue; }
      for (const s of hit) e2e.files.add(s);
      matrix = true;
      if (server === 'mcp-orchestrator') realClis();
      why.push({ file, plays: `the specs that name ${server}, its contract and the matrix`, reason: 'a server of its own process' });
      continue;
    }

    const cli = Object.keys(CLIS).find(c => new RegExp(`^(electron/providers|hooks)/(${c})[-/.]`).test(file));
    if (here && isApp(file) && CODE.test(file)) {
      const chosen = specsOf(tree, file, specs);
      if (chosen) {
        for (const s of chosen) e2e.files.add(s);
        if ([...ownersOf(tree, file)].some(o => o.includes('/api-routes/'))) contract = true;
        why.push({ file, plays: `${chosen.size} spec(s)`, reason: `reached only by ${[...ownersOf(tree, file)].join(', ')}` });
        continue;
      }
      e2e.all = true;
      // The app starts it by its path, or it is an entry: no import says which unit file looks at it.
      if (![...(tree.importers.get(file) ?? [])].some(isApp)) unit.all = true;
      if (decide([file]).runMatrix) {
        matrix = true;
        realClis(cli);
      }
      why.push({ file, plays: 'every spec', reason: 'reached by the whole app, or by no import' });
    } else {
      everything(file, here ? 'run or read by its path, or never classified' : 'taken away, renamed, or never seen', here ? cli : undefined);
    }
  }

  // One the pull request itself changes is asked for, tokens or not.
  for (const f of live.files) live.later.delete(f);

  return {
    commands: contract ? [...ALWAYS, CONTRACT] : ALWAYS,
    types: [...types].sort(),
    unit: { all: unit.all, files: unit.all ? units : [...unit.files].sort() },
    e2e: { all: e2e.all, files: e2e.all ? specs : [...e2e.files].sort() },
    matrix,
    live: Object.fromEntries(Object.entries(live).map(([k, v]) => [k, [...v].sort()])),
    why,
  };
}

const git = (...args) => execFileSync('git', args, { encoding: 'utf8', maxBuffer: 256 * 1024 * 1024 });

function main() {
  const at = process.argv.indexOf('--base');
  if (at < 0 || !process.argv[at + 1]) throw new Error('--base <the branch the pull request goes into>');
  const base = git('merge-base', process.argv[at + 1], 'HEAD').trim();
  const files = git('ls-files').split('\n').filter(f => f && fs.existsSync(f));
  const changed = git('diff', '--name-only', '--no-renames', base).split('\n').concat(git('ls-files', '--others', '--exclude-standard').split('\n'));
  const before = f => {
    try {
      return execFileSync('git', ['show', `${base}:${f}`], { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024, stdio: ['ignore', 'pipe', 'ignore'] });
    } catch {
      return null;
    }
  };
  const c = choose(changed, readTree({ files, read: f => fs.readFileSync(f, 'utf8') }), { branch: git('branch', '--show-current').trim(), before });
  if (process.argv.includes('--json')) return console.log(JSON.stringify(c, null, 2));
  for (const w of c.why) console.log(`[choice] ${w.file || '(all)'}: ${w.plays}. ${w.reason}`);
  console.log(`[choice] always: ${c.commands.join(' && ')}`);
  if (c.types.length) console.log(`[choice] types, with a tsconfig that extends ./tsconfig.json and includes only: ${c.types.join(' ')}`);
  console.log(`[choice] unit: ${c.unit.all ? 'npm test' : `npx vitest run ${c.unit.files.join(' ')}`}`);
  console.log(`[choice] e2e: ${c.e2e.all ? 'npm run e2e' : c.e2e.files.length ? `npx playwright test ${c.e2e.files.join(' ')}` : 'none'}`);
  console.log(`[choice] matrix: ${c.matrix ? 'npm run e2e:matrix' : 'none'}`);
  console.log(`[choice] with the real CLIs: ${c.live.files.join(' ') || 'none'}`);
  if (c.live.later.length) console.log(`[choice] left to the version, they spend tokens or need an account: ${c.live.later.join(' ')}`);
  for (const cli of c.live.none) console.log(`[choice] NO test plays the real ${cli}: the gate says so`);
  for (const f of c.live.outside) console.log(`[choice] ${f} is NOT in the repository: the gate asks for it, or says it was not played`);
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) main();

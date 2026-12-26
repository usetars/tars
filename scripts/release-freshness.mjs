#!/usr/bin/env node
/**
 * Whether what a version of Tars goes out with is recent enough: the Electron package-lock.json locks, and the
 * packages npm has a high or critical advisory for, in the app's lock and in each MCP server's.
 *
 * `npm run check:freshness` asks at the start of a version, when there is time to update. `npm run release` asks again
 * before it builds and writes the answer's date in the build's record, which `--publish-built` reads: 7 days at most.
 *
 * It refuses:
 *   - an Electron that misses a severe fix: a release of its major that has been out for more than 14 days fixes something
 *     severe, by an advisory of Electron's (or npm's) or by what its notes say it takes from Chromium. Electron gives those
 *     fixes no severity, so each counts as severe;
 *   - an Electron with a severe advisory that no release of its major fixes, or whose major Electron no longer follows (it
 *     follows its three newest): nothing would ever say that a fix is missed;
 *   - a high or critical advisory on a package that ships, in the app or in an MCP server;
 *   - no answer. A service that is down, an answer it cannot read whole, or one that says nothing where something is
 *     known, is a refusal and never a pass.
 * It warns, and passes, for an Electron that is only behind, for a fix out for 14 days or less, and for an advisory on a
 * package that only builds or tests Tars.
 *
 * The way out, for a fix that cannot wait: what is refused is accepted by name, for 60 days at most and 30 for Electron,
 * once the Audit has written that it can be, in a list kept outside the repository, which is public:
 * ~/.tars-private/release-exceptions.json (TARS_RELEASE_EXCEPTIONS names another), as check-private-names.mjs keeps its
 * own.
 *   [{ "package": "some-package", "version": "1.2.3", "ids": ["GHSA-xxxx-xxxx-xxxx"], "reason": "why it can wait",
 *      "until": "2027-01-15", "signedBy": "who of the Audit", "review": "/path/of/what/they/wrote.md" }]
 * An id is the advisory's; for Electron it is also the release that has the fixes from Chromium ("44.13.4"), or
 * "unsupported". It covers that version and those ids: anything else still refuses, the fixes of a later release included.
 * Never silent: without the list the check refuses, and `[]` is a list that accepts nothing; each exception used is said
 * whole. The check cannot tell who wrote an entry: it asks for a name, and for a review that is there.
 *
 * It sends npm the names and versions of the locks, as `npm audit` does, and nothing else to anyone.
 */
import { existsSync, readdirSync, readFileSync, realpathSync } from 'node:fs';
import { isBuiltin } from 'node:module';
import { homedir } from 'node:os';
import { dirname, isAbsolute, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Refusal } from './mac-signing.mjs';
import { compareVersions } from './prune-releases.mjs';

const DAY = 86_400_000;
/** How long a release of Electron's major that fixes something severe may be out before a version must carry it. */
const BEHIND_DAYS = 14;
/** Electron follows its three newest majors (its electron-timelines document). */
const FOLLOWED_MAJORS = 3;
/** Electron's list has a nightly most days: one that stopped this long ago is not today's. */
const LIST_DAYS = 30;
/** The same for fixes from Chromium: no major went 15 days without one from October to December 2026. */
const NOTES_DAYS = 30;
/** How long what is refused can be accepted: an Electron with a known hole, half as long. */
const ACCEPTED_DAYS = 60;
const ACCEPTED_ELECTRON_DAYS = 30;
/** How long the check of a build holds for its publication. */
const BUILD_DAYS = 7;

const ELECTRON_RELEASES = 'https://releases.electronjs.org/releases.json';
const ELECTRON = 'https://api.github.com/repos/electron/electron';
const GITHUB = new URL(ELECTRON).host;
/** The newest 100: years of them, when a major is followed for months. */
const ELECTRON_ADVISORIES = `${ELECTRON}/security-advisories?state=published&sort=published&direction=desc&per_page=100`;
/** How the notes of a release name what it takes from Chromium: "Backported fixes from upstream", "Updated Chromium to". */
const CHROMIUM_FIX = /backported fix|updated chromium to|\bCVE-\d{4}-\d/i;
const NPM_ADVISORIES = 'https://registry.npmjs.org/-/npm/v1/security/advisories/bulk';
const NPM = new URL(NPM_ADVISORIES).host;
/** A package and version npm has an advisory for. If npm does not say so, its silence on the others means nothing. */
const CANARY = { name: 'minimist', version: '0.0.8', id: 'GHSA-xvch-5gv4-984h' };

const SEVERITIES = ['info', 'low', 'moderate', 'high', 'critical'];
const SEVERE = ['high', 'critical'];
/** Where a package is that only builds or tests Tars. */
const TOOL = 'build and tests';
/** What the build in package.json takes the app's own code from; and how that code, or its CSS, names a package. */
const APP_CODE = ['src', 'electron', 'mods', 'hooks'];
const IMPORTED = /(?:\bfrom|\bimport|\bimport\(|\brequire\(|@import)\s*["'](@[^/"']+\/[^/"']+|[^./@"'][^/"']*)/g;
const privateList = () => process.env.TARS_RELEASE_EXCEPTIONS || join(homedir(), '.tars-private', 'release-exceptions.json');

const days = ms => Math.floor(ms / DAY);

/**
 * The JSON a service answers, or a Refusal. The delay covers the whole answer, not its first byte.
 * @param {string} url
 * @param {{ body?: unknown, timeoutMs?: number }} [options] `body` is sent as JSON, with a POST
 */
export async function askJson(url, { body, timeoutMs = 30_000 } = {}) {
  const sent = body === undefined ? {} : { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) };
  let why;
  try {
    const answer = await fetch(url, { ...sent, signal: AbortSignal.timeout(timeoutMs) });
    const text = await answer.text();
    if (answer.ok) return JSON.parse(text);
    why = `HTTP ${answer.status}`;
  } catch (err) {
    why = err.cause?.code ?? err.message;
  }
  throw new Refusal(`${new URL(url).host} gave no answer to read (${why}): ask again, a version is not released without it`);
}

function readJson(path, what) {
  try {
    return JSON.parse(readFileSync(path, 'utf8'));
  } catch {
    throw new Refusal(`${what} cannot be read`);
  }
}

/**
 * The packages a lock marks `dev` and that the code in `folders` imports all the same, with what they depend on: a build
 * takes them into what it writes, so they ship. By name, so a copy too many is counted and never one too few. Not
 * electron, which ships as the program its package downloads: electronFindings answers for it.
 */
function importedTools(root, folders, packages) {
  const names = new Set();
  const read = folder => {
    for (const entry of readdirSync(folder, { withFileTypes: true })) {
      const path = join(folder, entry.name);
      if (entry.isDirectory()) {
        if (!['node_modules', 'dist'].includes(entry.name)) read(path);
      } else if (/\.([cm]?[jt]sx?|css)$/.test(entry.name)) {
        for (const [, name] of readFileSync(path, 'utf8').matchAll(IMPORTED)) {
          if (!isBuiltin(name) && name !== 'electron' && packages[`node_modules/${name}`]?.dev) names.add(name);
        }
      }
    }
  };
  for (const folder of folders) if (existsSync(join(root, folder))) read(join(root, folder));
  // A Set gives what is added to it while it is read.
  for (const name of names) {
    for (const [path, entry] of Object.entries(packages)) {
      if (path.endsWith(`node_modules/${name}`)) for (const needed of Object.keys(entry.dependencies ?? {})) names.add(needed);
    }
  }
  return names;
}

/**
 * Every package the locks hold: its name, then each version and where it is. The app's lock, and each MCP server's,
 * whose bundle ships in the app.
 *
 * What ships is what npm does not mark `dev`, which is what electron-builder packs and esbuild can bundle, and
 * importedTools. Set against the app of 2.1.1: the 226 packages in its archive and the 11 in each server's bundle all
 * count as shipped here. It counts a few that do not ship, such as next's compilers, and refuses for them too.
 * @param {string} root
 * @returns {Map<string, Map<string, Set<string>>>}
 */
export function lockedPackages(root) {
  const servers = readdirSync(root, { withFileTypes: true })
    .filter(entry => entry.isDirectory() && entry.name.startsWith('mcp-') && existsSync(join(root, entry.name, 'package.json')))
    .map(entry => entry.name)
    // mcp-shared depends on nothing and has no lock.
    .filter(name => existsSync(join(root, name, 'package-lock.json'))
      || Object.keys(readJson(join(root, name, 'package.json'), `${name}/package.json`).dependencies ?? {}).length > 0);
  const held = new Map();
  for (const folder of ['', ...servers]) {
    const file = join(folder, 'package-lock.json');
    const packages = readJson(join(root, file), file)?.packages;
    if (!packages || typeof packages !== 'object') throw new Refusal(`${file} lists no packages: npm install writes one that does`);
    const tools = importedTools(root, folder ? [folder] : APP_CODE, packages);
    for (const [path, entry] of Object.entries(packages)) {
      const at = path.lastIndexOf('node_modules/');
      // The project itself, or a link to a folder of it: not npm's.
      if (at < 0 || entry.link) continue;
      const name = entry.name ?? path.slice(at + 'node_modules/'.length);
      if (typeof entry.version !== 'string') throw new Refusal(`${file} gives ${name} no version`);
      if (!held.has(name)) held.set(name, new Map());
      const versions = held.get(name);
      if (!versions.has(entry.version)) versions.set(entry.version, new Set());
      versions.get(entry.version).add(entry.dev && !tools.has(name) ? TOOL : folder || 'the app');
    }
  }
  return held;
}

/**
 * Whether an advisory's range covers a version. npm and Electron write one in many ways, and a comma is "and" in some and
 * "or" in others: a lower bound, or a version alone, opens a new interval. What cannot be read covers every version.
 * @param {unknown} range
 * @param {string} version
 */
export function covers(range, version) {
  if (!/^\d+\.\d+\.\d+$/.test(version)) return true;
  const at = version.split('.').map(Number);
  /** How far the version is from a bound, whose last numbers may be missing. */
  const from = (bound, missing) => at.map((n, i) => n - (bound[i] ?? missing)).find(d => d !== 0) ?? 0;
  return String(range).replace(/([<>=])\s+/g, '$1').split('||').some(part => {
    const intervals = [];
    const words = part.split(/[\s,]+/).filter(Boolean);
    for (const word of words) {
      const [, op = '=', major, minor, patch, pre] = /^(>=|<=|>|<|=)?(\d+)(?:\.(\d+))?(?:\.(\d+))?(-[\w.-]+)?$/.exec(word) ?? [];
      if (major === undefined || (op === '=' && patch === undefined)) return true;
      const far = from([major, minor, patch].filter(Boolean).map(Number), op === '<=' || op === '>' ? Infinity : 0);
      // A pre-release comes before its version, and the version asked about is never one.
      const holds = { '>=': far >= 0, '<': far < 0, '=': far === 0 && !pre, '>': pre ? far >= 0 : far > 0, '<=': pre ? far < 0 : far <= 0 }[op];
      if (op.startsWith('<') && intervals.length) intervals.push(intervals.pop() && holds);
      else intervals.push(holds);
    }
    return !words.length || intervals.includes(true);
  });
}

/** Electron's own severe advisories on its npm package, in the shape npm gives its own. It has some that npm has not. */
function electronAdvisories(answer) {
  const unreadable = () => new Refusal(`${GITHUB} answered something this check cannot read (Electron's advisories)`);
  if (!Array.isArray(answer) || !answer.length) throw unreadable();
  return answer.flatMap(advisory => {
    const { ghsa_id: id, severity, summary: title, html_url: url, vulnerabilities } = advisory ?? {};
    if (!id || !['low', 'medium', 'high', 'critical'].includes(severity) || !Array.isArray(vulnerabilities)) throw unreadable();
    return vulnerabilities
      .filter(v => v?.package?.ecosystem === 'npm' && v.package.name === 'electron')
      .map(v => ({ id, severity, title, url, vulnerable_versions: v.vulnerable_version_range }));
  }).filter(advisory => SEVERE.includes(advisory.severity));
}

/** Whether the notes of a release of Electron say it takes fixes from Chromium. */
function fixesChromium(answer, version) {
  // Electron writes the title alone when it has nothing to say: a release without it is not one this can read.
  if (answer?.tag_name !== `v${version}` || typeof answer.body !== 'string' || !answer.body.startsWith(`# Release Notes for v${version}`)) {
    throw new Refusal(`${GITHUB} answered something this check cannot read (the notes of Electron ${version})`);
  }
  return CHROMIUM_FIX.test(answer.body);
}

/**
 * What is wrong with the Electron locked: from Electron's list of releases, the notes of those it misses, Electron's
 * advisories, and the ones npm has on it (`known`, as npm gives them).
 * @param {{ version: string, now: number, ask: (url: string) => Promise<any>, known?: any[] }} options
 * @returns {Promise<Array<{ package: string, versions: string[], id: string, text: string, refused: boolean }>>}
 */
export async function electronFindings({ version, now, ask, known = [] }) {
  const releases = await ask(ELECTRON_RELEASES);
  const list = Array.isArray(releases) ? releases.map(r => ({ version: String(r?.version), at: Date.parse(r?.fullDate ?? r?.date) })) : [];
  if (!list.length || list.some(r => Number.isNaN(r.at))) throw new Refusal('Electron\'s list of releases cannot be read');
  const newest = list.reduce((latest, r) => Math.max(latest, r.at), 0);
  if (newest > now + DAY) throw new Refusal('Electron\'s list holds a release from after today: this computer\'s clock is wrong');
  if (now - newest > LIST_DAYS * DAY) throw new Refusal(`the last release in Electron's list is ${days(now - newest)} days old: the list is not today's`);

  const stable = list.filter(r => /^\d+\.\d+\.\d+$/.test(r.version));
  if (!stable.some(r => r.version === version)) throw new Refusal(`Electron's list has no release ${version}, which package-lock.json locks`);

  const majorOf = v => Number(v.split('.')[0]);
  const major = majorOf(version);
  const followed = [...new Set(stable.map(r => majorOf(r.version)))].sort((a, b) => b - a).slice(0, FOLLOWED_MAJORS);
  const findings = [];
  const add = (id, refused, text) => findings.push({ package: 'electron', versions: [version], id, refused, text: `electron ${version}: ${text}` });
  if (!followed.includes(major)) add('unsupported', true, `Electron follows ${followed.join(', ')}, and no longer ${major}`);

  const missed = stable.filter(r => majorOf(r.version) === major && compareVersions(r.version, version) < 0).sort((a, b) => a.at - b.at);
  const [last] = missed.map(r => r.version).sort(compareVersions);
  // From the first release that has the fix: from the newest, a major released every week would never be late.
  const late = fix => now - fix.at > BEHIND_DAYS * DAY;
  const since = fix => `${fix.version}, out for ${days(now - fix.at)} days (${BEHIND_DAYS} at most); the newest ${major} is ${last}`;

  const advisories = [...electronAdvisories(await ask(ELECTRON_ADVISORIES)), ...known.filter(a => SEVERE.includes(a.severity))];
  const covering = v => advisories.filter(a => covers(a.vulnerable_versions, v));
  for (const { id, severity, title, url } of new Map(covering(version).map(a => [a.id, a])).values()) {
    const fix = missed.find(r => !covering(r.version).some(a => a.id === id));
    if (fix) add(id, late(fix), `${severity}, ${title}, fixed in ${since(fix)}, ${url}`);
    else add(id, true, `${severity}, ${title}, and no release of ${major} fixes it, ${url}`);
  }

  let fixed = false;
  // One question each, the oldest first, and one finding for each release that has a fix, so that accepting one never
  // hides the next. It stops at the first that is not late: those after it are not either.
  for (const release of missed) {
    if (!fixesChromium(await ask(`${ELECTRON}/releases/tags/v${release.version}`), release.version)) continue;
    fixed = true;
    add(release.version, late(release), `it misses fixes from Chromium that are in ${since(release)}, https://github.com/electron/electron/releases/tag/v${release.version}`);
    if (!late(release)) break;
  }
  if (!fixed && missed.length && now - missed[0].at > NOTES_DAYS * DAY) {
    throw new Refusal(`the notes of Electron ${missed[0].version}, out for ${days(now - missed[0].at)} days, and of every ${major} since name no fix from Chromium: they are no longer written as this check reads them. Lock ${last}, or read them and correct the check`);
  } else if (!fixed && missed.length && !findings.length) {
    add('behind', false, `${last} is the newest ${major}, and the first release missed came out ${days(now - missed[0].at)} days ago; no severe fix is known in between`);
  }
  return findings;
}

/**
 * npm's answer about `packages`, checked whole: each package's advisories, with their id.
 * @param {{ packages: Map<string, Map<string, Set<string>>>, answer: unknown }} options
 */
function readAdvisories({ packages, answer }) {
  const unreadable = what => new Refusal(`${NPM} answered something this check cannot read (${what})`);
  if (!answer || typeof answer !== 'object' || Array.isArray(answer)) throw unreadable('no list');
  return Object.entries(answer).map(([name, advisories]) => {
    if (!packages.has(name) || !Array.isArray(advisories)) throw unreadable(name);
    return [name, advisories.map(advisory => {
      const id = /GHSA(-[a-z0-9]{4}){3}$/.exec(String(advisory?.url))?.[0];
      if (!id || !SEVERITIES.includes(advisory.severity)) throw unreadable(`an advisory of ${name}`);
      return { ...advisory, id };
    })];
  });
}

/**
 * The high and critical advisories in npm's answer about `packages`: one finding each when a copy the advisory covers
 * ships, which refuses, and one for each package that only builds or tests. Electron's are electronFindings' to judge.
 * @param {{ packages: Map<string, Map<string, Set<string>>>, answer: unknown }} options
 */
export function advisoryFindings({ packages, answer }) {
  const refusals = new Map();
  const warnings = new Map();
  for (const [name, advisories] of readAdvisories({ packages, answer })) {
    if (name === 'electron') continue;
    const held = [...packages.get(name)];
    for (const { id, severity, title, url, vulnerable_versions: range } of advisories) {
      if (!SEVERE.includes(severity)) continue;
      const covered = held.filter(([version]) => covers(range, version));
      // npm only names what it was asked about: when the range says none of it, the range was read wrong.
      const copies = covered.length ? covered : held;
      const where = copies.map(([version, places]) => `${version} (${[...places].join(', ')})`).join(' and ');
      const versions = copies.filter(([, places]) => [...places].some(place => place !== TOOL)).map(([version]) => version);
      const refused = versions.length > 0;
      (refused ? refusals : warnings).set(`${name} ${id}`, { package: name, versions, id, refused, text: `${name} ${where}: ${severity}, ${title}, ${url}` });
    }
  }
  const byTool = Map.groupBy(warnings.values(), finding => finding.package);
  return [
    ...refusals.values(),
    ...[...byTool.values()].map(([first, ...more]) => (more.length ? { ...first, text: `${first.text}, and ${more.length} more on ${first.package}` } : first)),
  ];
}

/** The entries of the private list, each whole, signed, and ending within 60 days, or 30 for Electron. */
function exceptions(list, now) {
  if (!existsSync(list)) {
    throw new Refusal(`no private list of what is accepted (${list}): run it where the list is, or write [] there to accept nothing`);
  }
  const entries = readJson(list, list);
  if (!Array.isArray(entries)) throw new Refusal(`${list} is not a list`);
  const text = value => typeof value === 'string' && value.trim() !== '';
  return entries.map((entry, i) => {
    const until = Date.parse(`${entry?.until}T00:00:00Z`);
    // Written back and compared: 2027-02-31 would otherwise read as a day of March.
    const day = Number.isNaN(until) ? undefined : new Date(until).toISOString().slice(0, 10);
    if (!['package', 'reason', 'signedBy', 'review'].every(field => text(entry?.[field])) || !isAbsolute(entry.review)
      || !/^\d+\.\d+\.\d+(-[\w.-]+)?$/.test(entry.version) || !Array.isArray(entry.ids) || !entry.ids.length || !entry.ids.every(text) || day === undefined || day !== entry.until) {
      throw new Refusal(`entry ${i + 1} of ${list} needs a package, its exact version, its ids, a reason, a day (until, as 2027-01-15), who of the Audit signed it (signedBy) and the whole path of what they wrote (review)`);
    }
    const most = entry.package === 'electron' ? ACCEPTED_ELECTRON_DAYS : ACCEPTED_DAYS;
    if (until - now > most * DAY) throw new Refusal(`entry ${i + 1} of ${list} (${entry.package}) ends more than ${most} days from now`);
    let review = '';
    try { review = readFileSync(entry.review, 'utf8'); } catch { /* said below */ }
    if (!review.trim()) throw new Refusal(`entry ${i + 1} of ${list} (${entry.package}) is signed by a review that cannot be read, or is empty: ${entry.review}`);
    return { ...entry, over: now >= until + DAY };
  });
}

/**
 * Asks the services about the checkout in `root`. Returns when it asked, the Electron locked, what was accepted (each with
 * its end, its reason and who signed it), the first day one of those ends, and what it warns about; throws a Refusal that
 * lists everything refused, not the first thing met.
 * @param {{ root: string, list?: string, now?: number, ask?: (url: string, options?: { body?: unknown }) => Promise<any> }} options
 * @returns {Promise<{ at: string, electron: string, accepted: string[], until?: string, warned: string[] }>}
 */
export async function checkFreshness({ root, list = privateList(), now = Date.now(), ask = askJson }) {
  const packages = lockedPackages(root);
  const electron = readJson(join(root, 'package-lock.json'), 'package-lock.json').packages['node_modules/electron']?.version;
  if (!electron) throw new Refusal('package-lock.json locks no electron');
  const accepted = exceptions(list, now);

  const canary = (await ask(NPM_ADVISORIES, { body: { [CANARY.name]: [CANARY.version] } }))?.[CANARY.name];
  if (!Array.isArray(canary) || !canary.some(a => String(a?.url).endsWith(CANARY.id))) {
    throw new Refusal(`${NPM} does not give an advisory it is known to have (${CANARY.name} ${CANARY.version}), so its silence on the others proves nothing`);
  }
  const answer = await ask(NPM_ADVISORIES, { body: Object.fromEntries([...packages].map(([name, versions]) => [name, [...versions.keys()]])) });
  const packageFindings = advisoryFindings({ packages, answer });
  const known = readAdvisories({ packages, answer }).find(([name]) => name === 'electron')?.[1];
  const findings = [...await electronFindings({ version: electron, now, ask, known }), ...packageFindings];

  const refused = [];
  const said = [];
  const ends = [];
  const warned = [];
  for (const finding of findings) {
    if (!finding.refused) {
      warned.push(finding.text);
      continue;
    }
    const entries = accepted.filter(e => e.package === finding.package && e.ids.includes(finding.id));
    // Each version of it that ships, by an entry of its own.
    const used = finding.versions.map(version => entries.find(e => e.version === version && !e.over));
    if (used.every(Boolean)) {
      ends.push(...used.map(e => e.until));
      said.push(`${finding.text}; ${used.map(e => `accepted until ${e.until}, signed by ${e.signedBy} (${e.review}): ${e.reason}`).join('; ')}`);
    } else {
      refused.push(`${finding.text}${entries.length ? `; accepted only for ${entries.map(e => `${e.package} ${e.version} until ${e.until}`).join(', ')}` : ''}`);
    }
  }
  if (refused.length) {
    throw new Refusal(`this version would go out with what is below. Update it, or have the Audit sign that it can wait, in ${list}:\n${refused.map(line => `  - ${line}`).join('\n')}`);
  }
  return { at: new Date(now).toISOString(), electron, accepted: said, until: ends.sort()[0], warned };
}

/**
 * Throws a Refusal unless a build's record holds a check of the last 7 days (`fresh`, as checkFreshness returned it), and
 * nothing it accepted has ended since.
 * @param {any} fresh
 * @param {number} [now]
 */
export function stillFresh(fresh, now = Date.now()) {
  const at = Date.parse(fresh?.at);
  if (Number.isNaN(at) || at > now) throw new Refusal('the record of the build holds no check of what it goes out with: build again');
  if (now - at > BUILD_DAYS * DAY) throw new Refusal(`what the build goes out with was checked ${days(now - at)} days ago, ${BUILD_DAYS} at most: build again`);
  // Without a day it can read, NaN: refused.
  const over = fresh.accepted?.length ? Date.parse(`${fresh.until}T00:00:00Z`) + DAY : Infinity;
  if (!(now < over)) throw new Refusal(`part of what the build goes out with was accepted until ${fresh.until}: update it, or have it signed again, then build again`);
}

function invokedDirectly() {
  try {
    return !!process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url);
  } catch {
    return false;
  }
}

if (invokedDirectly()) {
  checkFreshness({ root: dirname(dirname(fileURLToPath(import.meta.url))) }).then(
    ({ electron, accepted, warned }) => {
      console.log(`freshness: electron ${electron} and the packages of every lock are recent enough`);
      for (const line of accepted) console.log(`  - ${line}`);
      for (const line of warned) console.log(`  - warning: ${line}`);
    },
    err => {
      if (!(err instanceof Refusal)) throw err;
      console.error(`freshness: stopped. ${err.message}`);
      process.exitCode = 1;
    },
  );
}

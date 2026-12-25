#!/usr/bin/env node
/**
 * Whether what a version of Tars goes out with is recent enough: the Electron package-lock.json locks, and the
 * packages npm has a high or critical advisory for, in the app's lock and in each MCP server's.
 *
 * `npm run check:freshness` asks at the start of a version, when there is time to update. `npm run release` asks again
 * before it builds and writes the answer's date in the build's record, which `--publish-built` reads: 7 days at most.
 *
 * It refuses:
 *   - an Electron whose major has had a newer release for more than 14 days, or whose major Electron no longer follows
 *     (it follows its three newest). npm's advisories do not replace this: they do not cover what each Electron
 *     release takes from Chromium;
 *   - a package with a high or critical advisory, what builds and tests Tars included;
 *   - no answer. A service that is down, an answer it cannot read whole, or one that says nothing where something is
 *     known, is a refusal and never a pass.
 *
 * What cannot be updated yet is accepted by name, for 60 days at most, in a list kept outside the repository, which is
 * public: ~/.tars-private/release-exceptions.json (TARS_RELEASE_EXCEPTIONS names another), as check-private-names.mjs
 * keeps its own.
 *   [{ "package": "some-package", "ids": ["GHSA-xxxx-xxxx-xxxx"], "reason": "why it can wait", "until": "2027-01-15" }]
 * For Electron the ids are "behind" and "unsupported". An advisory that is not named there still refuses. Never silent:
 * without the list the check refuses, and `[]` is a list that accepts nothing. The reason is never printed.
 *
 * It sends npm the names and versions of the locks, as `npm audit` does, and nothing else.
 */
import { existsSync, readdirSync, readFileSync, realpathSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Refusal } from './mac-signing.mjs';
import { compareVersions } from './prune-releases.mjs';

const DAY = 86_400_000;
/** How long a release of Electron's major may be out before a version must carry it, or a later one. */
const BEHIND_DAYS = 14;
/** Electron follows its three newest majors (its electron-timelines document). */
const FOLLOWED_MAJORS = 3;
/** Electron's list has a nightly most days: one that stopped this long ago is not today's. */
const LIST_DAYS = 30;
const ACCEPTED_DAYS = 60;
/** How long the check of a build holds for its publication. */
const BUILD_DAYS = 7;

const ELECTRON_RELEASES = 'https://releases.electronjs.org/releases.json';
const NPM_ADVISORIES = 'https://registry.npmjs.org/-/npm/v1/security/advisories/bulk';
const NPM = new URL(NPM_ADVISORIES).host;
/** A package and version npm has an advisory for. If npm does not say so, its silence on the others means nothing. */
const CANARY = { name: 'minimist', version: '0.0.8', id: 'GHSA-xvch-5gv4-984h' };

const SEVERITIES = ['info', 'low', 'moderate', 'high', 'critical'];
const REFUSED = ['high', 'critical'];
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
 * Every package the locks hold: its name, then each version and where it is. The app's lock, and each MCP server's,
 * whose bundle ships in the app.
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
    for (const [path, entry] of Object.entries(packages)) {
      const at = path.lastIndexOf('node_modules/');
      // The project itself, or a link to a folder of it: not npm's.
      if (at < 0 || entry.link) continue;
      const name = entry.name ?? path.slice(at + 'node_modules/'.length);
      if (typeof entry.version !== 'string') throw new Refusal(`${file} gives ${name} no version`);
      if (!held.has(name)) held.set(name, new Map());
      const versions = held.get(name);
      if (!versions.has(entry.version)) versions.set(entry.version, new Set());
      versions.get(entry.version).add(entry.dev ? 'build and tests' : folder || 'the app');
    }
  }
  return held;
}

/**
 * What is wrong with the Electron locked, from Electron's own list of releases.
 * @param {{ version: string, releases: unknown, now: number }} options
 */
export function electronFindings({ version, releases, now }) {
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
  if (!followed.includes(major)) {
    findings.push({ package: 'electron', id: 'unsupported', text: `electron ${version}: Electron follows ${followed.join(', ')}, and no longer ${major}` });
  }
  // From the first release missed: from the newest, a major released every week would never be late.
  const missed = stable.filter(r => majorOf(r.version) === major && compareVersions(r.version, version) < 0).sort((a, b) => a.at - b.at);
  if (missed.length && now - missed[0].at > BEHIND_DAYS * DAY) {
    const [last] = missed.map(r => r.version).sort(compareVersions);
    findings.push({
      package: 'electron',
      id: 'behind',
      text: `electron ${version}: ${missed[0].version} came out ${days(now - missed[0].at)} days ago, ${BEHIND_DAYS} at most, and the newest ${major} is ${last}`,
    });
  }
  return findings;
}

/**
 * The high and critical advisories in npm's answer about `packages`, one finding each.
 * @param {{ packages: Map<string, Map<string, Set<string>>>, answer: unknown }} options
 */
export function advisoryFindings({ packages, answer }) {
  const unreadable = what => new Refusal(`${NPM} answered something this check cannot read (${what})`);
  if (!answer || typeof answer !== 'object' || Array.isArray(answer)) throw unreadable('no list');
  const findings = new Map();
  for (const [name, advisories] of Object.entries(answer)) {
    const versions = packages.get(name);
    if (!versions || !Array.isArray(advisories)) throw unreadable(name);
    const held = [...versions].map(([version, places]) => `${version} (${[...places].join(', ')})`).join(' and ');
    for (const advisory of advisories) {
      const id = /GHSA(-[a-z0-9]{4}){3}$/.exec(String(advisory?.url))?.[0];
      if (!id || !SEVERITIES.includes(advisory.severity)) throw unreadable(`an advisory of ${name}`);
      if (!REFUSED.includes(advisory.severity)) continue;
      findings.set(`${name} ${id}`, { package: name, id, text: `${name} ${held}: ${advisory.severity}, ${advisory.title}, ${advisory.url}` });
    }
  }
  return [...findings.values()];
}

/** The entries of the private list, each whole and ending within 60 days. */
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
    if (!text(entry?.package) || !text(entry.reason) || !Array.isArray(entry.ids) || !entry.ids.length || !entry.ids.every(text) || day !== entry.until) {
      throw new Refusal(`entry ${i + 1} of ${list} needs a package, its ids, a reason and a day (until, as 2027-01-15)`);
    }
    if (until - now > ACCEPTED_DAYS * DAY) throw new Refusal(`entry ${i + 1} of ${list} (${entry.package}) ends more than ${ACCEPTED_DAYS} days from now`);
    return { ...entry, over: now >= until + DAY };
  });
}

/**
 * Asks both services about the checkout in `root`. Returns when it asked, the Electron locked and what was accepted;
 * throws a Refusal that lists everything wrong, not the first thing met.
 * @param {{ root: string, list?: string, now?: number, ask?: (url: string, options?: { body?: unknown }) => Promise<any> }} options
 */
export async function checkFreshness({ root, list = privateList(), now = Date.now(), ask = askJson }) {
  const packages = lockedPackages(root);
  const electron = readJson(join(root, 'package-lock.json'), 'package-lock.json').packages['node_modules/electron']?.version;
  if (!electron) throw new Refusal('package-lock.json locks no electron');
  const accepted = exceptions(list, now);

  const known = await ask(NPM_ADVISORIES, { body: { [CANARY.name]: [CANARY.version] } });
  const canary = known?.[CANARY.name];
  if (!Array.isArray(canary) || !canary.some(a => String(a?.url).endsWith(CANARY.id))) {
    throw new Refusal(`${NPM} does not give an advisory it is known to have (${CANARY.name} ${CANARY.version}), so its silence on the others proves nothing`);
  }
  const answer = await ask(NPM_ADVISORIES, { body: Object.fromEntries([...packages].map(([name, versions]) => [name, [...versions.keys()]])) });
  const findings = [
    ...electronFindings({ version: electron, releases: await ask(ELECTRON_RELEASES), now }),
    ...advisoryFindings({ packages, answer }),
  ];

  const refused = [];
  const said = [];
  for (const finding of findings) {
    const entries = accepted.filter(e => e.package === finding.package && e.ids.includes(finding.id));
    const entry = entries.find(e => !e.over);
    if (entry) said.push(`${finding.text}; accepted until ${entry.until}`);
    else refused.push(`${finding.text}${entries.length ? `; it was accepted until ${entries[0].until}` : ''}`);
  }
  if (refused.length) {
    throw new Refusal(`this version would go out with what is below. Update it, or accept it for a while in ${list}:\n${refused.map(line => `  - ${line}`).join('\n')}`);
  }
  return { at: new Date(now).toISOString(), electron, accepted: said };
}

/**
 * Throws a Refusal unless a build's record holds a check of the last 7 days (`fresh`, as checkFreshness returned it).
 * @param {any} fresh
 * @param {number} [now]
 */
export function stillFresh(fresh, now = Date.now()) {
  const at = Date.parse(fresh?.at);
  if (Number.isNaN(at) || at > now) throw new Refusal('the record of the build holds no check of what it goes out with: build again');
  if (now - at > BUILD_DAYS * DAY) throw new Refusal(`what the build goes out with was checked ${days(now - at)} days ago, ${BUILD_DAYS} at most: build again`);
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
    ({ electron, accepted }) => {
      console.log(`freshness: electron ${electron} and the packages of every lock are recent enough`);
      for (const line of accepted) console.log(`  - ${line}`);
    },
    err => {
      if (!(err instanceof Refusal)) throw err;
      console.error(`freshness: stopped. ${err.message}`);
      process.exitCode = 1;
    },
  );
}

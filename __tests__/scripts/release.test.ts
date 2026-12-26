import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { fakeGh, publishedAssets, sha256, type FakeGh, type FakeGhState, type FakeRelease } from './fake-gh';
import { main, moveToCanonical, Refusal, verifyArtifacts } from '../../scripts/release.mjs';
import { skipOnWindows } from '../setup/platform-limits';

/**
 * `npm run release`, the only way a release is published, and every way it
 * refuses to start.
 *
 * Each case builds a real git checkout with a local origin, so HEAD, the fetch
 * and the tree are git's own answers, and puts a fake gh first on the PATH.
 * The first case passes every check: the others break exactly one thing each,
 * so a refusal is that check and not the setup. No test runs electron-builder
 * or reaches the real release/ or GitHub: a build is a script of the harness
 * that lays out files, and a release is made in the fake gh only by a test that
 * calls allowPublishing(). Nor does any sign or notarize: the mac signing steps
 * (scripts/mac-signing.mjs, tested in mac-signing.test.ts) are a stand-in here,
 * `signing`, which passes unless a case breaks it.
 *
 * How the signing steps fail inside the release, written before the code (18/11):
 * S1. The preflight refuses (no Developer ID identity, no notary credentials), and
 *     the release builds anyway, or the dry run says nothing of it.
 * S2. The build does not get the preflight's environment (CSC_NAME and the notary
 *     variables), or gets CI, GH_TOKEN or GITHUB_TOKEN back through it.
 * S3. The dmg is finished (signed, notarized, stapled) after the artifacts are
 *     checked, so the manifest checked is not the one published; or a finish that
 *     fails is published past.
 * S4. A quarantined copy that Gatekeeper would refuse is published.
 * S5. The notes still say the dmg is not signed.
 * Written before the code of the second round (the Audit's FIX FIRST on #591, 18/11):
 * S6. The quarantined copy is judged without the Team ID of the identity the
 *     preflight chose, so another team's signature passes (L2).
 * S7. The notes say nothing to a mac user of 2.0.6 or older, whose in-app update
 *     Squirrel.Mac refuses (M2, measured 18/11): download the dmg once.
 * Written before the code of the hardening PR (the Audit's H4 on #591, 09/12):
 * S8. A built app whose fuses or archive integrity differ from what Tars ships is
 *     published, or what differs is not said; or the check is skipped.
 *
 * How a release in two steps fails, written before the code (16/12): one signed and notarized build, tried by the
 * owner, then published as it is (`--build-only`, then `--publish-built`).
 * B1. --build-only publishes, moves or prunes something; or it skips a check of steps 1 to 4.
 * B2. It leaves no record of what it built, or one that a person could take for a good build after a check failed:
 *     its own, or the record of an earlier build it wrote over.
 * B3. --publish-built builds, signs or notarizes again, or asks the keychain: what goes out is not what was tried.
 * B4. It publishes another commit than the one built: main moved on, HEAD is elsewhere, the record is of another version.
 * B5. It publishes other bytes than the ones built, though they agree with their own manifest.
 * B6. It publishes with no record at all, or with one it cannot read.
 * B7. It trusts the build's own checks and does not do step 3 again: Gatekeeper, the team, the fuses.
 * B8. It publishes a version already on GitHub, or, from a worktree, one whose build the kept folder then refuses.
 * B9. An option mistyped, or two that contradict each other, starts the whole release: today an unknown one is ignored,
 *     so `--build-onyl` would build and publish.
 * B10. Built and published in one go (no option then, --publish <version> since 26/12), something changes; or the record of a build that was written over stays beside the new one.
 * B11. Publishing is refused for an Electron it does not need: nothing is built then.
 * How the notes miss a version that never went out, written before the code (16/12): 2.1.0 is released with 2.0.7, whose
 * entry is in the changelog and which GitHub never had. The notes took the top entry alone.
 * N1. The usual release, one new entry: its notes change, or an entry already out is in them.
 * N2. An entry under the top one, newer than the last version published, is missing, or its lines are not told apart.
 * N3. What was published is read from the changelog, not from GitHub; or versions are compared as text (1.9.10, 1.9.9).
 * N4. A draft on GitHub counts as a version published, so its lines never reach anyone.
 * N5. The rule against a long dash is applied to the top entry alone.
 * N6. With nothing published at all, the notes hold the whole history.
 * How the check of what the version goes out with (scripts/release-freshness.mjs, its own failures in
 * release-freshness.test.ts) fails inside the release, written before the code (25/12):
 * F1. It refuses, or gets no answer, and the release signs or builds anyway; or the dry run does not ask.
 * F2. What it accepted for a while, or warns about, is not in the release's output.
 * F3. The record of a build does not say when it was checked; or --publish-built publishes one that does not say it, or
 *     says it was more than 7 days ago.
 * F4. --publish-built asks again: an advisory of the night would stop a build already tried, for which no exception can
 *     be written without another commit, so another build.
 * F5. A build that needed an exception is published without a word of it, or after the exception ended.
 * B12. The build changes a tracked file (npm install in each mcp folder), and nobody hears of it before the publication
 *     refuses the tree.
 * How what is sent is not what was built, written before the code (25/12):
 * B13. The record alone vouches for the build, and it lies beside the files: whoever replaces them replaces it too, and
 *      the publication agrees. Or the build does not print the record's fingerprint, or the publication starts without it.
 * B14. The same replacement while the publication checks the build: the record is read again, and agrees again.
 *      Or a file is gone by then, and the release crashes instead of saying it stopped.
 * B15. release/ changes between the last comparison and the upload: what was compared is not what is sent.
 * B16. What GitHub serves is compared with release/ as it is by then, not with what was built.
 * B17. Built and published in one go, nothing compares what is sent with what was checked; or --build-only records files that
 *      changed while it checked them.
 * B18. A refusal once the version is public reads like one before: nobody hears that it is out.
 * How a cut leaves GitHub, written before the code (25/12). Every command a refusal prints is run here as it is printed:
 * C1. A version is public, or the latest, before all its files are on GitHub and compared with the ones built.
 * C2. Its tag exists before it is public; or a tag somebody made meanwhile is taken wherever it points.
 * C3. A failure does not say what is on GitHub by then (nothing, a draft, a public version), or says it when it cannot know.
 * C4. The next step it gives is not exact: once done, the same command does not publish.
 * C5. A second run takes a draft left for a version already published, or the other way round.
 * C6. gh loses the answer to the publication: a version that is out and right is reported as one that is not, or taken
 *     for right without being read back.
 * How a refusal misleads, or leaves something behind, written before the code (25/12):
 * K1. A file that is gone, before or while it is sent: nobody hears that it takes another build, or the private folder
 *     the copies are in is named as if it were release/.
 * K2. A folder of copies, or of what GitHub served, is still there after a release that stopped.
 * K3. A link in place of a file built is followed: what is sent is wherever it leads.
 * K4. What gh or git prints holds a token, and the release prints it again.
 * How a command mistyped publishes, written before the code (26/12). Publishing takes a word said on purpose and the
 * number of the version; everything else, no option at all included, builds at most:
 * M1. With no option, something is sent.
 * M2. A word mistyped, missing, too many, or two options that contradict each other, starts anything at all.
 * M3. The number is not the one of package.json, or not the changelog's, and the release goes on.
 * M4. The refusal does not show the command to type.
 * L1. An option typed without its two dashes: npm keeps it, says so in npm_config_<option> alone, and the script takes
 *     what is left for a command.
 * L1b. The same option misspelt (`npm run release --build`), which npm keeps as well, builds instead of stopping.
 * L2. It is refused without the command to type, or once something was built or GitHub asked.
 * L3. An option that did arrive is refused because npm kept one of the same name too.
 */

const VERSION = '2.0.1';
const REPO = 'acme/tars';
/** The whole release, the only way it is typed. */
const PUBLISH = ['--publish', VERSION];
const gitEnv = { ...process.env, GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@t', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@t' };
const git = (cwd: string, ...args: string[]) => execFileSync('git', args, { cwd, env: gitEnv, stdio: 'pipe', encoding: 'utf8' });

/** What GitHub holds before this release: the version before it, as latest. */
const BEFORE: FakeGhState = { releases: { 'v2.0.0': { assets: publishedAssets('2.0.0') } }, latest: 'v2.0.0' };

let gh: FakeGh;
let removePlutil: () => void;

const STUB_HASH = 'C'.repeat(40);
type Signing = NonNullable<Parameters<typeof main>[1]>['signing'];
/** The signing steps of a Mac that has its identity and its notary profile, doing nothing. */
function passingSigning(): NonNullable<Signing> {
  return {
    preflight: async (env: NodeJS.ProcessEnv) => ({
      identity: { hash: STUB_HASH, name: 'Developer ID Application: Stand-in (STANDIN000)', team: 'STANDIN000' },
      credentials: { kind: 'profile', profile: 'Tars' },
      env: { ...env, CSC_NAME: STUB_HASH, APPLE_KEYCHAIN_PROFILE: 'Tars' },
    }),
    finish: async () => undefined,
    // S6: passes only when the release pins the team of the identity the preflight chose.
    verify: async ({ team }: { team?: string }) => (team === 'STANDIN000'
      ? { ok: true, failures: [], passed: ['stand-in'] }
      : { ok: false, failures: [`judged with the Team ID ${team ?? 'none'}, not the signing identity's`], passed: [] }),
    // S8: the fuses and the archive integrity, read back from the built app.
    hardening: async () => ({ ok: true, failures: [], passed: ['stand-in hardening'] }),
  };
}
let signing: NonNullable<Signing>;
type Freshness = NonNullable<Parameters<typeof main>[1]>['freshness'];
/** The check of what the version goes out with, passing and asking nobody: no test of the release reaches the network. */
let freshness: NonNullable<Freshness>;

/**
 * plutil, where the machine has none. release.mjs reads the built app's version
 * with it, and a release is only ever cut on a Mac, where the real one answers
 * and this is not installed. A Linux CI runner has none: this answers the one
 * query release.mjs makes, `plutil -extract <key> raw -o - <file>`, the way
 * plutil does, with the value and 0, or nothing and 1.
 */
const PLUTIL = String.raw`#!/usr/bin/env node
const [flag, key, format, o, out, file] = process.argv.slice(2);
if (flag !== '-extract' || format !== 'raw' || o !== '-o' || out !== '-' || !file) process.exit(2);
let xml = '';
try { xml = require('fs').readFileSync(file, 'utf8'); } catch { process.exit(1); }
const found = xml.match(new RegExp('<key>' + key + '</key>\\s*<string>([^<]*)</string>'));
if (!found) process.exit(1);
process.stdout.write(found[1] + '\n');
`;

/**
 * The cases whose run reaches that read, which no stand-in can answer on
 * Windows: execFile('plutil') there starts plutil.com or plutil.exe and nothing
 * else, and node itself under that name, as the fake gh is, takes plutil's
 * `-extract` for one of its own options and exits before any script runs. A
 * release is cut on a Mac (electron-builder --mac); these run on macOS, Linux
 * and CI.
 */
const noPlutil = () => skipOnWindows('release.mjs reads the built app\'s version with plutil, which Windows lacks and '
  + 'no stand-in can answer there (execFile finds only plutil.com or plutil.exe, and node under that name takes '
  + '-extract for its own option); a release is cut on a Mac, and these run on macOS, Linux and CI');

function standInPlutil(): () => void {
  const installed = (process.env.PATH ?? '').split(path.delimiter).some(dir => dir && fs.existsSync(path.join(dir, 'plutil')));
  if (installed) return () => {};
  const bin = fs.mkdtempSync(path.join(os.tmpdir(), 'tars-plutil-'));
  fs.writeFileSync(path.join(bin, 'plutil'), PLUTIL, { mode: 0o755 });
  const saved = process.env.PATH;
  process.env.PATH = `${bin}${path.delimiter}${saved ?? ''}`;
  return () => {
    process.env.PATH = saved;
    fs.rmSync(bin, { recursive: true, force: true });
  };
}

beforeEach(() => {
  onLine = () => {};
  signing = passingSigning();
  freshness = async () => ({ at: new Date().toISOString(), electron: '44.4.4', accepted: [], warned: [] });
  gh = fakeGh(BEFORE);
  gh.install();
  removePlutil = standInPlutil();
});

afterEach(() => {
  vi.unstubAllEnvs();
  removePlutil();
  gh.uninstall();
});

function changelog(top: string): string {
  return 'export interface Release { id: number; version: string; date: string; updates: string[] }\n\n'
    + 'export const CHANGELOG: Release[] = [\n'
    + `  { id: 2, version: '${top}', date: '2026-09-16', updates: ['An agent\\'s change, said the way the app says it'] },\n`
    + "  { id: 1, version: '2.0.0', date: '2026-09-01', updates: ['The one before'] },\n"
    + '];\n';
}

/** A main checkout of `main`, pushed to a local origin, clean. */
function checkout({ changelogTop = VERSION } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'tars-release-'));
  const origin = path.join(root, 'origin.git');
  git(root, 'init', '-q', '--bare', '-b', 'main', origin);
  const dir = path.join(root, 'checkout');
  fs.mkdirSync(path.join(dir, 'src', 'data'), { recursive: true });
  git(dir, 'init', '-q', '-b', 'main');
  fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({
    name: 'tars',
    version: VERSION,
    // What a build would leave behind, if a dry run ever started one.
    scripts: { 'electron:build': "node -e \"require('fs').writeFileSync('BUILD_RAN', '')\"" },
    build: { publish: { provider: 'github', owner: 'acme', repo: 'tars' } },
    devDependencies: { electron: '^44.4.4' },
  }, null, 2));
  fs.writeFileSync(path.join(dir, 'package-lock.json'), lockfile('44.4.4'));
  // Above the checkout, where Node's resolution finds it from the checkout and
  // from a worktree beside it, as a worktree of the real repo finds the main
  // checkout's node_modules.
  installElectron(root, '44.4.4');
  fs.writeFileSync(path.join(dir, 'src', 'data', 'changelog.ts'), changelog(changelogTop));
  fs.writeFileSync(path.join(dir, 'README.md'), 'tars\n');
  fs.writeFileSync(path.join(dir, '.gitignore'), 'release/\n');
  git(dir, 'add', '.');
  git(dir, 'commit', '-q', '-m', 'init');
  git(dir, 'remote', 'add', 'origin', origin);
  git(dir, 'push', '-q', '-u', 'origin', 'main');
  return { root, dir };
}

/** package-lock.json as npm writes it, with the electron it locked. */
function lockfile(electron: string): string {
  return JSON.stringify({
    name: 'tars', version: VERSION, lockfileVersion: 3,
    packages: { '': { name: 'tars', version: VERSION }, 'node_modules/electron': { version: electron, dev: true } },
  }, null, 2);
}

/** node_modules/electron as npm and its install script leave it: the package, and the binary's own version file. */
function installElectron(root: string, version: string, { binary = version }: { binary?: string | null } = {}) {
  const electron = path.join(root, 'node_modules', 'electron');
  fs.mkdirSync(path.join(electron, 'dist'), { recursive: true });
  fs.writeFileSync(path.join(electron, 'package.json'), JSON.stringify({ name: 'electron', version }));
  if (binary === null) fs.rmSync(path.join(electron, 'dist', 'version'), { force: true });
  else fs.writeFileSync(path.join(electron, 'dist', 'version'), binary);
}

const base64Sha512 = (content: Buffer | string) => createHash('sha512').update(content).digest('base64');

/** A build of `version` in `releaseDir`, as electron-builder lays it out. */
function artifacts(releaseDir: string, version: string, { wrongSha = false } = {}) {
  fs.mkdirSync(path.join(releaseDir, 'mac-arm64', 'Tars.app', 'Contents'), { recursive: true });
  const dmg = `Tars-${version}-arm64.dmg`;
  const zip = `Tars-${version}-arm64-mac.zip`;
  const dmgBytes = `dmg of ${version}`;
  const zipBytes = `zip of ${version}`;
  fs.writeFileSync(path.join(releaseDir, dmg), dmgBytes);
  fs.writeFileSync(path.join(releaseDir, zip), zipBytes);
  fs.writeFileSync(path.join(releaseDir, `${dmg}.blockmap`), 'b');
  fs.writeFileSync(path.join(releaseDir, `${zip}.blockmap`), 'b');
  fs.writeFileSync(path.join(releaseDir, 'builder-debug.yml'), `debug of ${version}`);
  const zipSha = wrongSha ? base64Sha512('something else') : base64Sha512(zipBytes);
  fs.writeFileSync(path.join(releaseDir, 'latest-mac.yml'), [
    `version: ${version}`,
    'files:',
    `  - url: ${zip}`,
    `    sha512: ${zipSha}`,
    `    size: ${Buffer.byteLength(zipBytes)}`,
    `  - url: ${dmg}`,
    `    sha512: ${base64Sha512(dmgBytes)}`,
    `    size: ${Buffer.byteLength(dmgBytes)}`,
    `path: ${zip}`,
    `sha512: ${zipSha}`,
    "releaseDate: '2026-09-16T16:23:58.466Z'",
    '',
  ].join('\n'));
  fs.writeFileSync(path.join(releaseDir, 'mac-arm64', 'Tars.app', 'Contents', 'Info.plist'),
    '<?xml version="1.0" encoding="UTF-8"?>\n<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">\n'
    + `<plist version="1.0"><dict><key>CFBundleShortVersionString</key><string>${version}</string></dict></plist>\n`);
  return { dmg, zip, dmgBytes, zipBytes };
}

/** GitHub's release of `version` made from exactly its dmg, zip and latest-mac.yml in `releaseDir`. */
function releasedFrom(releaseDir: string, version: string): FakeRelease {
  return {
    assets: [`Tars-${version}-arm64.dmg`, `Tars-${version}-arm64-mac.zip`, 'latest-mac.yml'].map(name => {
      const bytes = fs.readFileSync(path.join(releaseDir, name));
      return { name, size: bytes.length, digest: sha256(bytes) };
    }),
  };
}

/**
 * Commits and pushes an `electron:build` that lays a consistent build of
 * VERSION out in release/, as electron-builder does, and writes BUILD_ENV: which
 * of the variables that let electron-builder publish on its own it was given.
 */
function buildable(dir: string) {
  const staged = fs.mkdtempSync(path.join(os.tmpdir(), 'tars-release-staged-'));
  artifacts(staged, VERSION);
  fs.writeFileSync(path.join(dir, 'build.js'), [
    "const fs = require('fs');",
    `fs.cpSync(${JSON.stringify(staged)}, 'release', { recursive: true });`,
    "fs.writeFileSync('BUILD_ENV', JSON.stringify(['CI', 'GH_TOKEN', 'GITHUB_TOKEN'].filter(key => key in process.env)));",
    "fs.writeFileSync('BUILD_SIGNING', JSON.stringify({ CSC_NAME: process.env.CSC_NAME ?? null, APPLE_KEYCHAIN_PROFILE: process.env.APPLE_KEYCHAIN_PROFILE ?? null }));",
    '',
  ].join('\n'));
  const pkg = JSON.parse(fs.readFileSync(path.join(dir, 'package.json'), 'utf8'));
  pkg.scripts['electron:build'] = 'node build.js';
  fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify(pkg, null, 2));
  git(dir, 'add', '.');
  git(dir, 'commit', '-q', '-m', 'a build that lays out its artifacts');
  git(dir, 'push', '-q', 'origin', 'main');
}

/** What happens elsewhere as the release says a line: a case sets it. */
let onLine: (line: string) => void = () => {};

async function release(cwd: string, ...argv: string[]): Promise<{ code: number; out: string }> {
  const lines: string[] = [];
  const code = await main(argv, { cwd, log: (line: string) => { lines.push(line); onLine(line); }, signing, freshness });
  return { code, out: lines.join('\n') };
}

/** --publish-built with the fingerprint of the record as it lies there: a case that changes the record gets past that check. */
function publish(cwd: string) {
  const record = path.join(cwd, 'release', RECORD);
  return release(cwd, '--publish-built', VERSION, fs.existsSync(record) ? fingerprintOf(record) : '0'.repeat(64));
}
const fingerprintOf = (record: string) => createHash('sha256').update(fs.readFileSync(record)).digest('hex');

/** Another build of VERSION put in `kept`, whole and in agreement with its own manifest and, when there is one, its record. */
function replaceBuild(kept: string) {
  const [dmg, yml, record] = [CARRIED[0], 'latest-mac.yml', RECORD].map(name => path.join(kept, name));
  const bytes = fs.readFileSync(dmg, 'utf8');
  const other = bytes.replace(/^.../, 'XXX');
  fs.writeFileSync(dmg, other);
  fs.writeFileSync(yml, fs.readFileSync(yml, 'utf8').replaceAll(base64Sha512(bytes), base64Sha512(other)));
  if (!fs.existsSync(record)) return;
  const held = JSON.parse(fs.readFileSync(record, 'utf8'));
  for (const file of [dmg, yml]) held.files[path.basename(file)] = sha256(fs.readFileSync(file));
  fs.writeFileSync(record, JSON.stringify(held));
}

/** Every path under these roots with its size, the .git internals aside: a fetch writes there. */
function inventory(...roots: string[]): string[] {
  const found: string[] = [];
  const walk = (dir: string) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      if (entry.name === '.git') continue;
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(full);
      else found.push(`${full} ${fs.statSync(full).size}`);
    }
  };
  for (const root of roots) walk(root);
  return found.sort();
}

/** The calls that would have written to GitHub. */
const writesToGitHub = () => gh.calls().filter(args => !['view', 'list', 'download'].includes(args[1]) && args[0] !== 'api');

describe('npm run release, before anything is built', { timeout: 30_000 }, () => {
  it('passes every check on a clean checkout of main, so each refusal below is the check it names', async () => {
    const { dir } = checkout();

    const { code, out } = await release(dir, '--dry-run');

    expect(out).toContain('1. checks passed');
    expect(code).toBe(0);
  });

  it('refuses a HEAD that is not origin/main', async () => {
    const { dir } = checkout();
    fs.writeFileSync(path.join(dir, 'README.md'), 'a commit nobody pushed\n');
    git(dir, 'commit', '-q', '-am', 'local only');

    const { code, out } = await release(dir, '--dry-run');

    expect(code).toBe(1);
    expect(out).toContain('is not origin/main');
  });

  it('refuses a tracked file that differs from HEAD', async () => {
    const { dir } = checkout();
    fs.writeFileSync(path.join(dir, 'README.md'), 'edited, not committed\n');

    const { code, out } = await release(dir, '--dry-run');

    expect(code).toBe(1);
    expect(out).toContain('tracked files differ from HEAD');
  });

  // The Audit's release check (24/09): the main checkout's node_modules held
  // Electron 43.4.1 while package.json asked ^44.4.4, and nothing looked, so a
  // release from there would have shipped 43.
  it('refuses an installed electron that package.json does not accept', async () => {
    const { root, dir } = checkout();
    installElectron(root, '43.4.1');

    const { code, out } = await release(dir, '--dry-run');

    expect(code).toBe(1);
    expect(out).toContain('electron 43.4.1 is installed');
    expect(out).toContain('^44.4.4');
  });

  it('refuses an installed electron that is not the one package-lock.json locked', async () => {
    const { root, dir } = checkout();
    installElectron(root, '44.5.0');

    const { code, out } = await release(dir, '--dry-run');

    expect(code).toBe(1);
    expect(out).toContain('package-lock.json locks electron 44.4.4');
  });

  it('refuses an electron binary that is not its package, as after an install that never ran', async () => {
    const { root, dir } = checkout();
    installElectron(root, '44.4.4', { binary: '43.4.1' });

    const { code, out } = await release(dir, '--dry-run');

    expect(code).toBe(1);
    expect(out).toContain('the electron binary is 43.4.1');
  });

  it('refuses when no electron binary is installed at all', async () => {
    const { root, dir } = checkout();
    installElectron(root, '44.4.4', { binary: null });

    const { code, out } = await release(dir, '--dry-run');

    expect(code).toBe(1);
    expect(out).toContain('npx install-electron');
  });

  it('refuses a version already published', async () => {
    const { dir } = checkout();
    gh.setState({ ...BEFORE, releases: { ...BEFORE.releases, [`v${VERSION}`]: { assets: publishedAssets(VERSION) } } });

    const { code, out } = await release(dir, '--dry-run');

    expect(code).toBe(1);
    expect(out).toContain(`v${VERSION} is already published on ${REPO}`);
  });

  it('refuses a tag that already exists without a release', async () => {
    const { dir } = checkout();
    gh.setState({ ...BEFORE, tags: [`v${VERSION}`] });

    const { code, out } = await release(dir, '--dry-run');

    expect(code).toBe(1);
    expect(out).toContain(`the tag v${VERSION} already exists on ${REPO}`);
  });

  it('refuses a changelog whose top entry is another version', async () => {
    const { dir } = checkout({ changelogTop: '2.0.2' });

    const { code, out } = await release(dir, '--dry-run');

    expect(code).toBe(1);
    expect(out).toContain(`the top entry of src/data/changelog.ts is 2.0.2, and package.json says ${VERSION}`);
  });

  it('refuses when a newer version is already published', async () => {
    const { dir } = checkout();
    gh.setState({ ...BEFORE, releases: { ...BEFORE.releases, 'v2.1.0': { assets: publishedAssets('2.1.0') } } });

    const { code, out } = await release(dir, '--dry-run');

    expect(code).toBe(1);
    expect(out).toContain(`a newer version is already published on ${REPO}: v2.1.0`);
  });

  it('refuses rather than guesses when GitHub cannot be asked', async () => {
    // The first question to fail is whether the release exists. Read as "not
    // found", the next check would refuse anyway, on the tag: the message is
    // what says which check held.
    const { dir } = checkout();
    gh.setState({ ...BEFORE, offline: true });

    const { code, out } = await release(dir, '--dry-run');

    expect(code).toBe(1);
    expect(out).toContain(`could not check whether v${VERSION} is published on ${REPO}`);
  });
});

// Each case runs the release script for real: 1.6 to 3.9 s a case alone
// (2026-10-05, load average 47 to 56), and "refuses, like the real run" was cut
// at vitest's 5 s in two full suites that night. 30 s, as the describes below
// that run it already have.
describe('npm run release --dry-run', { timeout: 30_000 }, () => {
  it.skipIf(noPlutil())('builds, publishes, moves and deletes nothing, from a worktree with a build ready', async () => {
    const { root, dir } = checkout();
    // The folder that is kept holds five older published versions: a real run
    // would prune two of them.
    const kept = path.join(dir, 'release');
    fs.mkdirSync(kept);
    const older = ['1.9.6', '1.9.7', '1.9.8', '1.9.9', '2.0.0'];
    for (const v of older) {
      for (const suffix of ['-arm64.dmg', '-arm64-mac.zip']) fs.writeFileSync(path.join(kept, `Tars-${v}${suffix}`), 'x');
    }
    gh.setState({ ...BEFORE, releases: Object.fromEntries(older.map(v => [`v${v}`, { assets: publishedAssets(v) }])) });
    const worktree = path.join(root, 'worktree');
    git(dir, 'worktree', 'add', '-q', '--detach', worktree, 'origin/main');
    artifacts(path.join(worktree, 'release'), VERSION);
    const before = inventory(dir, worktree);

    const { code, out } = await release(worktree, '--dry-run');

    expect(out).toContain('1. checks passed');
    expect(out).toContain('3. artifacts checked');
    expect(out).toContain("- An agent's change, said the way the app says it");
    expect(code).toBe(0);
    expect(inventory(dir, worktree)).toEqual(before);
    expect(fs.existsSync(path.join(worktree, 'BUILD_RAN'))).toBe(false);
    expect(writesToGitHub(), 'the dry run called gh for more than reading').toEqual([]);
  });

  // Found by the QA on #99 (S1): the command OPERATIONS.md has JeanBrasse run first
  // stopped on "latest-mac.yml is for 2.0.0, not 2.0.1", because release/ of the
  // main checkout keeps the last release's manifest by design. Their scenario,
  // with one change: 2.0.0 is published from these very files and this
  // manifest, as 1.7.1 is from JeanBrasse's release/. In the harness's default, GitHub
  // has 2.0.0 with other bytes: the real run now refuses to build over that, so
  // the dry run must refuse too, and the next test is that case as they wrote it.
  it('passes in the main checkout with the previous release still in release/, as OPERATIONS.md has it run', async () => {
    const { dir } = checkout();
    const kept = path.join(dir, 'release');
    artifacts(kept, '2.0.0');
    gh.setState({ releases: { 'v2.0.0': releasedFrom(kept, '2.0.0') }, latest: 'v2.0.0' });
    const before = inventory(dir);

    const { code, out } = await release(dir, '--dry-run');

    expect(out).toContain(`3. ${fs.realpathSync(kept)} holds the build of 2.0.0: would check the artifacts of ${VERSION} once built`);
    expect(code).toBe(0);
    expect(inventory(dir)).toEqual(before);
    expect(writesToGitHub()).toEqual([]);
  });

  it('refuses, like the real run, when the build release/ holds is not proven published', async () => {
    // The dry run is the command that says whether the release can start: one
    // that passed here would send the real run into the refusal below.
    const { dir } = checkout();
    const kept = path.join(dir, 'release');
    artifacts(kept, '2.0.0');
    const before = inventory(dir);

    const { code, out } = await release(dir, '--dry-run');

    expect(code).toBe(1);
    expect(out).toContain(`${fs.realpathSync(kept)} holds 2.0.0, which is not proven published (the published Tars-2.0.0-arm64.dmg is not the local file (size differs))`);
    expect(inventory(dir)).toEqual(before);
  });

  it('stops on artifacts that do not match their manifest', async () => {
    const { dir } = checkout();
    artifacts(path.join(dir, 'release'), VERSION, { wrongSha: true });

    const { code, out } = await release(dir, '--dry-run');

    expect(code).toBe(1);
    expect(out).toContain(`the sha512 in latest-mac.yml is not that of Tars-${VERSION}-arm64-mac.zip`);
  });
});

describe('npm run release, before it builds', { timeout: 30_000 }, () => {
  // Found by the QA on #99 (S2), and their scenario: in the main checkout the
  // build wrote the manifest, the debug log and the app over those of the
  // build release/ held, before anything checked them, which is how the
  // manifest of 1.6.19 was lost. Only a move from a worktree was guarded.
  it('does not build over an older build that was never published, in the main checkout', async () => {
    const { dir } = checkout();
    fs.writeFileSync(path.join(dir, 'build.js'), "const fs = require('fs'); fs.mkdirSync('release', { recursive: true }); fs.writeFileSync('release/latest-mac.yml', 'version: 2.0.1\\n'); fs.writeFileSync('release/builder-debug.yml', 'debug of 2.0.1');\n");
    const pkg = JSON.parse(fs.readFileSync(path.join(dir, 'package.json'), 'utf8'));
    pkg.scripts['electron:build'] = 'node build.js';
    fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify(pkg, null, 2));
    git(dir, 'add', '.');
    git(dir, 'commit', '-q', '-m', 'a build that writes the manifest, as electron-builder does');
    git(dir, 'push', '-q', 'origin', 'main');
    artifacts(path.join(dir, 'release'), '2.0.0');
    gh.setState({ releases: {}, latest: 'v1.9.9' });
    const before = fs.readFileSync(path.join(dir, 'release', 'latest-mac.yml'), 'utf8');
    const everything = inventory(dir);

    const { code, out } = await release(dir, ...PUBLISH);
    const after = fs.readFileSync(path.join(dir, 'release', 'latest-mac.yml'), 'utf8');

    expect(after).toBe(before);
    expect(code).toBe(1);
    expect(out).toContain(`holds 2.0.0, which is not proven published (there is no release v2.0.0 on ${REPO})`);
    expect(inventory(dir)).toEqual(everything);
    expect(writesToGitHub()).toEqual([]);
  });

  it.each([
    ['a newer version', (dir: string) => artifacts(dir, '2.1.0'), 'holds 2.1.0, newer than 2.0.1'],
    ['a build whose version cannot be read', (dir: string) => {
      fs.mkdirSync(dir);
      fs.writeFileSync(path.join(dir, 'builder-debug.yml'), 'x');
    }, 'holds a build whose version cannot be read'],
  ])('refuses a release/ that holds %s', async (_, lay, refusal) => {
    const { dir } = checkout();
    lay(path.join(dir, 'release'));

    const { code, out } = await release(dir, '--dry-run');

    expect(out).toContain(refusal);
    expect(code).toBe(1);
  });

  // Each case runs git, npm and a dozen gh processes: seconds on a busy machine, not milliseconds.
  describe('from a worktree', { timeout: 30_000 }, () => {
    /** A checkout whose build lays out VERSION, and a worktree of origin/main beside it for the release to run in. */
    function worktreeOf() {
      const { root, dir } = checkout();
      buildable(dir);
      const worktree = path.join(root, 'worktree');
      git(dir, 'worktree', 'add', '-q', '--detach', worktree, 'origin/main');
      return { kept: path.join(dir, 'release'), worktree };
    }

    it('does not start a release whose build the kept folder would refuse once it is public, and the dry run says so', async () => {
      // Step 7 refuses this move, and it used to refuse it after gh release
      // create: the release public, its build left in the worktree.
      const { kept, worktree } = worktreeOf();
      artifacts(kept, '2.0.0');
      gh.setState({ releases: {}, latest: 'v1.9.9' });
      gh.allowPublishing();
      const before = inventory(kept);

      for (const argv of [['--dry-run'], PUBLISH]) {
        const { code, out } = await release(worktree, ...argv);

        expect(out).toContain(`${fs.realpathSync(kept)} holds 2.0.0, which is not proven published`);
        expect(code).toBe(1);
      }
      expect(fs.existsSync(path.join(worktree, 'BUILD_ENV')), 'it built').toBe(false);
      expect(writesToGitHub()).toEqual([]);
      expect(inventory(kept)).toEqual(before);
    });

    it.each([
      ['a file of it', (kept: string) => fs.writeFileSync(path.join(kept, `Tars-${VERSION}-arm64.dmg`), 'an earlier build')],
      ['its manifest', (kept: string) => fs.writeFileSync(path.join(kept, 'latest-mac.yml'), `version: ${VERSION}\n`)],
    ])('does not start a release when the kept folder already holds %s', async (_, lay) => {
      const { kept, worktree } = worktreeOf();
      fs.mkdirSync(kept);
      lay(kept);
      gh.allowPublishing();

      const { code, out } = await release(worktree, ...PUBLISH);

      expect(out).toContain(`${fs.realpathSync(kept)} already holds a build of ${VERSION}`);
      expect(code).toBe(1);
      expect(fs.existsSync(path.join(worktree, 'BUILD_ENV')), 'it built').toBe(false);
      expect(writesToGitHub()).toEqual([]);
    });
  });
});

// Each case runs git, npm and a dozen gh processes: seconds on a busy machine, not milliseconds.
describe('npm run release, publishing', { timeout: 30_000 }, () => {
  it.skipIf(noPlutil())('publishes the build it checked, built without CI, GH_TOKEN or GITHUB_TOKEN', async () => {
    // With any of the three, electron-builder publishes by itself, before step
    // 3 has checked anything. Placeholders only: nothing here reaches GitHub.
    const { dir } = checkout();
    buildable(dir);
    gh.allowPublishing();
    const names = ['CI', 'GH_TOKEN', 'GITHUB_TOKEN'];
    const saved = names.map(name => [name, process.env[name]] as const);
    for (const name of names) process.env[name] = 'set-by-the-test';
    let result: { code: number; out: string };
    try {
      result = await release(dir, ...PUBLISH);
    } finally {
      for (const [name, value] of saved) {
        if (value === undefined) delete process.env[name];
        else process.env[name] = value;
      }
    }

    const kept = path.join(dir, 'release');
    expect(result.out).toContain('6. GitHub serves exactly what was built');
    expect(result.code).toBe(0);
    expect(JSON.parse(fs.readFileSync(path.join(dir, 'BUILD_ENV'), 'utf8')), 'the build was given what lets it publish').toEqual([]);
    expect(JSON.parse(fs.readFileSync(path.join(dir, 'BUILD_SIGNING'), 'utf8')), 'S2: the build signs with the identity the preflight chose')
      .toEqual({ CSC_NAME: STUB_HASH, APPLE_KEYCHAIN_PROFILE: 'Tars' });
    const published = gh.state().releases?.[`v${VERSION}`];
    expect(published?.assets).toEqual(releasedFrom(kept, VERSION).assets.map(asset => ({ ...asset, state: 'uploaded' })));
    expect(published?.target).toBe(git(dir, 'rev-parse', 'HEAD').trim());
    expect(published?.notes).toContain("- An agent's change, said the way the app says it");
    expect(published?.notes, 'S5').toContain('notarises');
    expect(published?.notes, 'S5').not.toContain('ne sont pas signes');
    expect(published?.notes, 'S7').toMatch(/2\.0\.6 ou plus ancienne/);
    expect(published?.notes, 'S7').toMatch(/telecharge le `\.dmg` une fois/);
    expect(result.out).toContain(`9. ${path.join(fs.realpathSync(kept), `Tars-${VERSION}-arm64.dmg`)}`);
  });

  it.skipIf(noPlutil())('builds over an earlier attempt at this same version, never published, and publishes the new build', async () => {
    // A release that stopped after its build leaves that build in release/, and
    // the retry replaces it rather than refusing: nothing of it can be public,
    // since step 1 stops on a release or a tag of this version on GitHub.
    const { dir } = checkout();
    buildable(dir);
    const kept = path.join(dir, 'release');
    artifacts(kept, VERSION, { wrongSha: true });
    gh.allowPublishing();

    const { code, out } = await release(dir, ...PUBLISH);

    expect(out).toContain(`2. npm run electron:build, without CI, GH_TOKEN or GITHUB_TOKEN, over an earlier build of ${VERSION}, which was never published`);
    expect(code).toBe(0);
    expect(gh.state().releases?.[`v${VERSION}`]?.assets).toEqual(releasedFrom(kept, VERSION).assets.map(asset => ({ ...asset, state: 'uploaded' })));
  });

  it('cannot publish into the fake gh unless the test allows it', () => {
    // What every other test here relies on: none of them calls allowPublishing().
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tars-release-gate-'));
    const manifest = path.join(dir, 'latest-mac.yml');
    const notes = path.join(dir, 'notes.md');
    fs.writeFileSync(manifest, `version: ${VERSION}\n`);
    fs.writeFileSync(notes, 'notes');
    const create = () => execFileSync('gh', ['release', 'create', `v${VERSION}`, manifest, '--repo', REPO, '--notes-file', notes], { stdio: 'pipe' });

    let status: number | null = null;
    try {
      create();
    } catch (err) {
      status = (err as { status: number | null }).status;
    }
    expect(status).toBe(99);
    expect(gh.state().releases?.[`v${VERSION}`]).toBeUndefined();

    gh.allowPublishing();
    create();
    expect(gh.state().releases?.[`v${VERSION}`]?.assets.map(asset => asset.name)).toEqual(['latest-mac.yml']);
  });

  it.skipIf(noPlutil()).each([
    ['the dmg with other bytes', { digests: { [`Tars-${VERSION}-arm64.dmg`]: sha256('other bytes') } }, `GitHub serves Tars-${VERSION}-arm64.dmg with ${sha256('other bytes')}`],
    ['another latest-mac.yml', { manifest: `version: ${VERSION}\n` }, 'the latest-mac.yml GitHub serves is not the one checked'],
  ])('C1. stops before anything is public when the draft holds %s', async (_, serve, refusal) => {
    const { dir } = checkout();
    buildable(dir);
    gh.setState({ ...BEFORE, serve });
    gh.allowPublishing();

    const { code, out } = await release(dir, ...PUBLISH);

    expect(out).toContain(refusal);
    expect(code).toBe(1);
    expect(out).not.toContain(`published v${VERSION}`);
    expect(out).not.toContain('is public');
    expect(gh.state().releases?.[`v${VERSION}`]?.draft).toBe(true);
    expect(gh.state().latest).toBe('v2.0.0');
  });

  it.skipIf(noPlutil()).each([
    ['its tag on another commit', { target: 'f'.repeat(40) }, `v${VERSION} points at ${'f'.repeat(40)}, not at the commit built`],
    ['the dmg with other bytes', { digests: { [`Tars-${VERSION}-arm64.dmg`]: sha256('other bytes') } }, `GitHub serves Tars-${VERSION}-arm64.dmg with ${sha256('other bytes')}`],
    ['another latest-mac.yml', { manifest: `version: ${VERSION}\n` }, 'the latest-mac.yml GitHub serves is not the one checked'],
    ['another release as the latest', { latest: 'v2.0.0' }, `/releases/latest is v2.0.0, not v${VERSION}`],
  ])('stops, once published, on GitHub serving %s, and goes no further', async (_, serve, refusal) => {
    const { dir } = checkout();
    buildable(dir);
    gh.setState({ ...BEFORE, serveAfterPublish: serve });
    gh.allowPublishing();

    const { code, out } = await release(dir, ...PUBLISH);

    expect(out).toContain(`5. published v${VERSION}`);
    expect(out).toContain(refusal);
    expect(code).toBe(1);
    expect(out).not.toMatch(/^[6-9]\. /m);
  });
});

describe('npm run release, signed and notarized on a Mac', { timeout: 30_000 }, () => {
  it('S1. refuses before anything is built when the signing preflight refuses, and the dry run says so', async () => {
    const { dir } = checkout();
    buildable(dir);
    signing.preflight = async () => { throw new Refusal('no valid "Developer ID Application" identity in the keychain'); };
    gh.allowPublishing();

    const dry = await release(dir, '--dry-run');
    expect(dry.out).toContain('Developer ID Application');
    expect(dry.code).toBe(1);

    const real = await release(dir, ...PUBLISH);
    expect(real.out).toContain('Developer ID Application');
    expect(real.code).toBe(1);
    expect(fs.existsSync(path.join(dir, 'BUILD_ENV')), 'nothing was built').toBe(false);
    expect(writesToGitHub()).toEqual([]);
  });

  it.skipIf(noPlutil())('S3. finishes the dmg before the artifacts are checked: a finish that leaves the manifest behind is caught, nothing published', async () => {
    const { dir } = checkout();
    buildable(dir);
    signing.finish = async ({ releaseDir, version }) => {
      // A staple appends a ticket to the dmg; this finish forgets the manifest.
      fs.appendFileSync(path.join(releaseDir, `Tars-${version}-arm64.dmg`), 'ticket');
    };
    gh.allowPublishing();

    const { code, out } = await release(dir, ...PUBLISH);

    // The staple adds bytes: the size is the first thing step 3 finds different.
    expect(out).toContain(`latest-mac.yml gives Tars-${VERSION}-arm64.dmg 12 bytes, the file has 18`);
    expect(code).toBe(1);
    expect(writesToGitHub()).toEqual([]);
  });

  it.skipIf(noPlutil())('S3. a finish that fails stops the release, nothing published', async () => {
    const { dir } = checkout();
    buildable(dir);
    signing.finish = async () => { throw new Refusal('notarization of the dmg failed: Invalid'); };
    gh.allowPublishing();

    const { code, out } = await release(dir, ...PUBLISH);

    expect(out).toContain('notarization of the dmg failed');
    expect(code).toBe(1);
    expect(writesToGitHub()).toEqual([]);
  });

  it.skipIf(noPlutil())('S4. a quarantined copy Gatekeeper would refuse is not published, and what failed is said', async () => {
    const { dir } = checkout();
    buildable(dir);
    signing.verify = async () => ({ ok: false, failures: ['spctl on the app: rejected, source=Unnotarized Developer ID'], passed: [] });
    gh.allowPublishing();

    const { code, out } = await release(dir, ...PUBLISH);

    expect(out).toContain('source=Unnotarized Developer ID');
    expect(code).toBe(1);
    expect(writesToGitHub()).toEqual([]);
  });

  it.skipIf(noPlutil())('S8. a built app whose fuses differ is not published, and what differs is said', async () => {
    const { dir } = checkout();
    buildable(dir);
    let asked = false;
    signing.hardening = async () => { asked = true; return { ok: false, failures: ['fuse: EnableNodeCliInspectArguments is on, expected off'], passed: [] }; };
    gh.allowPublishing();

    const { code, out } = await release(dir, ...PUBLISH);

    expect(asked).toBe(true);
    expect(out).toContain('EnableNodeCliInspectArguments is on, expected off');
    expect(code).toBe(1);
    expect(writesToGitHub()).toEqual([]);
  });
});

describe('what the version goes out with is checked before anything is signed or built', { timeout: 30_000 }, () => {
  it.each([[[]], [['--dry-run']], [['--build-only']], [PUBLISH]])('F1. a refusal stops the release, with %j', async (argv) => {
    const { dir } = checkout();
    buildable(dir);
    gh.allowPublishing();
    let asked = false;
    signing.preflight = async () => { asked = true; throw new Refusal('the keychain was asked'); };
    freshness = async () => { throw new Refusal('registry.npmjs.org gave no answer to read (HTTP 503)'); };

    const { code, out } = await release(dir, ...argv);

    expect(out).toContain('release: stopped. registry.npmjs.org gave no answer');
    expect(code).toBe(1);
    expect(asked, 'the signing preflight ran').toBe(false);
    expect(fs.existsSync(path.join(dir, 'BUILD_ENV')), 'it built').toBe(false);
    expect(writesToGitHub()).toEqual([]);
  });

  it('F2. says what was checked, what was accepted for a while and what it warns about', async () => {
    const { dir } = checkout();
    const given: unknown[] = [];
    freshness = async (options) => {
      given.push(fs.realpathSync(options.root));
      return { at: new Date().toISOString(), electron: '44.4.4', accepted: ['ws 8.21.3: accepted until 2027-01-15'], warned: ['vite 8.3.5: a build tool'] };
    };

    const { code, out } = await release(dir, '--dry-run');

    expect(code, out).toBe(0);
    expect(given).toEqual([fs.realpathSync(dir)]);
    expect(out).toContain('1a. electron 44.4.4 and the packages of every lock are recent enough');
    expect(out).toContain('1a. ws 8.21.3: accepted until 2027-01-15');
    expect(out).toContain('1a. warning: vite 8.3.5: a build tool');
  });
});

/** What a build is fingerprinted by: the three files a release carries. */
const CARRIED = [`Tars-${VERSION}-arm64.dmg`, `Tars-${VERSION}-arm64-mac.zip`, 'latest-mac.yml'];
const RECORD = `Tars-${VERSION}-built.json`;

describe('npm run release in two steps: one build, tried, then published as it is', { timeout: 30_000 }, () => {
  /** A checkout whose main has been built, its record beside the build. BUILD_ENV, which each build writes, is taken away. */
  async function built() {
    const { root, dir } = checkout();
    buildable(dir);
    const made = await release(dir, '--build-only');
    expect(made.out).toContain('built, not published');
    expect(made.code).toBe(0);
    fs.rmSync(path.join(dir, 'BUILD_ENV'));
    const kept = path.join(dir, 'release');
    return { root, dir, kept, record: path.join(kept, RECORD), head: git(dir, 'rev-parse', 'HEAD').trim() };
  }
  const builtAgain = (dir: string) => fs.existsSync(path.join(dir, 'BUILD_ENV'));
  /** A signing that refuses to sign: what publishing a build already made must never ask for. */
  function noSigning() {
    signing.preflight = async () => { throw new Refusal('the keychain was asked'); };
    signing.finish = async () => { throw new Refusal('the dmg was finished again'); };
  }

  it.skipIf(noPlutil())('B1, B2. --build-only does steps 1 to 4, publishes nothing, and records the commit and the three fingerprints', async () => {
    const { dir } = checkout();
    buildable(dir);
    gh.allowPublishing();
    const asked: string[] = [];
    const { finish, verify, hardening } = signing;
    signing.finish = async (o) => { asked.push('finish'); return finish(o); };
    signing.verify = async (o) => { asked.push('verify'); return verify(o); };
    signing.hardening = async (o) => { asked.push('hardening'); return hardening(o); };

    const { code, out } = await release(dir, '--build-only');

    expect(out).toContain('1. checks passed');
    expect(out).toContain('3. artifacts checked');
    expect(out).toContain("4. notes:");
    expect(code).toBe(0);
    expect(asked).toEqual(['finish', 'verify', 'hardening']);
    expect(builtAgain(dir), 'it built').toBe(true);
    expect(writesToGitHub()).toEqual([]);
    expect(out).not.toMatch(/^[5-8]\. /m);
    const kept = path.join(dir, 'release');
    const record = JSON.parse(fs.readFileSync(path.join(kept, RECORD), 'utf8'));
    expect(record).toMatchObject({ version: VERSION, commit: git(dir, 'rev-parse', 'HEAD').trim(), team: 'STANDIN000' });
    expect(record.files).toEqual(Object.fromEntries(CARRIED.map(name => [name, sha256(fs.readFileSync(path.join(kept, name)))])));
    expect(out, 'B13: it says how to publish it, with the fingerprint of its record')
      .toContain(`npm run release -- --publish-built ${VERSION} ${fingerprintOf(path.join(kept, RECORD))}`);
  });

  it.skipIf(noPlutil())('B2. a build that fails a check leaves no record, the record of the build before it included', async () => {
    const { dir, record } = await built();
    expect(fs.existsSync(record)).toBe(true);
    signing.verify = async () => ({ ok: false, failures: ['spctl on the app: rejected'], passed: [] });

    const { code, out } = await release(dir, '--build-only');

    expect(out).toContain('spctl on the app: rejected');
    expect(code).toBe(1);
    expect(fs.existsSync(record), 'a record beside a build that failed').toBe(false);
  });

  it.skipIf(noPlutil())('B3. --publish-built publishes those very files, on that commit: nothing built, signed or asked of the keychain', async () => {
    const { dir, kept, head } = await built();
    const before = releasedFrom(kept, VERSION).assets;
    noSigning();
    gh.allowPublishing();

    const { code, out } = await publish(dir);

    expect(out).toContain('6. GitHub serves exactly what was built');
    expect(code).toBe(0);
    expect(builtAgain(dir), 'it built again').toBe(false);
    const published = gh.state().releases?.[`v${VERSION}`];
    expect(published?.assets).toEqual(before.map(asset => ({ ...asset, state: 'uploaded' })));
    expect(published?.target).toBe(head);
    expect(published?.notes).toContain("- An agent's change, said the way the app says it");
    expect(out).toContain(`9. ${path.join(fs.realpathSync(kept), CARRIED[0])}`);
  });

  it.skipIf(noPlutil())('B4. refuses when main moved on since the build: HEAD is origin/main, and not the commit built', async () => {
    const { dir, head } = await built();
    fs.writeFileSync(path.join(dir, 'README.md'), 'merged since the build\n');
    git(dir, 'commit', '-q', '-am', 'another pull request');
    git(dir, 'push', '-q', 'origin', 'main');
    gh.allowPublishing();

    const { code, out } = await publish(dir);

    expect(out).toContain(`was built from ${head.slice(0, 7)}`);
    expect(code).toBe(1);
    expect(builtAgain(dir)).toBe(false);
    expect(writesToGitHub()).toEqual([]);
  });

  it.skipIf(noPlutil())('B4. refuses when HEAD stayed on the commit built and origin/main went on', async () => {
    const { root, dir } = await built();
    const other = path.join(root, 'other');
    git(root, 'clone', '-q', path.join(root, 'origin.git'), other);
    fs.writeFileSync(path.join(other, 'README.md'), 'merged since the build\n');
    git(other, 'commit', '-q', '-am', 'another pull request');
    git(other, 'push', '-q', 'origin', 'main');
    gh.allowPublishing();

    const { code, out } = await publish(dir);

    expect(out).toContain('is not origin/main');
    expect(code).toBe(1);
    expect(writesToGitHub()).toEqual([]);
  });

  it.skipIf(noPlutil()).each(CARRIED)('B5. refuses when %s is not the file that was built', async (name) => {
    const { dir, kept } = await built();
    // Another build of the same version, whole and in agreement with its own manifest, but for the file named here:
    // only the fingerprint tells. The manifest's own case is a date that changed.
    const file = path.join(kept, name);
    if (name === 'latest-mac.yml') fs.writeFileSync(file, fs.readFileSync(file, 'utf8').replace('2026-09-16T16', '2026-09-17T16'));
    else {
      const bytes = fs.readFileSync(file, 'utf8');
      const other = bytes.replace(/^.../, 'XXX');
      fs.writeFileSync(file, other);
      const yml = path.join(kept, 'latest-mac.yml');
      fs.writeFileSync(yml, fs.readFileSync(yml, 'utf8').replaceAll(base64Sha512(bytes), base64Sha512(other)));
      const record = path.join(kept, RECORD);
      const held = JSON.parse(fs.readFileSync(record, 'utf8'));
      held.files['latest-mac.yml'] = sha256(fs.readFileSync(yml));
      fs.writeFileSync(record, JSON.stringify(held));
    }
    gh.allowPublishing();

    const { code, out } = await publish(dir);

    expect(out).toContain(`${name} is not the file that was built`);
    expect(code).toBe(1);
    expect(writesToGitHub()).toEqual([]);
  });

  it.skipIf(noPlutil())('B5. refuses when another build is written over it while its checks run: the bytes sent are the ones recorded', async () => {
    const { dir, kept } = await built();
    const { hardening } = signing;
    // The last check of step 3. Once it has read the app, another build of the same version lands in release/, whole
    // and in agreement with its own manifest: what the first reading of the fingerprints saw is no longer there.
    signing.hardening = async (o) => {
      const judged = await hardening(o);
      const dmg = path.join(kept, CARRIED[0]);
      const bytes = fs.readFileSync(dmg, 'utf8');
      const other = bytes.replace(/^.../, 'XXX');
      fs.writeFileSync(dmg, other);
      const yml = path.join(kept, 'latest-mac.yml');
      fs.writeFileSync(yml, fs.readFileSync(yml, 'utf8').replaceAll(base64Sha512(bytes), base64Sha512(other)));
      return judged;
    };
    gh.allowPublishing();

    const { code, out } = await publish(dir);

    expect(out, 'its checks passed first').toContain('3c. the fuses and the archive integrity are as Tars ships them');
    expect(out).toContain(`${CARRIED[0]} is not the file that was built`);
    expect(code).toBe(1);
    expect(writesToGitHub()).toEqual([]);
  });

  it.skipIf(noPlutil()).each([
    ['there is none', (record: string) => fs.rmSync(record), 'no record of a build'],
    ['it cannot be read', (record: string) => fs.writeFileSync(record, '{'), 'cannot be read'],
    ['it names no fingerprint of the dmg', (record: string) => {
      const held = JSON.parse(fs.readFileSync(record, 'utf8'));
      delete held.files[CARRIED[0]];
      fs.writeFileSync(record, JSON.stringify(held));
    }, 'cannot be read'],
    ['it is of another version', (record: string) => fs.writeFileSync(record, JSON.stringify({ ...JSON.parse(fs.readFileSync(record, 'utf8')), version: '2.0.0' })), 'is of 2.0.0'],
  ])('B4, B6. refuses a build whose record is no proof: %s', async (_, spoil, refusal) => {
    const { dir, record } = await built();
    spoil(record);
    gh.allowPublishing();

    const { code, out } = await publish(dir);

    expect(out).toContain(refusal);
    expect(code).toBe(1);
    expect(builtAgain(dir)).toBe(false);
    expect(writesToGitHub()).toEqual([]);
  });

  it.skipIf(noPlutil())('B7. does step 3 again: a copy Gatekeeper refuses now is not published, and the team is the one that signed', async () => {
    const { dir } = await built();
    const teams: Array<string | undefined> = [];
    signing.verify = async ({ team }: { team?: string }) => { teams.push(team); return { ok: false, failures: ['spctl on the app: rejected, the certificate was revoked'], passed: [] }; };
    gh.allowPublishing();

    const { code, out } = await publish(dir);

    expect(teams).toEqual(['STANDIN000']);
    expect(out).toContain('the certificate was revoked');
    expect(code).toBe(1);
    expect(writesToGitHub()).toEqual([]);
  });

  it.skipIf(noPlutil())('B7. and the fuses: an app that changed since the build is not published', async () => {
    const { dir } = await built();
    signing.hardening = async () => ({ ok: false, failures: ['fuse: RunAsNode differs'], passed: [] });
    gh.allowPublishing();

    const { code, out } = await publish(dir);

    expect(out).toContain('fuse: RunAsNode differs');
    expect(code).toBe(1);
    expect(writesToGitHub()).toEqual([]);
  });

  it.skipIf(noPlutil())('B8. refuses a version that went out since the build', async () => {
    const { dir } = await built();
    gh.setState({ ...BEFORE, releases: { ...BEFORE.releases, [`v${VERSION}`]: { assets: publishedAssets(VERSION) } } });
    gh.allowPublishing();

    const { code, out } = await publish(dir);

    expect(out).toContain(`v${VERSION} is already published on ${REPO}`);
    expect(code).toBe(1);
    expect(writesToGitHub()).toEqual([]);
  });

  it.skipIf(noPlutil())('F3, F4. publishes on the check the record holds, without asking again', async () => {
    const { dir, record } = await built();
    expect(Date.parse(JSON.parse(fs.readFileSync(record, 'utf8')).fresh.at)).not.toBeNaN();
    freshness = async () => { throw new Refusal('asked again'); };
    gh.allowPublishing();

    const { code, out } = await publish(dir);

    expect(out).toContain('6. GitHub serves exactly what was built');
    expect(code).toBe(0);
  });

  it.skipIf(noPlutil())('F5. says again, as it publishes, what the build needed accepted', async () => {
    const accepted = ['ws 8.21.3: high; accepted until 2099-01-15'];
    freshness = async () => ({ at: new Date().toISOString(), electron: '44.4.4', accepted, until: '2099-01-15', warned: [] });
    const { dir } = await built();
    gh.allowPublishing();

    const { code, out } = await publish(dir);

    expect(out).toContain(`1a. ${accepted[0]}`);
    expect(code).toBe(0);
  });

  it.skipIf(noPlutil()).each([
    ['none', undefined, 'holds no check'],
    ['what was accepted until the day before yesterday', { at: new Date().toISOString(), accepted: ['ws'], until: new Date(Date.now() - 2 * 86_400_000).toISOString().slice(0, 10) }, 'was accepted until'],
    ['one of 8 days ago', { at: new Date(Date.now() - 8 * 86_400_000).toISOString() }, '8 days ago'],
  ])('F3, F5. refuses to publish a build whose record holds %s', async (_, fresh, refusal) => {
    const { dir, record } = await built();
    fs.writeFileSync(record, JSON.stringify({ ...JSON.parse(fs.readFileSync(record, 'utf8')), fresh }));
    gh.allowPublishing();

    const { code, out } = await publish(dir);

    expect(out).toContain(refusal);
    expect(code).toBe(1);
    expect(writesToGitHub()).toEqual([]);
  });

  it.skipIf(noPlutil())('B8. from a worktree: refuses before publishing what the kept folder could not take, else moves the build and its record there', async () => {
    const { root, dir } = checkout();
    buildable(dir);
    const worktree = path.join(root, 'worktree');
    git(dir, 'worktree', 'add', '-q', '--detach', worktree, 'origin/main');
    const kept = path.join(dir, 'release');
    expect((await release(worktree, '--build-only')).code).toBe(0);
    expect(fs.existsSync(kept), '--build-only moved something').toBe(false);
    gh.allowPublishing();

    fs.mkdirSync(kept);
    fs.writeFileSync(path.join(kept, CARRIED[0]), 'another build');
    const refused = await publish(worktree);
    expect(refused.out).toContain(`${fs.realpathSync(kept)} already holds a build of ${VERSION}`);
    expect(refused.code).toBe(1);
    expect(writesToGitHub()).toEqual([]);

    fs.rmSync(path.join(kept, CARRIED[0]));
    const done = await publish(worktree);
    expect(done.out).toContain('7. moved');
    expect(done.code).toBe(0);
    for (const name of [...CARRIED, RECORD]) expect(fs.existsSync(path.join(kept, name)), name).toBe(true);
  });

  const PRINT = 'a'.repeat(64);
  const PUBLISHING = 'npm run release -- --publish <version>';
  const SENDING = 'npm run release -- --publish-built <version> <fingerprint>';
  it.each([
    [['--build-onyl'], 'unknown option --build-onyl', PUBLISHING],
    [['build-only'], 'unknown option build-only', PUBLISHING],
    [['--pubilsh', VERSION], 'unknown option --pubilsh', PUBLISHING],
    [['--Publish', VERSION], 'unknown option --Publish', PUBLISHING],
    [['-publish', VERSION], 'unknown option -publish', PUBLISHING],
    [['\u2014publish', VERSION], 'unknown option \u2014publish', PUBLISHING],
    [['publish', VERSION], 'unknown option publish', PUBLISHING],
    [[`--publish=${VERSION}`], `unknown option --publish=${VERSION}`, PUBLISHING],
    [[VERSION], `unknown option ${VERSION}`, PUBLISHING],
    [[PRINT], 'unknown option aaa', PUBLISHING],
    [['--'], 'unknown option --', PUBLISHING],
    [[''], 'unknown option', PUBLISHING],
    [['--publish'], '--publish takes <version>', PUBLISHING],
    [['--publish', `v${VERSION}`], `v${VERSION} is not a version number`, PUBLISHING],
    [['--publish', 'latest'], 'latest is not a version number', PUBLISHING],
    [['--publish', ''], 'is not a version number', PUBLISHING],
    [['--publish', VERSION, VERSION], 'a word too many', PUBLISHING],
    [['--publish', VERSION, PRINT], 'a word too many', PUBLISHING],
    [['--publish', '2.0.2'], 'package.json says 2.0.1', `npm run release -- --publish ${VERSION}`],
    [['--publish', '2.0.0'], 'package.json says 2.0.1', `npm run release -- --publish ${VERSION}`],
    [['--publish', VERSION, '--dry-run'], 'one option at a time', PUBLISHING],
    [['--publish', VERSION, '--build-only'], 'one option at a time', PUBLISHING],
    [['--publish', '--dry-run'], 'one option at a time', PUBLISHING],
    [['--dry-run', '--publish', VERSION], 'one option at a time', PUBLISHING],
    [['--build-only', '--publish', VERSION], 'one option at a time', PUBLISHING],
    [['--build-only', '--publish-built'], 'one option at a time', SENDING],
    [['--dry-run', '--build-only'], 'one option at a time', PUBLISHING],
    [['--build-only', VERSION], 'a word too many', 'npm run release -- --build-only'],
    [['--dry-run', VERSION], 'a word too many', 'npm run release -- --dry-run'],
    [['--publish-built'], '--publish-built takes <version> <fingerprint>', SENDING],
    [['--publish-built', PRINT], '--publish-built takes <version> <fingerprint>', SENDING],
    [['--publish-built', VERSION], '--publish-built takes <version> <fingerprint>', SENDING],
    [['--publish-built', PRINT, VERSION], 'is not a version number', SENDING],
    [['--publish-built', VERSION, 'a'.repeat(63)], 'is not the fingerprint', SENDING],
    [['--publish-built', '2.0.2', PRINT], 'package.json says 2.0.1', `npm run release -- --publish-built ${VERSION} ${PRINT}`],
    [['--publish-built', VERSION, PRINT, '--dry-run'], 'one option at a time', SENDING],
  ])('B9, M2, M3, M4. refuses %j with the command to type, and nothing is built or published', async (argv, refusal, command) => {
    const { dir } = checkout();
    buildable(dir);
    gh.allowPublishing();

    const { code, out } = await release(dir, ...argv);

    expect(builtAgain(dir), 'it built').toBe(false);
    expect(gh.calls(), 'GitHub was asked').toEqual([]);
    expect(out).toContain(refusal);
    expect(`${out}\n`).toContain(`\n  ${command}\n`);
    expect(code).toBe(1);
  });

  it.each([[PUBLISH], [['--publish-built', VERSION, PRINT]]])('M3. refuses %j when the top entry of the changelog is another version', async (argv) => {
    const { dir } = checkout({ changelogTop: '2.0.2' });
    buildable(dir);
    gh.allowPublishing();

    const { code, out } = await release(dir, ...argv);

    expect(builtAgain(dir), 'it built').toBe(false);
    expect(gh.calls(), 'GitHub was asked').toEqual([]);
    expect(out).toContain('src/data/changelog.ts says 2.0.2');
    expect(code).toBe(1);
  });

  it.skipIf(noPlutil()).each([
    ['nothing typed', undefined],
    ['a setting of npm that is no option of ours', 'npm_config_build_from_source'],
  ])('M1. with no option received (%s): builds, records the build, and sends nothing', async (_, kept) => {
    const { dir } = checkout();
    buildable(dir);
    gh.allowPublishing();
    if (kept) vi.stubEnv(kept, 'true');

    const { code, out } = await release(dir);

    expect(out).toContain(`v${VERSION} is built, not published`);
    expect(code).toBe(0);
    expect(builtAgain(dir)).toBe(true);
    expect(fs.existsSync(path.join(dir, 'release', RECORD))).toBe(true);
    expect(writesToGitHub()).toEqual([]);
    expect(gh.state().releases?.[`v${VERSION}`]).toBeUndefined();
  });

  it.each([
    ['--build-only', 'true', [], 'npm run release -- --build-only'],
    ['--dry-run', 'true', [], 'npm run release -- --dry-run'],
    ['--publish', 'true', [VERSION], PUBLISHING],
    ['--publish', VERSION, [], PUBLISHING],
    ['--publish-built', 'true', [VERSION, PRINT], SENDING],
    ['--publish-built', VERSION, [], SENDING],
    ['--dry-run', 'true', PUBLISH, 'npm run release -- --dry-run'],
    ['--build-only', 'true', PUBLISH, 'npm run release -- --build-only'],
    ['--build', 'true', [], PUBLISHING],
    ['--biuld-only', 'true', [], PUBLISHING],
    ['--dry', 'true', [], PUBLISHING],
    ['--pub', 'true', [], PUBLISHING],
    ['--pubilsh', 'true', [], PUBLISHING],
    ['--pubilsh', VERSION, [], PUBLISHING],
    ['--publish-buitl', 'true', [], SENDING],
    ['--buidl-only', 'true', PUBLISH, PUBLISHING],
  ])('L1, L2. %s kept by npm (%s), %j received: refused with the command to type, nothing built nor asked', async (option, value, argv, command) => {
    const { dir } = checkout();
    buildable(dir);
    gh.allowPublishing();
    vi.stubEnv(`npm_config_${option.slice(2).replace('-', '_')}`, value);

    const { code, out } = await release(dir, ...argv);

    expect(builtAgain(dir), 'it built').toBe(false);
    expect(gh.calls(), 'GitHub was asked').toEqual([]);
    expect(out).toContain(`npm kept ${option} for itself`);
    expect(out).toContain(`\n  ${command}\n`);
    expect(code).toBe(1);
  });

  it('L3. an option received is followed, though npm kept one of the same name too', async () => {
    const { dir } = checkout();
    vi.stubEnv('npm_config_dry_run', 'true');

    const { code, out } = await release(dir, '--dry-run');

    expect(out).toContain('1. checks passed');
    expect(code).toBe(0);
  });

  it.skipIf(noPlutil())('B10. --publish: the release is whole as it always was, and the record of the build it wrote over is gone', async () => {
    const { dir, kept, record } = await built();
    gh.allowPublishing();

    const { code, out } = await release(dir, ...PUBLISH);

    expect(out).toContain(`over an earlier build of ${VERSION}, which was never published`);
    expect(out).toContain(`5. published v${VERSION}`);
    expect(code).toBe(0);
    expect(builtAgain(dir)).toBe(true);
    expect(fs.existsSync(record)).toBe(false);
    expect(gh.state().releases?.[`v${VERSION}`]?.assets).toEqual(releasedFrom(kept, VERSION).assets.map(asset => ({ ...asset, state: 'uploaded' })));
  });

  it.skipIf(noPlutil())('B11. publishes though the electron installed has changed since: nothing is built with it', async () => {
    const { root, dir } = await built();
    installElectron(root, '43.4.1');
    gh.allowPublishing();

    const { code, out } = await publish(dir);

    expect(out).toContain(`5. published v${VERSION}`);
    expect(code).toBe(0);
  });

  it.skipIf(noPlutil())('B12. says, with the build, that it changed a tracked file: the publication would refuse the tree', async () => {
    const { dir } = checkout();
    buildable(dir);
    fs.appendFileSync(path.join(dir, 'build.js'), "fs.writeFileSync('README.md', 'changed by the build');\n");
    git(dir, 'commit', '-q', '-am', 'a build that changes a tracked file');
    git(dir, 'push', '-q', 'origin', 'main');

    const { code, out } = await release(dir, '--build-only');

    expect(code).toBe(0);
    expect(out).toContain('the build changed tracked files');
    expect(out).toContain('README.md');
    gh.allowPublishing();
    const refused = await publish(dir);
    expect(refused.out).toContain('tracked files differ from HEAD');
    git(dir, 'checkout', '-q', '--', 'README.md');
    expect((await publish(dir)).code).toBe(0);
  });
});

describe('what a release sends is what was built and checked', { timeout: 30_000 }, () => {
  /** A checkout whose main has been built, with the fingerprint the build printed. */
  async function built() {
    const { dir } = checkout();
    buildable(dir);
    const { code, out } = await release(dir, '--build-only');
    expect(code).toBe(0);
    const kept = path.join(dir, 'release');
    const printed = /--publish-built 2\.0\.1 ([0-9a-f]{64})/.exec(out)?.[1] ?? 'none printed';
    return { dir, kept, printed, files: JSON.parse(fs.readFileSync(path.join(kept, RECORD), 'utf8')).files as Record<string, string> };
  }
  /** Another build lands in release/ once the last check of step 3 has read the app. */
  function replacedDuringTheChecks(dir: string) {
    const { hardening } = signing;
    signing.hardening = async (o) => {
      const judged = await hardening(o);
      replaceBuild(path.join(dir, 'release'));
      return judged;
    };
  }
  const served = () => Object.fromEntries((gh.state().releases?.[`v${VERSION}`]?.assets ?? []).map(a => [a.name, a.digest]));

  it.skipIf(noPlutil())('B13. publishes the build whose fingerprint was printed', async () => {
    const { dir, printed, files } = await built();
    gh.allowPublishing();

    const { code, out } = await release(dir, '--publish-built', VERSION, printed);

    expect(out).toContain('6. GitHub serves exactly what was built');
    expect(code).toBe(0);
    expect(served()).toEqual(files);
  });

  it.skipIf(noPlutil())('B13. refuses a build replaced since with its record: the record is not the one printed', async () => {
    const { dir, kept, printed } = await built();
    replaceBuild(kept);
    gh.allowPublishing();

    const { code, out } = await release(dir, '--publish-built', VERSION, printed);

    expect(out).toContain('is not the record the build printed');
    expect(code).toBe(1);
    expect(writesToGitHub()).toEqual([]);
  });

  it.skipIf(noPlutil())('B14. refuses a build replaced with its record while the publication checks it', async () => {
    const { dir, printed } = await built();
    replacedDuringTheChecks(dir);
    gh.allowPublishing();

    const { code, out } = await release(dir, '--publish-built', VERSION, printed);

    expect(out, 'its checks passed first').toContain('3c. the fuses and the archive integrity are as Tars ships them');
    expect(out).toContain(`${CARRIED[0]} is not the file that was built`);
    expect(code).toBe(1);
    expect(writesToGitHub()).toEqual([]);
  });

  it.skipIf(noPlutil())('B14. says it stopped when a file is gone once its checks have passed', async () => {
    const { dir, kept, printed } = await built();
    signing.hardening = async () => {
      fs.rmSync(path.join(kept, CARRIED[1]));
      return { ok: true, failures: [], passed: [] };
    };
    gh.allowPublishing();

    const { code, out } = await release(dir, '--publish-built', VERSION, printed);

    expect(out).toMatch(/release: stopped\. .*-arm64-mac\.zip does not exist.*: build again/);
    expect(out, 'K1: the folder of the copies is nobody\'s business').not.toContain('tars-release-sent-');
    expect(code).toBe(1);
    expect(writesToGitHub()).toEqual([]);
  });

  it.skipIf(noPlutil())('B15. sends what was compared, though release/ changes as the upload starts', async () => {
    const { dir, kept, printed, files } = await built();
    gh.setState({ ...BEFORE, writeAsCreateStarts: { [path.join(kept, CARRIED[0])]: 'written meanwhile' } });
    gh.allowPublishing();

    const { code } = await release(dir, '--publish-built', VERSION, printed);

    expect(fs.readFileSync(path.join(kept, CARRIED[0]), 'utf8'), 'the folder did change').toBe('written meanwhile');
    expect(served()).toEqual(files);
    expect(code).toBe(0);
  });

  it.skipIf(noPlutil())('B16, B18. refuses what GitHub serves when it is release/ as it is now, not what was built, and says the version is public', async () => {
    const { dir, kept, printed } = await built();
    gh.setState({
      ...BEFORE,
      writeAsCreateStarts: { [path.join(kept, CARRIED[0])]: 'written meanwhile' },
      serveAfterPublish: { digests: { [CARRIED[0]]: sha256('written meanwhile') } },
    });
    gh.allowPublishing();

    const { code, out } = await release(dir, '--publish-built', VERSION, printed);

    expect(out).toContain(`GitHub serves ${CARRIED[0]} with ${sha256('written meanwhile')}`);
    expect(out).toContain(`v${VERSION} is public`);
    expect(out).toContain('do not announce it');
    expect(code).toBe(1);
    expect(out).not.toMatch(/^[6-9]\. /m);
  });

  it.skipIf(noPlutil())('B17. --publish refuses a build replaced while it was checked', async () => {
    const { dir } = checkout();
    buildable(dir);
    replacedDuringTheChecks(dir);
    gh.allowPublishing();

    const { code, out } = await release(dir, ...PUBLISH);

    expect(out).toContain(`${CARRIED[0]} is not the file that was built`);
    expect(out, 'B18: nothing is public yet').not.toContain('is public');
    expect(code).toBe(1);
    expect(writesToGitHub()).toEqual([]);
  });

  it.skipIf(noPlutil())('B17. --build-only records nothing when the build was replaced while it was checked', async () => {
    const { dir } = checkout();
    buildable(dir);
    replacedDuringTheChecks(dir);

    const { code, out } = await release(dir, '--build-only');

    expect(out).toContain(`${CARRIED[0]} is not the file that was built`);
    expect(code).toBe(1);
    expect(fs.existsSync(path.join(dir, 'release', RECORD))).toBe(false);
  });
});

/** The commands a refusal gives, each on a line of its own, run as they are printed. */
const givenCommands = (out: string) => [...out.matchAll(/^ {2}gh (.+)$/gm)].map(m => m[1].split(' '));
const follow = (out: string) => { for (const args of givenCommands(out)) execFileSync('gh', args, { stdio: 'pipe' }); };

describe('a release is a draft until GitHub holds exactly what was built', { timeout: 60_000 }, () => {
  async function built() {
    const { dir } = checkout();
    buildable(dir);
    const { code, out } = await release(dir, '--build-only');
    expect(code).toBe(0);
    const kept = path.join(dir, 'release');
    const printed = /--publish-built 2\.0\.1 ([0-9a-f]{64})/.exec(out)?.[1] ?? 'none printed';
    gh.allowPublishing();
    return { dir, kept, publishIt: () => release(dir, '--publish-built', VERSION, printed), files: JSON.parse(fs.readFileSync(path.join(kept, RECORD), 'utf8')).files as Record<string, string> };
  }
  const tag = `v${VERSION}`;
  const onGithub = () => gh.state().releases?.[tag];
  const served = () => Object.fromEntries((onGithub()?.assets ?? []).map(a => [a.name, a.digest]));
  /** Nobody is offered it: not public, not the latest, no tag. */
  function nothingPublic() {
    expect(onGithub()?.draft ?? true).toBe(true);
    expect(gh.state().latest ?? 'v2.0.0').toBe('v2.0.0');
    expect(gh.state().tags ?? []).not.toContain(tag);
  }
  async function publishesNow(publishIt: () => Promise<{ code: number; out: string }>, files: Record<string, string>) {
    const { code, out } = await publishIt();
    expect(out).toContain('6. GitHub serves exactly what was built');
    expect(code).toBe(0);
    expect(served()).toEqual(files);
    expect(onGithub()?.draft).toBe(false);
    expect(gh.state().latest).toBe(tag);
  }

  it.skipIf(noPlutil())('C1, C2. the draft, the comparison, the tag still absent, and only then public and the latest', async () => {
    const { publishIt, files } = await built();
    const before = gh.calls().length;

    await publishesNow(publishIt, files);

    const calls = gh.calls().slice(before).map(args => args.join(' '));
    const at = (start: string, from = 0) => calls.findIndex((call, i) => i >= from && call.startsWith(start));
    const created = at(`release create ${tag}`);
    const edited = at(`release edit ${tag}`);
    expect(calls[created]).toContain(' --draft');
    expect(calls[created]).not.toContain('--latest');
    expect(calls[edited]).toBe(`release edit ${tag} --repo ${REPO} --draft=false --latest`);
    for (const read of [`release view ${tag}`, `release download ${tag}`, `api repos/${REPO}/git/ref/tags/${tag}`]) {
      const i = at(read, created);
      expect(i, `${read}, between the two`).toBeGreaterThan(created);
      expect(i, `${read}, between the two`).toBeLessThan(edited);
    }
    expect(at(`release download ${tag}`, edited), 'and read back once it is public').toBeGreaterThan(edited);
  });

  it.skipIf(noPlutil()).each(CARRIED.flatMap(file => (['before', 'during', 'after'] as const).map(when => [when, file] as const)))(
    'C1, C3, C4, C5. a cut %s %s is sent: a draft is left, said, taken for one, and the step given makes way for the release', async (when, file) => {
      const { publishIt, files } = await built();
      gh.setState({ ...BEFORE, cut: { call: 'create', file, when } });

      const stopped = await publishIt();

      expect(stopped.code).toBe(1);
      expect(stopped.out).toContain('gh release create failed: error connecting');
      expect(stopped.out).toContain(`A draft of ${tag} is on ${REPO}`);
      nothingPublic();
      const again = await publishIt();
      expect(again.code).toBe(1);
      expect(again.out).toContain(`A draft of ${tag} is on ${REPO}`);
      expect(again.out, 'C5').not.toContain('already published');
      expect(givenCommands(again.out)).toEqual(givenCommands(stopped.out));
      follow(stopped.out);
      await publishesNow(publishIt, files);
    });

  it.skipIf(noPlutil())('C3, C4. a cut before the draft is made: nothing is there, and the same command publishes', async () => {
    const { publishIt, files } = await built();
    gh.setState({ ...BEFORE, cut: { call: 'create', when: 'before' } });

    const { code, out } = await publishIt();

    expect(code).toBe(1);
    expect(out).toContain(`Nothing of ${tag} is on ${REPO}`);
    expect(givenCommands(out)).toEqual([]);
    nothingPublic();
    await publishesNow(publishIt, files);
  });

  it.skipIf(noPlutil())('C3, C4. a network that stays down: what is left is not known, and the next run says it', async () => {
    const { publishIt, files } = await built();
    gh.setState({ ...BEFORE, cut: { call: 'create', file: CARRIED[1], when: 'during', stays: true } });

    const { code, out } = await publishIt();

    expect(code).toBe(1);
    expect(out).toContain(`What is left of ${tag} on ${REPO} is not known`);
    expect(out).toContain('a draft may be there');
    expect(out).toContain('run the same command again');
    expect(out, 'nothing asked for its publication').not.toContain('may be public');
    gh.setState({ ...gh.state(), offline: false });
    nothingPublic();
    const again = await publishIt();
    expect(again.out).toContain(`A draft of ${tag} is on ${REPO}`);
    follow(again.out);
    await publishesNow(publishIt, files);
  });

  it.skipIf(noPlutil())('C3, C4. a cut before the publication: the draft is left, and nothing is public', async () => {
    const { publishIt, files } = await built();
    gh.setState({ ...BEFORE, cut: { call: 'edit', when: 'before' } });

    const { code, out } = await publishIt();

    expect(code).toBe(1);
    expect(out).toContain('gh release edit failed');
    expect(out).toContain(`A draft of ${tag} is on ${REPO}`);
    nothingPublic();
    follow(out);
    await publishesNow(publishIt, files);
  });

  it.skipIf(noPlutil())('C6. the answer to the publication lost: it is public, it is read back, and the release goes on', async () => {
    const { publishIt, files } = await built();
    gh.setState({ ...BEFORE, cut: { call: 'edit', when: 'after' } });

    await publishesNow(publishIt, files);
  });

  it.skipIf(noPlutil())('C3, C6. the answer to the publication lost and the network down: it may be public, and is not to be announced', async () => {
    const { publishIt } = await built();
    gh.setState({ ...BEFORE, cut: { call: 'edit', when: 'after', stays: true } });

    const { code, out } = await publishIt();

    expect(code).toBe(1);
    expect(out).toContain(`What is left of ${tag} on ${REPO} is not known`);
    expect(out).toContain('it may be public, so do not announce it');
    expect(out).not.toMatch(/^[6-9]\. /m);
    gh.setState({ ...gh.state(), offline: false });
    const again = await publishIt();
    expect(again.code).toBe(1);
    expect(again.out, 'C5').toContain(`${tag} is already published on ${REPO}`);
    expect(again.out).toContain(`gh release view ${tag} --repo ${REPO} --json targetCommitish,assets`);
    expect(again.out).not.toContain('A draft of');
  });

  it.skipIf(noPlutil())('C1. a draft that also holds a file the build did not make is not published', async () => {
    const { publishIt } = await built();
    onLine = (line) => {
      if (!line.startsWith('5a. ')) return;
      const state = gh.state();
      state.releases![tag].assets.push({ name: 'other.dmg', size: 1, digest: sha256('o') });
      gh.setState(state);
    };

    const { code, out } = await publishIt();

    expect(code).toBe(1);
    expect(out).toContain(`the draft of ${tag} also holds other.dmg, which this build did not make`);
    nothingPublic();
  });

  it.skipIf(noPlutil())('C3. public, and the network goes before it is read back: what to compare, and nothing taken back', async () => {
    const { publishIt, files } = await built();
    onLine = (line) => { if (line === `5. published ${tag}`) gh.setState({ ...gh.state(), offline: true }); };

    const { code, out } = await publishIt();

    expect(code).toBe(1);
    expect(out).toContain(`${tag} is public, and what GitHub serves is not proven to be what was built: do not announce it`);
    expect(givenCommands(out)).toEqual([['release', 'view', tag, '--repo', REPO, '--json', 'targetCommitish,assets']]);
    for (const name of CARRIED) expect(out).toContain(`${name} ${files[name]}`);
  });

  it.skipIf(noPlutil())('C2. a tag made meanwhile is not taken: nothing is published on it', async () => {
    const { publishIt } = await built();
    onLine = (line) => { if (line.startsWith('5a. ')) gh.setState({ ...gh.state(), tags: [tag] }); };

    const { code, out } = await publishIt();

    expect(code).toBe(1);
    expect(out).toContain(`the tag ${tag} exists on ${REPO}, and this release has not made it`);
    expect(out).toContain(`A draft of ${tag} is on ${REPO}`);
    expect(onGithub()?.draft).toBe(true);
    expect(gh.state().latest).toBe('v2.0.0');
  });

  it.skipIf(noPlutil())('C2. a draft for another commit than the one built is not published', async () => {
    const { publishIt } = await built();
    gh.setState({ ...BEFORE, retarget: 'f'.repeat(40) });

    const { code, out } = await publishIt();

    expect(code).toBe(1);
    expect(out).toContain(`the draft of ${tag} is for ${'f'.repeat(40)}, not for the commit built`);
    nothingPublic();
  });

  it.skipIf(noPlutil())('C3, C4. public with other bytes than the ones built: how to take it back, and the same command publishes', async () => {
    const { publishIt, files } = await built();
    gh.setState({ ...BEFORE, serveAfterPublish: { digests: { [CARRIED[1]]: sha256('other bytes') } } });

    const { code, out } = await publishIt();

    expect(code).toBe(1);
    expect(out).toContain(`${tag} is public, and what GitHub serves is not proven to be what was built: do not announce it`);
    expect(givenCommands(out)).toEqual([['release', 'delete', tag, '--repo', REPO, '--cleanup-tag', '--yes']]);
    follow(out);
    await publishesNow(publishIt, files);
  });

  it.skipIf(noPlutil())('C3, C4. public, right, and not the latest: how to make it so, and nothing is taken back', async () => {
    const { publishIt, files } = await built();
    gh.setState({ ...BEFORE, serveAfterPublish: { latest: 'v2.0.0' } });

    const { code, out } = await publishIt();

    expect(code).toBe(1);
    expect(out).toContain(`/releases/latest is v2.0.0, not ${tag}`);
    expect(givenCommands(out)).toEqual([['release', 'edit', tag, '--repo', REPO, '--latest']]);
    follow(out);
    expect(gh.state().serve?.latest).toBeUndefined();
    expect(gh.state().latest).toBe(tag);
    expect(served()).toEqual(files);
  });

  it.skipIf(noPlutil())('K2. leaves no folder behind, whatever stopped it', async () => {
    const { publishIt } = await built();
    const own = fs.mkdtempSync(path.join(os.tmpdir(), 'tars-release-tmp-'));
    const saved = ['TMPDIR', 'TMP', 'TEMP'].map(name => [name, process.env[name]] as const);
    for (const [name] of saved) process.env[name] = own;
    try {
      const states: FakeGhState[] = [
        { cut: { call: 'create', file: CARRIED[0], when: 'during' } },
        { serve: { manifest: 'version: other\n' } },
        { serveAfterPublish: { manifest: 'version: other\n' } },
      ];
      for (const state of states) {
        gh.setState({ ...BEFORE, ...state });
        expect((await publishIt()).code).toBe(1);
        expect(fs.readdirSync(own).filter(name => /^tars-release-(sent|served)-/.test(name))).toEqual([]);
      }
    } finally {
      for (const [name, value] of saved) {
        if (value === undefined) delete process.env[name];
        else process.env[name] = value;
      }
      fs.rmSync(own, { recursive: true, force: true });
    }
  });

  it.skipIf(noPlutil() || process.platform === 'win32').each(CARRIED)('K3. a link in place of %s, to the same bytes, is not the file built', async (name) => {
    const { publishIt, kept } = await built();
    const file = path.join(kept, name);
    fs.renameSync(file, `${file}.elsewhere`);
    fs.symlinkSync(`${file}.elsewhere`, file);

    const { code, out } = await publishIt();

    expect(code).toBe(1);
    expect(out).toContain(`${name} is a link, not the file that was built: build again`);
    expect(writesToGitHub()).toEqual([]);
  });

  it.skipIf(noPlutil() || process.platform === 'win32')('K3. nor one put there while the build was checked, without an option', async () => {
    const { dir } = checkout();
    buildable(dir);
    gh.allowPublishing();
    const file = path.join(dir, 'release', CARRIED[0]);
    signing.hardening = async () => {
      fs.renameSync(file, `${file}.elsewhere`);
      fs.symlinkSync(`${file}.elsewhere`, file);
      return { ok: true, failures: [], passed: [] };
    };

    const { code, out } = await release(dir, ...PUBLISH);

    expect(code).toBe(1);
    expect(out).toContain(`${CARRIED[0]} is a link, not the file that was built: build again`);
    expect(writesToGitHub()).toEqual([]);
  });

  it.skipIf(noPlutil())('K4. a token in what gh prints is not printed again', async () => {
    const { publishIt } = await built();
    // Made up, and put together here so that no scan of the repository takes them for real ones.
    const [classic, fine, given] = [['ghp', 'a1B2'.repeat(9)], ['github', 'pat', 'c3D4'.repeat(12)], ['made', 'up', 'e5F6'.repeat(6)]].map(parts => parts.join('_'));
    process.env.GH_TOKEN = given;
    try {
      for (const says of [`HTTP 401: Bad credentials for ${classic}`, `denied: https://x-access-token:${fine}@github.com/acme/tars`, `Authorization: Bearer ${given}`, `refused ${given} here`]) {
        gh.setState({ ...BEFORE, cut: { call: 'create', when: 'before', says } });

        const { code, out } = await publishIt();

        expect(code).toBe(1);
        expect(out).toContain('gh release create failed: ');
        for (const token of [classic, fine, given]) expect(out).not.toContain(token.slice(4, 20));
      }
      // The first question of a release, too.
      gh.setState({ ...BEFORE, failFor: { [tag]: `HTTP 403 with ${classic}` } });
      const { out } = await publishIt();
      expect(out).toContain('HTTP 403');
      expect(out).not.toContain(classic.slice(4, 20));
    } finally {
      delete process.env.GH_TOKEN;
    }
  });
});

describe('the notes of a release cover every version that never went out', { timeout: 30_000 }, () => {
  type Entry = [version: string, ...updates: string[]];
  /** A checkout whose changelog holds these entries, newest first. */
  function withEntries(...entries: Entry[]) {
    const { dir } = checkout();
    fs.writeFileSync(path.join(dir, 'src', 'data', 'changelog.ts'), 'export interface Release { id: number; version: string; date: string; updates: string[] }\n\n'
      + `export const CHANGELOG: Release[] = ${JSON.stringify(entries.map(([version, ...updates], i) => ({ id: entries.length - i, version, date: '2026-12-16', updates })), null, 2)};\n`);
    git(dir, 'commit', '-q', '-am', 'the changelog of the test');
    git(dir, 'push', '-q', 'origin', 'main');
    return dir;
  }
  const published = (...versions: string[]): FakeGhState => ({ releases: Object.fromEntries(versions.map(v => [`v${v}`, { assets: publishedAssets(v) }])), latest: `v${versions[0]}` });
  /** The notes as the dry run prints them, from their title to the footer's rule. */
  async function notesOf(dir: string): Promise<string> {
    const { code, out } = await release(dir, '--dry-run');
    expect(code, out).toBe(0);
    return out.slice(out.indexOf('## Ce qui change'), out.indexOf('\n\n---\n\n'));
  }

  it('N1. one new entry: the notes are what they always were', async () => {
    const dir = withEntries([VERSION, 'one thing', 'another'], ['2.0.0', 'already out']);
    expect(await notesOf(dir)).toBe('## Ce qui change\n\n- one thing\n- another');
  });

  it('N2. two entries never published: both, newest first, each under its version, and nothing older', async () => {
    const dir = withEntries([VERSION, 'of the top'], ['2.0.0', 'of the one that never went out'], ['1.9.9', 'already out']);
    gh.setState(published('1.9.9'));
    expect(await notesOf(dir)).toBe('## Ce qui change\n\n### 2.0.1\n\n- of the top\n\n### 2.0.0\n\n- of the one that never went out');
  });

  it('N2. and they are what is published, from a build made before', async () => {
    const dir = withEntries([VERSION, 'of the top'], ['2.0.0', 'of the one that never went out'], ['1.9.9', 'already out']);
    gh.setState(published('1.9.9'));
    if (noPlutil()) return;
    buildable(dir);
    expect((await release(dir, '--build-only')).code).toBe(0);
    gh.allowPublishing();
    expect((await publish(dir)).code).toBe(0);
    const notes = gh.state().releases?.[`v${VERSION}`]?.notes;
    expect(notes).toContain('- of the one that never went out');
    expect(notes).not.toContain('already out');
  });

  it('N3. versions are compared as numbers, against what GitHub has', async () => {
    const dir = withEntries([VERSION, 'of the top'], ['1.9.11', 'never out'], ['1.9.10', 'out'], ['1.9.9', 'out too']);
    gh.setState(published('1.9.10', '1.9.9'));
    const notes = await notesOf(dir);
    expect(notes).toContain('### 1.9.11');
    expect(notes).not.toContain('### 1.9.10');
    expect(notes).not.toContain('### 1.9.9');
  });

  it('N4. a draft is not published: its entry is in the notes', async () => {
    const dir = withEntries([VERSION, 'of the top'], ['2.0.0', 'left as a draft'], ['1.9.9', 'already out']);
    gh.setState({ releases: { 'v2.0.0': { assets: [], draft: true }, 'v1.9.9': { assets: publishedAssets('1.9.9') } }, latest: 'v1.9.9' });
    expect(await notesOf(dir)).toContain('- left as a draft');
  });

  it('N5. a long dash stops the release wherever it is in what the notes cover', async () => {
    const dir = withEntries([VERSION, 'of the top'], ['2.0.0', 'never out \u2014 and badly written'], ['1.9.9', 'already out']);
    gh.setState(published('1.9.9'));
    const { code, out } = await release(dir, '--dry-run');
    expect(out).toContain('the 2.0.0 changelog entry has a long dash');
    expect(code).toBe(1);
  });

  it('N6. nothing published yet: the top entry alone', async () => {
    const dir = withEntries([VERSION, 'of the top'], ['2.0.0', 'older']);
    gh.setState({ releases: {}, latest: undefined });
    expect(await notesOf(dir)).toBe('## Ce qui change\n\n- of the top');
  });
});

describe('checking a build against its manifest', () => {
  /** A consistent build of VERSION, then one thing in it made wrong. */
  function build(edit: (releaseDir: string) => void): string {
    const releaseDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tars-release-verify-'));
    artifacts(releaseDir, VERSION);
    edit(releaseDir);
    return releaseDir;
  }

  const rewrite = (file: string, from: string, to: string) => {
    const text = fs.readFileSync(file, 'utf8');
    if (!text.includes(from)) throw new Error(`${from} is not in ${file}`);
    fs.writeFileSync(file, text.replace(from, to));
  };

  it.skipIf(noPlutil())('accepts the build as the harness lays it out, so each refusal below is its own check', async () => {
    await expect(verifyArtifacts(build(() => {}), VERSION)).resolves.toMatchObject({ yml: expect.stringMatching(/latest-mac\.yml$/) });
  });

  it('stops on a manifest written for another version', async () => {
    // The updater compares this field to the running app: a manifest that
    // says 2.0.0 offers every installed 2.0.0 nothing to update to.
    const releaseDir = build(dir => rewrite(path.join(dir, 'latest-mac.yml'), `version: ${VERSION}`, 'version: 2.0.0'));

    await expect(verifyArtifacts(releaseDir, VERSION)).rejects.toThrow(`latest-mac.yml is for 2.0.0, not ${VERSION}`);
  });

  it('stops on a size in the manifest that is not the file', async () => {
    // The dmg and the zip of the harness have the same length, so the entry is
    // found by its url rather than by the size it carries.
    const dmgBytes = Buffer.byteLength(`dmg of ${VERSION}`);
    const releaseDir = build(dir => {
      const yml = path.join(dir, 'latest-mac.yml');
      const entry = new RegExp(`(  - url: Tars-${VERSION.replace(/\./g, '\\.')}-arm64\\.dmg\\n    sha512: [^\\n]+\\n    size: )${dmgBytes}\\n`);
      const text = fs.readFileSync(yml, 'utf8');
      if (!entry.test(text)) throw new Error(`no dmg entry of ${dmgBytes} bytes in ${yml}`);
      fs.writeFileSync(yml, text.replace(entry, `$1${dmgBytes + 1}\n`));
    });

    await expect(verifyArtifacts(releaseDir, VERSION)).rejects.toThrow(`latest-mac.yml gives Tars-${VERSION}-arm64.dmg ${dmgBytes + 1} bytes, the file has ${dmgBytes}`);
  });

  it.skipIf(noPlutil())('stops on a built app that says another version', async () => {
    const releaseDir = build(dir => rewrite(path.join(dir, 'mac-arm64', 'Tars.app', 'Contents', 'Info.plist'), `<string>${VERSION}</string>`, '<string>2.0.0</string>'));

    await expect(verifyArtifacts(releaseDir, VERSION)).rejects.toThrow(`the built app says 2.0.0, not ${VERSION}`);
  });
});

// Three cases run git and the move for real: 1.1 to 2.8 s a case alone
// (2026-10-05, load average 47 to 56), and "replaces an older published
// build's manifest" was cut at vitest's 5 s in a full suite that night.
describe('moving a build into the release/ that is kept', { timeout: 30_000 }, () => {
  function folders() {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'tars-release-move-'));
    const fromDir = path.join(root, 'worktree-release');
    const toDir = path.join(root, 'kept-release');
    fs.mkdirSync(fromDir);
    fs.mkdirSync(toDir);
    return { fromDir, toDir };
  }

  const listing = (dir: string) => fs.readdirSync(dir).sort();

  it('will not overwrite a file of this version that has other bytes', async () => {
    const { fromDir, toDir } = folders();
    const { dmg } = artifacts(fromDir, VERSION);
    fs.writeFileSync(path.join(toDir, dmg), 'another build of the same version');
    const before = [listing(fromDir), listing(toDir)];

    await expect(moveToCanonical({ fromDir, toDir, version: VERSION, repo: REPO })).rejects.toThrow(Refusal);

    expect([listing(fromDir), listing(toDir)]).toEqual(before);
    expect(fs.readFileSync(path.join(toDir, dmg), 'utf8')).toBe('another build of the same version');
  });

  it('will not take the place of another build of this version whose manifest differs, and deletes nothing', async () => {
    // Step 7 runs after the release is public: dropping the manifest built here
    // because one of the same version is already there would throw away the
    // manifest GitHub now serves. Only a kept manifest with the very same bytes
    // lets it go.
    const { fromDir, toDir } = folders();
    artifacts(fromDir, VERSION);
    artifacts(toDir, VERSION, { wrongSha: true });
    const before = [listing(fromDir), listing(toDir)];
    const manifest = fs.readFileSync(path.join(fromDir, 'latest-mac.yml'), 'utf8');

    await expect(moveToCanonical({ fromDir, toDir, version: VERSION, repo: REPO }))
      .rejects.toThrow(`${toDir} already holds another build of ${VERSION}: not overwritten`);

    expect([listing(fromDir), listing(toDir)]).toEqual(before);
    expect(fs.readFileSync(path.join(fromDir, 'latest-mac.yml'), 'utf8')).toBe(manifest);
  });

  it('will not overwrite the build of an older version GitHub does not prove published', async () => {
    const { fromDir, toDir } = folders();
    artifacts(fromDir, VERSION);
    artifacts(toDir, '2.0.0');
    gh.setState({ latest: 'v1.9.9' });
    const before = [listing(fromDir), listing(toDir)];

    await expect(moveToCanonical({ fromDir, toDir, version: VERSION, repo: REPO }))
      .rejects.toThrow('holds 2.0.0, which is not proven published');

    expect([listing(fromDir), listing(toDir)]).toEqual(before);
    expect(fs.readFileSync(path.join(toDir, 'latest-mac.yml'), 'utf8')).toContain('version: 2.0.0');
  });

  it('will not replace the manifest of a published older version when it is not the manifest GitHub serves', async () => {
    // The version is published with this dmg and this zip, but the
    // latest-mac.yml beside them is another one: the local copy may be the
    // only right one left, which is how 1.6.19's was lost.
    const { fromDir, toDir } = folders();
    artifacts(fromDir, VERSION);
    const old = artifacts(toDir, '2.0.0');
    gh.setState({
      releases: {
        'v2.0.0': {
          assets: [
            { name: old.dmg, size: Buffer.byteLength(old.dmgBytes), digest: sha256(old.dmgBytes) },
            { name: old.zip, size: Buffer.byteLength(old.zipBytes), digest: sha256(old.zipBytes) },
            { name: 'latest-mac.yml', size: 1, digest: sha256('the manifest that was published') },
          ],
        },
      },
    });
    const before = [listing(fromDir), listing(toDir)];

    await expect(moveToCanonical({ fromDir, toDir, version: VERSION, repo: REPO }))
      .rejects.toThrow('the latest-mac.yml of 2.0.0 in');

    expect([listing(fromDir), listing(toDir)]).toEqual(before);
    expect(fs.readFileSync(path.join(toDir, 'latest-mac.yml'), 'utf8')).toContain('version: 2.0.0');
  });

  it("replaces an older published build's manifest and app, and moves rather than copies", async () => {
    const { fromDir, toDir } = folders();
    artifacts(fromDir, VERSION);
    const old = artifacts(toDir, '2.0.0');
    gh.setState({
      releases: {
        'v2.0.0': {
          assets: [
            { name: old.dmg, size: Buffer.byteLength(old.dmgBytes), digest: sha256(old.dmgBytes) },
            { name: old.zip, size: Buffer.byteLength(old.zipBytes), digest: sha256(old.zipBytes) },
            { name: 'latest-mac.yml', size: 1, digest: sha256(fs.readFileSync(path.join(toDir, 'latest-mac.yml'))) },
          ],
        },
      },
    });

    const { moved } = await moveToCanonical({ fromDir, toDir, version: VERSION, repo: REPO });

    expect(moved).toContain(`Tars-${VERSION}-arm64.dmg`);
    expect(listing(fromDir)).toEqual([]);
    expect(fs.readFileSync(path.join(toDir, 'latest-mac.yml'), 'utf8')).toContain(`version: ${VERSION}`);
    expect(fs.readFileSync(path.join(toDir, 'mac-arm64', 'Tars.app', 'Contents', 'Info.plist'), 'utf8')).toContain(VERSION);
    // The older version's own files are the purge's business, not the move's.
    expect(listing(toDir)).toContain(old.dmg);
  });
});

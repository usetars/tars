#!/usr/bin/env node
/**
 * `npm run release`: the only way a Tars release is published.
 *
 * On 16/09 the procedure existed and was got around three ways: 1.7.0 and 1.7.1
 * were built in a worktree, so the release/ JeanBrasse opens stayed on 1.6.19; the
 * purge assumed every old version was published and 1.6.19 was not; and the
 * publication itself was done by hand, with a copy instead of a move and one
 * version's latest-mac.yml written over another's. A note in memory did not
 * stop it. This script does the whole sequence and stops at the first thing
 * that is not as it should be:
 *
 *   1. refuse unless HEAD is origin/main after a fetch, the tracked tree is
 *      clean, the electron installed is the one package.json and the lockfile
 *      ask for (package and binary), v<version> exists on GitHub neither as a release nor as a tag,
 *      the top entry of src/data/changelog.ts is that version, and no newer
 *      version is already published; then the mac signing preflight
 *      (scripts/mac-signing.mjs): a Developer ID Application identity and
 *      notary credentials that answer, or nothing is built (never ad hoc).
 *      In between, 1a: the electron locked misses no severe fix out for more
 *      than 14 days, and npm has no high or critical advisory for what ships,
 *      or nothing is built (scripts/release-freshness.mjs, which stops too when
 *      it gets no answer, and only warns of the rest);
 *   2. npm run electron:build, without CI, GH_TOKEN or GITHUB_TOKEN, so
 *      electron-builder never publishes anything by itself, and only once
 *      nothing it would write over is a build GitHub does not prove published:
 *      neither in release/ here, nor, from a worktree, in the folder step 7
 *      moves the build into; electron-builder signs, notarizes and staples the
 *      app, and the dmg is then signed, notarized and stapled, its manifest
 *      entry recomputed;
 *   3. check the artifacts: latest-mac.yml names this version, the size and
 *      sha512 it gives the dmg and the zip are the files', and the built app
 *      says this version; then a quarantined copy of the dmg and of its app,
 *      judged as Gatekeeper judges a download;
 *   4. write the notes from that changelog entry, and from each one under it
 *      that is newer than the last version published, which never went out;
 *   5. a draft, which nobody is offered and which makes no tag, on the exact
 *      commit built, with copies of the dmg, the zip and latest-mac.yml that
 *      nothing else writes, once each is the file whose sha256 was taken when
 *      the build ended (scripts/release-files.mjs); then what the draft holds is
 *      compared with those sha256, and only then is it made public and the
 *      latest. Stopped anywhere, it says what is on GitHub and the next step;
 *   6. read back what GitHub serves, against those same sha256: the tag on that
 *      commit, the digest of every asset, latest-mac.yml, and /releases/latest;
 *   7. from a worktree, move (never copy) the build into the main checkout's
 *      release/, overwriting nothing that differs;
 *   8. prune that folder, which deletes only what GitHub proves published;
 *   9. print where the dmg is and where the release is.
 *
 * `--dry-run` does 1, the checks of 2, 3 when release/ holds a build of this
 * version, and 4, and says what the rest would do: nothing is built, published,
 * moved or deleted.
 *
 * In two steps, when the build itself is to be tried before anyone gets it:
 *
 * `--build-only` does 1 to 4 and stops there. It writes, beside the build,
 * Tars-<version>-built.json: the commit built, the team that signed it, the date of
 * 1a, and the sha256 of the dmg, the zip and latest-mac.yml. It prints the record's own
 * sha256, its fingerprint. No record is left beside a build that failed a check, nor
 * beside one another build wrote over.
 *
 * `--publish-built <fingerprint>` takes it as the build printed it, not from release/:
 * whoever could change a file there could change the record too. It publishes that
 * build, and never builds, signs, or asks for the signing identity. It does 1 again
 * (but for the electron installed, which nothing uses, and 1a, whose date it reads in
 * the record: 7 days at most, with nothing accepted then that has ended since), refuses
 * unless the record is the one printed, HEAD is the commit built and the three files
 * are the ones recorded, does 3 again, then 4 to 9. So main takes no merge between the two, or the build is no longer
 * what main holds and is made again.
 *
 * One option at a time, and an unknown one is refused: it used to be ignored,
 * and a mistyped one would have built and published. So is one of these three
 * typed without the two dashes, which npm keeps for itself.
 */
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  createReadStream, existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, renameSync,
  rmSync, statSync, writeFileSync,
} from 'node:fs';
import { createRequire } from 'node:module';
import { basename, dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';
import {
  canonicalReleaseDir, compareVersions, prune, publicationOf, publishRepo, run, sha256Of, versionOf,
} from './prune-releases.mjs';
import { finishDmg, preflight as macPreflight, Refusal, verifyQuarantined } from './mac-signing.mjs';
import { verifyHardening } from './packaged-hardening.mjs';
import {
  commands, compareAssets, compareByHand, fingerprints, firstLine, ghJson, lookAt, readBack, refuseKeptByNpm, tagExists,
  theFilesBuilt, whatIsThere, withCopies, withoutTokens,
} from './release-files.mjs';
import { checkFreshness, stillFresh } from './release-freshness.mjs';

/** A reason to stop (scripts/mac-signing.mjs). Everything else thrown is a bug and is left to crash. */
export { Refusal };

/** The line every set of notes ends on. */
// The second sentence: Squirrel.Mac refuses every update of an ad hoc build, the app's requirement being its own
// cdhash (measured 18/11: 2.0.5 to 2.0.6, and 2.0.6 to a notarized app, both refused), so a Mac on 2.0.6 or older
// reaches a signed version only through the dmg, once. Its window then offers "Download it instead".
export const NOTES_FOOTER = 'Le `.dmg` et le `.zip` sont signes avec une identite Developer ID et notarises par Apple: '
  + 'macOS les ouvre sans avertissement Gatekeeper. Sur un Mac en 2.0.6 ou plus ancienne (non signee), la mise a jour '
  + 'dans l\'app ne peut pas s\'installer: telecharge le `.dmg` une fois et remplace Tars dans Applications.';

/**
 * The mac signing steps (scripts/mac-signing.mjs). A test hands its own: no test signs, notarizes or asks the
 * keychain.
 */
const MAC_SIGNING = {
  preflight: env => macPreflight({ env }),
  finish: finishDmg,
  verify: ({ dmg, team, log }) => verifyQuarantined({ dmg, team, log }),
  // The fuses and the archive integrity read back from the built app (scripts/packaged-hardening.mjs, the Audit's H4).
  hardening: ({ app, log }) => verifyHardening({ app, log }),
};

async function git(root, args) {
  const r = await run('git', args, { cwd: root });
  if (r.code !== 0) throw new Refusal(`git ${args.join(' ')} failed: ${firstLine(r.stderr)}`);
  return r.stdout;
}

/**
 * The changelog as the app compiles it: transpiled by the repository's own
 * TypeScript and evaluated, rather than read with a pattern that would have its
 * own idea of what an escaped quote is.
 */
function changelogEntries(root) {
  const ts = createRequire(import.meta.url)('typescript');
  const source = readFileSync(join(root, 'src', 'data', 'changelog.ts'), 'utf8');
  const { outputText } = ts.transpileModule(source, {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 },
  });
  const compiled = { exports: {} };
  vm.runInNewContext(outputText, { module: compiled, exports: compiled.exports }, { filename: 'changelog.ts' });
  const complete = entry => typeof entry?.version === 'string' && Array.isArray(entry.updates) && entry.updates.length > 0;
  const entries = compiled.exports.CHANGELOG;
  if (!complete(entries?.[0])) throw new Refusal('src/data/changelog.ts has no top entry with a version and its updates');
  return entries.filter(complete);
}

/**
 * The entries a release of the top one brings: its own, and every one newer than the last version GitHub has published,
 * which nobody ever got (2.0.7 went out inside 2.1.0). `published`: the versions GitHub has; none, and it is the first.
 */
function entriesBrought(entries, published) {
  const last = [...published].sort(compareVersions)[0];
  return entries.filter((entry, i) => i === 0 || (last !== undefined && compareVersions(entry.version, last) < 0));
}

/**
 * Whether `version` (x.y.z) is in `range`, for the forms package.json uses:
 * an exact version, `^x.y.z` and `~x.y.z`. Anything else is refused rather
 * than guessed at.
 */
export function satisfies(version, range) {
  const parse = v => /^(\d+)\.(\d+)\.(\d+)$/.exec(v)?.slice(1).map(Number);
  const got = parse(version);
  const [, op = '', base] = /^([\^~]?)(.*)$/.exec(range.trim());
  const want = parse(base);
  if (!got || !want) throw new Refusal(`cannot read electron's version range "${range}" in package.json, or the version ${version}`);
  if (compareVersions(version, base) > 0) return false;
  if (op === '') return compareVersions(version, base) === 0;
  if (op === '~') return got[0] === want[0] && got[1] === want[1];
  // ^: the leftmost non-zero part stays.
  if (want[0] > 0) return got[0] === want[0];
  if (want[1] > 0) return got[0] === 0 && got[1] === want[1];
  return got[0] === 0 && got[1] === 0 && got[2] === want[2];
}

/**
 * The Electron the build will package is the one package.json and the lockfile
 * ask for. electron-builder packages whatever node_modules holds, found the way
 * Node finds it from the checkout, which from a worktree is the main
 * checkout's. Measured by the Audit on 24/09: that node_modules held Electron
 * 43.4.1 while package.json asked ^44.4.4, and nothing looked, so a release
 * from there would have shipped 43. The binary is checked too: since Electron
 * 44 no postinstall downloads it, and `npx install-electron` is a step of its own.
 */
export function checkElectron(root) {
  const pkg = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'));
  const range = pkg.devDependencies?.electron ?? pkg.dependencies?.electron;
  if (!range) throw new Refusal('package.json names no electron');
  let locked;
  try {
    locked = JSON.parse(readFileSync(join(root, 'package-lock.json'), 'utf8')).packages?.['node_modules/electron']?.version;
  } catch {
    throw new Refusal('package-lock.json cannot be read: run npm ci');
  }
  if (!locked) throw new Refusal('package-lock.json locks no electron: run npm install');

  let manifest;
  try {
    manifest = createRequire(join(root, 'package.json')).resolve('electron/package.json');
  } catch {
    throw new Refusal('electron is not installed where this checkout finds it: run npm ci, then npx install-electron');
  }
  const installed = JSON.parse(readFileSync(manifest, 'utf8')).version;
  const where = dirname(manifest);
  if (!satisfies(installed, range)) {
    throw new Refusal(`electron ${installed} is installed (${where}), and package.json asks ${range}: run npm ci, then npx install-electron`);
  }
  if (installed !== locked) {
    throw new Refusal(`package-lock.json locks electron ${locked}, and ${installed} is installed (${where}): run npm ci, then npx install-electron`);
  }
  let binary;
  try {
    binary = readFileSync(join(where, 'dist', 'version'), 'utf8').trim();
  } catch {
    throw new Refusal(`no electron binary is installed in ${join(where, 'dist')}: run npx install-electron`);
  }
  if (binary !== installed) {
    throw new Refusal(`the electron binary is ${binary} and its package ${installed} (${where}): run npx install-electron`);
  }
  return installed;
}

/** Step 1. Throws the first Refusal met, in the order a person would check. `building` false: nothing is built with electron. */
export async function checkPreconditions({ root, repo, version, building = true }) {
  const fetched = await run('git', ['fetch', 'origin'], { cwd: root });
  if (fetched.code !== 0) throw new Refusal(`git fetch origin failed: ${firstLine(fetched.stderr)}`);
  const head = (await git(root, ['rev-parse', 'HEAD'])).trim();
  const main = (await git(root, ['rev-parse', 'origin/main'])).trim();
  if (head !== main) {
    throw new Refusal(`HEAD ${head.slice(0, 7)} is not origin/main ${main.slice(0, 7)}: a release is built from what main holds, nothing else`);
  }

  const dirty = (await git(root, ['status', '--porcelain', '--untracked-files=no'])).trim();
  if (dirty) throw new Refusal(`tracked files differ from HEAD, so the build would not be the commit:\n${dirty}`);

  const electron = building ? checkElectron(root) : undefined;

  const tag = `v${version}`;
  const there = await whatIsThere({ repo, tag });
  if (there.state === 'unknown') throw new Refusal(`could not check whether ${tag} is published on ${repo}: ${there.reason}`);
  if (there.state === 'draft') throw new Refusal(nextStep({ ...there, repo, tag }));
  if (there.state === 'public') {
    throw new Refusal(`${tag} is already published on ${repo}: bump the version. If its release never said that GitHub serves exactly what was built, compare them before announcing it:${lookAt({ repo, tag })}`);
  }
  // A tag with no release would be reused as it is, wherever it points, and the
  // release would not be the commit built.
  if (await tagExists(repo, tag)) throw new Refusal(`the tag ${tag} already exists on ${repo}, without a release`);

  const entries = changelogEntries(root);
  const [top] = entries;
  if (top.version !== version) {
    throw new Refusal(`the top entry of src/data/changelog.ts is ${top.version}, and package.json says ${version}`);
  }

  const listed = await ghJson(['release', 'list', '--repo', repo, '--limit', '1000', '--json', 'tagName,isDraft']);
  const versionsOf = releases => releases.map(r => /^v(\d+\.\d+\.\d+)$/.exec(String(r?.tagName))?.[1]).filter(v => v);
  const newer = versionsOf(listed)
    .filter(v => compareVersions(v, version) < 0)
    .sort(compareVersions);
  if (newer.length) throw new Refusal(`a newer version is already published on ${repo}: v${newer[0]}`);

  return { head, top, brought: entriesBrought(entries, versionsOf(listed.filter(r => !r?.isDraft))), electron };
}

/** latest-mac.yml as electron-updater reads it. Anything else in it is refused, not skipped. */
export function parseLatestMac(text) {
  const unquote = v => (/^'.*'$/.test(v) ? v.slice(1, -1).replace(/''/g, "'") : /^".*"$/.test(v) ? JSON.parse(v) : v);
  const manifest = { files: [] };
  let inFiles = false;
  let entry = null;
  for (const line of text.split('\n')) {
    if (!line.trim()) continue;
    let m;
    if ((m = /^([A-Za-z0-9]+):\s*(.*)$/.exec(line))) {
      inFiles = m[1] === 'files' && m[2] === '';
      entry = null;
      if (!inFiles) manifest[m[1]] = unquote(m[2]);
    } else if (inFiles && (m = /^ {2}- ([A-Za-z0-9]+):\s*(.*)$/.exec(line))) {
      entry = { [m[1]]: unquote(m[2]) };
      manifest.files.push(entry);
    } else if (inFiles && entry && (m = /^ {4}([A-Za-z0-9]+):\s*(.*)$/.exec(line))) {
      entry[m[1]] = unquote(m[2]);
    } else {
      throw new Refusal(`latest-mac.yml has a line this check does not understand: ${line}`);
    }
  }
  return manifest;
}

function sha512Base64(path) {
  return new Promise((done, fail) => {
    const hash = createHash('sha512');
    createReadStream(path)
      .on('error', fail)
      .on('data', chunk => hash.update(chunk))
      .on('end', () => done(hash.digest('base64')));
  });
}

/**
 * Step 3. The files the manifest describes, checked against it: a wrong sha512
 * makes every installed Tars reject the download.
 */
export async function verifyArtifacts(releaseDir, version) {
  const yml = join(releaseDir, 'latest-mac.yml');
  if (!existsSync(yml)) throw new Refusal(`${yml} does not exist`);
  const manifest = parseLatestMac(readFileSync(yml, 'utf8'));
  if (manifest.version !== version) throw new Refusal(`latest-mac.yml is for ${manifest.version}, not ${version}`);

  const found = {};
  for (const kind of ['dmg', 'zip']) {
    const entries = manifest.files.filter(f => String(f.url).endsWith(`.${kind}`));
    if (entries.length !== 1 || versionOf(String(entries[0].url)) !== version) {
      throw new Refusal(`latest-mac.yml does not name exactly one ${kind} of ${version}`);
    }
    const file = join(releaseDir, entries[0].url);
    if (!existsSync(file)) throw new Refusal(`${file} is named in latest-mac.yml and does not exist`);
    const { size } = statSync(file);
    if (Number(entries[0].size) !== size) throw new Refusal(`latest-mac.yml gives ${entries[0].url} ${entries[0].size} bytes, the file has ${size}`);
    if (entries[0].sha512 !== await sha512Base64(file)) throw new Refusal(`the sha512 in latest-mac.yml is not that of ${entries[0].url}`);
    found[kind] = { file, sha512: entries[0].sha512 };
  }
  if (manifest.path !== basename(found.zip.file) || manifest.sha512 !== found.zip.sha512) {
    throw new Refusal('the top-level path and sha512 of latest-mac.yml are not those of the zip');
  }

  const plist = join(releaseDir, 'mac-arm64', 'Tars.app', 'Contents', 'Info.plist');
  const shown = await run('plutil', ['-extract', 'CFBundleShortVersionString', 'raw', '-o', '-', plist]);
  if (shown.code !== 0) throw new Refusal(`could not read the version of the built app in ${plist}`);
  if (shown.stdout.trim() !== version) throw new Refusal(`the built app says ${shown.stdout.trim()}, not ${version}`);

  return { dmg: found.dmg.file, zip: found.zip.file, yml };
}

/** The record of a build, named as the version's own files are: it moves, and is pruned, with them. */
const recordName = version => `Tars-${version}-built.json`;

/** The three files a release carries. */
const carried = version => [`Tars-${version}-arm64.dmg`, `Tars-${version}-arm64-mac.zip`, 'latest-mac.yml'];

/**
 * The build `--build-only` left in `releaseDir`, once it is proven to be that build: the record is the one it printed
 * the `fingerprint` of, of this version, on the commit HEAD is on, and each file's bytes are the ones recorded. The
 * manifest's own sha512 would not do: another build agrees with its own manifest.
 */
export async function builtAs({ releaseDir, version, head, fingerprint }) {
  const path = join(releaseDir, recordName(version));
  if (!existsSync(path)) throw new Refusal(`no record of a build of ${version} in ${releaseDir}: npm run release -- --build-only makes one`);
  const bytes = readFileSync(path);
  const found = createHash('sha256').update(bytes).digest('hex');
  if (found !== fingerprint) throw new Refusal(`${path} is not the record the build printed: its sha256 is ${found}, not ${fingerprint}`);
  let record;
  try {
    record = JSON.parse(bytes.toString('utf8'));
  } catch {
    record = undefined;
  }
  if (typeof record?.version === 'string' && record.version !== version) throw new Refusal(`${path} is of ${record.version}, not ${version}`);
  if (record?.version !== version || typeof record.commit !== 'string' || typeof record.team !== 'string'
    || carried(version).some(name => typeof record.files?.[name] !== 'string')) {
    throw new Refusal(`${path} cannot be read as the record of a build: build again`);
  }
  if (record.commit !== head) {
    throw new Refusal(`the build in ${releaseDir} was built from ${record.commit.slice(0, 7)}, and main is at ${head.slice(0, 7)}: build again`);
  }
  await theFilesBuilt({ dir: releaseDir, files: record.files });
  return record;
}

/**
 * Step 4. The v1.7.1 notes are the model; a long dash is refused, not replaced. `entries`, newest first: more than one
 * when a version before this one never went out, and each is then under its own.
 */
export function composeNotes(entries) {
  const dashed = entries.find(entry => /[\u2013\u2014]/.test(entry.updates.join('\n')));
  if (dashed) throw new Refusal(`the ${dashed.version} changelog entry has a long dash: rewrite the sentence`);
  const lines = entry => entry.updates.map(u => `- ${u}`).join('\n');
  const said = entries.length === 1 ? lines(entries[0]) : entries.map(entry => `### ${entry.version}\n\n${lines(entry)}`).join('\n\n');
  return `## Ce qui change\n\n${said}\n\n---\n\n${NOTES_FOOTER}\n`;
}

function sameBytes(a, b) {
  return readFileSync(a).equals(readFileSync(b));
}

async function appVersion(releaseDir) {
  const plist = join(releaseDir, 'mac-arm64', 'Tars.app', 'Contents', 'Info.plist');
  if (!existsSync(plist)) return undefined;
  const shown = await run('plutil', ['-extract', 'CFBundleShortVersionString', 'raw', '-o', '-', plist]);
  return shown.code === 0 ? shown.stdout.trim() : undefined;
}

/** What every build writes whatever its version, so they belong to the last build put in a folder. */
const SHARED = ['latest-mac.yml', 'builder-debug.yml', 'mac-arm64'];

/**
 * The build `dir` holds, and whether a build of `version` may take its place.
 *
 * Two things write over that build: electron-builder, in the folder it builds
 * into, and step 7, in the kept folder. Another version's build is given up
 * only when it is older and GitHub proves it published with that very
 * manifest, since writing over the manifest of an unpublished version is how
 * 1.6.19's was lost. A build of `version` itself is returned for the caller to
 * judge.
 */
export async function buildHeldIn({ dir, version, repo }) {
  const shared = SHARED.filter(n => existsSync(join(dir, n)));
  if (shared.length === 0) return { version: undefined, shared };
  const yml = join(dir, 'latest-mac.yml');
  const there = existsSync(yml) ? parseLatestMac(readFileSync(yml, 'utf8')).version : await appVersion(dir);
  if (!there) throw new Refusal(`${dir} holds a build whose version cannot be read: not overwritten`);
  if (there === version) return { version: there, shared };
  if (compareVersions(there, version) < 0) throw new Refusal(`${dir} holds ${there}, newer than ${version}: not overwritten`);

  const proof = await publicationOf(there, repo, readdirSync(dir).filter(n => versionOf(n) === there).map(n => join(dir, n)));
  if (proof.status !== 'published') throw new Refusal(`${dir} holds ${there}, which is not proven published (${proof.reason}): its manifest is not overwritten`);
  if (existsSync(yml)) {
    const served = await ghJson(['release', 'view', `v${there}`, '--repo', repo, '--json', 'assets']);
    const asset = served.assets?.find(a => a.name === 'latest-mac.yml');
    if (!asset?.digest || asset.digest !== `sha256:${await sha256Of(yml)}`) {
      throw new Refusal(`the latest-mac.yml of ${there} in ${dir} is not the one published: not overwritten`);
    }
  }
  return { version: there, shared };
}

/**
 * Step 7. Everything is checked before anything moves, and nothing is copied.
 *
 * The files of this version must not already be there with other bytes, and
 * the build the kept folder holds is replaced only as `buildHeldIn` allows.
 */
export async function moveToCanonical({ fromDir, toDir, version, repo }) {
  if (realpathSync(fromDir) === (existsSync(toDir) ? realpathSync(toDir) : toDir)) return { moved: [], replaced: [] };
  mkdirSync(toDir, { recursive: true });

  const own = readdirSync(fromDir).filter(n => versionOf(n) === version);
  const shared = SHARED.filter(n => existsSync(join(fromDir, n)));

  const drop = [];
  for (const name of own) {
    const to = join(toDir, name);
    if (!existsSync(to)) continue;
    if (!sameBytes(join(fromDir, name), to)) throw new Refusal(`${to} already exists with other bytes than this build: not overwritten`);
    drop.push(name);
  }

  const replace = [];
  const held = await buildHeldIn({ dir: toDir, version, repo });
  if (held.version === version) {
    const existingYml = join(toDir, 'latest-mac.yml');
    if (!existsSync(existingYml) || !sameBytes(join(fromDir, 'latest-mac.yml'), existingYml)) {
      throw new Refusal(`${toDir} already holds another build of ${version}: not overwritten`);
    }
    drop.push(...shared);
  } else {
    replace.push(...shared.filter(n => held.shared.includes(n)));
  }

  const moved = [];
  for (const name of [...own, ...shared]) {
    const from = join(fromDir, name);
    const to = join(toDir, name);
    if (drop.includes(name)) {
      rmSync(from, { recursive: true, force: true });
      continue;
    }
    if (replace.includes(name)) rmSync(to, { recursive: true, force: true });
    try {
      renameSync(from, to);
    } catch (err) {
      throw new Refusal(`could not move ${from} to ${to} (${err.code}), and a release is moved, never copied`);
    }
    moved.push(name);
  }
  return { moved, replaced: replace };
}

/**
 * Step 1 and every failure of step 5: what is on GitHub under this tag, and the exact next step. A draft has no tag of
 * its own, so the command that deletes it asks for none to be deleted. `asked`: its publication was.
 */
function nextStep({ state, reason, repo, tag, asked = false }) {
  if (state === 'none') return `Nothing of ${tag} is on ${repo}: once the cause is gone, run the same command again.`;
  if (state === 'draft') {
    return `A draft of ${tag} is on ${repo}, which nobody else sees, left by a release that stopped before it was public. Delete it, then run the same command again:`
      + commands(`release delete ${tag} --repo ${repo} --yes`);
  }
  if (state === 'unknown') {
    return `What is left of ${tag} on ${repo} is not known (${reason}): ${asked ? 'it may be public, so do not announce it' : 'a draft may be there, which nobody else sees'}. `
      + 'Once GitHub answers, run the same command again: it says what is there.';
  }
  return `${tag} is public on ${repo}, and this release has not proven what it is: do not announce it.${lookAt({ repo, tag })}`;
}

/**
 * Step 5. A draft first, which nobody is offered and which makes no tag: the files go into it and are compared there
 * with the ones built, and only then does the version become public, its tag on the commit built, and the latest.
 */
async function publish({ releaseDir, repo, version, head, files, notes, log }) {
  const tag = `v${version}`;
  let asked = false;
  await withCopies({ dir: releaseDir, files }, async (sent, own) => {
    const notesFile = join(own, 'notes.md');
    writeFileSync(notesFile, notes);
    try {
      const created = await run('gh', [...createDraft({ repo, version, head, sent }), notesFile]);
      if (created.code !== 0) throw new Refusal(`gh release create failed: ${firstLine(created.stderr)}`);
      log(`5a. a draft of ${tag} is on ${repo}, with ${Object.keys(files).join(', ')}`);

      const draft = await compareAssets({ repo, tag, files, manifest: 'latest-mac.yml' });
      const other = draft.assets.find(a => !(a?.name in files));
      if (other) throw new Refusal(`the draft of ${tag} also holds ${other.name}, which this build did not make`);
      if (draft.isDraft !== true) throw new Refusal(`${tag} is no longer a draft, and this release has not published it`);
      if (draft.targetCommitish !== head) throw new Refusal(`the draft of ${tag} is for ${draft.targetCommitish}, not for the commit built ${head}`);
      // A tag already there would be taken wherever it points.
      if (await tagExists(repo, tag)) throw new Refusal(`the tag ${tag} exists on ${repo}, and this release has not made it: find out who did before anything is published`);
      log(`5b. the draft holds exactly what was built, and the tag ${tag} does not exist yet`);

      asked = true;
      const edited = await run('gh', publishDraft({ repo, tag }));
      // The answer can be lost once GitHub has published it: what it says by then decides, and step 6 reads it back.
      if (edited.code !== 0 && (await whatIsThere({ repo, tag })).state !== 'public') {
        throw new Refusal(`gh release edit failed: ${firstLine(edited.stderr)}`);
      }
    } catch (err) {
      if (!(err instanceof Refusal)) throw err;
      throw new Refusal(`${err.message}\n${nextStep({ ...await whatIsThere({ repo, tag }), repo, tag, asked })}`);
    }
  });
}

const createDraft = ({ repo, version, head, sent }) => ['release', 'create', `v${version}`, ...sent, '--repo', repo, '--draft',
  '--target', head, '--title', `Tars ${version}`, '--notes-file'];
const publishDraft = ({ repo, tag }) => ['release', 'edit', tag, '--repo', repo, '--draft=false', '--latest'];

/** Step 6, refused: the version is public by then, and what to do about it depends on what GitHub answered. */
function publicBut(err, { repo, tag, head, files }) {
  if (err.why === 'latest') {
    return `${tag} is public and GitHub serves exactly what was built, but ${err.message}: no installed Tars is offered it. Make it the latest:`
      + commands(`release edit ${tag} --repo ${repo} --latest`);
  }
  return `${tag} is public, and what GitHub serves is not proven to be what was built: do not announce it. ${err.message}\n`
    + (err.why === 'files'
      ? `Take it back, its tag with it, then run the same command again:${commands(`release delete ${tag} --repo ${repo} --cleanup-tag --yes`)}`
      : compareByHand({ repo, tag, head, files }));
}

/** Each option as it is typed, with what it takes. */
const USAGES = ['--dry-run', '--build-only', '--publish-built <fingerprint>'];
const OPTIONS = USAGES.map(usage => usage.split(' ')[0]);

export async function main(argv = process.argv.slice(2), { cwd = process.cwd(), log: print = console.log, signing = MAC_SIGNING, freshness = checkFreshness } = {}) {
  // Every line goes through here: what gh or git prints may hold a token.
  const log = line => print(withoutTokens(line));
  const dryRun = argv.includes('--dry-run');
  const buildOnly = argv.includes('--build-only');
  const publishBuilt = argv.includes('--publish-built');
  const fingerprint = argv[0] === '--publish-built' && /^[0-9a-f]{64}$/.test(argv[1] ?? '') ? argv[1] : undefined;
  try {
    refuseKeptByNpm({ argv, usages: USAGES, npmRun: 'npm run release', script: 'scripts/release.mjs' });
    const options = fingerprint ? [argv[0], ...argv.slice(2)] : argv;
    const unknown = options.find(arg => !OPTIONS.includes(arg));
    if (unknown !== undefined) throw new Refusal(`unknown option ${unknown}: it takes ${USAGES.join(', ')}, or nothing for the whole release`);
    if (options.length > 1) throw new Refusal(`${argv.join(' ')}: one at a time`);
    if (publishBuilt && !fingerprint) throw new Refusal('--publish-built takes the fingerprint --build-only printed, the sha256 of its record');

    const toplevel = await run('git', ['rev-parse', '--show-toplevel'], { cwd });
    if (toplevel.code !== 0) throw new Refusal(`${cwd} is not inside a git checkout`);
    const root = toplevel.stdout.trim();
    const version = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8')).version;
    const repo = publishRepo(root);
    const canonical = await canonicalReleaseDir(root);
    if (canonical.error) throw new Refusal(canonical.error);
    const releaseDir = join(root, 'release');
    // By real path: the same temporary folder reads /var or /private/var.
    const inMainCheckout = realpathSync(dirname(canonical.dir)) === realpathSync(root);

    log(`release: v${version} of ${repo}, from ${root}${inMainCheckout ? '' : ' (a worktree)'}${dryRun ? ', dry run' : buildOnly ? ', building only' : publishBuilt ? ', publishing the build already made' : ''}`);

    const { head, brought, electron } = await checkPreconditions({ root, repo, version, building: !publishBuilt });
    log(`1. checks passed: HEAD ${head.slice(0, 7)} is origin/main, tracked tree clean, ${publishBuilt ? '' : `electron ${electron} installed as locked, `}v${version} not on GitHub, changelog top entry ${version}, nothing newer published`);

    // Signed or not at all: without a Developer ID identity and notary credentials electron-builder signs ad hoc
    // and skips notarization with a warning, and Gatekeeper refuses the download. Never a name or a team ID in
    // the log: the identity's hash, cut.
    // A build already made is signed: its record says by which team: no identity and no notary credentials are asked for.
    let signed;
    let team;
    let fresh;
    // What is sent, and what GitHub then serves, is compared with these: the sha256 of the three files when the build ended.
    let files;
    if (publishBuilt) {
      ({ team, fresh, files } = await builtAs({ releaseDir, version, head, fingerprint }));
      stillFresh(fresh);
      for (const line of fresh.accepted ?? []) log(`1a. ${line}`);
      log(`1b. the build in ${releaseDir} is the one made from ${head.slice(0, 7)}: its dmg, its zip and its latest-mac.yml are the files recorded then`);
    } else {
      fresh = await freshness({ root });
      log(`1a. electron ${fresh.electron} and the packages of every lock are recent enough`);
      for (const line of fresh.accepted) log(`1a. ${line}`);
      for (const line of fresh.warned) log(`1a. warning: ${line}`);
      const env = { ...process.env };
      for (const key of ['CI', 'GH_TOKEN', 'GITHUB_TOKEN']) delete env[key];
      signed = await signing.preflight(env);
      for (const key of ['CI', 'GH_TOKEN', 'GITHUB_TOKEN']) delete signed.env[key];
      team = signed.identity.team;
      log(`1b. signing: a valid Developer ID Application identity (${signed.identity.hash.slice(0, 8)}...), notary credentials: the keychain profile "${signed.credentials.profile}"`);
    }

    // Before anything is built, and in a dry run too, so that it says what the
    // real run would refuse. The build writes over the build release/ holds.
    // From a worktree, step 7 then moves it into the kept folder: whatever would
    // stop that move has to stop the release now, not once it is public.
    const held = await buildHeldIn({ dir: releaseDir, version, repo });
    if (!inMainCheckout) {
      const kept = await buildHeldIn({ dir: canonical.dir, version, repo });
      if (kept.version === version || (existsSync(canonical.dir) && readdirSync(canonical.dir).some(n => versionOf(n) === version))) {
        throw new Refusal(`${canonical.dir} already holds a build of ${version}: the one built here could not be moved there once published`);
      }
    }
    const over = !held.version ? ''
      : held.version === version ? `, over an earlier build of ${version}, which was never published`
        : `, over the build of ${held.version}, published with that manifest`;

    const record = join(releaseDir, recordName(version));
    if (publishBuilt) {
      log('2. nothing to build');
    } else if (dryRun) {
      log(`2. would run npm run electron:build, without CI, GH_TOKEN or GITHUB_TOKEN${over}`);
    } else {
      log(`2. npm run electron:build, without CI, GH_TOKEN or GITHUB_TOKEN${over}`);
      // The record of the build about to be written over says nothing of the new one.
      rmSync(record, { force: true });
      const build = spawnSync('npm', ['run', 'electron:build'], { cwd: root, env: signed.env, stdio: 'inherit' });
      if (build.status !== 0) throw new Refusal('npm run electron:build failed');
      // The staple changes the dmg's bytes: finished before step 3 reads the manifest against the files.
      await signing.finish({ releaseDir, version, ...signed, log: line => log(`2b. ${line}`) });
    }

    let artifacts;
    const manifest = join(releaseDir, 'latest-mac.yml');
    // Between two releases, release/ of the main checkout keeps the last one's
    // manifest: a dry run checks a build of this version, or waits for it.
    const built = existsSync(manifest) ? parseLatestMac(readFileSync(manifest, 'utf8')).version : undefined;
    if (dryRun && built !== version) {
      log(built
        ? `3. ${releaseDir} holds the build of ${built}: would check the artifacts of ${version} once built`
        : `3. no artifacts in ${releaseDir} yet: would check them once built`);
    } else {
      artifacts = await verifyArtifacts(releaseDir, version);
      files ??= await fingerprints([artifacts.dmg, artifacts.zip, artifacts.yml]);
      log(`3. artifacts checked: ${basename(artifacts.dmg)}, ${basename(artifacts.zip)} and latest-mac.yml agree, and the app says ${version}`);
      // Pinned to the team of the identity that signed, read from it at run time.
      const judged = await signing.verify({ dmg: artifacts.dmg, team, log: line => log(`3b. ${line}`) });
      for (const line of judged.passed) log(`3b. ${line}`);
      if (!judged.ok) throw new Refusal(`a quarantined copy would not pass Gatekeeper:\n${judged.failures.map(f => `  - ${f}`).join('\n')}`);
      log('3b. a quarantined copy of the dmg and of its app passes Gatekeeper as a notarized Developer ID');
      // 3c. The built app runs only its own code: its fuses and its archive integrity are what Tars ships.
      const hardened = await signing.hardening({ app: join(releaseDir, 'mac-arm64', 'Tars.app'), log: line => log(`3c. ${line}`) });
      if (!hardened.ok) throw new Refusal(`the built app does not run only its own code:\n${hardened.failures.map(f => `  - ${f}`).join('\n')}`);
      log('3c. the fuses and the archive integrity are as Tars ships them');
    }

    const notes = composeNotes(brought);
    log(`4. notes:\n${notes}`);

    if (buildOnly) {
      // Last, once every check has passed, and on the files they read: a record is what the publication trusts.
      await theFilesBuilt({ dir: releaseDir, files });
      const recorded = `${JSON.stringify({ version, commit: head, team, builtAt: new Date().toISOString(), fresh, files }, null, 2)}\n`;
      writeFileSync(record, recorded);
      // electron:build runs npm install in each mcp folder, and the publication refuses a tree that differs from HEAD.
      const changed = (await git(root, ['status', '--porcelain', '--untracked-files=no'])).trim();
      if (changed) log(`   the build changed tracked files, which the publication refuses: put them back with git checkout -- <file>\n${changed}`);
      log(`   v${version} is built, not published: ${artifacts.dmg}`);
      log(`   its record: ${record}`);
      log(`   to publish this very build, with nothing merged into main meanwhile: npm run release -- --publish-built ${createHash('sha256').update(recorded).digest('hex')}`);
      return 0;
    }

    if (dryRun) {
      const sent = carried(version).map(name => join(releaseDir, name));
      log(`5. would run gh ${createDraft({ repo, version, head, sent }).join(' ')} <notes>, on copies of these files compared with the ones built, compare what the draft holds with them, check that the tag v${version} still does not exist, then run gh ${publishDraft({ repo, tag: `v${version}` }).join(' ')}`);
      log(`6. would check that v${version} points at ${head.slice(0, 7)}, that each asset's digest is the one of the file built, that the served latest-mac.yml is this one, and that /releases/latest is v${version}`);
      log(inMainCheckout
        ? `7. nothing to move: this is the main checkout, and ${releaseDir} is the folder that is kept`
        : `7. would move this version's dmg, zip, blockmaps, latest-mac.yml, builder-debug.yml and mac-arm64 into ${canonical.dir}`);
      log(`8. would prune ${canonical.dir}, deleting only versions GitHub proves published`);
      log(`9. would print the dmg in ${canonical.dir} and https://github.com/${repo}/releases/tag/v${version}`);
      return 0;
    }

    // Step 3 took a minute or more, and another build may have written here meanwhile: copies are sent, compared first.
    await publish({ releaseDir, repo, version, head, files, notes, log });
    log(`5. published v${version}`);

    try {
      await readBack({ repo, tag: `v${version}`, head, files, manifest: 'latest-mac.yml' });
    } catch (err) {
      if (!(err instanceof Refusal)) throw err;
      throw new Refusal(publicBut(err, { repo, tag: `v${version}`, head, files }));
    }
    log('6. GitHub serves exactly what was built');

    if (!inMainCheckout) {
      const { moved, replaced } = await moveToCanonical({ fromDir: releaseDir, toDir: canonical.dir, version, repo });
      log(`7. moved ${moved.join(', ') || 'nothing'} into ${canonical.dir}${replaced.length ? `, replacing the older ${replaced.join(', ')}` : ''}`);
    } else {
      log('7. nothing to move: built in the main checkout');
    }

    await prune({ releaseDir: canonical.dir, repo, log: line => log(`8. ${line}`) });

    log(`9. ${join(canonical.dir, basename(artifacts.dmg))}`);
    log(`   https://github.com/${repo}/releases/tag/v${version}`);
    return 0;
  } catch (err) {
    if (err instanceof Refusal) {
      log(`release: stopped. ${err.message}`);
      return 1;
    }
    throw err;
  }
}

function invokedDirectly() {
  try {
    return !!process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url);
  } catch {
    return false;
  }
}

if (invokedDirectly()) {
  main().then(code => process.exit(code));
}

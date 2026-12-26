#!/usr/bin/env node
/**
 * `npm run release:win`: the Windows half of a release, added to the release
 * `npm run release` has published.
 *
 *   npm run release:win -- --dry-run   the checks, the artifacts of this version if built; nothing else
 *   npm run release:win                build on Windows and add the Windows files to v<version>
 *   npm run release:win -- --build-only                           build and check them, and send nothing
 *   npm run release:win -- --publish-built <folder> <fingerprint>  send the files --build-only made
 *
 * A version is released once, for both platforms. `npm run release`, on a
 * Mac, publishes v<version> with the dmg, the zip and latest-mac.yml. This,
 * on Windows and from the same commit, builds the Windows app and adds its
 * installer, the installer's blockmap, the zip and latest.yml to that same
 * release. Both read package.json build.publish, the repository GITHUB_REPO
 * names too, so an installed Windows build updates from the releases macOS
 * updates from, and carries the same version.
 *
 * In this order, stopping at the first thing that is not as it should be:
 *   1. HEAD is origin/main after a fetch, the tracked tree is clean, the
 *      electron installed is the one locked; and on GitHub, v<version> is
 *      released, its tag is on HEAD, it is the latest release, and it carries
 *      none of the Windows files yet. A GitHub it cannot ask is a refusal;
 *   2. the build, what `npm run electron:build` does for macOS, for Windows:
 *      the app icon (scripts/make-app-ico.mjs), `npm run build:renderer`, the
 *      main process, the MCP bundles package.json ships (npm install and npm
 *      run build in each), then electron-builder --win --x64 with
 *      build/electron-builder-win.json (package.json build, leaving out of
 *      node_modules what the app never loads), never publishing by itself (no
 *      CI, GH_TOKEN, GITHUB_TOKEN; --publish never);
 *   3. the artifacts: latest.yml names this version and the installer with its
 *      size and sha512, the blockmap and the zip exist, the app says this
 *      version, its app-update.yml feeds from build.publish, what the packaged
 *      app runs from disk is unpacked (node-pty with ConPTY, better-sqlite3,
 *      the Node hooks, every MCP bundle), and nothing it never loads is
 *      shipped (next, @next/swc, sharp, other platforms' prebuilds);
 *   4. GitHub asked again what step 1 asked of it, since the build takes
 *      minutes; then gh release upload v<version>, with copies nothing else
 *      writes, each the file whose sha256 was taken before step 3
 *      (scripts/release-files.mjs): the installer, its blockmap and the zip,
 *      compared on GitHub with those sha256, then latest.yml, so that no
 *      installed Tars reads a latest.yml whose installer is not proven there;
 *      never over a file already there. Stopped anywhere, it says which files
 *      are on GitHub and the commands that make way for the next run;
 *   5. what GitHub serves is read back: the tag still on the commit built, the
 *      digest of every Windows asset against those same sha256, latest.yml byte
 *      for byte, and v<version> still the latest release.
 *
 * `--dry-run` does 1, and 3 when release/ holds a Windows build of this
 * version, and says what the rest would do: nothing is built or published.
 *
 * In two steps, when the machine that builds has no right to write on GitHub:
 *
 * `--build-only` does 1 but for what it asks of GitHub, then 2 and 3, and stops
 * there. It never runs gh, so it needs neither gh nor an account, and has
 * nothing to send with. Its steps run npm's packages, so each is handed a
 * closed list of variables (BUILD_VARIABLES), an empty home, a gh that refuses
 * and a git that reaches no remote: a token, a login or a key of whoever builds
 * is not handed to them. They still run as that account, which can read its
 * own files by their full path: the machine that must not be able to write is
 * one where nobody is signed in. It writes Tars-Windows-<version>-built.json beside the
 * build (the commit, the repository it feeds from, the size and the sha256 of
 * the four files), and prints them with the record's own sha256, the
 * fingerprint. No record is left beside a build that failed a check.
 *
 * `--publish-built` takes the folder those four files and their record were
 * received in, and the fingerprint as the build printed it, by another way than
 * the files: whoever could change a file on its way could change its record too.
 * It builds nothing. It does 1 again (but for the electron installed, which
 * nothing uses), copies the four files into a folder of its own, and refuses
 * unless the record is the one printed, of this version, this commit and this
 * repository, each copy is the file recorded, and latest.yml agrees with the
 * installer; then 4 and 5, the same as above, from those copies and against the
 * record's sha256. What 3 reads inside the app was read by the build, before it
 * wrote its record.
 *
 * Tested in __tests__/scripts/release-win.test.ts.
 */
import { spawnSync } from 'node:child_process';
import {
  closeSync, copyFileSync, existsSync, linkSync, lstatSync, mkdirSync, mkdtempSync, openSync, readdirSync, readFileSync, readSync, realpathSync, rmSync,
  statSync, writeFileSync,
} from 'node:fs';
import { createHash } from 'node:crypto';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { basename, dirname, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { npmCommand } from './npm-command.mjs';
import { publishRepo, run, sha256Of } from './prune-releases.mjs';
import {
  commands, compareByHand, fingerprints, firstLine, ghJson, lookAt, readBack, refuseKeptByNpm, tagTarget, theFilesBuilt, whatIsThere,
  withCopies, withoutTokens,
} from './release-files.mjs';
import { checkElectron, parseLatestMac, Refusal } from './release.mjs';

/** The branch a release is built from, on both platforms. */
export const RELEASE_BRANCH = 'main';
const ARCH = 'x64';
/** What the packaged app runs with node from app.asar.unpacked/hooks on Windows. */
const NODE_HOOKS = ['tars-hook.mjs', 'tars-hook-lib.mjs', 'statusline.mjs'];
/** Each option as it is typed, with what it takes. */
const USAGES = ['--dry-run', '--build-only', '--publish-built <folder> <fingerprint>'];

export function parseArgs(argv) {
  const [option, folder, record] = argv;
  if (argv.every(arg => arg === '--dry-run')) return { dryRun: argv.length > 0 };
  if (option === '--build-only' && argv.length === 1) return { dryRun: false, buildOnly: true };
  if (option === '--publish-built' && argv.length === 3 && /^[0-9a-f]{64}$/.test(record)) {
    return { dryRun: false, publishBuilt: { folder, record } };
  }
  throw new Refusal(`cannot take ${argv.join(' ')}: release:win takes --dry-run, --build-only, --publish-built <folder> <the fingerprint --build-only printed>, or nothing for the whole release`);
}

function readPackage(root) {
  return JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'));
}

/** The files electron-builder names from package.json's patterns. */
export function artifactNames(pkg, version) {
  const expand = (pattern, ext) => pattern.replace(/\$\{version\}/g, version).replace(/\$\{arch\}/g, ARCH).replace(/\$\{ext\}/g, ext);
  const setup = expand(pkg.build.nsis.artifactName, 'exe');
  return { setup, blockmap: `${setup}.blockmap`, zip: expand(pkg.build.win.artifactName, 'zip'), yml: 'latest.yml' };
}

/** Built here and sent from elsewhere, the files are found by name in a folder: a name that leads out of it is refused. */
function plainNames(names) {
  for (const name of Object.values(names)) {
    if (!/^\w[\w.-]*$/.test(name)) throw new Refusal(`package.json names ${name}, which is not a plain file name`);
  }
}

/**
 * electron-builder's arguments. npmRebuild off: node-pty and better-sqlite3
 * ship N-API prebuilds for win32-x64 that Electron loads as they are, so
 * nothing is compiled and node_modules is left as npm ci made it.
 */
export function builderArgs(configFile) {
  return ['--config', configFile, '--win', '--x64', '--publish', 'never', '-c.npmRebuild=false'];
}

/**
 * What a Windows build leaves out of node_modules, as electron-builder file
 * patterns: what NEVER_LOADED refuses. The `/**` matters: electron-builder 26
 * filters the files of a module, not its folder, so `!node_modules/@next/swc*`
 * (package.json build.files) leaves every file of @next/swc-* in.
 */
export const WINDOWS_EXCLUDED_FILES = [
  '!node_modules/next/**',
  '!node_modules/@next/**',
  '!node_modules/sharp/**',
  '!node_modules/@img/**',
  '!node_modules/better-sqlite3/deps/**',
  '!node_modules/better-sqlite3/prebuilds/{darwin,linux,linuxmusl}-*',
  '!node_modules/node-pty/prebuilds/darwin-*/**',
];

/** Where the Windows config is written, beside the icon in the ignored build/. */
export const WINDOWS_CONFIG_FILE = join('build', 'electron-builder-win.json');

/**
 * package.json build, as it is, with WINDOWS_EXCLUDED_FILES added to its
 * files. Not build.win.files: electron-builder turns a platform's own files
 * into a matcher of its own, and one holding only exclusions matches
 * everything (measured: .next/cache, design/ and slide-deck/ were packed).
 * Added to build.files here, they join the same matcher. macOS never reads
 * this file: its build and package.json are untouched.
 */
export function windowsBuilderConfig(pkg) {
  return { ...pkg.build, files: [...(pkg.build.files ?? []), ...WINDOWS_EXCLUDED_FILES] };
}

/** The MCP folders package.json ships, from build.extraResources. */
function mcpDirs(pkg) {
  return (pkg.build?.extraResources ?? []).map(e => e.from).filter(from => /^mcp-/.test(from));
}

/**
 * What `npm run electron:build` does for macOS, for Windows: each step a
 * command and its argv, never a shell string. An npm that cannot be found to
 * run without a shell is a refusal that says where it was looked for.
 */
export function buildSteps(root, { npmCommand: findNpm = npmCommand } = {}) {
  const pkg = readPackage(root);
  const resolve = id => {
    try {
      return createRequire(join(root, 'package.json')).resolve(id);
    } catch {
      return join(root, 'node_modules', ...id.split('/'));
    }
  };
  const npm = (args, cwd, label) => {
    try {
      return { label, cwd, ...findNpm('npm', args) };
    } catch (err) {
      throw new Refusal(err.message);
    }
  };
  return [
    { label: 'app icon: node scripts/make-app-ico.mjs', cwd: root, command: process.execPath, args: [join(root, 'scripts', 'make-app-ico.mjs')] },
    npm(['run', 'build:renderer'], root, 'npm run build:renderer'),
    { label: 'tsc -p electron/tsconfig.json', cwd: root, command: process.execPath, args: [resolve('typescript/bin/tsc'), '-p', join('electron', 'tsconfig.json')] },
    ...mcpDirs(pkg).flatMap(mcp => [
      npm(['install'], join(root, mcp), `${mcp}: npm install`),
      npm(['run', 'build'], join(root, mcp), `${mcp}: npm run build`),
    ]),
    { label: `electron-builder ${builderArgs(WINDOWS_CONFIG_FILE).join(' ')}`, cwd: root, command: process.execPath, args: [resolve('electron-builder/cli.js'), ...builderArgs(join(root, WINDOWS_CONFIG_FILE))] },
  ];
}

/** The environment of the build: electron-builder publishes by itself when it finds CI or a token. */
export function buildEnv(env) {
  const out = { ...env };
  for (const key of ['CI', 'GH_TOKEN', 'GITHUB_TOKEN']) delete out[key];
  return out;
}

/** All that a step of `--build-only` is handed of the environment: what Windows, node and electron-builder's cache need. */
const BUILD_VARIABLES = [
  'PATH', 'TMPDIR', 'TEMP', 'TMP', 'LANG', 'LC_ALL', 'LOCALAPPDATA', 'SYSTEMROOT', 'SYSTEMDRIVE', 'WINDIR', 'COMSPEC', 'PATHEXT', 'OS',
  'PROGRAMDATA', 'PROGRAMFILES', 'PROGRAMFILES(X86)', 'NUMBER_OF_PROCESSORS', 'PROCESSOR_ARCHITECTURE',
];

/**
 * The environment of a step of `--build-only`. A list of what goes in, not of what stays out: the next service's token
 * has a name nobody here knows. `bin` holds the gh that refuses, `home` is empty; git is allowed no protocol, since its
 * own system settings can name a store of logins. Windows writes a variable's name in any case.
 */
export function closedEnv(env, { bin, home }, platform = process.platform) {
  const windows = platform === 'win32';
  const kept = Object.fromEntries(Object.entries(env)
    .map(([name, value]) => [windows ? name.toUpperCase() : name, value])
    .filter(([name]) => BUILD_VARIABLES.includes(name)));
  return { ...kept, PATH: `${bin}${windows ? ';' : ':'}${kept.PATH ?? ''}`, HOME: home, USERPROFILE: home, APPDATA: home, GIT_ALLOW_PROTOCOL: 'none' };
}

/** The empty home and the gh that refuses, in a folder of their own, removed with the build. */
function closedPlace() {
  const dir = mkdtempSync(join(tmpdir(), 'tars-release-win-build-'));
  const place = { dir, bin: join(dir, 'bin'), home: join(dir, 'home') };
  mkdirSync(place.bin);
  mkdirSync(place.home);
  if (process.platform === 'win32') {
    // A program is found there by the name gh.exe alone, so this is node under that name: it takes gh's command for a
    // script to run, finds none and exits 1.
    const gh = join(place.bin, 'gh.exe');
    try {
      linkSync(process.execPath, gh);
    } catch {
      // Another volume, or a file system without hard links.
      copyFileSync(process.execPath, gh);
    }
  } else {
    writeFileSync(join(place.bin, 'gh'), '#!/bin/sh\necho "gh: refused, --build-only sends nothing" >&2\nexit 1\n', { mode: 0o755 });
  }
  return place;
}

/** Windows may still hold a program a moment after its last run has exited. */
const removeOwn = dir => rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });

/** Runs the steps in order, and stops at the first that fails. */
export async function runSteps(steps, { env, log = console.log }) {
  for (const step of steps) {
    log(`   ${step.label}`);
    const r = spawnSync(step.command, step.args, { cwd: step.cwd, env, stdio: 'inherit' });
    if (r.error) throw new Refusal(`${step.label} could not start: ${r.error.message}`);
    if (r.status !== 0) throw new Refusal(`${step.label} failed (exit ${r.status ?? r.signal})`);
  }
}

/**
 * What the packaged app never loads, and a Windows build leaves out
 * (WINDOWS_EXCLUDED_FILES, in the generated build/electron-builder-win.json):
 * the renderer is the static export in out/, so next and its SWC compiler
 * (about 280 MB) and sharp (next's optional image optimizer) are build tools;
 * of the native modules only the win32 prebuilds load, and better-sqlite3's
 * deps/ is sqlite's C source. electron/dist, the hooks and the MCP bundles
 * require none of them. A path under node_modules/ matching one of these fails
 * the release.
 */
export const NEVER_LOADED = [
  /^node_modules\/next\//,
  /^node_modules\/@next\//,
  /^node_modules\/sharp\//,
  /^node_modules\/@img\//,
  /^node_modules\/better-sqlite3\/deps\//,
  /^node_modules\/better-sqlite3\/prebuilds\/(?!win32-)/,
  /^node_modules\/node-pty\/prebuilds\/darwin-/,
];

function asarHeader(fd, asar) {
  const read = (length, position) => {
    const buf = Buffer.alloc(length);
    if (readSync(fd, buf, 0, length, position) !== length) throw new Refusal(`${asar} is shorter than its header says`);
    return buf;
  };
  const sizes = read(16, 0);
  return { read, headerSize: sizes.readUInt32LE(4), header: JSON.parse(read(sizes.readUInt32LE(12), 16).toString('utf8')) };
}

/** One file out of an asar archive, read from its header without the rest. */
export function readAsarFile(asar, name) {
  const fd = openSync(asar, 'r');
  try {
    const { read, headerSize, header } = asarHeader(fd, asar);
    let node = header;
    for (const part of name.split('/')) node = node?.files?.[part];
    if (!node || node.offset === undefined) throw new Refusal(`${asar} holds no ${name}`);
    return read(node.size, 8 + headerSize + Number(node.offset));
  } finally {
    closeSync(fd);
  }
}

/** Every file an asar archive lists, as `a/b/c` paths (the unpacked ones included). */
export function listAsar(asar) {
  const fd = openSync(asar, 'r');
  try {
    const found = [];
    const walk = (node, prefix) => {
      for (const [name, child] of Object.entries(node.files ?? {})) {
        if (child.files) walk(child, `${prefix}${name}/`);
        else found.push(`${prefix}${name}`);
      }
    };
    walk(asarHeader(fd, asar).header, '');
    return found;
  } finally {
    closeSync(fd);
  }
}

function filesUnder(dir) {
  if (!existsSync(dir)) return [];
  return readdirSync(dir, { recursive: true, withFileTypes: true })
    .filter(e => e.isFile())
    .map(e => join(e.parentPath ?? e.path, e.name));
}

function sha512Base64(file) {
  return createHash('sha512').update(readFileSync(file)).digest('base64');
}

/** The version the Windows build in this folder is of, from its latest.yml, or undefined. */
function builtVersion(releaseDir) {
  const yml = join(releaseDir, 'latest.yml');
  return existsSync(yml) ? parseLatestMac(readFileSync(yml, 'utf8')).version : undefined;
}

/** Step 3, the four files: latest.yml is the installer's. Returns them, in the order they are uploaded. */
function verifyFiles(releaseDir, version, names) {
  const yml = join(releaseDir, names.yml);
  if (!existsSync(yml)) throw new Refusal(`${yml} does not exist`);
  const manifest = parseLatestMac(readFileSync(yml, 'utf8'));
  if (manifest.version !== version) throw new Refusal(`latest.yml is for ${manifest.version}, not ${version}`);
  const entry = manifest.files.length === 1 ? manifest.files[0] : undefined;
  if (entry?.url !== names.setup) throw new Refusal(`latest.yml does not name exactly ${names.setup}`);
  const setup = join(releaseDir, names.setup);
  if (!existsSync(setup)) throw new Refusal(`${setup} is named in latest.yml and does not exist`);
  const { size } = statSync(setup);
  if (Number(entry.size) !== size) throw new Refusal(`latest.yml gives ${names.setup} ${entry.size} bytes, the file has ${size}`);
  if (entry.sha512 !== sha512Base64(setup)) throw new Refusal(`the sha512 in latest.yml is not that of ${names.setup}`);
  if (manifest.path !== names.setup || manifest.sha512 !== entry.sha512) {
    throw new Refusal('the top-level path and sha512 of latest.yml are not those of the installer');
  }
  const blockmap = join(releaseDir, names.blockmap);
  if (!existsSync(blockmap)) throw new Refusal(`${names.blockmap} does not exist: the update would be downloaded whole every time`);
  const zip = join(releaseDir, names.zip);
  if (!existsSync(zip)) throw new Refusal(`${zip} does not exist`);
  return { setup, blockmap, zip, yml };
}

/** Step 3. Returns the files the release gets, in the order they are uploaded. */
export async function verifyWindowsArtifacts(releaseDir, version, { repo, pkg }) {
  const files = verifyFiles(releaseDir, version, artifactNames(pkg, version));

  const app = join(releaseDir, 'win-unpacked');
  const resources = join(app, 'resources');
  const exe = join(app, `${pkg.build.productName}.exe`);
  if (!existsSync(exe)) throw new Refusal(`${exe} does not exist`);

  const feed = existsSync(join(resources, 'app-update.yml'))
    ? Object.fromEntries(readFileSync(join(resources, 'app-update.yml'), 'utf8').split('\n')
      .map(line => /^(\w+):\s*(.*)$/.exec(line.trim())).filter(Boolean).map(m => [m[1], m[2].replace(/^['"]|['"]$/g, '')]))
    : {};
  if (feed.provider !== 'github' || `${feed.owner}/${feed.repo}` !== repo) {
    throw new Refusal(`resources/app-update.yml feeds ${feed.provider ?? 'nothing'} ${feed.owner}/${feed.repo}, not github ${repo}`);
  }

  const shown = JSON.parse(readAsarFile(join(resources, 'app.asar'), 'package.json').toString('utf8')).version;
  if (shown !== version) throw new Refusal(`the built app says ${shown}, not ${version}`);

  const unpacked = join(resources, 'app.asar.unpacked');
  const shipped = [
    ...listAsar(join(resources, 'app.asar')),
    ...filesUnder(unpacked).map(f => relative(unpacked, f).split(sep).join('/')),
  ];
  for (const pattern of NEVER_LOADED) {
    const hit = shipped.find(f => pattern.test(f));
    if (hit) throw new Refusal(`the app ships ${hit}, which it never loads: WINDOWS_EXCLUDED_FILES (build/electron-builder-win.json) should leave it out`);
  }
  const pty = filesUnder(join(unpacked, 'node_modules', 'node-pty'));
  const withConpty = pty.filter(f => basename(f) === 'conpty.node').map(dirname)
    .some(dir => ['conpty.dll', 'OpenConsole.exe'].every(n => pty.includes(join(dir, 'conpty', n))));
  if (!withConpty) throw new Refusal('node-pty in app.asar.unpacked has no conpty.node beside conpty\\conpty.dll and conpty\\OpenConsole.exe');
  const sqlite = filesUnder(join(unpacked, 'node_modules', 'better-sqlite3'));
  if (!sqlite.some(f => [`win32-${ARCH}.node`, 'better_sqlite3.node'].includes(basename(f)))) {
    throw new Refusal('better-sqlite3 in app.asar.unpacked has no Windows binary');
  }
  for (const hook of NODE_HOOKS) {
    if (!existsSync(join(unpacked, 'hooks', hook))) throw new Refusal(`hooks/${hook} is not in app.asar.unpacked: the Node hooks cannot run`);
  }
  for (const e of pkg.build.extraResources ?? []) {
    if (!(e.filter ?? []).includes('dist/bundle.js')) continue;
    if (!existsSync(join(resources, e.to, 'dist', 'bundle.js'))) throw new Refusal(`resources/${e.to}/dist/bundle.js is missing: that MCP server cannot start`);
  }
  return files;
}

/** The record --build-only writes beside the four files, and --publish-built trusts. */
const recordName = version => `Tars-Windows-${version}-built.json`;

/** A file itself: not a link, which can lead elsewhere a moment later, nor a folder. */
const isFileItself = path => lstatSync(path, { throwIfNoEntry: false })?.isFile() === true;

/**
 * The four files `--build-only` made, received in `folder`: copied into `own`, a folder only this run writes in, and
 * proven to be them there. The fingerprint proves the record, the record each copy, and latest.yml the installer an
 * update downloads. Returns the fingerprints the record gives, by name, which the copies and then what GitHub serves are
 * compared with: whatever becomes of `folder` after this, nothing reads it again.
 */
async function receivedBuild({ folder, own, fingerprint, version, head, repo, names }) {
  const path = join(folder, recordName(version));
  if (!isFileItself(path)) throw new Refusal(`no record of a Windows build of ${version} in ${folder}: npm run release:win -- --build-only makes one`);
  const bytes = readFileSync(path);
  const printed = createHash('sha256').update(bytes).digest('hex');
  if (printed !== fingerprint) throw new Refusal(`${path} is not the record the build printed: its sha256 is ${printed}, not ${fingerprint}`);
  let record;
  try {
    record = JSON.parse(bytes.toString('utf8'));
  } catch {
    record = undefined;
  }
  const files = Object.values(names);
  if ([record?.version, record?.commit, record?.repo, ...files.map(name => record?.files?.[name]?.sha256)].some(v => typeof v !== 'string')) {
    throw new Refusal(`${path} cannot be read as the record of a build: build again`);
  }
  if (record.version !== version) throw new Refusal(`${path} is of ${record.version}, not ${version}`);
  if (record.commit !== head) throw new Refusal(`the build in ${folder} was built from ${record.commit.slice(0, 7)}, and HEAD is ${head.slice(0, 7)}: build again`);
  if (record.repo !== repo) throw new Refusal(`the build in ${folder} was built for ${record.repo}, not ${repo}`);
  for (const name of files) {
    const file = join(folder, name);
    if (!isFileItself(file)) throw new Refusal(`${file} does not exist as a file: a link or a folder in its place is not taken`);
    const copy = join(own, name);
    writeFileSync(copy, readFileSync(file));
    if (record.files[name].size !== statSync(copy).size || record.files[name].sha256 !== await sha256Of(copy)) {
      throw new Refusal(`${name} is not the file that was built: receive it again, or build again`);
    }
  }
  verifyFiles(own, version, names);
  return Object.fromEntries(files.map(name => [name, `sha256:${record.files[name].sha256}`]));
}

async function git(root, args) {
  const r = await run('git', args, { cwd: root });
  if (r.code !== 0) throw new Refusal(`git ${args.join(' ')} failed: ${firstLine(r.stderr)}`);
  return r.stdout;
}

/** Step 1, the checkout. `building` false: nothing is built with the electron installed. */
async function checkCheckout(root, { building = true } = {}) {
  const fetched = await run('git', ['fetch', 'origin'], { cwd: root });
  if (fetched.code !== 0) throw new Refusal(`git fetch origin failed: ${firstLine(fetched.stderr)}`);
  const head = (await git(root, ['rev-parse', 'HEAD'])).trim();
  const branch = (await git(root, ['rev-parse', `origin/${RELEASE_BRANCH}`])).trim();
  if (head !== branch) {
    throw new Refusal(`HEAD ${head.slice(0, 7)} is not origin/${RELEASE_BRANCH} ${branch.slice(0, 7)}: a release is built from what ${RELEASE_BRANCH} holds, nothing else`);
  }
  const dirty = (await git(root, ['status', '--porcelain', '--untracked-files=no'])).trim();
  if (dirty) throw new Refusal(`tracked files differ from HEAD, so the build would not be the commit:\n${dirty}`);
  return { head, electron: building ? checkElectron(root) : undefined };
}

/**
 * Step 1, GitHub: the release `npm run release` made of this version, on this
 * commit, still the latest, and without the Windows files.
 */
async function checkRelease({ repo, version, head, names, again }) {
  const tag = `v${version}`;
  const { state, reason, assets } = await whatIsThere({ repo, tag });
  if (state === 'unknown') throw new Refusal(`could not read ${tag} on ${repo}: ${reason}`);
  if (state !== 'public') {
    throw new Refusal(`${tag} is ${state === 'draft' ? 'still a draft' : 'not released'} on ${repo}: npm run release publishes it first, from a Mac, and the Windows files are added to it`);
  }

  const target = await tagTarget(repo, tag);
  if (target !== head) throw new Refusal(`${tag} points at ${target}, not at HEAD ${head}: the Windows build must be the commit macOS was built from`);

  const latest = await ghJson(['api', `repos/${repo}/releases/latest`]);
  if (latest.tag_name !== tag) {
    throw new Refusal(`the latest release on ${repo} is ${latest.tag_name}, not ${tag}: Windows reads the latest release, so build that one`);
  }

  const wanted = Object.values(names);
  const there = wanted.filter(name => assets.some(a => a?.name === name));
  if (there.length === wanted.length && assets.every(a => !wanted.includes(a?.name) || a.state === 'uploaded')) {
    throw new Refusal(`${tag} on ${repo} already carries ${there.join(', ')}: its Windows build is released. If npm run release:win never said that GitHub serves exactly what was built, compare them before announcing it:${lookAt({ repo, tag })}`);
  }
  if (there.length) throw new Refusal(halfThere({ repo, tag, wanted, there, again }));
}

/** The command of the whole release, which a refusal says to run again. */
const WHOLE = 'npm run release:win';

/** The Windows files an attempt left, and the commands that make way for the next one: latest.yml first, which is what offers the version. */
function halfThere({ repo, tag, wanted, there, again = WHOLE }) {
  const missing = wanted.filter(name => !there.includes(name));
  return `${tag} on ${repo} already carries ${there.join(', ')}${missing.length ? `, and not ${missing.join(', ')}` : ''}, left by an attempt that stopped. Delete what it left, then run ${again} again:`
    + commands(...[...there].reverse().map(name => `release delete-asset ${tag} ${name} --repo ${repo} --yes`));
}

/** Step 4 refused: which Windows files are on GitHub by then, and the exact next step. */
async function nextStep({ repo, tag, wanted, again }) {
  const { state, reason, assets = [] } = await whatIsThere({ repo, tag });
  if (state === 'unknown') {
    return `Which of its Windows files are on ${tag} is not known (${reason}). Once GitHub answers, run ${again} again: it says what is there.`;
  }
  const there = wanted.filter(name => assets.some(a => a?.name === name));
  if (there.length) return halfThere({ repo, tag, wanted, there, again });
  return `${tag} on ${repo} carries none of its Windows files: once the cause is gone, run ${again} again.`;
}

/**
 * Step 4. The installer, its blockmap and the zip, compared on GitHub with the ones checked, and only then latest.yml,
 * the one file that offers the version to an installed Tars.
 */
async function upload({ repo, version, head, dir, files, names, again, log }) {
  const tag = `v${version}`;
  const send = async (paths) => {
    const r = await run('gh', uploadArgs({ repo, tag, paths }));
    if (r.code === 0) return;
    // The answer can be lost once the files are there: they are compared all the same.
    const { assets = [] } = await whatIsThere({ repo, tag });
    if (!paths.every(file => assets.some(a => a?.name === basename(file) && a.state === 'uploaded'))) {
      throw new Refusal(`gh release upload failed: ${firstLine(r.stderr)}`);
    }
  };
  await withCopies({ dir, files }, async (sent) => {
    const [manifest, others] = [sent.filter(f => basename(f) === names.yml), sent.filter(f => basename(f) !== names.yml)];
    try {
      await send(others);
      await readBack({ repo, tag, head, files: Object.fromEntries(others.map(f => [basename(f), files[basename(f)]])) });
      log(`4a. ${tag} holds ${others.map(f => basename(f)).join(', ')}, exactly as built, on ${head.slice(0, 7)}, the latest release`);
      await send(manifest);
    } catch (err) {
      if (!(err instanceof Refusal)) throw err;
      throw new Refusal(`${err.message}\n${await nextStep({ repo, tag, wanted: Object.values(names), again })}`);
    }
  });
}

/** Step 2. */
async function buildWindows({ root, pkg, build, findNpm, log, env = buildEnv(process.env), without = 'CI, GH_TOKEN or GITHUB_TOKEN' }) {
  log(`2. build for Windows, without ${without}:`);
  const steps = buildSteps(root, { npmCommand: findNpm });
  mkdirSync(join(root, 'build'), { recursive: true });
  writeFileSync(join(root, WINDOWS_CONFIG_FILE), `${JSON.stringify(windowsBuilderConfig(pkg), null, 2)}\n`);
  await build(steps, { root, env, log });
}

/** Step 2 of `--build-only`, each step closed off from the account of whoever builds. */
async function buildClosed({ version, ...o }) {
  // The record of an earlier build is not this one's.
  rmSync(join(o.root, 'release', recordName(version)), { force: true });
  const place = closedPlace();
  try {
    await buildWindows({ ...o, env: closedEnv(process.env, place), without: 'an account, a token or gh' });
  } finally {
    removeOwn(place.dir);
  }
}

/** `--build-only`, once built and checked: the record of the files as they were before the checks, and what to say of them. It never runs gh. */
async function recordBuild({ prints, releaseDir, version, head, repo, log }) {
  const files = {};
  for (const file of await theFilesBuilt({ dir: releaseDir, files: prints })) {
    files[basename(file)] = { size: statSync(file).size, sha256: prints[basename(file)].slice('sha256:'.length) };
  }
  const path = join(releaseDir, recordName(version));
  writeFileSync(path, `${JSON.stringify({ version, commit: head, repo, files }, null, 2)}\n`);
  log(`4. v${version} is built for Windows from ${head}, and nothing was sent: five files to hand over, from ${releaseDir}`);
  for (const [name, { size, sha256 }] of Object.entries(files)) log(`   ${name}  ${size} bytes  sha256 ${sha256}`);
  log(`   ${basename(path)}, their record`);
  log('   to send them, from a checkout of that commit signed in to GitHub, with nothing merged into main meanwhile:');
  log(`   npm run release:win -- --publish-built <folder> ${await sha256Of(path)}`);
}

const uploadArgs = ({ repo, tag, paths }) => ['release', 'upload', tag, ...paths, '--repo', repo];

/** Step 5, refused: latest.yml is up by then, and what to do about it depends on what GitHub answered. */
function offeredBut(err, { repo, tag, head, files, names, again }) {
  if (err.why === 'latest') return `the Windows files of ${tag} are exactly what was built, but ${err.message}: no installed Tars is offered it. There is nothing to delete.`;
  const wanted = Object.values(names);
  return `latest.yml is on ${tag}, and what GitHub serves is not proven to be what was built: do not announce it. ${err.message}\n`
    + (err.why === 'files' ? halfThere({ repo, tag, wanted, there: wanted, again }) : compareByHand({ repo, tag, head, files }));
}

/**
 * Steps 4 and 5, for the files built here as for the ones received: those of `files`, their fingerprints by name, sent
 * from `dir`. `again` is the command that takes the next attempt.
 */
async function publish({ dir, files, setup, repo, version, head, names, again = WHOLE, log }) {
  const tag = `v${version}`;
  // The build took minutes, or was made elsewhere: GitHub is asked again, so
  // that nothing goes up to a release that has since stopped being the latest,
  // moved its tag or been given Windows files.
  await checkRelease({ repo, version, head, names, again });
  await upload({ repo, version, head, dir, files, names, again, log });
  log(`4. uploaded ${Object.values(names).join(', ')} to ${tag}`);

  try {
    await readBack({ repo, tag, head, files, manifest: names.yml });
  } catch (err) {
    if (!(err instanceof Refusal)) throw err;
    throw new Refusal(offeredBut(err, { repo, tag, head, files, names, again }));
  }
  log('5. GitHub serves exactly what was built');
  if (setup) log(`   ${setup}`);
  log(`   https://github.com/${repo}/releases/tag/${tag}`);
}

export async function main(argv = process.argv.slice(2), { cwd = process.cwd(), log: print = console.log, build = runSteps, npmCommand: findNpm = npmCommand } = {}) {
  // Every line goes through here: what gh or git prints may hold a token.
  const log = line => print(withoutTokens(line));
  try {
    refuseKeptByNpm({ argv, usages: USAGES, npmRun: WHOLE, script: 'scripts/release-win.mjs' });
    const { dryRun, buildOnly, publishBuilt } = parseArgs(argv);
    const toplevel = await run('git', ['rev-parse', '--show-toplevel'], { cwd });
    if (toplevel.code !== 0) throw new Refusal(`${cwd} is not inside a git checkout`);
    const root = toplevel.stdout.trim();
    const pkg = readPackage(root);
    const version = pkg.version;
    let repo;
    try {
      repo = publishRepo(root);
    } catch (err) {
      throw new Refusal(err.message);
    }
    const names = artifactNames(pkg, version);
    if (buildOnly || publishBuilt) plainNames(names);
    log(`release:win: the Windows build of v${version}, added to its release on ${repo}, from ${root}${dryRun ? ', dry run' : buildOnly ? ', building only' : publishBuilt ? ', publishing the build already made' : ''}`);

    // The checkout first: what package.json says only counts once it is the commit.
    const { head, electron } = await checkCheckout(root, { building: !publishBuilt });
    if (publishBuilt) {
      const folder = resolve(cwd, publishBuilt.folder);
      const own = mkdtempSync(join(tmpdir(), 'tars-release-win-sent-'));
      try {
        const files = await receivedBuild({ folder, own, fingerprint: publishBuilt.record, version, head, repo, names });
        log(`1. checks passed: HEAD ${head.slice(0, 7)} is origin/${RELEASE_BRANCH}, tracked tree clean, and the files in ${folder} are the ones built from it, by the record printed then`);
        const again = `${WHOLE} -- --publish-built ${/\s/.test(publishBuilt.folder) ? `"${publishBuilt.folder}"` : publishBuilt.folder} ${publishBuilt.record}`;
        await publish({ dir: own, files, repo, version, head, names, again, log });
      } finally {
        removeOwn(own);
      }
      return 0;
    }
    if (buildOnly) {
      log(`1. checks passed: HEAD ${head.slice(0, 7)} is origin/${RELEASE_BRANCH}, tracked tree clean, electron ${electron} installed as locked; GitHub is not asked about v${version}`);
      await buildClosed({ root, pkg, version, build, findNpm, log });
      const releaseDir = join(root, 'release');
      // Before the checks, as for a release made in one go: the record is of the files they read.
      const prints = await fingerprints(Object.values(names).map(name => join(releaseDir, name)));
      await verifyWindowsArtifacts(releaseDir, version, { repo, pkg });
      log('3. artifacts checked');
      await recordBuild({ prints, releaseDir, version, head, repo, log });
      return 0;
    }
    await checkRelease({ repo, version, head, names });
    log(`1. checks passed: HEAD ${head.slice(0, 7)} is origin/${RELEASE_BRANCH}, tracked tree clean, electron ${electron} installed as locked, v${version} released on that commit, the latest release, without the Windows files`);

    const releaseDir = join(root, 'release');
    if (dryRun) {
      log('2. would build for Windows, without CI, GH_TOKEN or GITHUB_TOKEN:');
      for (const step of buildSteps(root, { npmCommand: findNpm })) log(`   ${step.label}`);
    } else {
      await buildWindows({ root, pkg, build, findNpm, log });
    }

    let artifacts;
    // What is sent, and what GitHub then serves, is compared with these. Taken before the checks: a file that changes
    // while they read it is not the one sent.
    let files;
    const built = builtVersion(releaseDir);
    if (dryRun && built !== version) {
      log(built
        ? `3. ${releaseDir} holds the Windows build of ${built}: would check the artifacts of ${version} once built`
        : `3. no Windows build in ${releaseDir} yet: would check the artifacts once built`);
    } else {
      files = await fingerprints(Object.values(names).map(name => join(releaseDir, name)));
      artifacts = await verifyWindowsArtifacts(releaseDir, version, { repo, pkg });
      log(`3. artifacts checked: ${basename(artifacts.setup)} and latest.yml agree, blockmap and zip present, the app says ${version}, feeds from ${repo}, and its native modules, Node hooks and MCP bundles are unpacked`);
    }

    const tag = `v${version}`;
    if (dryRun) {
      const command = (...kinds) => `gh ${uploadArgs({ repo, tag, paths: kinds.map(kind => join(releaseDir, names[kind])) }).join(' ')}`;
      log(`4. would run ${command('setup', 'blockmap', 'zip')}, on copies of these files, compare what GitHub holds with the ones built, then run ${command('yml')}`);
      log(`5. would check that v${version} still points at ${head.slice(0, 7)}, that each Windows asset's digest is the one of the file built, that the served latest.yml is this one, and that /releases/latest is still v${version}`);
      return 0;
    }

    await publish({ dir: releaseDir, files, setup: artifacts.setup, repo, version, head, names, log });
    return 0;
  } catch (err) {
    if (err instanceof Refusal) {
      log(`release:win: stopped. ${err.message}`);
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

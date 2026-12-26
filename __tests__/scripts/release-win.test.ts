import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { cannotSymlink } from '../setup/symlink-privilege';
import { fakeGh, publishedAssets, sha256, type FakeGh, type FakeGhState } from './fake-gh';
import {
  artifactNames, buildEnv, builderArgs, buildSteps, closedEnv, main, NEVER_LOADED, readAsarFile,
  runSteps, verifyWindowsArtifacts, windowsBuilderConfig,
} from '../../scripts/release-win.mjs';
import { publishRepo } from '../../scripts/prune-releases.mjs';

/**
 * `npm run release:win`: the Windows build of a version `npm run release` has
 * released, added to that same release, which every installed Tars reads.
 *
 * How it can fail, each case below:
 *  - the arguments: a word it does not know taken, or a build number that
 *    would release a version of its own;
 *  - the version: anything but package.json's, so the app, the installer's
 *    name and latest.yml say another version than macOS's;
 *  - the build: a step missing or out of order (the renderer, main, the seven
 *    MCP bundles, electron-builder last), an MCP bundle not built, the build
 *    left able to publish by itself (CI, GH_TOKEN, GITHUB_TOKEN), or --mac;
 *  - the artifacts: a latest.yml for another version, or whose size or sha512
 *    is not the installer's, no blockmap, a feed that is not build.publish, a
 *    node-pty without its ConPTY binaries, a hook or an MCP bundle missing, an
 *    app that says another version, an app that ships what it never loads
 *    (next, the @next/swc compiler, sharp, another platform's native prebuilds,
 *    sqlite's sources), packed in the asar or beside it;
 *  - the release: anything written to GitHub in a dry run; a build from a
 *    commit that is not origin/main, or from a tree that differs from it; the
 *    Windows files added to a version that is not released, to a release whose
 *    tag is on another commit than the one built, to one that is no longer the
 *    latest, over Windows files already there, or as a release of their own;
 *    latest.yml uploaded before the installer it names; a GitHub it cannot ask
 *    taken for a pass; what GitHub serves not read back (the installer's
 *    digest, the tag, the latest release), or an annotated tag not followed to
 *    its commit;
 *  - GitHub changing during the minutes of the build (a newer release, a
 *    Windows file, the tag moved) and the upload going ahead regardless;
 *  - npm not found to run the build reported as a crash rather than a refusal;
 *  - `--build-only`, for a machine with no right to write on GitHub: anything
 *    sent, even with a token there and a release waiting for the files; gh
 *    needed at all; a build that failed a check left with a record that says it
 *    passed, its own or an earlier one's; a file changed while it was checked,
 *    recorded as it is by then; the sizes and fingerprints not said;
 *    a step of the build handed a token, the account's home or a gh that is
 *    signed in, or able to push; a variable Windows cannot build without left
 *    out, because Windows writes it in another case;
 *  - `--publish-built`, for the files that came from there: a file missing,
 *    changed or of another build sent; the record itself changed with the files,
 *    or of another version, commit or repository; a check of the release (the
 *    tag, the latest, a Windows file already there) left out; latest.yml sent
 *    first; something built, or electron asked for; one file sent when another
 *    is refused; a file changed between its check and its upload, sent; what
 *    GitHub serves compared with the file as it has become, not as it was built;
 *    a link or a folder taken for a file; a name in package.json that leads out
 *    of the folder; an upload that stopped half way, or a read-back that failed,
 *    without a word on what is on the release, or with the command of the whole
 *    release, which builds, in place of its own; the copy it sends from left behind;
 *  - built and sent in one go (no option then, --publish <version> since 26/12): anything of the above changing the release it always
 *    made, its steps, their environment, or what it asks of GitHub.
 * And, written before the code (25/12), what is sent, what a cut leaves and what a refusal says:
 *  W1. one of the four files changes once it is checked, before the upload or while it runs, and is sent as it is by then;
 *  W2. what GitHub serves is compared with release/ as it is by then, not with what was checked;
 *  W3. latest.yml goes up before GitHub is proven to hold the installer, its blockmap and the zip checked, on the
 *      release of that commit, still the latest;
 *  W4. a cut leaves files on the release and nobody hears which; or the commands given do not make way for the next run;
 *  W5. a second run takes half a Windows build for a released one, or the other way round; or a release still a draft
 *      is given its Windows files;
 *  W6. gh loses the answer to an upload that went through, and the release stops for it;
 *  W7. a file that is gone or is a link is not said to take another build; a folder of copies is left behind; a token
 *      in what gh prints is printed again.
 * And, written before the code (26/12), a command mistyped that sends. Sending takes a word said on purpose and the number
 * of the version; everything else, no option at all included, builds at most:
 *  M1. with no option, something is sent, or GitHub asked;
 *  M2. a word mistyped, missing, too many, or two options that contradict each other, starts anything at all;
 *  M3. the number is not the one of package.json, or not the changelog's, and the release goes on;
 *  M4. the refusal does not show the command to type;
 *  L1. an option typed without its two dashes: npm keeps it, says so in npm_config_<option> alone, and the script takes
 *      what is left for a command;
 *  L1b. The same option misspelt (`npm run release:win --build`), which npm keeps as well, builds instead of stopping;
 *  L2. it is refused without the command to type, or once something was built or GitHub asked;
 *  L3. an option that did arrive is refused because npm kept one of the same name too.
 * No test runs electron-builder or reaches GitHub: the build is a function that
 * lays files out, and gh is the fake.
 */

const ROOT = path.resolve(__dirname, '..', '..');
const REAL_PKG = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));
const VERSION = '1.9.6';
const REPO = 'acme/tars';
/** Built and sent in one go, the only way it is typed. */
const PUBLISH = ['--publish', VERSION];
const PKG = { ...REAL_PKG, version: VERSION, build: { ...REAL_PKG.build, publish: { provider: 'github', owner: 'acme', repo: 'tars' } } };
/** The MCP bundles among package.json's extra resources: the state mod beside them (mods/tars-state) has no build. */
const MCPS = REAL_PKG.build.extraResources.map((e: { from: string }) => e.from).filter((from: string) => from.startsWith('mcp-'));
const WINDOWS_FILES = [`Tars-Setup-${VERSION}.exe`, `Tars-Setup-${VERSION}.exe.blockmap`, `Tars-Windows-${VERSION}-x64.zip`, 'latest.yml'];

describe('what it is asked', () => {
  it('hands electron-builder the Windows config, for Windows, never publishing by itself, and no version of its own', () => {
    const args = builderArgs('C:\\repo\\build\\electron-builder-win.json');
    expect(args).toContain('--win');
    expect(args).not.toContain('--mac');
    expect(args.join(' ')).toContain('--publish never');
    expect(args.join(' ')).toContain('--config C:\\repo\\build\\electron-builder-win.json');
    expect(args.some((a: string) => a.includes('version'))).toBe(false);
  });

  it('feeds from build.publish, the repository macOS releases to: package.json has no Windows feed of its own', () => {
    expect(REAL_PKG.build.win.publish).toBeUndefined();
    expect(publishRepo(ROOT)).toBe(`${REAL_PKG.build.publish.owner}/${REAL_PKG.build.publish.repo}`);
  });

  it('names the installer and the zip from package.json, with its version and nothing added', () => {
    expect(artifactNames(REAL_PKG, VERSION)).toEqual({
      setup: `Tars-Setup-${VERSION}.exe`,
      blockmap: `Tars-Setup-${VERSION}.exe.blockmap`,
      zip: `Tars-Windows-${VERSION}-x64.zip`,
      yml: 'latest.yml',
    });
  });
});

describe('the Windows build config', () => {
  // electron-builder's own matcher, the one it filters the app's files with.
  const { Minimatch } = createRequire(require.resolve('app-builder-lib'))('minimatch') as {
    Minimatch: new (pattern: string, options: object) => { match(path: string): boolean };
  };
  const excluded = (file: string, patterns: string[]) => patterns.filter(p => p.startsWith('!'))
    .some(p => new Minimatch(p.slice(1), { dot: true }).match(file));

  it('is package.json build as it is, files included, with only what the app never loads left out', () => {
    const before = JSON.stringify(REAL_PKG);
    const config = windowsBuilderConfig(REAL_PKG);
    expect(JSON.stringify(REAL_PKG)).toBe(before);
    const { files, ...rest } = config;
    const { files: ownFiles, ...ownRest } = REAL_PKG.build;
    expect(rest).toEqual(ownRest);
    expect(files.slice(0, ownFiles.length)).toEqual(ownFiles);
    expect(files.slice(ownFiles.length).every((p: string) => p.startsWith('!'))).toBe(true);
    // The extra resources with it: the state mod Claude Code loads ships beside the MCP bundles.
    expect(config.extraResources.map((e: { from: string }) => e.from)).toContain('mods/tars-state');
  });

  it('leaves out every path the artifact check refuses, and none the app loads', () => {
    const { files } = windowsBuilderConfig(REAL_PKG);
    for (const never of [
      'node_modules/next/dist/server/next.js', 'node_modules/@next/swc-win32-x64-msvc/next-swc.win32-x64-msvc.node',
      'node_modules/@next/env/dist/index.js', 'node_modules/sharp/lib/index.js', 'node_modules/@img/sharp-win32-x64/lib/libvips-42.dll',
      'node_modules/better-sqlite3/deps/sqlite3/sqlite3.c', 'node_modules/better-sqlite3/prebuilds/darwin-arm64.node',
      'node_modules/better-sqlite3/prebuilds/linux-x64.node', 'node_modules/better-sqlite3/prebuilds/linuxmusl-arm64.node',
      'node_modules/node-pty/prebuilds/darwin-arm64/pty.node', 'node_modules/node-pty/prebuilds/darwin-x64/pty.node',
    ]) {
      expect(NEVER_LOADED.some(p => p.test(never)), `${never} is not what the artifact check refuses`).toBe(true);
      expect(excluded(never, files), `${never} is packed`).toBe(true);
    }
    for (const kept of [
      'node_modules/better-sqlite3/prebuilds/win32-x64.node', 'node_modules/better-sqlite3/lib/index.js',
      'node_modules/node-pty/prebuilds/win32-x64/conpty.node', 'node_modules/node-pty/prebuilds/win32-x64/conpty/conpty.dll',
      'node_modules/node-pty/prebuilds/win32-x64/conpty/OpenConsole.exe', 'node_modules/node-pty/lib/index.js',
      'node_modules/xterm-headless/package.json', 'node_modules/electron-updater/out/main.js', 'node_modules/nextjs-like/index.js',
    ]) {
      expect(excluded(kept, files), `${kept} is left out`).toBe(false);
      expect(NEVER_LOADED.some(p => p.test(kept)), `${kept} would be refused`).toBe(false);
    }
  });
});

describe('the build it runs', () => {
  it('icon, renderer, main, each MCP bundle, then electron-builder last', () => {
    const steps = buildSteps(ROOT);
    const labels = steps.map(s => s.label);
    expect(labels[0]).toMatch(/icon/);
    expect(labels[1]).toMatch(/build:renderer/);
    expect(labels[2]).toMatch(/tsc/);
    expect(labels.at(-1)).toMatch(/electron-builder/);
    // The six MCP bundles package.json ships since 2.0.5 (mcp-telegram went with Tars's own bot), each installed then
    // built in its own folder.
    expect(MCPS).toHaveLength(6);
    for (const mcp of MCPS) {
      const own = steps.filter(s => s.cwd === path.join(ROOT, mcp));
      expect(own.map(s => s.label)).toEqual([`${mcp}: npm install`, `${mcp}: npm run build`]);
    }
    expect(steps.at(-1)!.args).toEqual(expect.arrayContaining(builderArgs(path.join(ROOT, 'build', 'electron-builder-win.json'))));
    // No step is a shell string: every one is a command and its argv.
    for (const s of steps) expect(Array.isArray(s.args)).toBe(true);
  });

  it('runs without CI, GH_TOKEN or GITHUB_TOKEN, and keeps the rest', () => {
    const env = buildEnv({ CI: '1', GH_TOKEN: 't', GITHUB_TOKEN: 't', PATH: 'p', USERPROFILE: 'u' });
    expect(env).toEqual({ PATH: 'p', USERPROFILE: 'u' });
  });

  it('--build-only hands a step a closed list, with a home of its own and the gh that refuses first on the PATH', () => {
    const own = { bin: 'own-bin', home: 'own-home' };
    const closed = { HOME: 'own-home', USERPROFILE: 'own-home', APPDATA: 'own-home', GIT_ALLOW_PROTOCOL: 'none' };
    // Windows names them in any case: `Path`, `SystemRoot`, `ComSpec`.
    expect(closedEnv({ Path: 'p', SystemRoot: 'r', ComSpec: 'c', LocalAppData: 'l', UserProfile: 'u', AppData: 'a', Npm_Token: 't', Anything: 'x' }, own, 'win32'))
      .toEqual({ PATH: 'own-bin;p', SYSTEMROOT: 'r', COMSPEC: 'c', LOCALAPPDATA: 'l', ...closed });
    expect(closedEnv({ PATH: 'p', TMPDIR: 't', HOME: 'h', path: 'another', SSH_AUTH_SOCK: 's' }, own, 'linux'))
      .toEqual({ PATH: 'own-bin:p', TMPDIR: 't', ...closed });
  });
});

// ── A Windows build laid out as electron-builder does ─────────────────────

const sha512 = (b: Buffer | string) => createHash('sha512').update(b).digest('base64');

/** An asar with these files, in the format @electron/asar writes. */
function writeAsar(file: string, files: Record<string, string>) {
  type Node = { files?: Record<string, Node>; size?: number; offset?: string };
  const header: Node = { files: {} };
  const bodies: Buffer[] = [];
  let offset = 0;
  for (const [name, content] of Object.entries(files)) {
    const body = Buffer.from(content);
    const parts = name.split('/');
    let dir = header;
    for (const part of parts.slice(0, -1)) dir = (dir.files![part] ??= { files: {} });
    dir.files![parts.at(-1)!] = { size: body.length, offset: String(offset) };
    bodies.push(body);
    offset += body.length;
  }
  const json = Buffer.from(JSON.stringify(header));
  const padded = Math.ceil(json.length / 4) * 4;
  const pickle = Buffer.alloc(8 + padded);
  pickle.writeUInt32LE(4 + padded, 0);
  pickle.writeUInt32LE(json.length, 4);
  json.copy(pickle, 8);
  const size = Buffer.alloc(8);
  size.writeUInt32LE(4, 0);
  size.writeUInt32LE(pickle.length, 4);
  fs.writeFileSync(file, Buffer.concat([size, pickle, ...bodies]));
}

type Breakage = {
  ymlVersion?: string; wrongSha?: boolean; noBlockmap?: boolean; feedOwner?: string; noConpty?: boolean;
  noHook?: boolean; noMcp?: string; appVersion?: string;
  /** A file the app never loads, packed in the asar or unpacked beside it. */
  packed?: string; unpacked?: string;
};

function winBuild(releaseDir: string, version: string, broken: Breakage = {}) {
  const names = artifactNames(PKG, version);
  const setupBytes = `installer of ${version}`;
  fs.mkdirSync(releaseDir, { recursive: true });
  fs.writeFileSync(path.join(releaseDir, names.setup), setupBytes);
  if (!broken.noBlockmap) fs.writeFileSync(path.join(releaseDir, names.blockmap), 'blockmap');
  fs.writeFileSync(path.join(releaseDir, names.zip), `zip of ${version}`);
  fs.writeFileSync(path.join(releaseDir, 'builder-debug.yml'), 'x');
  const sha = broken.wrongSha ? sha512('other') : sha512(setupBytes);
  fs.writeFileSync(path.join(releaseDir, 'latest.yml'), [
    `version: ${broken.ymlVersion ?? version}`,
    'files:',
    `  - url: ${names.setup}`,
    `    sha512: ${sha}`,
    `    size: ${Buffer.byteLength(setupBytes)}`,
    `path: ${names.setup}`,
    `sha512: ${sha}`,
    "releaseDate: '2026-10-09T10:00:00.000Z'",
    '',
  ].join('\n'));
  const app = path.join(releaseDir, 'win-unpacked');
  // As electron-builder does: nothing of an earlier build is left in it.
  fs.rmSync(app, { recursive: true, force: true });
  const res = path.join(app, 'resources');
  const unpacked = path.join(res, 'app.asar.unpacked');
  fs.mkdirSync(res, { recursive: true });
  fs.writeFileSync(path.join(app, 'Tars.exe'), 'exe');
  fs.writeFileSync(path.join(res, 'app-update.yml'),
    `owner: ${broken.feedOwner ?? 'acme'}\nrepo: tars\nprovider: github\nupdaterCacheDirName: tars-updater\n`);
  writeAsar(path.join(res, 'app.asar'), {
    'package.json': JSON.stringify({ name: 'tars', version: broken.appVersion ?? version }),
    'node_modules/xterm/package.json': '{}',
    ...(broken.packed ? { [broken.packed]: 'x' } : {}),
  });
  const put = (rel: string) => {
    fs.mkdirSync(path.dirname(path.join(unpacked, rel)), { recursive: true });
    fs.writeFileSync(path.join(unpacked, rel), 'x');
  };
  put('node_modules/node-pty/prebuilds/win32-x64/pty.node');
  put('node_modules/node-pty/prebuilds/win32-x64/conpty.node');
  if (!broken.noConpty) {
    put('node_modules/node-pty/prebuilds/win32-x64/conpty/conpty.dll');
    put('node_modules/node-pty/prebuilds/win32-x64/conpty/OpenConsole.exe');
  }
  put('node_modules/better-sqlite3/prebuilds/win32-x64.node');
  if (broken.unpacked) put(broken.unpacked);
  for (const hook of ['tars-hook.mjs', 'tars-hook-lib.mjs', 'statusline.mjs']) {
    if (!(broken.noHook && hook === 'tars-hook.mjs')) put(`hooks/${hook}`);
  }
  for (const mcp of MCPS) {
    if (mcp === broken.noMcp) continue;
    fs.mkdirSync(path.join(res, mcp, 'dist'), { recursive: true });
    fs.writeFileSync(path.join(res, mcp, 'dist', 'bundle.js'), '//');
  }
}

describe('the artifacts it checks', () => {
  let dir: string;
  const verify = () => verifyWindowsArtifacts(dir, VERSION, { repo: REPO, pkg: PKG });

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tars-release-win-'));
  });
  afterEach(() => {
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it('passes a consistent build, so each refusal below is the check it names', async () => {
    winBuild(dir, VERSION);
    const found = await verify();
    expect(path.basename(found.setup)).toBe(`Tars-Setup-${VERSION}.exe`);
    expect(path.basename(found.yml)).toBe('latest.yml');
  });

  it.each<[string, Breakage, RegExp]>([
    ['a latest.yml for another version', { ymlVersion: '1.9.5' }, /latest\.yml is for 1\.9\.5/],
    ['a sha512 that is not the installer', { wrongSha: true }, /sha512/],
    ['no blockmap', { noBlockmap: true }, /blockmap/],
    ['a feed that is not build.publish', { feedOwner: 'someone-else' }, /app-update\.yml/],
    ['node-pty without its ConPTY binaries', { noConpty: true }, /conpty\.dll/],
    ['a hook missing', { noHook: true }, /tars-hook\.mjs/],
    ['an MCP bundle missing', { noMcp: 'mcp-kanban' }, /mcp-kanban/],
    ['an app that says another version', { appVersion: '1.9.5' }, /says 1\.9\.5/],
    ['next packed in the asar', { packed: 'node_modules/next/dist/server/next.js' }, /node_modules\/next\//],
    ['the @next/swc compiler unpacked', { unpacked: 'node_modules/@next/swc-win32-x64-msvc/next-swc.win32-x64-msvc.node' }, /node_modules\/@next\//],
    ['sharp\'s libvips unpacked', { unpacked: 'node_modules/@img/sharp-win32-x64/lib/libvips-42.dll' }, /node_modules\/@img\//],
    ['sharp itself packed', { packed: 'node_modules/sharp/lib/index.js' }, /node_modules\/sharp\//],
    ['a macOS better-sqlite3 prebuild', { unpacked: 'node_modules/better-sqlite3/prebuilds/darwin-arm64.node' }, /darwin-arm64/],
    ['a Linux better-sqlite3 prebuild', { unpacked: 'node_modules/better-sqlite3/prebuilds/linuxmusl-x64.node' }, /linuxmusl-x64/],
    ['sqlite\'s sources', { unpacked: 'node_modules/better-sqlite3/deps/sqlite3/sqlite3.c' }, /better-sqlite3\/deps/],
    ['a macOS node-pty prebuild', { unpacked: 'node_modules/node-pty/prebuilds/darwin-arm64/pty.node' }, /darwin-arm64/],
  ])('refuses %s', async (_what, broken, message) => {
    winBuild(dir, VERSION, broken);
    await expect(verify()).rejects.toThrow(message);
  });

  it('reads a file out of an asar', () => {
    const asar = path.join(dir, 'a.asar');
    writeAsar(asar, { 'a.txt': 'first', 'package.json': '{"version":"9"}' });
    expect(readAsarFile(asar, 'package.json').toString()).toBe('{"version":"9"}');
    expect(() => readAsarFile(asar, 'missing.json')).toThrow(/missing\.json/);
  });
});

// ── main(), in a checkout of its own ─────────────────────────────────────

const gitEnv = { ...process.env, GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@t', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@t' };
const git = (cwd: string, ...args: string[]) => execFileSync('git', args, { cwd, env: gitEnv, stdio: 'pipe', encoding: 'utf8' });

/** A checkout of `main` pushed to a local origin, with the real package.json's build config at VERSION, published to REPO. */
function checkout() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'tars-release-win-co-'));
  const origin = path.join(root, 'origin.git');
  git(root, 'init', '-q', '--bare', '-b', 'main', origin);
  const dir = path.join(root, 'checkout');
  fs.mkdirSync(path.join(dir, 'src', 'data'), { recursive: true });
  git(dir, 'init', '-q', '-b', 'main');
  fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({
    name: 'tars', version: VERSION, build: PKG.build, devDependencies: { electron: '^44.4.4' },
  }, null, 2));
  fs.writeFileSync(path.join(dir, 'package-lock.json'), JSON.stringify({
    name: 'tars', version: VERSION, lockfileVersion: 3,
    packages: { '': { name: 'tars', version: VERSION }, 'node_modules/electron': { version: '44.4.4', dev: true } },
  }));
  const electron = path.join(root, 'node_modules', 'electron');
  fs.mkdirSync(path.join(electron, 'dist'), { recursive: true });
  fs.writeFileSync(path.join(electron, 'package.json'), JSON.stringify({ name: 'electron', version: '44.4.4' }));
  fs.writeFileSync(path.join(electron, 'dist', 'version'), '44.4.4');
  fs.writeFileSync(path.join(dir, 'src', 'data', 'changelog.ts'),
    `export const CHANGELOG = [{ id: 1, version: '${VERSION}', date: '2026-10-09', updates: ['What changed in ${VERSION}'] }];\n`);
  fs.writeFileSync(path.join(dir, '.gitignore'), 'release/\nbuild/\n');
  git(dir, 'add', '.');
  git(dir, 'commit', '-q', '-m', 'init');
  git(dir, 'remote', 'add', 'origin', origin);
  git(dir, 'push', '-q', '-u', 'origin', 'main');
  return { root, dir, head: git(dir, 'rev-parse', 'HEAD').trim() };
}

/** GitHub after `npm run release` of VERSION on `head`: the macOS files, the latest release. */
function releasedOnMac(head: string, extra: FakeGhState = {}): FakeGhState {
  return {
    releases: { [`v${VERSION}`]: { assets: [...publishedAssets(VERSION), { name: 'latest-mac.yml', size: 1, digest: sha256('m') }], target: head } },
    latest: `v${VERSION}`,
    ...extra,
  };
}

// Real git checkouts and a fake gh per case: well past vitest's 5 s default on a loaded machine.
describe('npm run release:win', { timeout: 60_000 }, () => {
  let gh: FakeGh;
  let roots: string[];
  let built: { version: string; env: Record<string, string | undefined>; config: unknown }[];

  /** What GitHub does while the build runs, which takes minutes for real. */
  let duringBuild: (() => void) | undefined;

  /** What happens elsewhere as the release says a line. */
  let onLine: (line: string) => void;

  /** The build: records what it was asked, and lays out a consistent build of the checkout's version. */
  const build = async (_steps: { args: string[] }[], { root, env }: { root: string; env: Record<string, string | undefined> }) => {
    const version = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8')).version;
    const config = JSON.parse(fs.readFileSync(path.join(root, 'build', 'electron-builder-win.json'), 'utf8'));
    built.push({ version, env, config });
    winBuild(path.join(root, 'release'), version);
    duringBuild?.();
  };

  async function releaseWin(cwd: string, ...argv: string[]) {
    return releaseWinWith(cwd, argv, {});
  }

  async function releaseWinWith(cwd: string, argv: string[], deps: { npmCommand?: () => never; build?: typeof build }) {
    const lines: string[] = [];
    const code = await main(argv, { cwd, log: (line: string) => { lines.push(line); onLine(line); }, build, ...deps });
    return { code, out: lines.join('\n') };
  }

  const writes = () => gh.calls().filter(args => !['view', 'list', 'download'].includes(args[1]) && args[0] !== 'api');

  beforeEach(() => {
    gh = fakeGh({});
    gh.install();
    roots = [];
    built = [];
    duringBuild = undefined;
    onLine = () => {};
  });
  afterEach(() => {
    vi.unstubAllEnvs();
    gh.uninstall();
    for (const r of roots) fs.rmSync(r, { recursive: true, force: true });
  });

  const co = () => {
    const made = checkout();
    roots.push(made.root);
    return made;
  };

  it('adds the installer, its blockmap and the zip, then latest.yml, to the release macOS made, on the commit built', async () => {
    const { dir, head } = co();
    gh.setState(releasedOnMac(head));
    gh.allowPublishing();
    const before = fs.readFileSync(path.join(dir, 'package.json'));

    const { code, out } = await releaseWin(dir, ...PUBLISH);

    expect(out).toContain('GitHub serves exactly what was built');
    expect(code).toBe(0);
    // package.json's own version, built without anything that lets electron-builder publish.
    expect(built.map(b => b.version)).toEqual([VERSION]);
    expect(built[0].env).not.toHaveProperty('GH_TOKEN');
    expect(built[0].config).toEqual(windowsBuilderConfig(JSON.parse(before.toString())));
    expect(fs.readFileSync(path.join(dir, 'package.json')).equals(before)).toBe(true);
    // Two uploads to the existing release, latest.yml last; never a release of its own.
    // The script's root is git's --show-toplevel, the checkout's real path: on macOS,
    // git gives /private/var/folders/... for the /var/folders/... of os.tmpdir().
    const release = path.join(fs.realpathSync(dir), 'release');
    expect(writes().map(args => args.map(arg => (path.isAbsolute(arg) ? path.basename(arg) : arg)))).toEqual([
      ['release', 'upload', `v${VERSION}`, `Tars-Setup-${VERSION}.exe`, `Tars-Setup-${VERSION}.exe.blockmap`, `Tars-Windows-${VERSION}-x64.zip`, '--repo', REPO],
      ['release', 'upload', `v${VERSION}`, 'latest.yml', '--repo', REPO],
    ]);
    expect(writes().flat().some(arg => arg.startsWith(release)), 'W1: copies are sent, not what release/ holds by then').toBe(false);
    const served = gh.state().releases![`v${VERSION}`];
    expect(served.target).toBe(head);
    expect(served.assets.map(a => a.name)).toEqual([`Tars-${VERSION}-arm64.dmg`, `Tars-${VERSION}-arm64-mac.zip`, 'latest-mac.yml', ...WINDOWS_FILES]);
    expect(served.assets.find(a => a.name === 'latest.yml')!.digest).toBe(sha256(fs.readFileSync(path.join(release, 'latest.yml'))));
  });

  it('dry run: checks the release on GitHub, builds and writes nothing', async () => {
    const { dir, head } = co();
    gh.setState(releasedOnMac(head));

    const { code, out } = await releaseWin(dir, '--dry-run');

    expect(code).toBe(0);
    expect(built).toEqual([]);
    expect(writes()).toEqual([]);
    expect(fs.existsSync(path.join(dir, 'build'))).toBe(false);
    expect(out).toMatch(/would build for Windows/);
    expect(out).toMatch(new RegExp(`would run gh release upload v${VERSION.replace(/\./g, '\\.')} .*Tars-Setup-${VERSION.replace(/\./g, '\\.')}\\.exe`));
    expect(out).toMatch(/no Windows build in .* yet/);
  });

  it('dry run: checks the Windows build of this version release/ holds', async () => {
    const { dir, head } = co();
    gh.setState(releasedOnMac(head));
    winBuild(path.join(dir, 'release'), VERSION, { appVersion: '1.9.5' });

    const { code, out } = await releaseWin(dir, '--dry-run');

    expect(code).toBe(1);
    expect(out).toContain(`the built app says 1.9.5, not ${VERSION}`);
    expect(writes()).toEqual([]);
  });

  it.each<[string, (head: string) => FakeGhState, RegExp]>([
    ['a version npm run release has not released', () => ({}), /v1\.9\.6 is not released on acme\/tars: npm run release -- --publish 1\.9\.6 publishes it first/],
    ['a release whose tag is on another commit', () => releasedOnMac('f'.repeat(40)), /v1\.9\.6 points at f{40}, not at HEAD/],
    ['a release that is no longer the latest', head => releasedOnMac(head, { latest: 'v1.9.7' }), /the latest release on acme\/tars is v1\.9\.7, not v1\.9\.6/],
    ['a release that already carries latest.yml', head => {
      const state = releasedOnMac(head);
      state.releases![`v${VERSION}`].assets.push({ name: 'latest.yml', size: 1, digest: sha256('w') });
      return state;
    }, /already carries latest\.yml/],
    ['a release that carries the installer of an attempt that stopped', head => {
      const state = releasedOnMac(head);
      state.releases![`v${VERSION}`].assets.push({ name: `Tars-Setup-${VERSION}.exe`, size: 1, digest: sha256('w') });
      return state;
    }, /already carries Tars-Setup-1\.9\.6\.exe, and not [^]*\n  gh release delete-asset v1\.9\.6 Tars-Setup-1\.9\.6\.exe --repo acme\/tars --yes/],
    ['W5. a release that carries its four Windows files', head => {
      const state = releasedOnMac(head);
      state.releases![`v${VERSION}`].assets.push(...WINDOWS_FILES.map(name => ({ name, size: 1, digest: sha256('w') })));
      return state;
    }, /its Windows build is released/],
    ['W5. a release still a draft', head => {
      const state = releasedOnMac(head);
      state.releases![`v${VERSION}`].draft = true;
      return state;
    }, /v1\.9\.6 is still a draft on acme\/tars: npm run release -- --publish 1\.9\.6 publishes it first/],
    ['a GitHub it cannot ask', () => ({ offline: true }), /could not read v1\.9\.6 on acme\/tars: error connecting/],
  ])('refuses %s, before building, in a dry run as in a real one', async (_what, state, message) => {
    for (const argv of [['--dry-run'], PUBLISH]) {
      const { dir, head } = co();
      gh.setState(state(head));
      gh.allowPublishing();
      const { code, out } = await releaseWin(dir, ...argv);
      expect(code).toBe(1);
      expect(out).toMatch(message);
    }
    expect(built).toEqual([]);
    expect(writes()).toEqual([]);
  });

  it('refuses a HEAD that is not origin/main, before asking GitHub or building', async () => {
    const { dir, head } = co();
    fs.writeFileSync(path.join(dir, 'README.md'), 'not pushed\n');
    git(dir, 'add', '.');
    git(dir, 'commit', '-q', '-m', 'local only');
    gh.setState(releasedOnMac(head));
    gh.allowPublishing();

    const { code, out } = await releaseWin(dir, ...PUBLISH);

    expect(code).toBe(1);
    expect(out).toContain('is not origin/main');
    expect(gh.calls()).toEqual([]);
    expect(built).toEqual([]);
  });

  it('refuses a tracked file that differs from HEAD', async () => {
    const { dir, head } = co();
    gh.setState(releasedOnMac(head));
    fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ ...PKG, description: 'not committed' }));
    const { code, out } = await releaseWin(dir, ...PUBLISH);
    expect(code).toBe(1);
    expect(out).toMatch(/tracked files differ/);
    expect(built).toEqual([]);
  });

  it('stops when GitHub serves another latest.yml than the one checked', async () => {
    const { dir, head } = co();
    gh.setState(releasedOnMac(head, { serve: { manifest: `version: ${VERSION}\n` } }));
    gh.allowPublishing();

    const { code, out } = await releaseWin(dir, ...PUBLISH);

    expect(code).toBe(1);
    expect(out).toContain('the latest.yml GitHub serves is not the one checked');
  });

  it.each<[string, (head: string) => FakeGhState, RegExp]>([
    ['the installer with other bytes', head => releasedOnMac(head, { serve: { digests: { [`Tars-Setup-${VERSION}.exe`]: sha256('other bytes') } } }),
      /GitHub serves Tars-Setup-1\.9\.6\.exe with sha256:[0-9a-f]+, the file built is sha256:/],
    ['its tag on another commit once uploaded', head => releasedOnMac(head, { serveAfterUpload: { target: 'f'.repeat(40) } }),
      /v1\.9\.6 points at f{40}, not at the commit built/],
    ['another release as the latest once uploaded', head => releasedOnMac(head, { serveAfterUpload: { latest: 'v1.9.7' } }),
      /\/releases\/latest is v1\.9\.7, not v1\.9\.6/],
  ])('W3. stops before latest.yml goes up, on GitHub serving %s', async (_what, state, message) => {
    const { dir, head } = co();
    gh.setState(state(head));
    gh.allowPublishing();

    const { code, out } = await releaseWin(dir, ...PUBLISH);

    expect(code).toBe(1);
    expect(out).toMatch(message);
    expect(out).not.toContain('GitHub serves exactly what was built');
    expect(writes().map(args => args.slice(0, 3))).toEqual([['release', 'upload', `v${VERSION}`]]);
    expect(gh.state().releases![`v${VERSION}`].assets.map(a => a.name)).not.toContain('latest.yml');
  });

  it.each<[string, (state: FakeGhState) => void, RegExp]>([
    ['a newer release made the latest', state => {
      state.releases!['v1.9.7'] = { assets: [] };
      state.latest = 'v1.9.7';
    }, /the latest release on acme\/tars is v1\.9\.7, not v1\.9\.6/],
    ['a Windows file added to the release', state => {
      state.releases![`v${VERSION}`].assets.push({ name: 'latest.yml', size: 1, digest: sha256('w') });
    }, /already carries latest\.yml/],
    ['its tag moved to another commit', state => {
      state.serve = { target: 'e'.repeat(40) };
    }, /v1\.9\.6 points at e{40}, not at HEAD/],
  ])('checks GitHub again once built, and uploads nothing when meanwhile %s', async (_what, change, message) => {
    const { dir, head } = co();
    gh.setState(releasedOnMac(head));
    gh.allowPublishing();
    duringBuild = () => {
      const state = gh.state();
      change(state);
      gh.setState(state);
    };

    const { code, out } = await releaseWin(dir, ...PUBLISH);

    expect(code).toBe(1);
    expect(out).toMatch(message);
    expect(built).toHaveLength(1);
    expect(writes()).toEqual([]);
  });

  it('follows an annotated tag to its commit, before the build and after the upload', async () => {
    const onHead = co();
    gh.setState(releasedOnMac(onHead.head, { annotatedTags: true }));
    gh.allowPublishing();
    const passed = await releaseWin(onHead.dir, ...PUBLISH);
    expect(passed.out).toContain('GitHub serves exactly what was built');
    expect(passed.code).toBe(0);
    expect(gh.calls().filter(args => args[0] === 'api' && /\/git\/tags\//.test(args[1])).length).toBeGreaterThanOrEqual(2);

    const elsewhere = co();
    gh.setState(releasedOnMac('d'.repeat(40), { annotatedTags: true }));
    const refused = await releaseWin(elsewhere.dir, ...PUBLISH);
    expect(refused.code).toBe(1);
    expect(refused.out).toMatch(/v1\.9\.6 points at d{40}, not at HEAD/);
  });

  it('says why it stopped, and builds nothing, when npm cannot be found to run the build', async () => {
    const { dir, head } = co();
    gh.setState(releasedOnMac(head));
    gh.allowPublishing();
    const npmCommand = (): never => {
      throw new Error('cannot find npm-cli.js to run npm without a shell: looked at C:\\nowhere');
    };
    for (const argv of [['--dry-run'], PUBLISH]) {
      const { code, out } = await releaseWinWith(dir, argv, { npmCommand });
      expect(code).toBe(1);
      expect(out).toContain('release:win: stopped. cannot find npm-cli.js to run npm without a shell');
    }
    expect(built).toEqual([]);
    expect(writes()).toEqual([]);
  });

  const RECORD = `Tars-Windows-${VERSION}-built.json`;

  it('--publish is the release it always made, --build-only changes nothing of it: the steps, the whole environment and the questions to GitHub', async () => {
    const { dir, head } = co();
    gh.setState(releasedOnMac(head));
    gh.allowPublishing();
    vi.stubEnv('A_SETTING_OF_THE_MACHINE', 'kept');
    const record = path.join(dir, 'release', RECORD);
    fs.mkdirSync(path.dirname(record));
    fs.writeFileSync(record, 'of an earlier --build-only');
    let labels: string[] = [];

    const { code } = await releaseWinWith(dir, PUBLISH, {
      build: async (steps: { args: string[]; label?: string }[], on) => {
        labels = steps.map(s => s.label ?? '');
        await build(steps, on);
      },
    });

    expect(code).toBe(0);
    expect(labels).toEqual([
      'app icon: node scripts/make-app-ico.mjs', 'npm run build:renderer', 'tsc -p electron/tsconfig.json',
      ...MCPS.flatMap((mcp: string) => [`${mcp}: npm install`, `${mcp}: npm run build`]),
      `electron-builder --config ${path.join('build', 'electron-builder-win.json')} --win --x64 --publish never -c.npmRebuild=false`,
    ]);
    expect(built[0].env).toEqual(buildEnv(process.env));
    expect(built[0].env).toHaveProperty('A_SETTING_OF_THE_MACHINE', 'kept');
    expect(fs.readFileSync(record, 'utf8')).toBe('of an earlier --build-only');
    // Asked before the build and again after it, then once each upload is through.
    const asked = ['release view', `api repos/${REPO}/git/ref/tags/v${VERSION}`, `api repos/${REPO}/releases/latest`];
    expect(gh.calls().map(args => args.slice(0, 2).join(' '))).toEqual([
      ...asked, ...asked,
      'release upload', asked[1], 'release view', asked[2],
      'release upload', asked[1], 'release view', 'release download', asked[2],
    ]);
  });

  const PRINT = 'a'.repeat(64);
  const PUBLISHING = 'npm run release:win -- --publish <version>';
  const SENDING = 'npm run release:win -- --publish-built <version> <folder> <fingerprint>';
  it.each([
    [['--build-onyl'], 'unknown option --build-onyl', PUBLISHING],
    [['--dry'], 'unknown option --dry', PUBLISHING],
    [['--n', '3'], 'unknown option --n', PUBLISHING],
    [['--pubilsh', VERSION], 'unknown option --pubilsh', PUBLISHING],
    [['/publish', VERSION], 'unknown option /publish', PUBLISHING],
    [['\u2013publish', VERSION], 'unknown option \u2013publish', PUBLISHING],
    [['publish', VERSION], 'unknown option publish', PUBLISHING],
    [[`--publish=${VERSION}`], `unknown option --publish=${VERSION}`, PUBLISHING],
    [[VERSION], `unknown option ${VERSION}`, PUBLISHING],
    [['received', PRINT], 'unknown option received', PUBLISHING],
    [['--publish'], '--publish takes <version>', PUBLISHING],
    [['--publish', `v${VERSION}`], `v${VERSION} is not a version number`, PUBLISHING],
    [['--publish', VERSION, 'received'], 'a word too many', PUBLISHING],
    [['--publish', '1.9.7'], 'package.json says 1.9.6', `npm run release:win -- --publish ${VERSION}`],
    [['--publish', VERSION, '--dry-run'], 'one option at a time', PUBLISHING],
    [['--dry-run', '--publish', VERSION], 'one option at a time', PUBLISHING],
    [['--build-only', '--publish', VERSION], 'one option at a time', PUBLISHING],
    [['--build-only', '--dry-run'], 'one option at a time', PUBLISHING],
    [['--dry-run', '--dry-run'], 'one option at a time', PUBLISHING],
    [['--build-only', '--publish-built', VERSION, 'received', PRINT], 'one option at a time', SENDING],
    [['--build-only', 'received'], 'a word too many', 'npm run release:win -- --build-only'],
    [['--publish-built'], '--publish-built takes <version> <folder> <fingerprint>', SENDING],
    [['--publish-built', 'received', PRINT], '--publish-built takes <version> <folder> <fingerprint>', SENDING],
    [['--publish-built', VERSION, 'received'], '--publish-built takes <version> <folder> <fingerprint>', SENDING],
    [['--publish-built', 'received', VERSION, PRINT], 'received is not a version number', SENDING],
    [['--publish-built', VERSION, PRINT, 'received'], 'is not the fingerprint', SENDING],
    [['--publish-built', VERSION, 'received', 'abc'], 'is not the fingerprint', SENDING],
    [['--publish-built', '1.9.7', 'my files', PRINT], 'package.json says 1.9.6', `npm run release:win -- --publish-built ${VERSION} "my files" ${PRINT}`],
  ])('M2, M3, M4. refuses %j with the command to type, and nothing is built or sent', async (argv, refusal, command) => {
    const { dir, head } = co();
    gh.setState(releasedOnMac(head));
    gh.allowPublishing();

    const { code, out } = await releaseWin(dir, ...argv);

    expect(built, 'it built').toEqual([]);
    expect(gh.calls(), 'GitHub was asked').toEqual([]);
    expect(out).toContain(refusal);
    expect(`${out}\n`).toContain(`\n  ${command}\n`);
    expect(code).toBe(1);
  });

  it.each([[PUBLISH], [['--publish-built', VERSION, 'received', PRINT]]])('M3. refuses %j when the top entry of the changelog is another version', async (argv) => {
    const { dir } = co();
    const changelog = path.join(dir, 'src', 'data', 'changelog.ts');
    fs.writeFileSync(changelog, fs.readFileSync(changelog, 'utf8').replace(`version: '${VERSION}'`, "version: '1.9.7'"));
    git(dir, 'commit', '-q', '-a', '-m', 'another version on top');
    git(dir, 'push', '-q', 'origin', 'main');
    gh.setState(releasedOnMac(git(dir, 'rev-parse', 'HEAD').trim()));
    gh.allowPublishing();

    const { code, out } = await releaseWin(dir, ...argv);

    expect(built, 'it built').toEqual([]);
    expect(gh.calls(), 'GitHub was asked').toEqual([]);
    expect(out).toContain('src/data/changelog.ts says 1.9.7');
    expect(code).toBe(1);
  });

  it.each([
    ['nothing typed', undefined],
    ['a setting of npm that is no option of ours', 'npm_config_build_from_source'],
  ])('M1. with no option received (%s): builds, records the build, asks GitHub nothing and sends nothing', async (_what, kept) => {
    const { dir, head } = co();
    gh.setState(releasedOnMac(head));
    gh.allowPublishing();
    if (kept) vi.stubEnv(kept, 'true');

    const { code, out } = await releaseWin(dir);

    expect(out).toContain('nothing was sent');
    expect(code).toBe(0);
    expect(built).toHaveLength(1);
    expect(fs.existsSync(path.join(dir, 'release', RECORD))).toBe(true);
    expect(gh.calls()).toEqual([]);
    expect(gh.state()).toEqual(releasedOnMac(head));
  });

  it.each([
    ['--build-only', 'true', [], 'npm run release:win -- --build-only'],
    ['--dry-run', 'true', [], 'npm run release:win -- --dry-run'],
    ['--publish', 'true', [VERSION], PUBLISHING],
    ['--publish', VERSION, [], PUBLISHING],
    ['--publish-built', 'true', [VERSION, 'received', PRINT], SENDING],
    ['--publish-built', VERSION, [], SENDING],
    ['--dry-run', 'true', PUBLISH, 'npm run release:win -- --dry-run'],
    ['--build-only', 'true', PUBLISH, 'npm run release:win -- --build-only'],
    ['--build', 'true', [], PUBLISHING],
    ['--biuld-only', 'true', [], PUBLISHING],
    ['--dry', 'true', [], PUBLISHING],
    ['--pub', 'true', [], PUBLISHING],
    ['--pubilsh', 'true', [], PUBLISHING],
    ['--pubilsh', VERSION, [], PUBLISHING],
    ['--publish-buitl', 'true', [], SENDING],
    ['--buidl-only', 'true', PUBLISH, PUBLISHING],
  ])('L1, L2. %s kept by npm (%s), %j received: refused with the command to type, nothing built nor asked', async (option, value, argv, command) => {
    const { dir, head } = co();
    gh.setState(releasedOnMac(head));
    gh.allowPublishing();
    vi.stubEnv(`npm_config_${option.slice(2).replace('-', '_')}`, value);

    const { code, out } = await releaseWin(dir, ...argv);

    expect(built, 'it built').toEqual([]);
    expect(gh.calls(), 'GitHub was asked').toEqual([]);
    expect(out).toContain(`npm kept ${option} for itself`);
    expect(out).toContain(`\n  ${command}\n`);
    expect(code).toBe(1);
  });

  it('L3. an option received is followed, though npm kept one of the same name too', async () => {
    const { dir, head } = co();
    gh.setState(releasedOnMac(head));
    vi.stubEnv('npm_config_dry_run', 'true');

    const { code, out } = await releaseWin(dir, '--dry-run');

    expect(out).toMatch(/would build for Windows/);
    expect(code).toBe(0);
  });

  // ── Built on one machine, sent from another ──────────────────────────────

  const hex = (bytes: Buffer) => sha256(bytes).slice('sha256:'.length);

  it('--build-only: builds, checks, says the sizes and fingerprints, and sends nothing, with a token and a release there to take the files', async () => {
    const { dir, head } = co();
    gh.setState(releasedOnMac(head));
    gh.allowPublishing();
    const refs = git(dir, 'ls-remote', 'origin');
    process.env.GH_TOKEN = 'a-token-that-could-write';
    process.env.GITHUB_TOKEN = 'a-token-that-could-write';

    const { code, out } = await releaseWin(dir, '--build-only');

    expect(code).toBe(0);
    // gh is not run at all, to write or to read: the machine needs neither gh nor an account.
    expect(gh.calls()).toEqual([]);
    expect(git(dir, 'ls-remote', 'origin')).toBe(refs);
    expect(gh.state()).toEqual(releasedOnMac(head));
    expect(built).toHaveLength(1);
    expect(built[0].env).not.toHaveProperty('GH_TOKEN');
    expect(built[0].env).not.toHaveProperty('GITHUB_TOKEN');

    const release = path.join(dir, 'release');
    const recorded = fs.readFileSync(path.join(release, RECORD));
    const files = Object.fromEntries(WINDOWS_FILES.map(name => {
      const bytes = fs.readFileSync(path.join(release, name));
      return [name, { size: bytes.length, sha256: hex(bytes) }];
    }));
    expect(JSON.parse(recorded.toString())).toEqual({ version: VERSION, commit: head, repo: REPO, files });
    for (const [name, { size, sha256: print }] of Object.entries(files)) expect(out).toContain(`${name}  ${size} bytes  sha256 ${print}`);
    expect(out).toContain(`npm run release:win -- --publish-built ${VERSION} <folder> ${hex(recorded)}`);
  });

  /** A step of the build that takes what it can: the credentials it was handed, its home, gh, a push. */
  const PROBE = `
    const fs = require('fs'), os = require('os'), path = require('path');
    const { spawnSync } = require('child_process');
    const gh = process.platform === 'win32' ? 'gh.exe' : 'gh';
    fs.writeFileSync(process.argv[2], JSON.stringify({
      credentials: Object.keys(process.env).filter(name => process.env[name] === 'a-credential').sort(),
      home: fs.readdirSync(os.homedir()),
      gh: process.env.PATH.split(path.delimiter).map(dir => path.join(dir, gh)).find(file => fs.existsSync(file)),
      upload: spawnSync('gh', ['release', 'upload', 'v0.0.0', 'x']).status,
      push: spawnSync('git', ['push', 'origin', 'HEAD:refs/heads/from-the-build']).status,
    }));
  `;

  it('--build-only: a step of the build finds no token, no account, no gh and no way to push', async () => {
    const { root, dir } = co();
    const onWindows = process.platform === 'win32';
    // The account of whoever builds: a home with a login in it, and a gh that says when it is reached.
    const account = path.join(root, 'account');
    const reached = path.join(root, 'gh-was-reached');
    fs.mkdirSync(path.join(account, 'bin'), { recursive: true });
    fs.writeFileSync(path.join(account, 'bin', onWindows ? 'gh.exe' : 'gh'), `#!/bin/sh\necho reached > '${reached}'\n`, { mode: 0o755 });
    const credentials = ['GH_ENTERPRISE_TOKEN', 'GIT_ASKPASS', 'NODE_AUTH_TOKEN', 'NPM_TOKEN', 'SOME_OTHER_SERVICE', 'SSH_AUTH_SOCK'];
    for (const name of credentials) vi.stubEnv(name, 'a-credential');
    for (const name of ['HOME', 'USERPROFILE', 'APPDATA']) vi.stubEnv(name, account);
    vi.stubEnv('PATH', `${path.join(account, 'bin')}${path.delimiter}${process.env.PATH}`);
    const probe = path.join(root, 'probe.cjs');
    const seen = path.join(root, 'seen.json');
    fs.writeFileSync(probe, PROBE);
    const step = { label: 'a step of the build', cwd: dir, command: process.execPath, args: [probe, seen] };
    const refs = git(dir, 'ls-remote', 'origin');

    const { code } = await releaseWinWith(dir, ['--build-only'], {
      build: async (steps, on) => {
        await build(steps, on);
        await runSteps([step], on);
      },
    });

    expect(code).toBe(0);
    const found = JSON.parse(fs.readFileSync(seen, 'utf8'));
    expect(found.credentials).toEqual([]);
    expect(found.home).not.toContain('bin');
    expect([path.join(account, 'bin'), gh.bin]).not.toContain(path.dirname(found.gh));
    expect(found.upload).not.toBe(0);
    expect(fs.existsSync(reached)).toBe(false);
    expect(found.push).not.toBe(0);
    expect(git(dir, 'ls-remote', 'origin')).toBe(refs);
    // What it was given in their place goes with the build.
    expect(fs.existsSync(found.gh)).toBe(false);

    // The same step, run as a build without the option runs it, does reach all of it: the probe can see.
    await runSteps([step], { env: buildEnv(process.env), log: () => {} });
    const open = JSON.parse(fs.readFileSync(seen, 'utf8'));
    expect(open.credentials).toEqual(credentials);
    expect(open.home).toContain('bin');
    expect(path.dirname(open.gh)).toBe(path.join(account, 'bin'));
    expect(open.push).toBe(0);
    if (!onWindows) expect(fs.existsSync(reached)).toBe(true);
  });

  it('--build-only: a build that fails a check leaves no record, not even an earlier build\'s', async () => {
    const { dir } = co();
    expect((await releaseWin(dir, '--build-only')).code).toBe(0);
    const record = path.join(dir, 'release', RECORD);
    expect(fs.existsSync(record)).toBe(true);
    duringBuild = () => winBuild(path.join(dir, 'release'), VERSION, { noConpty: true });

    const { code, out } = await releaseWin(dir, '--build-only');

    expect(code).toBe(1);
    expect(out).toMatch(/conpty\.dll/);
    expect(fs.existsSync(record)).toBe(false);
  });

  it.each(WINDOWS_FILES)('--build-only: %s changed once it was checked is not recorded', async (name) => {
    const { dir } = co();
    onLine = (line) => { if (line.startsWith('3. ')) fs.writeFileSync(path.join(dir, 'release', name), 'written meanwhile'); };

    const { code, out } = await releaseWin(dir, '--build-only');

    expect(out, 'its checks passed first').toContain('3. artifacts checked');
    expect(out).toContain(`${name} is not the file that was built: build again`);
    expect(code).toBe(1);
    expect(fs.existsSync(path.join(dir, 'release', RECORD))).toBe(false);
  });

  it('--build-only: refuses a HEAD that is not origin/main', async () => {
    const { dir } = co();
    fs.writeFileSync(path.join(dir, 'README.md'), 'not pushed\n');
    git(dir, 'add', '.');
    git(dir, 'commit', '-q', '-m', 'local only');
    const { code, out } = await releaseWin(dir, '--build-only');
    expect(code).toBe(1);
    expect(out).toContain('is not origin/main');
    expect(built).toEqual([]);
  });

  /** A Windows build made with --build-only, received in a folder of its own beside a checkout that never built. */
  async function received() {
    const { root, dir, head } = co();
    gh.setState(releasedOnMac(head));
    gh.allowPublishing();
    expect((await releaseWin(dir, '--build-only')).code).toBe(0);
    const folder = path.join(root, 'received');
    fs.mkdirSync(folder);
    for (const name of [...WINDOWS_FILES, RECORD]) fs.copyFileSync(path.join(dir, 'release', name), path.join(folder, name));
    fs.rmSync(path.join(dir, 'release'), { recursive: true });
    built = [];
    const print = () => hex(fs.readFileSync(path.join(folder, RECORD)));
    return {
      root, dir, head, folder, print,
      /** Writes the record again, as someone who changes the files would. */
      record(change: (record: { version: string; commit: string; repo: string; files: Record<string, { size: number; sha256: string }> }) => void) {
        const record = JSON.parse(fs.readFileSync(path.join(folder, RECORD), 'utf8'));
        change(record);
        fs.writeFileSync(path.join(folder, RECORD), JSON.stringify(record));
      },
    };
  }

  it('--publish-built: sends the four files received, latest.yml last, and builds nothing', async () => {
    const { root, dir, head, folder, print } = await received();
    // The machine that sends does not build: electron is not asked for.
    fs.rmSync(path.join(root, 'node_modules'), { recursive: true });

    const { code, out } = await releaseWin(dir, '--publish-built', VERSION, folder, print());

    expect(out).toContain('GitHub serves exactly what was built');
    expect(code).toBe(0);
    expect(built).toEqual([]);
    const [setup, blockmap, zip, yml] = WINDOWS_FILES;
    expect(writes().flat().filter(arg => arg.startsWith(folder))).toEqual([]);
    expect(writes().map(args => args.map(arg => (path.isAbsolute(arg) ? path.basename(arg) : arg)))).toEqual([
      ['release', 'upload', `v${VERSION}`, setup, blockmap, zip, '--repo', REPO],
      ['release', 'upload', `v${VERSION}`, yml, '--repo', REPO],
    ]);
    expect(gh.state().releases![`v${VERSION}`].target).toBe(head);
  });

  type Received = Awaited<ReturnType<typeof received>>;
  /** Where this account may make one. */
  const LINKS: [string, RegExp][] = cannotSymlink() ? [] : [[WINDOWS_FILES[0], /does not exist as a file/], [RECORD, /no record of a Windows build/]];
  const flip = (file: string) => {
    const bytes = fs.readFileSync(file);
    bytes[bytes.length - 1] ^= 1;
    fs.writeFileSync(file, bytes);
  };
  it.each<[string, (r: Received) => string | void, RegExp]>([
    ...WINDOWS_FILES.flatMap((name): [string, (r: Received) => void, RegExp][] => [
      [`${name} missing`, r => fs.rmSync(path.join(r.folder, name)), /does not exist/],
      [`${name} with one bit changed`, r => flip(path.join(r.folder, name)), /is not the file that was built/],
      [`${name} left out of the record`, r => r.record(record => { delete record.files[name]; }), /cannot be read as the record/],
    ]),
    [`a folder in place of ${WINDOWS_FILES[0]}`, r => {
      fs.rmSync(path.join(r.folder, WINDOWS_FILES[0]));
      fs.mkdirSync(path.join(r.folder, WINDOWS_FILES[0]));
    }, /does not exist as a file/],
    ...LINKS.map(([name, message]): [string, (r: Received) => string, RegExp] => [`a link in place of ${name}`, r => {
      const print = r.print();
      const file = path.join(r.folder, name);
      fs.renameSync(file, `${file}.elsewhere`);
      fs.symlinkSync(`${file}.elsewhere`, file);
      return print;
    }, message]),
    ['no record', r => { const print = r.print(); fs.rmSync(path.join(r.folder, RECORD)); return print; }, /no record of a Windows build/],
    ['a record that is not the one the build printed', r => {
      const print = r.print();
      flip(path.join(r.folder, `Tars-Setup-${VERSION}.exe`));
      r.record(record => { record.files[`Tars-Setup-${VERSION}.exe`].sha256 = hex(fs.readFileSync(path.join(r.folder, `Tars-Setup-${VERSION}.exe`))); });
      return print;
    }, /is not the record the build printed/],
    ['a record that is not JSON', r => fs.writeFileSync(path.join(r.folder, RECORD), 'x'), /cannot be read as the record/],
    ['a record of another version', r => r.record(record => { record.version = '1.9.5'; }), /is of 1\.9\.5, not 1\.9\.6/],
    ['a record of another commit', r => r.record(record => { record.commit = 'f'.repeat(40); }), /was built from fffffff/],
    ['a record of another repository', r => r.record(record => { record.repo = 'someone-else/tars'; }), /was built for someone-else\/tars/],
    ['a latest.yml that is not the installer\'s, recorded as it is', r => {
      const yml = path.join(r.folder, 'latest.yml');
      fs.writeFileSync(yml, fs.readFileSync(yml, 'utf8').replace(/sha512: .*/g, `sha512: ${sha512('other')}`));
      r.record(record => { record.files['latest.yml'] = { size: fs.statSync(yml).size, sha256: hex(fs.readFileSync(yml)) }; });
    }, /sha512 in latest\.yml is not that of/],
    ['a version macOS has not released', () => gh.setState({}), /is not released on acme\/tars/],
    ['a release whose tag is on another commit', () => gh.setState(releasedOnMac('f'.repeat(40))), /points at f{40}, not at HEAD/],
    ['a release that is no longer the latest', r => gh.setState(releasedOnMac(r.head, { latest: 'v1.9.7' })), /the latest release on acme\/tars is v1\.9\.7/],
    ['a release that already carries a Windows file', r => {
      const state = releasedOnMac(r.head);
      state.releases![`v${VERSION}`].assets.push({ name: 'latest.yml', size: 1, digest: sha256('w') });
      gh.setState(state);
    }, /already carries latest\.yml/],
    ['a GitHub it cannot ask', () => gh.setState({ offline: true }), /could not read v1\.9\.6/],
  ])('--publish-built: sends nothing at all with %s', async (_what, breakIt, message) => {
    const r = await received();
    const print = breakIt(r) || r.print();

    const { code, out } = await releaseWin(r.dir, '--publish-built', VERSION, r.folder, print);

    expect(code).toBe(1);
    expect(out).toMatch(message);
    expect(writes()).toEqual([]);
  });

  const CHECKED = '1. checks passed';

  it('--publish-built: sends the files it checked, whatever the folder holds a moment later', async () => {
    const { dir, folder, print } = await received();
    const { files } = JSON.parse(fs.readFileSync(path.join(folder, RECORD), 'utf8'));

    const printed = print();
    onLine = (line) => {
      if (line.startsWith(CHECKED)) for (const name of [...WINDOWS_FILES, RECORD]) fs.writeFileSync(path.join(folder, name), 'changed since');
    };

    const { code } = await releaseWin(dir, '--publish-built', VERSION, folder, printed);

    expect(code).toBe(0);
    expect(windowsServed()).toEqual(Object.fromEntries(WINDOWS_FILES.map(name => [name, `sha256:${files[name].sha256}`])));
  });

  it.each(WINDOWS_FILES)('--publish-built: refuses %s changed in its own copy once it was checked, and leaves no copy behind', async (name) => {
    const { root, dir, folder, print } = await received();
    const tmp = path.join(root, 'tmp');
    fs.mkdirSync(tmp);
    for (const variable of ['TMPDIR', 'TEMP', 'TMP']) vi.stubEnv(variable, tmp);
    let copies: string[] = [];
    onLine = (line) => {
      if (!line.startsWith(CHECKED)) return;
      copies = fs.readdirSync(tmp);
      if (process.platform !== 'win32') expect(fs.statSync(path.join(tmp, copies[0])).mode & 0o077).toBe(0);
      fs.writeFileSync(path.join(tmp, copies[0], name), 'changed since');
    };

    const { code, out } = await releaseWin(dir, '--publish-built', VERSION, folder, print());

    expect(copies).toHaveLength(1);
    expect(code).toBe(1);
    expect(out).toContain(`${name} is not the file that was built`);
    expect(writes()).toEqual([]);
    // The copy goes, however it ended.
    expect(fs.readdirSync(tmp)).toEqual([]);
  });

  const [SETUP, BLOCKMAP, ZIP, YML] = WINDOWS_FILES;
  const cutBefore = (file: string, stays = false): FakeGhState => ({ cut: { call: 'upload', file, when: 'before', stays } });
  it.each<[string, FakeGhState, string]>([
    ['the first file', cutBefore(SETUP), `v${VERSION} on ${REPO} carries none of its Windows files`],
    ['the second file', cutBefore(BLOCKMAP), `already carries ${SETUP}, and not ${BLOCKMAP}, ${ZIP}, ${YML}`],
    ['latest.yml', cutBefore(YML), `already carries ${SETUP}, ${BLOCKMAP}, ${ZIP}, and not ${YML}`],
    ['latest.yml, with GitHub gone', cutBefore(YML, true), `Which of its Windows files are on v${VERSION} is not known`],
    ['the installer read back, before latest.yml', { serve: { digests: { [SETUP]: sha256('other bytes') } } }, `already carries ${SETUP}, ${BLOCKMAP}, ${ZIP}, and not ${YML}`],
    ['latest.yml read back', { serve: { digests: { [YML]: sha256('other bytes') } } }, `latest.yml is on v${VERSION}, and what GitHub serves is not proven to be what was built: do not announce it`],
  ])('--publish-built: stopped at %s, says what is on the release, and what it says to run sends the same files', async (_what, change, said) => {
    const { dir, head, folder, print } = await received();
    gh.setState(releasedOnMac(head, change));
    const { files } = JSON.parse(fs.readFileSync(path.join(folder, RECORD), 'utf8'));

    let last = await releaseWin(dir, '--publish-built', VERSION, folder, print());

    expect(last.code).toBe(1);
    expect(last.out).toContain(said);
    expect(last.out).toContain(`run npm run release:win -- --publish-built ${VERSION} ${folder} ${print()} again`);
    // GitHub back as it should be: a second attempt at most, for the one that could not say what was left.
    gh.setState({ ...gh.state(), offline: false, serve: undefined });
    for (let attempt = 0; attempt < 2 && last.code !== 0; attempt++) {
      follow(last.out);
      last = await releaseWin(dir, '--publish-built', VERSION, folder, print());
    }
    expect(last.out).toContain('GitHub serves exactly what was built');
    expect(last.code).toBe(0);
    expect(windowsServed()).toEqual(Object.fromEntries(WINDOWS_FILES.map(name => [name, `sha256:${files[name].sha256}`])));
    expect(built).toEqual([]);
  });

  it('--publish-built: what else the folder or the record holds is not sent', async () => {
    const { dir, folder, print, record } = await received();
    fs.writeFileSync(path.join(folder, 'another.exe'), 'x');
    record(r => { r.files['another.exe'] = { size: 1, sha256: hex(Buffer.from('x')) }; });
    const { code } = await releaseWin(dir, '--publish-built', VERSION, folder, print());
    expect(code).toBe(0);
    expect(gh.state().releases![`v${VERSION}`].assets.map(a => a.name)).not.toContain('another.exe');
    expect(Object.keys(windowsServed())).toEqual(WINDOWS_FILES);
  });

  it.each(['../Tars.exe', 'sub/Tars.exe', 'sub\\Tars.exe', '/Tars.exe', '.hidden.exe'])('--build-only and --publish-built refuse package.json naming the installer %s', async name => {
    const { root, dir, head } = co();
    gh.setState(releasedOnMac(head));
    gh.allowPublishing();
    const pkg = JSON.parse(fs.readFileSync(path.join(dir, 'package.json'), 'utf8'));
    pkg.build.nsis.artifactName = name;
    fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify(pkg));
    git(dir, 'commit', '-q', '-a', '-m', 'another name');
    git(dir, 'push', '-q', 'origin', 'main');
    for (const argv of [['--build-only'], ['--publish-built', VERSION, root, 'a'.repeat(64)]]) {
      const { code, out } = await releaseWin(dir, ...argv);
      expect(code).toBe(1);
      expect(out).toContain(`package.json names ${name}, which is not a plain file name`);
    }
    expect(built).toEqual([]);
    expect(writes()).toEqual([]);
  });

  it('--publish-built: refuses a checkout that has moved on from the commit built', async () => {
    const { dir, folder, print } = await received();
    fs.writeFileSync(path.join(dir, 'README.md'), 'merged since\n');
    git(dir, 'add', '.');
    git(dir, 'commit', '-q', '-m', 'merged since');
    git(dir, 'push', '-q', 'origin', 'main');
    const { code, out } = await releaseWin(dir, '--publish-built', VERSION, folder, print());
    expect(code).toBe(1);
    expect(out).toMatch(/was built from [0-9a-f]{7}, and HEAD is/);
    expect(writes()).toEqual([]);
  });

  const tag = `v${VERSION}`;
  const windowsServed = () => Object.fromEntries((gh.state().releases?.[tag].assets ?? [])
    .filter(a => WINDOWS_FILES.includes(a.name)).map(a => [a.name, a.digest]));
  /** The sha256 of the four files as the build lays them out. */
  const asBuilt = (dir: string) => Object.fromEntries(WINDOWS_FILES.map(name => [name, sha256(fs.readFileSync(path.join(dir, 'release', name)))]));
  /** The commands a refusal gives, each on a line of its own, run as they are printed. */
  const givenCommands = (out: string) => [...out.matchAll(/^ {2}gh (.+)$/gm)].map(m => m[1].split(' '));
  const follow = (out: string) => { for (const args of givenCommands(out)) execFileSync('gh', args, { stdio: 'pipe' }); };
  function ready(extra: FakeGhState = {}) {
    const { dir, head } = co();
    gh.setState(releasedOnMac(head, extra));
    gh.allowPublishing();
    return { dir, head };
  }
  async function releasesNow(dir: string) {
    const { code, out } = await releaseWin(dir, ...PUBLISH);
    expect(out).toContain('GitHub serves exactly what was built');
    expect(code).toBe(0);
    expect(windowsServed()).toEqual(asBuilt(dir));
  }

  it.each(WINDOWS_FILES)('W1. refuses %s changed once it was checked, and sends nothing', async (name) => {
    const { dir } = ready();
    onLine = (line) => { if (line.startsWith('3. ')) fs.writeFileSync(path.join(dir, 'release', name), 'written meanwhile'); };

    const { code, out } = await releaseWin(dir, ...PUBLISH);

    expect(out, 'its checks passed first').toContain('3. artifacts checked');
    expect(out).toContain(`${name} is not the file that was built: build again`);
    expect(code).toBe(1);
    expect(writes()).toEqual([]);
  });

  it.each(WINDOWS_FILES)('W1. sends %s as it was checked, though release/ changes as the upload starts', async (name) => {
    const { dir } = ready();
    let checked: Record<string, string> = {};
    duringBuild = () => { checked = asBuilt(dir); };
    gh.setState({ ...gh.state(), writeAsUploadStarts: { [path.join(dir, 'release', name)]: 'written meanwhile' } });

    const { code, out } = await releaseWin(dir, ...PUBLISH);

    expect(fs.readFileSync(path.join(dir, 'release', name), 'utf8'), 'the folder did change').toBe('written meanwhile');
    expect(windowsServed()).toEqual(checked);
    expect(out).toContain('GitHub serves exactly what was built');
    expect(code).toBe(0);
  });

  it.each(WINDOWS_FILES)('W2. refuses %s served as release/ is now, not as it was checked', async (name) => {
    const { dir } = ready({ serve: { digests: { [name]: sha256('written meanwhile') } } });
    gh.setState({ ...gh.state(), writeAsUploadStarts: { [path.join(dir, 'release', name)]: 'written meanwhile' } });

    const { code, out } = await releaseWin(dir, ...PUBLISH);

    expect(out).toContain(`GitHub serves ${name} with ${sha256('written meanwhile')}, the file built is sha256:`);
    expect(out).not.toContain('GitHub serves exactly what was built');
    expect(code).toBe(1);
  });

  it('W3. asks GitHub for the three files, the tag and the latest release between the two uploads', async () => {
    const { dir } = ready();

    await releasesNow(dir);

    const calls = gh.calls().map(args => args.join(' '));
    const [first, last] = calls.flatMap((call, i) => (call.startsWith('release upload') ? [i] : []));
    for (const read of [`release view ${tag}`, `api repos/${REPO}/git/ref/tags/${tag}`, `api repos/${REPO}/releases/latest`]) {
      expect(calls.slice(first + 1, last).some(call => call.startsWith(read)), `${read}, between the two`).toBe(true);
    }
  });

  // Each upload's last file sent whole is the case after this one: nothing is missing then.
  const cuts = WINDOWS_FILES.flatMap(file => (['before', 'during', 'after'] as const).map(when => [when, file] as const))
    .filter(([when, file]) => !(when === 'after' && [WINDOWS_FILES[2], WINDOWS_FILES[3]].includes(file)));
  it.each(cuts)('W4, W5. a cut %s %s is sent: what it leaves is said, and the commands given make way for the release', async (when, file) => {
    const { dir } = ready({ cut: { call: 'upload', file, when } });

    const stopped = await releaseWin(dir, ...PUBLISH);

    expect(stopped.code).toBe(1);
    expect(stopped.out).toContain('gh release upload failed: error connecting');
    const left = Object.keys(windowsServed());
    const removals = [...left].reverse().map(name => ['release', 'delete-asset', tag, name, '--repo', REPO, '--yes']);
    expect(givenCommands(stopped.out), 'every file left, latest.yml first').toEqual(removals);
    expect(stopped.out).toContain(left.length ? `already carries ${left.join(', ')}` : `${tag} on ${REPO} carries none of its Windows files`);
    if (left.length) {
      const again = await releaseWin(dir, ...PUBLISH);
      expect(again.code).toBe(1);
      expect(again.out).not.toContain('its Windows build is released');
      expect(givenCommands(again.out)).toEqual(removals);
      follow(stopped.out);
    }
    await releasesNow(dir);
  });

  it.each([WINDOWS_FILES[2], WINDOWS_FILES[3]])('W6. the answer lost once %s is up: it is there, it is compared, and the release goes on', async (file) => {
    const { dir } = ready({ cut: { call: 'upload', file, when: 'after' } });

    await releasesNow(dir);
  });

  it('W4. a network that stays down: what is left is not known, and the next run says it', async () => {
    const { dir } = ready({ cut: { call: 'upload', file: WINDOWS_FILES[1], when: 'after', stays: true } });

    const { code, out } = await releaseWin(dir, ...PUBLISH);

    expect(code).toBe(1);
    expect(out).toContain(`Which of its Windows files are on ${tag} is not known`);
    expect(out).toContain(`run npm run release:win -- --publish ${VERSION} again`);
    expect(givenCommands(out)).toEqual([]);
    gh.setState({ ...gh.state(), offline: false });
    const again = await releaseWin(dir, ...PUBLISH);
    expect(again.out).toContain(`already carries ${WINDOWS_FILES[0]}, ${WINDOWS_FILES[1]}`);
    follow(again.out);
    await releasesNow(dir);
  });

  it('W4. the network down once latest.yml is up: not to be announced, and what to compare', async () => {
    const { dir } = ready();
    onLine = (line) => { if (line.startsWith('4. ')) gh.setState({ ...gh.state(), offline: true }); };

    const { code, out } = await releaseWin(dir, ...PUBLISH);

    expect(code).toBe(1);
    expect(out).toContain('do not announce it');
    expect(givenCommands(out)).toEqual([['release', 'view', tag, '--repo', REPO, '--json', 'targetCommitish,assets']]);
    for (const [name, digest] of Object.entries(asBuilt(dir))) expect(out).toContain(`${name} ${digest}`);
  });

  it.each(WINDOWS_FILES)('W7. says %s gone once checked takes another build, and names no private folder', async (name) => {
    const { dir } = ready();
    onLine = (line) => { if (line.startsWith('3. ')) fs.rmSync(path.join(dir, 'release', name)); };

    const { code, out } = await releaseWin(dir, ...PUBLISH);

    expect(code).toBe(1);
    expect(out).toContain(`release:win: stopped. ${name} does not exist in release/: build again`);
    expect(out).not.toContain('tars-release-sent-');
    expect(writes()).toEqual([]);
  });

  it.skipIf(process.platform === 'win32').each(WINDOWS_FILES)('W7. a link in place of %s, to the same bytes, is not the file built', async (name) => {
    const { dir } = ready();
    onLine = (line) => {
      if (!line.startsWith('3. ')) return;
      const file = path.join(dir, 'release', name);
      fs.renameSync(file, `${file}.elsewhere`);
      fs.symlinkSync(`${file}.elsewhere`, file);
    };

    const { code, out } = await releaseWin(dir, ...PUBLISH);

    expect(code).toBe(1);
    expect(out).toContain(`${name} is a link, not the file that was built: build again`);
    expect(writes()).toEqual([]);
  });

  it('W7. leaves no folder behind, and prints no token gh printed', async () => {
    const own = fs.mkdtempSync(path.join(os.tmpdir(), 'tars-release-tmp-'));
    // Made up, and put together here so that no scan of the repository takes it for a real one.
    const token = ['ghp', 'a1B2'.repeat(9)].join('_');
    const saved = ['TMPDIR', 'TMP', 'TEMP'].map(name => [name, process.env[name]] as const);
    const states: FakeGhState[] = [
      {},
      { cut: { call: 'upload', file: WINDOWS_FILES[0], when: 'before', says: `HTTP 401: Bad credentials for ${token}` } },
      { serve: { manifest: `version: ${VERSION}\n` } },
    ];
    const made = states.map(state => ({ state, ...co() }));
    for (const [name] of saved) process.env[name] = own;
    try {
      for (const { state, dir, head } of made) {
        gh.setState(releasedOnMac(head, state));
        gh.allowPublishing();
        const { out } = await releaseWin(dir, ...PUBLISH);
        if (state.cut) expect(out).toContain('gh release upload failed: HTTP 401');
        expect(out).not.toContain(token.slice(4, 20));
        expect(fs.readdirSync(own).filter(name => /^tars-release-/.test(name))).toEqual([]);
      }
    } finally {
      for (const [name, value] of saved) {
        if (value === undefined) delete process.env[name];
        else process.env[name] = value;
      }
      fs.rmSync(own, { recursive: true, force: true });
    }
  });
});

import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { createHash } from 'node:crypto';

/**
 * A stand-in for gh, first on the PATH, so the release scripts can be driven
 * without the network and without ever reaching the real repository.
 *
 * It answers the calls the scripts make the way gh 2.88 does, measured on
 * 16/09: a missing release is `release not found` with exit 1, an outage is
 * `error connecting to ...` with the same exit 1, and a missing tag through
 * `gh api` is `gh: Not Found (HTTP 404)`. Anything else is refused with exit 99
 * and written to the log like every call, and so are `release create` and
 * `release upload` unless the test has called `allowPublishing()`: a test
 * publishes because it says so by name, never because of a state it copied
 * from another test. An upload over an asset already there is refused as gh
 * refuses it without --clobber, before anything is sent.
 *
 * A release is made as gh makes it (cli/cli pkg/cmd/release/create/create.go): a draft, the files sent into it, then,
 * without --draft, its publication; when a file does not go through, gh deletes the draft it was not asked for, if it
 * still can. A draft makes no tag, is found by its tag's name all the same, and `release edit --draft=false`
 * publishes it. `cut` stops any of it before, during or after a file, or around the whole call.
 *
 * It also answers `repo set-default --view` and `repo set-default <slug>`, so
 * a checkout's default repository can be driven without the network.
 */

/** `state` is `uploaded` unless given: GitHub lists an asset whose upload has not finished as `open`. */
export type FakeAsset = { name: string; size: number; digest: string | null; state?: string };
export type FakeRelease = {
  assets: FakeAsset[];
  /** The commit its tag points at. `release create` records its `--target`. */
  target?: string;
  title?: string;
  notes?: string;
  /** Written on GitHub and shown to nobody yet. */
  draft?: boolean;
};
export type FakeGhState = {
  /** Every call fails as gh does with no network. */
  offline?: boolean;
  /** Per tag, a failure that is neither "not found" nor an outage. */
  failFor?: Record<string, string>;
  releases?: Record<string, FakeRelease>;
  /**
   * The network goes, once: around the sending of `file`, or around the whole call without one. `during`, GitHub lists
   * the file and does not have it. `stays`: every call after it fails too. `says`: what gh prints instead of an outage.
   */
  cut?: { call: 'create' | 'upload' | 'edit'; file?: string; when: 'before' | 'during' | 'after'; stays?: boolean; says?: string };
  /** The commit GitHub gives as a draft's, instead of the one it was made for. */
  retarget?: string;
  /** Files written as `release upload` starts, before it reads what it sends. */
  writeAsUploadStarts?: Record<string, string>;
  /** Files written as `release create` starts, before it reads what it sends: a folder that changes under an upload. */
  writeAsCreateStarts?: Record<string, string>;
  /** Tags that exist with no release. */
  tags?: string[];
  latest?: string;
  /**
   * What GitHub serves instead of what it was sent: the commit every tag points
   * at, the digest of an asset by name, the bytes of a downloaded
   * latest-mac.yml or latest.yml, the tag of /releases/latest.
   */
  serve?: { target?: string; digests?: Record<string, string>; manifest?: string; latest?: string };
  /**
   * What `serve` becomes once the first `release upload` has gone through: a
   * GitHub that changes under a release between its upload and its read-back.
   */
  serveAfterUpload?: { target?: string; digests?: Record<string, string>; manifest?: string; latest?: string };
  /** What `serve` becomes once a version is public. */
  serveAfterPublish?: { target?: string; digests?: Record<string, string>; manifest?: string; latest?: string };
  /** Every tag is an annotated tag object, which `git/tags/<sha>` resolves to its commit. */
  annotatedTags?: boolean;
  /** The default repository `repo set-default --view` reports; absent: none is set. */
  defaultRepo?: string | null;
  /** `repo set-default` never answers in a test's time (a minute): when asked for the default (`view`), or to set it. */
  hang?: 'view' | 'set';
};

const SCRIPT = `
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const args = process.argv.slice(2);
fs.appendFileSync(process.env.FAKE_GH_LOG, JSON.stringify(args) + '\\n');
const home = path.dirname(process.env.FAKE_GH_STATE);
const state = JSON.parse(fs.readFileSync(process.env.FAKE_GH_STATE, 'utf8'));
const serve = state.serve || {};
const fail = (text, code) => { process.stderr.write(text + '\\n'); process.exit(code); };
const outage = () => fail('error connecting to api.github.com\\ncheck your internet connection or https://githubstatus.com', 1);
const option = name => { const i = args.indexOf(name); return i === -1 ? undefined : args[i + 1]; };
const [cmd, sub] = args;
const save = () => fs.writeFileSync(process.env.FAKE_GH_STATE, JSON.stringify(state));
const mayPublish = () => { if (!fs.existsSync(path.join(home, 'publishing-allowed'))) fail('fake gh: this test did not allow publishing: ' + args.join(' '), 99); };
const cutAt = (when, file) => !!state.cut && state.cut.call === sub && state.cut.when === when && state.cut.file === file;
const cutNow = () => {
  const { stays, says } = state.cut;
  delete state.cut;
  if (stays) state.offline = true;
  save();
  if (says) fail(says, 1);
  outage();
};
const filesGiven = () => {
  const files = [];
  for (let i = 3; i < args.length && !args[i].startsWith('--'); i++) files.push(args[i]);
  return files;
};
/** Sends each file into the release, or stops where the network goes: \`undo\` is what gh does about it when it still can. */
const send = (release, files, undo) => {
  const uploads = path.join(home, 'uploads', args[2]);
  fs.mkdirSync(uploads, { recursive: true });
  for (const file of files) {
    const name = path.basename(file);
    const stop = () => { if (undo && !state.cut.stays) undo(); cutNow(); };
    if (cutAt('before', name)) stop();
    release.assets = release.assets.filter(a => a.name !== name);
    if (cutAt('during', name)) { release.assets.push({ name, size: 0, digest: null, state: 'open' }); stop(); }
    const bytes = fs.readFileSync(file);
    fs.writeFileSync(path.join(uploads, name), bytes);
    release.assets.push({ name, size: bytes.length, digest: 'sha256:' + crypto.createHash('sha256').update(bytes).digest('hex'), state: 'uploaded' });
    if (cutAt('after', name)) stop();
  }
};
const publish = tag => {
  state.releases[tag].draft = false;
  if (args.includes('--latest')) state.latest = tag;
  if (state.serveAfterPublish) { state.serve = state.serveAfterPublish; delete state.serveAfterPublish; }
};
if (cmd === 'repo' && sub === 'set-default') {
  if (state.offline) outage();
  if (state.hang === (args.includes('--view') ? 'view' : 'set')) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 60000);
  if (args.includes('--view')) {
    if (state.defaultRepo) { process.stdout.write(state.defaultRepo + '\\n'); process.exit(0); }
    process.stderr.write('no default repository set\\n');
    process.exit(0);
  }
  const slug = args[2];
  if (!slug || slug.startsWith('-')) fail('fake gh: set-default needs a repository', 2);
  state.defaultRepo = slug;
  fs.writeFileSync(process.env.FAKE_GH_STATE, JSON.stringify(state));
  process.exit(0);
}
if (cmd === 'release' && sub === 'view') {
  const tag = args[2];
  if (state.offline) outage();
  if (state.failFor && state.failFor[tag]) fail(state.failFor[tag], 1);
  const release = state.releases && state.releases[tag];
  if (!release) fail('release not found', 1);
  const served = a => (serve.digests && serve.digests[a.name] ? { digest: serve.digests[a.name] } : {});
  const known = {
    tagName: tag, isDraft: release.draft === true, targetCommitish: state.retarget || release.target || 'main',
    assets: release.assets.map(a => Object.assign({ state: 'uploaded' }, a, served(a))),
  };
  const asked = (option('--json') || '').split(',');
  const unknown = asked.find(field => !(field in known));
  if (unknown !== undefined) fail('Unknown JSON field: "' + unknown + '"', 1);
  process.stdout.write(JSON.stringify(Object.fromEntries(asked.map(field => [field, known[field]]))));
  process.exit(0);
}
if (cmd === 'release' && sub === 'list') {
  if (state.offline) outage();
  process.stdout.write(JSON.stringify(Object.entries(state.releases || {}).map(([tagName, r]) => ({ tagName, isDraft: r.draft === true }))));
  process.exit(0);
}
if (cmd === 'release' && sub === 'create') {
  mayPublish();
  if (state.offline) outage();
  const tag = args[2];
  state.releases = state.releases || {};
  if (state.releases[tag] && !state.releases[tag].draft) fail('a release with the same tag name already exists: ' + tag, 1);
  if (cutAt('before')) cutNow();
  for (const [file, content] of Object.entries(state.writeAsCreateStarts || {})) fs.writeFileSync(file, content);
  state.releases[tag] = { assets: [], target: option('--target'), title: option('--title'), notes: fs.readFileSync(option('--notes-file'), 'utf8'), draft: true };
  const asDraft = args.includes('--draft');
  send(state.releases[tag], filesGiven(), asDraft ? undefined : () => { delete state.releases[tag]; });
  if (!asDraft) publish(tag);
  if (cutAt('after')) cutNow();
  save();
  process.stdout.write('https://github.com/' + option('--repo') + '/releases/tag/' + tag + '\\n');
  process.exit(0);
}
if (cmd === 'release' && sub === 'edit') {
  mayPublish();
  if (state.offline) outage();
  const tag = args[2];
  if (!(state.releases && state.releases[tag])) fail('release not found', 1);
  if (cutAt('before')) cutNow();
  if (args.includes('--draft=false')) publish(tag);
  else if (args.includes('--latest')) { state.latest = tag; if (state.serve) delete state.serve.latest; }
  if (cutAt('after')) cutNow();
  save();
  process.exit(0);
}
if (cmd === 'release' && (sub === 'delete' || sub === 'delete-asset')) {
  mayPublish();
  if (state.offline) outage();
  const tag = args[2];
  const release = state.releases && state.releases[tag];
  if (!release) fail('release not found', 1);
  if (!args.includes('--yes')) fail('--yes required when not running interactively', 1);
  if (sub === 'delete-asset') {
    if (!release.assets.some(a => a.name === args[3])) fail('asset ' + args[3] + ' not found in release ' + tag, 1);
    release.assets = release.assets.filter(a => a.name !== args[3]);
  } else {
    const cleanup = args.includes('--cleanup-tag');
    delete state.releases[tag];
    delete state.serve;
    if (state.latest === tag) delete state.latest;
    // The tag of a version that was public stays unless it is asked for too; a draft has none to delete.
    if (!release.draft && !cleanup) state.tags = [...(state.tags || []), tag];
    if (release.draft && cleanup) { save(); fail('HTTP 422: Reference does not exist', 1); }
  }
  save();
  process.exit(0);
}
if (cmd === 'release' && sub === 'upload') {
  mayPublish();
  if (state.offline) outage();
  const release = state.releases && state.releases[args[2]];
  if (!release) fail('release not found', 1);
  const files = filesGiven();
  const dupes = files.map(file => path.basename(file)).filter(name => release.assets.some(a => a.name === name));
  if (dupes.length && !args.includes('--clobber')) fail('asset under the same name already exists: [' + dupes.join(' ') + ']', 1);
  for (const [file, content] of Object.entries(state.writeAsUploadStarts || {})) fs.writeFileSync(file, content);
  send(release, files);
  if (state.serveAfterUpload) {
    state.serve = state.serveAfterUpload;
    delete state.serveAfterUpload;
  }
  save();
  process.exit(0);
}
if (cmd === 'release' && sub === 'download') {
  const tag = args[2];
  if (state.offline) outage();
  if (!(state.releases && state.releases[tag])) fail('release not found', 1);
  const name = option('--pattern');
  const uploaded = path.join(home, 'uploads', tag, name);
  if (!fs.existsSync(uploaded)) fail('no assets match the file pattern', 1);
  const bytes = (name === 'latest-mac.yml' || name === 'latest.yml') && typeof serve.manifest === 'string' ? serve.manifest : fs.readFileSync(uploaded);
  fs.writeFileSync(path.join(option('--dir'), name), bytes);
  process.exit(0);
}
if (cmd === 'api') {
  if (state.offline) outage();
  const ref = /^repos\\/[^/]+\\/[^/]+\\/git\\/ref\\/tags\\/(.+)$/.exec(args[1] || '');
  if (ref) {
    const release = state.releases && state.releases[ref[1]];
    if ((state.tags || []).includes(ref[1]) || (release && !release.draft)) {
      const commit = serve.target || (release && release.target) || '0'.repeat(40);
      const object = state.annotatedTags ? { type: 'tag', sha: 'tag-object-of-' + commit } : { type: 'commit', sha: commit };
      process.stdout.write(JSON.stringify({ object }));
      process.exit(0);
    }
    fail('gh: Not Found (HTTP 404)', 1);
  }
  const tagObject = /^repos\\/[^/]+\\/[^/]+\\/git\\/tags\\/tag-object-of-(.+)$/.exec(args[1] || '');
  if (tagObject && state.annotatedTags) {
    process.stdout.write(JSON.stringify({ object: { type: 'commit', sha: tagObject[1] } }));
    process.exit(0);
  }
  if (/^repos\\/[^/]+\\/[^/]+\\/releases\\/latest$/.test(args[1] || '')) {
    process.stdout.write(JSON.stringify({ tag_name: serve.latest || state.latest }));
    process.exit(0);
  }
}
fail('fake gh: not a call these scripts may make here: ' + args.join(' '), 99);
`;

/**
 * Windows: execFile('gh') runs gh.com or gh.exe, never a file named `gh`, so a
 * script with a shebang is invisible there and the real gh.exe answered in the
 * fake's place. The fake is node itself under the name gh.exe (a hard link, so
 * no copy), and NODE_OPTIONS preloads the script below into it. Node takes gh's
 * first argument for a script path and resolves it against the cwd before the
 * preload runs; the preload gives it back as gh received it. Every other node
 * the tests start loads the preload too and returns at once.
 */
const WINDOWS_PRELOAD = `
const { basename, relative } = require('path');
if (basename(process.execPath).toLowerCase() === 'gh.exe') {
  const first = process.argv[1];
  const asGiven = first === undefined ? [] : [first.startsWith('-') ? first : relative(process.cwd(), first)];
  process.argv = [process.execPath, __filename, ...asGiven, ...process.argv.slice(2)];
  (function () {
${SCRIPT}
  })();
}
`;

function isFile(candidate: string): boolean {
  try {
    return fs.statSync(candidate).isFile();
  } catch {
    return false;
  }
}

/**
 * The gh that execFile('gh') would run from this process with this PATH, or
 * undefined for none. libuv's search on Windows: the cwd, then each PATH entry,
 * trying gh.com and then gh.exe. execvp's elsewhere: the first executable `gh`
 * on the PATH.
 */
function resolveGh(searchPath: string): string | undefined {
  const dirs = searchPath.split(path.delimiter).filter(Boolean);
  if (process.platform === 'win32') {
    for (const dir of [process.cwd(), ...dirs]) {
      for (const ext of ['.com', '.exe']) {
        const candidate = path.join(dir, `gh${ext}`);
        if (isFile(candidate)) return candidate;
      }
    }
    return undefined;
  }
  for (const dir of dirs) {
    const candidate = path.join(dir, 'gh');
    try {
      fs.accessSync(candidate, fs.constants.X_OK);
      if (isFile(candidate)) return candidate;
    } catch {
      // Not there, or not executable: execvp goes on to the next entry too.
    }
  }
  return undefined;
}

export type FakeGh = {
  /** The folder the fake gh lives in, put first on the PATH by install(). */
  readonly bin: string;
  /**
   * Put the fake first on the PATH for everything this process starts. Throws,
   * and changes nothing, when the gh that PATH would run is not this fake.
   */
  install(): void;
  /** Put the PATH back as it was, and remove the fake's folder: read state() and calls() before. */
  uninstall(): void;
  setState(state: FakeGhState): void;
  /** What the fake GitHub holds now, with what `release create` added to it. */
  state(): FakeGhState;
  /** Let `release create` publish into this fake. Without it, it exits 99. */
  allowPublishing(): void;
  /** Every argv gh was called with, in order. */
  calls(): string[][];
};

export function fakeGh(state: FakeGhState = {}): FakeGh {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tars-fake-gh-'));
  const bin = path.join(dir, 'bin');
  fs.mkdirSync(bin);
  const onWindows = process.platform === 'win32';
  const gh = path.join(bin, onWindows ? 'gh.exe' : 'gh');
  const preload = path.join(dir, 'gh-preload.cjs');
  if (onWindows) {
    try {
      fs.linkSync(process.execPath, gh);
    } catch {
      // Another volume, or a file system without hard links.
      fs.copyFileSync(process.execPath, gh);
    }
    fs.writeFileSync(preload, WINDOWS_PRELOAD);
  } else {
    fs.writeFileSync(gh, `#!${process.execPath}\n${SCRIPT}`, { mode: 0o755 });
  }
  const stateFile = path.join(dir, 'state.json');
  const logFile = path.join(dir, 'calls.log');
  fs.writeFileSync(stateFile, JSON.stringify(state));
  fs.writeFileSync(logFile, '');

  const saved: Record<string, string | undefined> = {};
  return {
    bin,
    install() {
      const searchPath = `${bin}${path.delimiter}${process.env.PATH ?? ''}`;
      const found = resolveGh(searchPath);
      const same = (a: string, b: string) => (onWindows ? a.toLowerCase() === b.toLowerCase() : a === b);
      if (found === undefined || !same(path.resolve(found), path.resolve(gh))) {
        throw new Error(`fake gh: the gh this PATH runs is ${found ?? 'none'}, which is not the fake ${gh}. `
          + 'Refused before any script could run it.');
      }
      const keys = ['PATH', 'FAKE_GH_STATE', 'FAKE_GH_LOG', 'GH_CONFIG_DIR', 'GH_TOKEN', 'GITHUB_TOKEN'];
      if (onWindows) keys.push('NODE_OPTIONS');
      for (const key of keys) saved[key] = process.env[key];
      process.env.PATH = searchPath;
      if (onWindows) {
        // Forward slashes: NODE_OPTIONS reads a backslash inside quotes as an escape.
        const option = `--require "${preload.replace(/\\/g, '/')}"`;
        process.env.NODE_OPTIONS = process.env.NODE_OPTIONS ? `${process.env.NODE_OPTIONS} ${option}` : option;
      }
      process.env.FAKE_GH_STATE = stateFile;
      process.env.FAKE_GH_LOG = logFile;
      // Should a real gh ever run in its place, it finds no account to act as:
      // with an empty config directory and no token, gh says it is not logged in.
      process.env.GH_CONFIG_DIR = path.join(dir, 'no-gh-config');
      delete process.env.GH_TOKEN;
      delete process.env.GITHUB_TOKEN;
    },
    uninstall() {
      for (const [key, value] of Object.entries(saved)) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
      // The fake's folder with it (on Windows, a hard link or a copy of node):
      // nothing a test made is left in the temp dir. Windows may still hold
      // gh.exe a moment after the last run of it has exited: EBUSY on CI's
      // windows-latest. Linear backoff, 11 s at most.
      fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
    },
    setState(next) {
      fs.writeFileSync(stateFile, JSON.stringify(next));
    },
    state() {
      return JSON.parse(fs.readFileSync(stateFile, 'utf8'));
    },
    allowPublishing() {
      fs.writeFileSync(path.join(dir, 'publishing-allowed'), '');
    },
    calls() {
      return fs.readFileSync(logFile, 'utf8').split('\n').filter(Boolean).map(line => JSON.parse(line));
    },
  };
}

export const sha256 = (content: string | Buffer) => `sha256:${createHash('sha256').update(content).digest('hex')}`;

/** The assets GitHub would list for a version whose dmg and zip hold `content`. */
export function publishedAssets(version: string, content = 'x', extra: FakeAsset[] = []): FakeAsset[] {
  return [
    { name: `Tars-${version}-arm64.dmg`, size: Buffer.byteLength(content), digest: sha256(content) },
    { name: `Tars-${version}-arm64-mac.zip`, size: Buffer.byteLength(content), digest: sha256(content) },
    ...extra,
  ];
}

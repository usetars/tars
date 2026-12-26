/**
 * What `npm run release` and `npm run release:win` share, so that a release sends
 * exactly the files that were built and checked, on both platforms:
 *
 *   - the sha256 of each file, taken when the build ended, is what everything
 *     after is compared with;
 *   - what is sent is a copy in a folder only this run writes in, compared
 *     first, and that folder always goes;
 *   - what GitHub holds is compared with those same sha256;
 *   - a refusal says what is on GitHub by then, and the exact next step;
 *   - no token goes out in what is printed;
 *   - an option npm kept for itself stops the release before anything starts.
 *
 * A file built is a plain file: a link in its place is refused, whatever it
 * leads to.
 *
 * Tested through both scripts, in __tests__/scripts/release.test.ts and
 * __tests__/scripts/release-win.test.ts.
 */
import { constants, copyFileSync, lstatSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { Refusal } from './mac-signing.mjs';
import { run, sha256Of } from './prune-releases.mjs';

export const firstLine = text => text.trim().split('\n')[0] ?? '';

/** `text` with every token in it hidden: GitHub's forms, a bearer, a password in a URL, and the ones gh is given. */
export function withoutTokens(text) {
  let shown = String(text)
    .replace(/\b(?:gh[a-z]_|github_pat_)\w+/g, '***')
    .replace(/\b(bearer|authorization: *\w+) +[^\s'"]+/gi, '$1 ***')
    .replace(/(\w+:\/\/)[^\s/@]+@/g, '$1***@');
  for (const name of ['GH_TOKEN', 'GITHUB_TOKEN', 'GH_ENTERPRISE_TOKEN', 'GITHUB_ENTERPRISE_TOKEN']) {
    const value = process.env[name];
    if (value && value.length >= 8) shown = shown.replaceAll(value, '***');
  }
  return shown;
}

/**
 * Refuses when npm took one of the script's options for its own. Without the two dashes (`npm run release --build-only`),
 * or when a shell drops them, npm passes nothing on and only sets npm_config_build_only: the script would see no option,
 * which is the whole release. `usages` are the options as they are typed, with what each takes.
 */
export function refuseKeptByNpm({ argv, usages, npmRun, script }) {
  for (const usage of usages) {
    const option = usage.split(' ')[0];
    const kept = process.env[`npm_config_${option.slice(2).replaceAll('-', '_')}`];
    if (kept === undefined || argv.includes(option)) continue;
    throw new Refusal(`npm kept ${option} for itself, so this would have been another run than the one asked for. Nothing was started. Type the two dashes before it:`
      + `\n  ${npmRun} -- ${usage}\nor, where the shell drops them:\n  node ${script} ${usage}`);
  }
}

/** gh's answer as JSON, or a Refusal. */
export async function ghJson(args) {
  const r = await run('gh', args);
  if (r.missing) throw new Refusal('gh is not installed');
  if (r.code !== 0) throw new Refusal(`gh ${args.slice(0, 2).join(' ')} failed: ${firstLine(r.stderr)}`);
  try {
    return JSON.parse(r.stdout);
  } catch {
    throw new Refusal(`gh ${args.slice(0, 2).join(' ')} did not answer with JSON`);
  }
}

/** The commit a tag points at, through an annotated tag object if it is one. */
export async function tagTarget(repo, tag) {
  const ref = await ghJson(['api', `repos/${repo}/git/ref/tags/${tag}`]);
  let target = ref.object?.sha;
  if (ref.object?.type === 'tag') target = (await ghJson(['api', `repos/${repo}/git/tags/${target}`])).object?.sha;
  return target;
}

/** Whether the tag is on GitHub. No answer is a refusal, never a no. */
export async function tagExists(repo, tag) {
  const r = await run('gh', ['api', `repos/${repo}/git/ref/tags/${tag}`]);
  if (r.code === 0) return true;
  if (/HTTP 404/.test(r.stderr)) return false;
  throw new Refusal(`could not check whether the tag ${tag} exists on ${repo}: ${firstLine(r.stderr)}`);
}

// ── What is sent ──────────────────────────────────────────────────────────

/** The sha256 of a file built, which is a plain file in release/. */
async function fingerprint(file) {
  const name = basename(file);
  let found;
  try {
    found = lstatSync(file);
  } catch {
    throw new Refusal(`${name} does not exist in release/: build again`);
  }
  if (found.isSymbolicLink()) throw new Refusal(`${name} is a link, not the file that was built: build again`);
  if (!found.isFile()) throw new Refusal(`${name} is not a file: build again`);
  return `sha256:${await sha256Of(file)}`;
}

/** The fingerprints of these files, by name. */
export async function fingerprints(paths) {
  const found = {};
  for (const file of paths) found[basename(file)] = await fingerprint(file);
  return found;
}

/** The paths in `dir` of the files built, once each is proven to be the one of `files`, the fingerprints by name. */
export async function theFilesBuilt({ dir, files }) {
  const paths = Object.keys(files).map(name => join(dir, name));
  for (const file of paths) {
    if (files[basename(file)] !== await fingerprint(file)) throw new Refusal(`${basename(file)} is not the file that was built: build again`);
  }
  return paths;
}

/**
 * Gives `send` copies of the files built, each proven to be the one of `files`, and the folder they are in, which goes
 * whatever happens. What is compared is what is sent: another build may write in release/ meanwhile, and nothing else
 * writes in that folder. Clones on APFS, which take no room.
 */
export async function withCopies({ dir, files }, send) {
  const own = mkdtempSync(join(tmpdir(), 'tars-release-sent-'));
  try {
    for (const name of Object.keys(files)) {
      // Looked at where it was built: a copy of what a link leads to is a plain file.
      const from = join(dir, name);
      await fingerprint(from);
      copyFileSync(from, join(own, name), constants.COPYFILE_FICLONE);
    }
    return await send(await theFilesBuilt({ dir: own, files }), own);
  } finally {
    rmSync(own, { recursive: true, force: true });
  }
}

// ── What GitHub holds ─────────────────────────────────────────────────────

/** A Refusal about what GitHub answered, `why`: `files`, it is not what was built; `latest`, it is, and is not the latest. */
const answered = (why, message) => Object.assign(new Refusal(message), { why });

/**
 * Compares what GitHub holds of `files` with their fingerprints, `manifest` among them downloaded too. GitHub may take
 * a few seconds to give the digest of a file just sent. Returns the release as GitHub gives it.
 */
export async function compareAssets({ repo, tag, files, manifest }) {
  let release;
  const heldOf = name => release.assets?.find(a => a?.name === name && a.state === 'uploaded')?.digest;
  for (let attempt = 0; attempt < 5; attempt++) {
    if (attempt) await new Promise(r => setTimeout(r, 2000));
    release = await ghJson(['release', 'view', tag, '--repo', repo, '--json', 'isDraft,targetCommitish,assets']);
    if (Object.keys(files).every(heldOf)) break;
  }
  for (const [name, built] of Object.entries(files)) {
    const held = heldOf(name);
    if (held !== built) throw answered('files', `GitHub serves ${name} with ${held ?? 'no digest'}, the file built is ${built}`);
  }
  if (!manifest) return release;
  const dir = mkdtempSync(join(tmpdir(), 'tars-release-served-'));
  try {
    const got = await run('gh', ['release', 'download', tag, '--repo', repo, '--pattern', manifest, '--dir', dir]);
    if (got.code !== 0) throw new Refusal(`gh release download failed: ${firstLine(got.stderr)}`);
    if (`sha256:${await sha256Of(join(dir, manifest))}` !== files[manifest]) {
      throw answered('files', `the ${manifest} GitHub serves is not the one checked`);
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
  return release;
}

/** What GitHub serves of a public version, against what was built: its tag on that commit, `files`, and the latest release. */
export async function readBack({ repo, tag, head, files, manifest }) {
  const target = await tagTarget(repo, tag);
  if (target !== head) throw answered('files', `${tag} points at ${target}, not at the commit built ${head}`);
  await compareAssets({ repo, tag, files, manifest });
  const latest = await ghJson(['api', `repos/${repo}/releases/latest`]);
  if (latest.tag_name !== tag) throw answered('latest', `/releases/latest is ${latest.tag_name}, not ${tag}`);
}

/** What is on GitHub under this tag: `none`, `draft`, `public`, or `unknown` when it does not answer. */
export async function whatIsThere({ repo, tag }) {
  const r = await run('gh', ['release', 'view', tag, '--repo', repo, '--json', 'isDraft,assets']);
  if (r.code !== 0) return { state: /release not found/i.test(r.stderr) ? 'none' : 'unknown', reason: r.missing ? 'gh is not installed' : firstLine(r.stderr) };
  try {
    const { isDraft, assets } = JSON.parse(r.stdout);
    if (typeof isDraft !== 'boolean' || !Array.isArray(assets)) throw new Error('not a release');
    return { state: isDraft ? 'draft' : 'public', assets };
  } catch {
    return { state: 'unknown', reason: 'gh release view did not answer with a release' };
  }
}

// ── The next step ─────────────────────────────────────────────────────────

/** Commands to run as they are, each on a line of its own. */
export const commands = (...lines) => lines.map(line => `\n  gh ${line}`).join('');

/** How to see what GitHub serves of a public version. */
export const lookAt = ({ repo, tag }) => commands(`release view ${tag} --repo ${repo} --json targetCommitish,assets`);

/** What to compare by hand when GitHub stopped answering. */
export const compareByHand = ({ repo, tag, head, files }) =>
  `Once GitHub answers, compare what it serves with what was built, from ${head}:${lookAt({ repo, tag })}`
  + Object.entries(files).map(([name, built]) => `\n    ${name} ${built}`).join('');

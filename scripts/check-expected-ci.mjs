#!/usr/bin/env node
/**
 * No commit that expects a red CI at the head of what is merged.
 *
 * A line `Expected-CI: red` in a commit's message marks a witness: a commit
 * made to show a check turn red. The CI watch says nothing of it while its pull
 * request is a draft. This check, played at each gate on the exact head, keeps
 * it out of a merge.
 *
 * The line is read by the CI watch's own rule, EXPECTED_LINE, taken from its
 * source (electron/services/ci-watch.ts): the two cannot differ.
 *
 *   node scripts/check-expected-ci.mjs                    the last commit here
 *   node scripts/check-expected-ci.mjs --commit <commit>  that one
 *   node scripts/check-expected-ci.mjs --message <file>   where the tree is a
 *     copy with no repository: the commit and its message, saved where the
 *     repository is by `git log -1 --format=%H%n%B <head> > <file>`
 *
 * It prints the commit it read, to compare with the head under the gate.
 *
 * Exit 1 when the commit carries the line, 2 when nothing could be checked:
 * reading nothing is never a pass.
 */

import { readFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const RULE = join(ROOT, 'electron', 'services', 'ci-watch.ts');

function stop(code, message) {
  (code === 0 ? console.log : console.error)(message);
  process.exit(code);
}
const notChecked = why => stop(2, `NOT CHECKED: ${why}.`);
const git = args => execFileSync('git', args, { cwd: ROOT, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });

function readRule() {
  let source = '';
  try { source = readFileSync(RULE, 'utf8'); } catch (err) { notChecked(`could not read ${RULE} (${err.code || err.message})`); }
  const found = /^(?:export )?const EXPECTED_LINE = \/(.+)\/([a-z]*);$/m.exec(source);
  if (!found) notChecked(`no EXPECTED_LINE in ${RULE}`);
  return new RegExp(found[1], found[2]);
}

/** The commit, a line end, its message. */
function readCommit() {
  const [flag, value, ...rest] = process.argv.slice(2);
  const known = flag === undefined || ((flag === '--commit' || flag === '--message') && value && !value.startsWith('-') && rest.length === 0);
  if (!known) notChecked('usage: [--commit <commit> | --message <file>]');
  if (flag === '--message') {
    try { return readFileSync(value, 'utf8'); } catch (err) { notChecked(`could not read ${value} (${err.code || err.message})`); }
  }
  try {
    // A copy inside another repository: git would answer with that one's commit.
    if (git(['rev-parse', '--show-prefix']).trim()) throw new Error('this tree is a folder of another repository');
    return git(['log', '-1', '--no-show-signature', '--format=%H%n%B', '--end-of-options', value ?? 'HEAD', '--']);
  } catch (err) {
    notChecked(`git could not read the commit (${String(err.stderr || err.message).trim()}). Where the tree has no repository, pass --message`);
  }
}

const rule = readRule();
const [first, ...lines] = readCommit().replace(/\r\n?/g, '\n').split('\n');
const commit = first.trim();
const message = lines.join('\n');
if (!/^[0-9a-f]{40}$/.test(commit)) notChecked('the first line is not a commit: save it with git log -1 --format=%H%n%B');
if (!message.trim()) notChecked(`commit ${commit} has no message to read`);
if (rule.test(message)) stop(1, `Commit ${commit} says "Expected-CI: red": it is a witness, and is not merged. Take the line out, or merge the commit that repairs it.`);
stop(0, `Commit ${commit} expects no red CI.`);

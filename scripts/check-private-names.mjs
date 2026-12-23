#!/usr/bin/env node
/**
 * No private name in a file the repository publishes.
 *
 * The repository is public, and some names must never appear in it: real first
 * names, e-mail addresses, private projects' names. They cannot be written into
 * it in any form, a fingerprint included: a name that can be guessed is found
 * from its hash in seconds (the Audit's B on #898). So they are read from a
 * file outside the repository, ~/.tars-private/private-names.txt
 * (TARS_PRIVATE_NAMES names another), one entry per line, `#` starting a
 * comment, and `[warn until <ticket>] name` for a name being renamed away,
 * which is reported without failing. A line that cannot be read for sure stops
 * the check. scripts/add-private-name.mjs adds a name read on stdin.
 *
 * Never silent: without the list the check fails, saying "no private list:
 * names not checked". Where the list cannot be (a CI, a contributor's clone),
 * `--no-list` prints NOT CHECKED and passes; that is never a check.
 *
 * What is read: every file git tracks or would add (`git ls-files --cached
 * --others --exclude-standard`), from the disk as it stands, and its path,
 * which is published as much. A binary file is counted, not read: a picture
 * cannot be searched for a name, so look at it. With `--commits <range>`, the
 * messages of the commits of that range instead (a pull request's:
 * origin/main..HEAD); with `--text <file>`, that file instead (a pull
 * request's body, saved by `gh pr view N --json body -q .body`).
 *
 * How an entry is found, in any case and without accents:
 * - an entry of words (letters, digits, and dashes, underscores or spaces
 *   between them) where its words stand as words, in a row (name-words.mjs):
 *   in prose, and in an identifier or a path, where camelCase,
 *   SCREAMING_CASE, snake_case, a dash, a digit, a plural `s` or an escape
 *   (`%5c`, `\n`) cuts it; a name of two words glued as well. Inside another
 *   word it is that word: "atomic" does not hold "Tom". So a first name glued
 *   in lowercase inside a longer word is not found;
 * - anything else (an e-mail address) exactly as written.
 *
 * The report gives each place (file:line:column, its path segment masked
 * whole) and the list's line, and nothing of the text around it: the words
 * around a name can tell it.
 *
 *   node scripts/check-private-names.mjs                      the files
 *   node scripts/check-private-names.mjs --commits A..B       commit messages
 *   node scripts/check-private-names.mjs --text body.txt      one file
 *   node scripts/check-private-names.mjs --no-list            NOT CHECKED without a list
 *   node scripts/check-private-names.mjs --quiet              exit code only
 *
 * Exit 1 when a name is found (one marked warn excepted), 2 when nothing could
 * be checked.
 */

import { readFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { join, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { listPath, maskPath, nameFinder, readNames } from './name-words.mjs';

// A file URL's pathname is `/C:/...` on Windows and spells a space `%20`
// everywhere (check-dashes.mjs's bug): fileURLToPath gives the folder itself.
const ROOT = fileURLToPath(new URL('..', import.meta.url));
const LIST = listPath();
const args = process.argv.slice(2);
const quiet = args.includes('--quiet');
const valueOf = flag => { const i = args.indexOf(flag); return i >= 0 ? args[i + 1] : undefined; };
const commits = valueOf('--commits');
const textFile = valueOf('--text');

function stop(code, message) {
  if (!quiet) (code === 0 ? console.log : console.error)(message);
  process.exit(code);
}

if ((args.includes('--commits') && !commits) || (args.includes('--text') && !textFile)) stop(2, 'usage: --commits <range> | --text <file>: nothing checked.');

/** The list, each line read for sure or the check stops; null when there is none. */
function readList() {
  try {
    return readNames(LIST);
  } catch (err) {
    stop(2, `${err.message}: nothing checked.`);
  }
}

const entries = readList();
if (!entries) {
  if (args.includes('--no-list')) stop(0, `NOT CHECKED: no private list at ${LIST}, so no name was looked for (--no-list). This is not a check.`);
  stop(2, `no private list: names not checked (${LIST}). Run it where the list is, or pass --no-list where none can be.`);
}

const spans = nameFinder(entries);

/** What is read: the files, or a range's commit messages, or one file. */
function sources() {
  if (commits) {
    let log;
    try {
      log = execFileSync('git', ['log', '--format=%H%x00%B%x1e', commits], { cwd: ROOT, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024, stdio: ['ignore', 'pipe', 'pipe'] });
    } catch (err) {
      stop(2, `git could not read the commits ${commits} (${String(err.stderr || err.message).trim()}): nothing checked.`);
    }
    const out = log.split('\x1e').map(r => r.replace(/^\n/, '')).filter(Boolean).map(r => {
      const [hash, body] = r.split('\0');
      return { where: `commit ${hash.slice(0, 10)}`, text: body ?? '' };
    });
    if (out.length === 0) stop(2, `No commit in ${commits}: nothing checked.`);
    return out;
  }
  if (textFile) {
    try {
      return [{ where: textFile, text: readFileSync(textFile, 'utf8') }];
    } catch (err) {
      stop(2, `Could not read ${textFile} (${err.code || err.message}): nothing checked.`);
    }
  }
  let files;
  try {
    files = execFileSync('git', ['ls-files', '-z', '--cached', '--others', '--exclude-standard'], { cwd: ROOT, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024, stdio: ['ignore', 'pipe', 'pipe'] })
      .split('\0').filter(Boolean);
  } catch (err) {
    stop(2, `git could not list the files of ${ROOT} (${String(err.stderr || err.message).trim()}): nothing checked.`);
  }
  return [...new Set(files)].map(file => ({ where: file, file }));
}

const offenders = [];
let read = 0;
let binary = 0;

for (const src of sources()) {
  let shown = src.where;
  if (src.file) {
    const inPath = spans(src.file);
    shown = maskPath(src.file, inPath).split('/').join(sep);
    for (const [, , e] of inPath) offenders.push({ where: `${shown}  (in its path)`, file: shown, e });
  }
  let text = src.text;
  if (text === undefined) {
    let bytes;
    try { bytes = readFileSync(join(ROOT, src.file)); } catch { continue; }
    if (bytes.subarray(0, 8000).includes(0)) { binary++; continue; }
    text = bytes.toString('utf8');
  }
  read++;
  text.split('\n').forEach((raw, n) => {
    const line = raw.replace(/\r$/, '');
    for (const [a, , e] of spans(line)) offenders.push({ where: `${shown}:${n + 1}:${a + 1}`, file: shown, e });
  });
}

if (read === 0) stop(2, `No file read under ${ROOT}: nothing checked.`);

const notRead = binary ? `, ${binary} binary ${binary === 1 ? 'file' : 'files'} not read (look at the pictures)` : '';
const blocking = offenders.filter(o => o.e.mode === 'block');
const warning = offenders.filter(o => o.e.mode === 'warn');
const what = commits ? `${read} commit message${read === 1 ? '' : 's'}` : textFile ? textFile : `${read} files`;
const listNote = `the private list ${LIST}`;

if (!quiet) {
  const print = blocking.length ? console.error : console.log;
  for (const line of [...new Set(warning.map(o => o.e.line))]) {
    const mine = warning.filter(o => o.e.line === line);
    const files = new Set(mine.map(o => o.file)).size;
    print(`WARNING list line ${line} (until ${mine[0].e.until}): found in ${files} ${files === 1 ? 'file' : 'files'}, not blocking:`);
    for (const o of mine) print(`  ${o.where}`);
  }
}

if (blocking.length === 0) {
  if (warning.length) stop(0, `No blocking name in ${what}${notRead}; ${listNote}.`);
  stop(0, `No private name in ${what}${notRead}. Clean; ${listNote}.`);
}

if (!quiet) {
  const inFiles = new Set(blocking.map(o => o.file)).size;
  console.error(`${blocking.length} private ${blocking.length === 1 ? 'name' : 'names'} in ${inFiles} ${commits ? (inFiles === 1 ? 'commit' : 'commits') : inFiles === 1 ? 'file' : 'files'} (${listNote}), by place:\n`);
  for (const o of blocking) console.error(`  ${o.where}  [list line ${o.e.line}]`);
  console.error(`\n${what} read${notRead}.`);
  console.error('Write JeanBrasse or "the maintainer" in prose, a neutral home (/Users/demo) in a path, the user in what Tars says.');
}
process.exit(1);

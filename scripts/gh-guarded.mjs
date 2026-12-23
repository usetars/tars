#!/usr/bin/env node
/**
 * `gh`, with every word it would publish read first (BAC-1129). A private name, a path of this machine or a session
 * link (public-text.mjs) stops the command before gh is run, and the refusal says "a private name, line N": what GitHub
 * once published stays in its history, edited or not. Everything else is handed to gh as it came.
 *
 * A command that only reads is let through (READ_GROUPS, READ_VERBS, a GET, a GraphQL query). Of any other, known here
 * or not, every argument is read, and the files it takes its text from: so a flag nobody listed, or one placed before
 * the verb, hides nothing. A text that cannot be read here is not published: one typed in an editor or a web page,
 * taken from the commits (`--fill`) or from a pipe that is not stdin.
 *
 * scripts/guarded-bin/gh runs it, and .claude/settings.json puts that folder first on the PATH of the sessions of this
 * repository. Any other CLI runs `node scripts/gh-guarded.mjs` in place of `gh`.
 */
import { spawnSync } from 'node:child_process';
import { accessSync, constants, readFileSync, statSync } from 'node:fs';
import { basename, delimiter, join } from 'node:path';
import { namesFor, strings, textReader } from './public-text.mjs';

const READ_GROUPS = new Set(['alias', 'attestation', 'auth', 'browse', 'cache', 'co', 'completion', 'config', 'extension', 'help', 'licenses', 'run', 'search', 'status', 'version']);
const READ_VERBS = new Set(['checkout', 'checks', 'clone', 'diff', 'download', 'list', 'ls', 'status', 'verify', 'view']);
/** The flags of `gh api` that take a value: what follows one is not the endpoint. */
const API_VALUES = /^(?:-[XHqtpfF]|--(?:method|header|jq|template|preview|raw-field|field|input|cache|hostname))$/;
/** A flag that names a file of text. Its short form is -F everywhere but in `gh api`, where -F is a field. */
const TEXT_FILE = /^--(?:body-file|notes-file|from-file|input)(?:=([^]*))?$/;
const ELSEWHERE = /^--(?:editor|web|fill|fill-first|fill-verbose|notes-from-tag)(?:=(?!false$).*)?$/;
const PIPED = new Set(['-', '/dev/stdin', '/dev/fd/0']);

const args = process.argv.slice(2);

let input;
/** The text of a file, or of what is piped in, which is then handed on to gh. */
function fileText(path) {
  if (PIPED.has(path)) {
    input ??= readFileSync(0);
    return input.toString('utf8');
  }
  // A pipe can be read once: gh would then find it empty.
  if (!statSync(path).isFile()) throw new Error('not a file');
  return readFileSync(path, 'utf8');
}

const isFile = path => { try { return statSync(path).isFile(); } catch { return false; } };

/** The group and the verb, when nothing but `-R owner/repo` stands before them; else what the command does is not known. */
function commandOf(list) {
  const at = [];
  for (let i = 0; i < list.length && at.length < 2; i++) {
    if (list[i] === '-R' || list[i] === '--repo') i++;
    else if (/^--repo=|^-R./.test(list[i])) continue;
    else if (list[i].startsWith('-')) break;
    else at.push(list[i]);
  }
  return at;
}

/** Whether the command publishes nothing. */
function onlyReads(list, [group, verb]) {
  const last = list.at(-1);
  if (list.length === 0 || ['--help', '-h', '--version'].includes(list[0])) return true;
  if ((last === '--help' || last === '-h') && !list.at(-2)?.startsWith('-')) return true;
  if (group !== 'api') return READ_GROUPS.has(group) || (!!group && READ_VERBS.has(verb));
  let method;
  let endpoint;
  let sends = false;
  for (let i = 1; i < list.length; i++) {
    const given = /^(?:-X|--method=)([^]+)$/.exec(list[i]);
    if (given) method = given[1];
    if (/^-i*[fF]|^--(?:raw-field|field|input)(?:=|$)/.test(list[i])) sends = true;
    if (API_VALUES.test(list[i])) {
      if (list[i] === '-X' || list[i] === '--method') method = list[i + 1];
      i++;
    } else if (!list[i].startsWith('-')) endpoint ??= list[i];
  }
  if (method ? method.toUpperCase() === 'GET' : !sends) return true;
  // A GraphQL call is always a POST: only a mutation writes.
  return endpoint === 'graphql' && !textsOf(list, [group]).some(t => t.why || /\bmutation\b/.test(t.text));
}

/** What the command would publish: [{ name, text }], or { name, why } for a text that cannot be read. */
function textsOf(list, [group, verb]) {
  const api = group === 'api';
  const texts = [];
  const add = (name, read) => {
    try {
      texts.push(...read().map(t => ({ name, ...t })));
    } catch (err) {
      texts.push({ name, why: err.code || err.message });
    }
  };
  const fromFile = (name, path) => add(name, () => {
    const text = fileText(path);
    if (!api) return [{ text }];
    try {
      return [...strings(JSON.parse(text))];
    } catch {
      return [{ text }];
    }
  });
  for (let i = 0; i < list.length; i++) {
    const arg = list[i];
    const before = i > 0 && /^-/.test(list[i - 1]) ? list[i - 1] : '';
    const long = TEXT_FILE.exec(arg);
    if (long) {
      fromFile(arg.split('=')[0], long[1] ?? list[++i] ?? '');
      continue;
    }
    if (ELSEWHERE.test(arg) || (!api && /^-[defw]*[ew][defw]*$/.test(arg)) || (verb === 'create' && group === 'pr' && /^-[dfew]*f[dfew]*$/.test(arg))) {
      texts.push({ name: arg.split('=')[0], why: 'its text is taken from elsewhere' });
      continue;
    }
    // -F file, -Ffile, -dF file, and -aF file, where -a may also take the rest as its value: then it is read as both.
    const short = api ? null : /^-([a-zA-Z]*?)F=?([^]*)$/.exec(arg);
    if (short && /^[defw]*$/.test(short[1])) {
      fromFile('-F', short[2] || (list[++i] ?? ''));
      continue;
    }
    if (short) {
      const path = short[2] || list[i + 1];
      if (path && (PIPED.has(path) || isFile(path))) fromFile('-F', path);
    }
    // A field that gh api reads from a file: -F key=@file.
    const field = api && /^(?:-i*F=?|--field=)?([^=]*)=@([^]+)$/.exec(arg);
    if (field && (/^-i*F$|^--field$/.test(before) || /^-i*F|^--field=/.test(arg))) {
      add('a field', () => [{ text: field[1] }]);
      fromFile('a field', field[2]);
      continue;
    }
    // A file attached to a release or a gist is published under its name, with the label after '#'.
    const [path, ...label] = arg.split('#');
    if ((group === 'release' || group === 'gist') && !/^(?:-[tnd]|--(?:title|notes|desc))$/.test(before) && isFile(path)) {
      add('a file', () => [{ text: [basename(path), ...label].join('#') }]);
      if (group === 'gist') fromFile('a file', path);
      continue;
    }
    add(/^(?:--[a-z-]+|-[a-zA-Z]{1,2})$/.test(before) ? before : 'an argument', () => [{ text: arg }]);
  }
  if (process.stdin.isTTY && ['pr', 'issue', 'release'].includes(group) && ['create', 'new', 'comment'].includes(verb)
    && !list.some(a => /^(?:--(?:body|notes|body-file|notes-file|delete-last|generate-notes)(?:=|$)|-[a-zA-Z]*[bnF])/.test(a))) {
    texts.push({ name: 'the text', why: 'gh would ask for it' });
  }
  return texts;
}

function refuse(lines) {
  console.error('gh: NOT SENT. This text would publish what stays on this machine, and GitHub keeps what was published.');
  for (const line of lines) console.error(`  ${line}`);
  console.error('Write "the maintainer" for a person, /Users/demo for a home, and leave the session link out.');
  process.exit(1);
}

/** The gh this one stands in front of: the first on PATH outside a guarded-bin folder, another checkout's included. */
function realGh() {
  const name = process.platform === 'win32' ? 'gh.exe' : 'gh';
  for (const dir of (process.env.PATH ?? '').split(delimiter)) {
    if (!dir || basename(dir) === 'guarded-bin') continue;
    const file = join(dir, name);
    try {
      accessSync(file, constants.X_OK);
      if (statSync(file).isFile()) return file;
    } catch { /* not in this folder */ }
  }
  return null;
}

const command = commandOf(args);
if (!onlyReads(args, command)) {
  let read;
  try {
    const entries = namesFor();
    if (!entries) console.error('gh: names NOT CHECKED in this text: no private list on this machine (TARS_NO_PRIVATE_LIST=1).');
    read = textReader({ entries });
  } catch (err) {
    refuse([err.message]);
  }
  const problems = textsOf(args, command).flatMap(({ name, text, why }) => {
    // A flag's own spelling is shown only when it holds nothing itself.
    const where = read(name).length ? 'an argument' : name;
    if (why) return [`${where}: could not be read here (${why}). Give the text with its own flags, or in a file`];
    return read(text).map(({ what, line }) => `${what}, line ${line} of ${where}`);
  });
  if (problems.length) refuse([...new Set(problems)]);
}

const gh = realGh();
if (!gh) {
  console.error('gh is not installed, or not on PATH behind scripts/guarded-bin.');
  process.exit(127);
}
// What was piped in was read here: gh reads it from its own stdin, by the one name every system has for it.
const given = input ? args.map(a => a.replace(/^((?:--[a-z-]+=|-[a-zA-Z]*F=?)?)\/dev\/(?:stdin|fd\/0)$/, '$1-').replace(/=@\/dev\/(?:stdin|fd\/0)$/, '=@-')) : args;
const ran = spawnSync(gh, given, { stdio: [input ? 'pipe' : 'inherit', 'inherit', 'inherit'], ...(input ? { input } : {}) });
if (ran.error && ran.status === null) console.error(`gh could not be run (${ran.error.code || ran.error.message}).`);
process.exit(ran.status ?? 1);

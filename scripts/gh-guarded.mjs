#!/usr/bin/env node
/**
 * `gh`, with every word it would publish read first (BAC-1129). A private name, a path of this machine or a session
 * link (public-text.mjs) stops the command before gh is run, and the refusal says "a private name, line N": what GitHub
 * once published stays in its history, edited or not. Everything else is handed to gh as it came.
 *
 * A command that only reads is let through (READ_GROUPS, READ_VERBS, a GET, a GraphQL query). Of any other, every
 * argument is read, and the files it takes its text from: so a flag nobody listed, or one placed before the verb, hides
 * nothing. A text that cannot be read here is not published: one typed in an editor or a web page, taken from the
 * commits (`--fill`) or from a pipe that is not stdin, or a whole command that a word stands for (an alias, an
 * extension).
 *
 * scripts/guarded-bin/gh runs it, and .claude/settings.json puts that folder first on the PATH of the sessions of this
 * repository. Any other CLI runs `node scripts/gh-guarded.mjs` in place of `gh`.
 */
import { spawnSync } from 'node:child_process';
import { accessSync, constants, readFileSync, readdirSync, statSync } from 'node:fs';
import { isatty } from 'node:tty';
import { basename, delimiter, dirname, join, resolve } from 'node:path';
import { namesFor, publishedReader, strings } from './public-text.mjs';

const READ_GROUPS = new Set(['attestation', 'auth', 'browse', 'cache', 'completion', 'config', 'help', 'licenses', 'run', 'search', 'status', 'version']);
const READ_VERBS = new Set(['checkout', 'checks', 'clone', 'diff', 'download', 'list', 'ls', 'status', 'verify', 'view']);
/** The other commands of gh. Any other word is an alias, an extension or a command newer than this list. */
const WRITE_GROUPS = new Set(['agent-task', 'alias', 'api', 'codespace', 'copilot', 'discussion', 'extension', 'gist', 'gpg-key', 'issue', 'label', 'org', 'pr', 'preview', 'project', 'release', 'repo', 'ruleset', 'secret', 'skill', 'ssh-key', 'variable', 'workflow']);
/** The short names gh gives its own commands. */
const SHORT = { agent: 'agent-task', agents: 'agent-task', 'agent-tasks': 'agent-task', at: 'attestation', cs: 'codespace', ext: 'extension', extensions: 'extension', rs: 'ruleset' };
/** A flag whose next argument is words, by command: elsewhere the same letter may take nothing. */
const WORDS = {
  gist: /^-[pw]*d$|^--desc$/,
  label: /^-d$|^--description$/,
  release: /^-[dp]*[tn]$|^--(?:title|notes|discussion-category)$/,
  repo: /^-d$|^--description$/,
};
const WORDS_ELSEWHERE = /^-[defw]*[bt]$|^--(?:body|title|subject)$/;
/** Where a flag may leave the text to an editor, a web page or the commits. Elsewhere -e and -w are other flags. */
const COMPOSED = new Set(['discussion', 'issue', 'pr', 'release']);
/** The flags of `gh api` that take a value: what follows one is not the endpoint. */
const API_VALUES = /^(?:-i*[XHqtpfF]|--(?:method|header|jq|template|preview|raw-field|field|input|cache|hostname))$/;
/** A flag that names a file of text. Its short form is -F, which is a field in `gh api` and `gh workflow`. */
const TEXT_FILE = /^--(?:body-file|notes-file|from-file|input)(?:=([^]*))?$/;
const ELSEWHERE = /^--(?:editor|web|fill|fill-first|fill-verbose|notes-from-tag)(?:=(?!false$).*)?$/;
const PIPED = new Set(['-', '/dev/stdin', '/dev/fd/0']);

const args = process.argv.slice(2);
// Not process.stdin.isTTY: opening that stream makes the pipe answer EAGAIN while its text has not come.
const typed = isatty(0);

let input;
/** The text of a file, or of what is piped in, which is then handed on to gh. */
function fileText(path) {
  if (PIPED.has(path)) {
    input ??= readFileSync(0);
    return decoded(input);
  }
  // A pipe can be read once: gh would then find it empty.
  if (!statSync(path).isFile()) throw new Error('not a file');
  return decoded(readFileSync(path));
}

/** gh sends the bytes as they are: a file in UTF-16, or one that is no text, would hide one here. */
function decoded(bytes) {
  if (['fffe', 'feff'].includes(bytes.subarray(0, 2).toString('hex')) || bytes.includes(0)) throw new Error('not a text in UTF-8');
  return bytes.toString('utf8');
}

const isFile = path => { try { return statSync(path).isFile(); } catch { return false; } };

/** The files that a pattern names, for `gh gist` and `gh release`, which open it themselves. */
function filesOf(pattern) {
  if (/[*?[]/.test(dirname(pattern)) || basename(pattern).includes('[')) throw new Error('a pattern: name its files');
  const one = { '*': '[^]*', '?': '[^]' };
  const name = new RegExp(`^${basename(pattern).replace(/[^a-zA-Z0-9]/gu, c => one[c] ?? `\\u{${c.codePointAt(0).toString(16)}}`)}$`, 'u');
  return readdirSync(dirname(pattern)).filter(f => name.test(f)).map(f => join(dirname(pattern), f)).filter(isFile);
}

/** The group and the verb, when nothing but `-R owner/repo` stands before them; else what the command does is not known. */
function commandOf(list) {
  const at = [];
  for (let i = 0; i < list.length && at.length < 2; i++) {
    if (list[i] === '-R' || list[i] === '--repo') i++;
    else if (/^--repo=|^-R./.test(list[i])) continue;
    else if (list[i].startsWith('-')) break;
    else at.push(list[i]);
  }
  at[0] = SHORT[at[0]] ?? at[0];
  return at;
}

/** Whether the command publishes nothing. */
function onlyReads(list, [group, verb]) {
  const last = list.at(-1);
  if (list.length === 0 || ['--help', '-h', '--version'].includes(list[0])) return true;
  if ((last === '--help' || last === '-h') && !list.at(-2)?.startsWith('-')) return true;
  if (group !== 'api') return READ_GROUPS.has(group) || (WRITE_GROUPS.has(group) && READ_VERBS.has(verb));
  let method;
  let endpoint;
  let sends = false;
  for (let i = 1; i < list.length; i++) {
    const given = /^(?:-i*X=?|--method=)([^]+)$/.exec(list[i]);
    if (given) method = given[1];
    if (/^-i*[fF]|^--(?:raw-field|field|input)(?:=|$)/.test(list[i])) sends = true;
    if (API_VALUES.test(list[i])) {
      if (/^-i*X$|^--method$/.test(list[i])) method = list[i + 1];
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
  const fields = api || group === 'workflow';
  const isKey = ['ssh-key', 'gpg-key'].includes(group) || (group === 'repo' && verb === 'deploy-key');
  const texts = [];
  let given = false;
  const add = (name, read) => {
    try {
      texts.push(...read().map(t => ({ name, ...t })));
    } catch (err) {
      texts.push({ name, why: err.code || err.message });
    }
  };
  const fromFile = (name, path) => add(name, () => {
    const text = fileText(path);
    if (!fields) return [{ text }];
    try {
      return [...strings(JSON.parse(text))];
    } catch {
      return [{ text }];
    }
  });
  if (!READ_GROUPS.has(group) && !WRITE_GROUPS.has(group) || (group === 'extension' && verb === 'exec')) {
    texts.push({ name: 'the command', why: 'an alias, an extension or a command not known here: write it as a command of gh' });
  }
  if (group === 'skill' && verb === 'publish') texts.push({ name: 'the command', why: 'the files it sends are not read here' });
  // `gh repo create <name>`: the folder to push does not name the repository then.
  const named = !(list[list.indexOf('create') + 1] ?? '-').startsWith('-');
  let words = false;
  for (let i = 0; i < list.length; i++) {
    // A gist's file, glued to its flag, is a file as one that stands alone.
    const arg = (group === 'gist' && /^(?:--add=|-a=?)([^]+)$/.exec(list[i])?.[1]) || list[i];
    const before = i > 0 && /^-/.test(list[i - 1]) ? list[i - 1] : '';
    // Words may begin as a flag does. They are read whole, and what follows them is a flag again.
    const spoken = words;
    words = !spoken && (WORDS[group] ?? WORDS_ELSEWHERE).test(arg);
    if (spoken) {
      add(before, () => [{ text: arg }]);
      continue;
    }
    const long = TEXT_FILE.exec(arg);
    if (long) {
      fromFile(arg.split('=')[0], long[1] ?? list[++i] ?? '');
      continue;
    }
    // The folder to push is not published. Its name is, when the command gives no other.
    const source = group === 'repo' && verb === 'create' && /^(?:--source(?:=|$)|-s=?)([^]*)$/.exec(arg);
    if (source) {
      const folder = source[1] || (list[++i] ?? '');
      if (!named) add('a folder', () => [{ text: basename(resolve(folder)) }]);
      continue;
    }
    const values = ['secret', 'variable'].includes(group) && /^(?:--env-file(?:=|$)|-f=?)([^]*)$/.exec(arg);
    if (values) {
      given = true;
      fromFile('its file', values[1] || (list[++i] ?? ''));
      continue;
    }
    if (group === 'variable' && /^(?:--body|-b)/.test(arg)) given = true;
    if (group === 'workflow' && arg === '--json') {
      fromFile('--json', '-');
      continue;
    }
    if (COMPOSED.has(group) && (ELSEWHERE.test(arg) || /^-[defw]*[ew]/.test(arg)) || (group === 'pr' && ['create', 'new'].includes(verb) && /^-[dew]*f/.test(arg))) {
      texts.push({ name: arg.split('=')[0], why: 'its text is taken from elsewhere' });
      continue;
    }
    // A template is a file, or the name of one of the repository's; a draft to recover is a file.
    const draft = COMPOSED.has(group) && /^(?:--(?:template|recover)(?:=|$)|-[defw]*T=?)([^]*)$/.exec(arg);
    if (draft) {
      const path = draft[1] || (list[++i] ?? '');
      add('an argument', () => [{ text: basename(path) }]);
      if (PIPED.has(path) || isFile(path)) fromFile('a file', path);
      continue;
    }
    // -F file, -Ffile, -dF file, and -aF file, where -a may also take the rest as its value: then it is read as both.
    const short = fields ? null : /^-([a-zA-Z]*?)F=?([^]*)$/.exec(arg);
    if (short && COMPOSED.has(group) && /^[defw]*$/.test(short[1])) {
      fromFile('-F', short[2] || (list[++i] ?? ''));
      continue;
    }
    if (short) {
      const path = short[2] || list[i + 1];
      if (path && (PIPED.has(path) || isFile(path))) fromFile('-F', path);
    }
    // A field read from a file: -F key=@file.
    const field = fields && /^(?:-i*F=?|--field=)?([^=]*)=@([^]+)$/.exec(arg);
    if (field && (/^-i*F$|^--field$/.test(before) || /^-i*F|^--field=/.test(arg))) {
      add('a field', () => [{ text: field[1] }]);
      fromFile('a field', field[2]);
      continue;
    }
    if (['gist', 'alias'].includes(group) || isKey) {
      if (PIPED.has(arg) || (group !== 'gist' && isFile(arg))) {
        given = true;
        fromFile(PIPED.has(arg) ? 'stdin' : 'a file', arg);
        continue;
      }
    }
    // A file attached to a release or a gist is published under its name, with the label after '#'.
    const [path, ...label] = arg.split('#');
    if ((group === 'release' || group === 'gist') && !arg.startsWith('-')) {
      const had = texts.length;
      let files = isFile(path) ? [path] : [];
      if (!files.length && /[*?[]/.test(path)) add('a file', () => { files = filesOf(path); return []; });
      if (files.length || texts.length > had) {
        given = true;
        for (const file of files) {
          add('a file', () => [{ text: [basename(file), ...label].join('#') }]);
          if (group === 'gist') fromFile('a file', file);
        }
        continue;
      }
    }
    // The words may be glued to a short flag, or to several, whose letters are not theirs.
    const flags = /^-([a-zA-Z]{1,3})/.exec(arg)?.[1] ?? '';
    for (let n = 1; n <= flags.length; n++) add('an argument', () => [{ text: arg.slice(n + 1) }]);
    add(/^(?:--[a-z-]+|-[a-zA-Z]{1,2})$/.test(before) ? before : 'an argument', () => [{ text: arg }]);
  }
  // With no file, and nothing typed, these read what is piped in.
  const piped = (group === 'gist' && ['create', 'new'].includes(verb)) || (isKey && list.includes('add')) || (group === 'variable' && verb === 'set');
  if (piped && !given && !typed) fromFile('stdin', '-');
  if (typed && ((['pr', 'issue'].includes(group) && ['edit', 'review'].includes(verb) && !list.some(a => /^-(?!R|-repo)/.test(a))) || (group === 'gist' && verb === 'edit' && !given))) {
    texts.push({ name: 'the text', why: 'gh would ask for it' });
  }
  if (typed && ['pr', 'issue', 'release'].includes(group) && ['create', 'new', 'comment'].includes(verb)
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
    read = publishedReader({ entries });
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

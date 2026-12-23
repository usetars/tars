/**
 * The words a text is cut into, for check-private-names.mjs and add-private-name.mjs: where a listed name is looked for,
 * and how a name is compared with the list.
 *
 * A word is a run of letters or a run of digits, cut at camelCase and ACRONYM turns, and at anything else: a dash, an
 * underscore, a space, a slash, an escape. Its form is decomposed (NFKD), without accents and lowercased, and a name's
 * form is its words joined by one space: "Foo-Bar", "foo_bar", "FooBar" and "FÖO bar" are all "foo bar"; "4242-foo"
 * and "project4242Foo" hold "4242 foo", and "foo" alone is another name.
 */
import { readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

const isUpper = c => c !== undefined && c !== c.toLowerCase() && c === c.toUpperCase();
const isLower = c => c !== undefined && c !== c.toUpperCase() && c === c.toLowerCase();
/** `\n`, `%5c`, `\u201c` or `\x5c` ending right after the first letter of a run: that letter is the escape's. */
const ESCAPE = /(?:\\[a-zA-Z]|%[0-9a-fA-F]{2}|\\u[0-9a-fA-F]{4}|\\x[0-9a-fA-F]{2})$/;

/** A word as compared: decomposed, without accents, lowercased. */
export function normalize(word) {
  return word.normalize('NFKD').replace(/\p{M}/gu, '').toLowerCase();
}

/**
 * The words of a line, each with its [start, end) in the line as written. A run of letters glued behind an escape
 * (`\nfoo`, `%5cfoo`) also gives the run without the escape's letter, marked `alt`: it is compared alone,
 * never as part of a run of words.
 */
export function words(line) {
  const out = [];
  for (const m of line.matchAll(/[\p{L}\p{M}]+|\p{N}+/gu)) {
    const run = m[0];
    const at = m.index;
    let from = 0;
    const cut = (to) => {
      if (to > from) out.push({ start: at + from, end: at + to, form: normalize(run.slice(from, to)) });
      from = to;
    };
    for (let i = 1; i < run.length; i++) {
      const turn = (isLower(run[i - 1]) && isUpper(run[i])) || (isUpper(run[i - 1]) && isUpper(run[i]) && isLower(run[i + 1]));
      if (turn) cut(i);
    }
    cut(run.length);
    if (run.length > 1 && ESCAPE.test(line.slice(Math.max(0, at - 5), at + 1))) {
      const first = out.findLast(w => w.start === at);
      if (first && first.end > at + 1) out.push({ start: at + 1, end: first.end, form: normalize(line.slice(at + 1, first.end)), alt: true });
    }
  }
  return out;
}

/** A name's normalized form: its words joined by one space; '' when it has none. */
export function formOf(name) {
  return words(name).filter(w => !w.alt).map(w => w.form).join(' ');
}

// The list itself, read and searched for in a line once for every check: check-private-names.mjs, public-text.mjs and
// package-text.mjs.

/** Where the private list is: outside the repository, TARS_PRIVATE_NAMES naming another. */
export function listPath(env = process.env, home = homedir()) {
  return env.TARS_PRIVATE_NAMES || join(home, '.tars-private', 'private-names.txt');
}

/** An entry of words: letters, digits, and dashes, underscores or spaces between them. */
const WORDY = /^[\p{L}\p{M}\p{N}][\p{L}\p{M}\p{N}\s_-]*$/u;
const MARK = /^\[warn until ([^\]\s]+)\]\s+(\S.*)$/;

/**
 * The entries of the private list, or null when there is no such file. A line that cannot be read for sure throws,
 * by its number: the line itself is never repeated, since it may hold a name.
 */
export function readNames(list) {
  let listed;
  try {
    listed = readFileSync(list, 'utf8');
  } catch (err) {
    if (err.code === 'ENOENT') return null;
    throw new Error(`Could not read ${list} (${err.code || err.message})`);
  }
  const entries = [];
  listed.split(/\r?\n/).forEach((raw, n) => {
    let text = raw.trim();
    if (!text || text.startsWith('#')) return;
    let until;
    if (text.startsWith('[')) {
      const m = MARK.exec(text);
      if (!m) throw new Error(`${list}, list line ${n + 1}: a mark other than "[warn until <ticket>] name"`);
      until = m[1];
      text = m[2].trim();
    }
    const line = n + 1;
    const mode = until ? 'warn' : 'block';
    if (WORDY.test(text)) {
      const form = formOf(text);
      if (!form) throw new Error(`${list}, list line ${line}: no word in it`);
      entries.push({ line, mode, until, form, k: form.split(' ').length });
      if (form.includes(' ')) entries.push({ line, mode, until, form: form.split(' ').join(''), k: 1 });
    } else {
      entries.push({ line, mode, until, exact: text.toLowerCase() });
    }
  });
  if (entries.length === 0) throw new Error(`${list} lists no name`);
  return entries;
}

/**
 * Every [start, end, entry] span where a name of the list stands in a line. The line is cut into words, which is what
 * takes the time, only when it holds a listed word at all: normalized whole, it holds the form of each of its words.
 * The final sigma is folded, since toLowerCase writes it differently at a word's end. `mayHold` asks that much of a
 * whole text.
 */
export function nameFinder(entries) {
  const fold = text => normalize(text).replace(/ς/g, 'σ');
  const needles = [...new Set(entries.flatMap(e => (e.form ? e.form.split(' ') : [e.exact])).map(fold))];
  const mayHold = text => { const low = fold(text); return needles.some(n => low.includes(n)); };
  const byWords = new Map();
  for (const e of entries.filter(e => e.form)) {
    if (!byWords.has(e.k)) byWords.set(e.k, new Map());
    if (!byWords.get(e.k).has(e.form)) byWords.get(e.k).set(e.form, e);
  }
  const escape = text => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const exactRx = entries.filter(e => e.exact).map(e => ({ e, rx: new RegExp(escape(e.exact), 'giu') }));
  const find = line => {
    if (!mayHold(line)) return [];
    const found = [];
    for (const { e, rx } of exactRx) for (const m of line.matchAll(rx)) found.push([m.index, m.index + m[0].length, e]);
    const all = words(line);
    const plain = all.filter(w => !w.alt);
    const one = byWords.get(1);
    for (const w of all) {
      const hit = one?.get(w.form) ?? (w.form.length > 1 && w.form.endsWith('s') ? one?.get(w.form.slice(0, -1)) : undefined);
      if (hit) found.push([w.start, w.end, hit]);
    }
    for (const [k, forms] of byWords) {
      if (k === 1) continue;
      for (let n = 0; n + k <= plain.length; n++) {
        const run = plain.slice(n, n + k);
        const hit = forms.get(run.map(w => w.form).join(' '));
        if (hit) found.push([run[0].start, run[k - 1].end, hit]);
      }
    }
    return found.sort((a, b) => a[0] - b[0]);
  };
  return Object.assign(find, { mayHold });
}

/** A path with every segment that holds a name written as stars: the rest of the segment could tell it. */
export function maskPath(file, found) {
  let masked = file;
  for (const [a, b] of found) {
    const from = file.lastIndexOf('/', a) + 1;
    const to = file.indexOf('/', b) < 0 ? file.length : file.indexOf('/', b);
    masked = masked.slice(0, from) + '*'.repeat(to - from) + masked.slice(to);
  }
  return masked;
}

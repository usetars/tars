/**
 * What must stay on this machine, looked for in a text about to be published (BAC-1129): a private name
 * (name-words.mjs, the list outside the repository), a path of this machine (this account's home, written as a path or
 * as the folder name Claude Code makes of it), and a link to a Claude session. A finding says what and on which line,
 * never the words: the words around a name can tell it.
 *
 * gh-guarded.mjs and ticket-guard.mjs read a text with it, package-text.mjs a packed application.
 */
import { homedir } from 'node:os';
import { listPath, nameFinder, readNames } from './name-words.mjs';

export const NAME = 'a private name';
export const PATH = 'a path of this machine';
export const LINK = 'a session link';

const escape = text => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/**
 * This home as a text may write it: either slash, doubled in JSON or not, a Windows drive as Git Bash and WSL write it
 * (`/c/`, `/mnt/c/`), and the name Claude Code gives its folder.
 */
function homePattern(home) {
  const parts = home.split(/[\\/]+/).filter(Boolean);
  // "/root" or "/" is every machine's: it tells nothing of this one.
  if (parts.length < 2) return null;
  const one = '[\\\\/]';
  const slash = `${one}+`;
  const drive = /^([a-z]):$/i.exec(parts[0])?.[1];
  const start = drive ? `(?:${drive}:|${one}(?:(?:mnt|cygdrive)${slash})?${drive})` : `${home.startsWith('/') ? one : ''}${escape(parts[0])}`;
  const path = `${[start, ...parts.slice(1).map(escape)].join(slash)}(?![\\p{L}\\p{N}_-])`;
  const folder = `${escape(home.replace(/[^a-zA-Z0-9]/g, '-'))}(?![\\p{L}\\p{N}_])`;
  return new RegExp(`${path}|${folder}`, 'iu');
}

/** The names of the list, or null where there is none and `TARS_NO_PRIVATE_LIST=1` says so. Anything else throws. */
export function namesFor(env = process.env, home = homedir()) {
  const list = listPath(env, home);
  let entries;
  try {
    entries = readNames(list);
  } catch (err) {
    // Where the list is names this home: a refusal does not.
    throw new Error(`${err.message.split(list).join('the private list')}: no text can be read against it`);
  }
  if (entries || env.TARS_NO_PRIVATE_LIST === '1') return entries;
  throw new Error('no private list on this machine: no name could be looked for. Where none can be, TARS_NO_PRIVATE_LIST=1 goes on without it');
}

/**
 * A reader of texts: `reader(text)` gives [{ what, line, until? }], one of each kind a line. `names` false reads no name.
 */
export function textReader({ entries, home = homedir() }) {
  const find = entries ? nameFinder(entries) : null;
  const ofHome = homePattern(home);
  return (text, { names = true } = {}) => {
    const lookForNames = names && find?.mayHold(text);
    const lookForHome = ofHome?.test(text);
    const lookForLink = /claude\.ai\/code\/session_[a-z0-9]|claude-session:/i.test(text);
    if (!lookForNames && !lookForHome && !lookForLink) return [];
    const found = [];
    const lines = text.split(/\r\n|\n|\r/);
    lines.forEach((line, n) => {
      if (lookForNames) {
        // A name of two words may be cut by the end of a line, which a page shows as a space.
        const joined = lines[n + 1] === undefined ? line : `${line} ${lines[n + 1]}`;
        const at = find(joined).filter(([start]) => start < line.length).map(([, , e]) => e);
        const worst = at.find(e => e.mode === 'block') ?? at[0];
        if (worst) found.push({ what: NAME, line: n + 1, until: worst.until });
      }
      if (lookForHome && ofHome.test(line)) found.push({ what: PATH, line: n + 1 });
      if (lookForLink && (/claude\.ai\/code\/session_[a-z0-9]/i.test(line) || /^[\s>*_`-]*claude-session:[\s*_`]*\w/i.test(line))) found.push({ what: LINK, line: n + 1 });
    });
    return found;
  };
}

/** The same text as a page shows it: escapes read, unseen characters out, one case. Its lines stay the same. */
function plain(text) {
  const char = code => (code > 31 && code <= 0x10ffff ? String.fromCodePoint(code) : ' ');
  return text
    .replace(/(?:%[0-9a-f]{2})+/gi, run => { try { return decodeURIComponent(run).replace(/[\r\n]/g, ' '); } catch { return run; } })
    .replace(/\\(?:u\{([0-9a-f]{1,6})\}|u([0-9a-f]{4})|x([0-9a-f]{2}))/gi, (_, long, four, two) => char(parseInt(long ?? four ?? two, 16)))
    .replace(/\\[nrt]/g, ' ')
    .replace(/&#x([0-9a-f]+);?/gi, (_, hex) => char(parseInt(hex, 16)))
    .replace(/&#([0-9]+);?/g, (_, code) => char(Number(code)))
    .replace(/&([a-z])(?:acute|grave|circ|uml|tilde|cedil|ring|caron);/gi, '$1')
    .replace(/&nbsp;/gi, ' ')
    .replace(/&(?:shy|zwj|zwnj);|\p{Cf}/giu, '')
    .toLowerCase();
}

/** A reader of texts about to be published: each is read as it is written, then as a page shows it. */
export function publishedReader(options) {
  const read = textReader(options);
  return text => {
    const found = read(text);
    return [...found, ...read(plain(text)).filter(f => !found.some(({ what, line }) => what === f.what && line === f.line))];
  };
}

/** Every string of a JSON value, under the name of its field, and the names of the fields themselves. */
export function* strings(value, name = '') {
  if (typeof value === 'string') yield { ...(name ? { name } : {}), text: value };
  else if (Array.isArray(value)) for (const v of value) yield* strings(v, name);
  else if (value && typeof value === 'object') {
    yield { text: Object.keys(value).join('\n') };
    for (const [k, v] of Object.entries(value)) yield* strings(v, k);
  }
}

import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { createHash } from 'crypto';
import { isUnder, samePath } from '../platform/path-compare';

/**
 * A folder's own hooks: the commands a project has a CLI run by itself, read for the person to decide on before an
 * agent runs any (BAC-1134). This module reads and compares, and writes nothing.
 *
 * What the person allows is a print: of every hook as it is defined, and of the content of each file of the folder a
 * command names directly, and of nothing else. Any of it changed is another print, which nobody allowed.
 *
 * What cannot be read is never "no hooks": it is said, with the file and why.
 */

export type FolderHook = {
  /** When it runs, as the CLI names it. */
  event: string;
  /** What it applies to, when it says so: a tool's name, a pattern. */
  matcher?: string;
  /** `command`, `http`, `prompt`...; `unknown` for a shape Tars does not know, shown as it is written. */
  kind: string;
  /** What runs, as it is written: shownText shows it. */
  runs: string;
  /** Everything else its definition says (a timeout, a condition), as JSON. */
  options?: string;
  /** The file it comes from: its place in the folder, or its whole path when a link leads outside. */
  from: string;
  /** The files of the folder it names directly. */
  files: string[];
  /** This hook's own print. */
  print: string;
};

export type FolderHooks =
  | { state: 'none' }
  | { state: 'read'; hooks: FolderHook[]; print: string }
  | { state: 'unreadable'; file: string; why: string };

/** Where a project's Claude Code settings are, each a JSON file whose `hooks` is a table of events. */
export const CLAUDE_HOOK_SOURCES: readonly string[] = ['.claude/settings.json', '.claude/settings.local.json'];

const SETTINGS_MAX_BYTES = 1024 * 1024;
/** Past this a named file is not hashed, and the hooks cannot be read whole. */
const NAMED_FILE_MAX_BYTES = 16 * 1024 * 1024;

class Unreadable extends Error {}

const sha256 = (data: string | Buffer) => createHash('sha256').update(data).digest('hex');

const codeOf = (err: unknown) => (err as NodeJS.ErrnoException)?.code;

const isLink = (file: string) => {
  try { return fs.lstatSync(file).isSymbolicLink(); } catch { return false; }
};

/** A file whole, or undefined when it is not there. Never waits: a named pipe opens at once, and is refused. */
function readWhole(file: string, maxBytes: number): Buffer | undefined {
  let fd: number;
  try {
    fd = fs.openSync(file, fs.constants.O_RDONLY | (fs.constants.O_NONBLOCK ?? 0));
  } catch (err) {
    const code = codeOf(err);
    if (code === 'ELOOP') throw new Unreadable('a link that leads back to itself');
    if (code === 'ENOENT' && (isLink(file) || isLink(path.dirname(file)))) throw new Unreadable('a link that leads to nothing');
    if (code === 'ENOENT' || code === 'ENOTDIR') return undefined;
    // Windows opens no folder at all.
    if (code === 'EISDIR') throw new Unreadable('not a file');
    throw new Unreadable(`it could not be opened (${code ?? 'unknown error'})`);
  }
  try {
    const stat = fs.fstatSync(fd);
    if (!stat.isFile()) throw new Unreadable('not a file');
    if (stat.size > maxBytes) throw new Unreadable(`larger than ${maxBytes / 1024 / 1024} MB`);
    return fs.readFileSync(fd);
  } catch (err) {
    if (err instanceof Unreadable) throw err;
    throw new Unreadable(`it could not be read (${codeOf(err) ?? 'unknown error'})`);
  } finally {
    fs.closeSync(fd);
  }
}

/** A value as JSON with its keys in order, so that two layouts of one thing are one text. */
function ordered(value: unknown): string {
  return JSON.stringify(value, (_key, v) => (v && typeof v === 'object' && !Array.isArray(v)
    ? Object.fromEntries(Object.entries(v).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)))
    : v));
}

const isTable = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);

type Entry = { event: string; matcher?: string; def: unknown; /** Where the shape stopped being the one known: part of the print. */ odd?: 'table' | 'event' | 'group' };

/** Each hook of a settings file's `hooks`. A shape that is not the one known is one entry, whole: never dropped. */
function entriesOf(hooks: unknown): Entry[] {
  if (hooks === undefined || hooks === null) return [];
  if (!isTable(hooks)) return [{ event: 'unknown', def: hooks, odd: 'table' }];
  return Object.entries(hooks).flatMap(([event, groups]): Entry[] => {
    if (!Array.isArray(groups)) return [{ event, def: groups, odd: 'event' }];
    return groups.flatMap((group): Entry[] => {
      if (!isTable(group) || !Array.isArray(group.hooks)) return [{ event, def: group, odd: 'group' }];
      // Anything of the group beside its two known keys goes with each of its hooks, or its change would not show.
      const { matcher, hooks: defs, ...rest } = group;
      const known = matcher === undefined || typeof matcher === 'string';
      const more = { ...rest, ...(known ? {} : { matcher }) };
      return defs.map((def) => ({
        event,
        ...(typeof matcher === 'string' && matcher ? { matcher } : {}),
        def: Object.keys(more).length ? { group: more, hook: def } : def,
      }));
    });
  });
}

/** What runs, for the kinds known: a command, an address, a prompt. Anything else as it is written. */
function runsOf(def: unknown): { kind: string; runs: string; options?: string } {
  const grouped = isTable(def) && isTable(def.hook) && isTable(def.group);
  const hook = grouped ? def.hook : def;
  if (!isTable(hook) || typeof hook.type !== 'string') return { kind: 'unknown', runs: typeof hook === 'string' ? hook : ordered(hook) };
  const main = ['command', 'url', 'prompt'].find((k) => typeof hook[k] === 'string' && hook[k]);
  if (!main) return { kind: hook.type, runs: ordered(hook) };
  // Its arguments, when it gives them apart: a command shown without them would not be what runs.
  const args = Array.isArray(hook.args) ? hook.args : [];
  const rest = Object.fromEntries(Object.entries(hook).filter(([k]) => k !== 'type' && k !== main && !(k === 'args' && Array.isArray(hook.args))));
  const more = { ...rest, ...(grouped ? { group: def.group } : {}) };
  return {
    kind: hook.type,
    runs: [hook[main] as string, ...args.map((a) => (typeof a === 'string' ? a : ordered(a)))].join(' '),
    ...(Object.keys(more).length ? { options: ordered(more) } : {}),
  };
}

/** Every piece of a command that could be a file's name: what is between quotes, whole, and each word, quotes kept or dropped. */
function piecesOf(command: string): string[] {
  const text = command.replace(/\$(?:CLAUDE_PROJECT_DIR\b|\{CLAUDE_PROJECT_DIR\})/g, '.');
  const quoted = [...text.matchAll(/"([^"]*)"|'([^']*)'/g)].map((m) => m[1] ?? m[2]);
  const inWords = (t: string) => t.split(/[\s"'`;|&()<>=,]+/);
  return [...new Set([...quoted, ...inWords(text), ...inWords(text.replace(/["']/g, ''))])].filter(Boolean);
}

/** The files of the folder a command names, with their content's hash; one that is named and is not there, too. */
function namedFiles(command: string, folder: string): Array<{ file: string; content: string }> {
  const found = new Map<string, string>();
  for (const piece of piecesOf(command)) {
    // A whole command between quotes, an option and an address are no file's name.
    if (piece.includes('\0') || piece.length > 1024 || piece.startsWith('-') || /^[a-z][a-z0-9+.-]+:\/\//i.test(piece)) continue;
    const file = path.resolve(folder, piece);
    if (!isUnder(file, folder)) continue;
    const name = path.relative(folder, file).split(path.sep).join('/');
    let stat: fs.Stats | undefined;
    try { stat = fs.statSync(file); } catch { /* not there */ }
    if (!stat) {
      // Only what is written as a path: `npm`, `run` and `lint` name nothing.
      if (/[\\/]/.test(piece) && !/\s/.test(piece)) found.set(name, 'not there');
    } else if (stat.isFile()) {
      let content: Buffer | undefined;
      try { content = readWhole(file, NAMED_FILE_MAX_BYTES); } catch (err) {
        throw err instanceof Unreadable ? new Unreadable(`it names ${name}: ${err.message}`) : err;
      }
      found.set(name, content ? sha256(content) : 'not there');
    }
  }
  return [...found].map(([file, content]) => ({ file, content })).sort((a, b) => (a.file < b.file ? -1 : 1));
}

/** The real path of a file that was just read; the one given when the system does not say. */
function realOf(file: string): string {
  try { return fs.realpathSync.native(file); } catch { return file; }
}

/**
 * The folder's own hooks, from `sources` (places in the folder). `home`: the person's own settings are never a
 * folder's, neither in the home folder nor behind a link to them; they run whatever the folder.
 */
export function readFolderHooks(folder: string, sources: readonly string[], home: string = os.homedir()): FolderHooks {
  const root = realOf(path.resolve(folder));
  const own = sources.map((source) => realOf(path.join(home, source)));
  const hooks: FolderHook[] = [];
  for (const source of sources) {
    const file = path.join(root, source);
    try {
      const raw = readWhole(file, SETTINGS_MAX_BYTES);
      if (!raw) continue;
      const real = realOf(file);
      if (own.some((mine) => samePath(mine, real))) continue;
      const text = raw.toString('utf8').replace(/^\ufeff/, '');
      if (!text.trim()) continue;
      let settings: unknown;
      try { settings = JSON.parse(text); } catch { throw new Unreadable('not JSON'); }
      if (!isTable(settings)) throw new Unreadable('not JSON settings');
      const from = isUnder(real, root) ? path.relative(root, real).split(path.sep).join('/') : real;
      for (const { event, matcher, def, odd } of entriesOf(settings.hooks)) {
        const { kind, runs, options } = runsOf(def);
        const named = namedFiles(runs, root);
        hooks.push({
          event, ...(matcher ? { matcher } : {}), kind, runs, ...(options ? { options } : {}), from,
          files: named.filter((n) => n.content !== 'not there').map((n) => n.file),
          print: sha256(ordered([event, matcher ?? null, odd ?? null, def, named])),
        });
      }
    } catch (err) {
      if (!(err instanceof Unreadable)) throw err;
      return { state: 'unreadable', file: source, why: err.message };
    }
  }
  if (hooks.length === 0) return { state: 'none' };
  return { state: 'read', hooks, print: sha256(JSON.stringify(hooks.map((h) => h.print).sort())) };
}

/** What changed from one reading to the next: each hook of `now` is new, or stayed; what is left of `before` is gone. */
export function hookChanges(before: readonly FolderHook[], now: readonly FolderHook[]): { added: FolderHook[]; gone: FolderHook[]; stayed: FolderHook[] } {
  const gone = [...before];
  const added: FolderHook[] = [];
  const stayed: FolderHook[] = [];
  for (const hook of now) {
    const at = gone.findIndex((h) => h.print === hook.print);
    if (at < 0) { added.push(hook); continue; }
    gone.splice(at, 1);
    stayed.push(hook);
  }
  return { added, gone, stayed };
}

const BREAKS: Record<string, string> = { '\n': '\\n', '\r': '\\r', '\t': '\\t' };

/**
 * A text as the person reads it before an answer: on one line, with every character that hides, turns the text around
 * or passes for a space written out by its number.
 */
export function shownText(text: string): string {
  return text.replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}\p{Zs}]/gu, (c) => (c === ' ' ? c : BREAKS[c] ?? `\\u{${c.codePointAt(0)!.toString(16)}}`));
}

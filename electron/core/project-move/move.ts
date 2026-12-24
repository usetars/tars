import * as crypto from 'crypto';
import * as fs from 'fs';
import * as path from 'path';
import { encodeClaudeProjectDir } from '../../platform/claude-project-dir';
import { isUnder, pathKey, samePath } from '../../platform/path-compare';
import { projectFilesKey } from '../../utils/project-files';
import { writeSecretFileSync } from '../../utils/secret-file';
import { updateSharedJsonSync } from '../../utils/shared-file';
import { formerPathsOf } from '../project-former-paths';
import { FILES, moverOf, MoveRefused, type Mover } from './places';

/**
 * Everything kept under a project's path, moved to follow its folder: the user has moved the folder itself, and says
 * where it is. All of it or nothing.
 *
 * - The folders the CLIs name after a project (Claude Code's, with its memory; Qwen Code's) are renamed, for the project
 *   and each folder of it one has worked in. No conversation is opened, and nothing is written over.
 * - Where the new name is taken, what Claude Code keeps goes in file by file: each conversation has an id of its own.
 *   Two files of one name stop the move, and are named. Qwen Code's are never put together: nobody has seen it done.
 * - The project's entry in Claude Code's own file (its trust, its MCP servers) is copied under the new path, the old one
 *   left.
 * - Tars's own files are rewritten (places.ts).
 *
 * It is planned whole, every file read and every name looked at, before the first change. Then a journal says each step
 * and keeps what each file held, in ~/.tars-private, and the steps run in one go: nothing else of Tars's runs between
 * two of them. A step that fails, or a Tars that stopped in the middle (recoverMoves, at the next start), and those
 * done are taken back, last first; but never over what somebody else wrote since. Its journal goes once it is over.
 */

export interface MoveDeps {
  dataDir: string;
  privateDir: string;
  /** Claude Code's own file, `~/.claude.json`: each other account's copies it as an agent starts there. */
  claudeJson: string;
  /** Claude Code's `projects` folders: the first account's, and each other's that is not a link to it. */
  claudeRoots(): string[];
  qwenRoot(): string;
  /** The folders inside the project a CLI may have worked in, by their path before: its worktrees. */
  folders(): string[];
  /** Every project's folder: this one's, those inside it, which follow with it, and the others. */
  projects(): string[];
  lessonsKey(): Buffer | undefined;
  /** What the stores in memory have not written yet, written. */
  flush(): void;
  /** Every store in memory reads its file again. */
  adopt(): void;
  now?: () => number;
  platform?: NodeJS.Platform;
  realpath?: (p: string) => string;
  /** The tests' way to have a step fail. */
  beforeStep?: (n: number) => void;
}

export interface MoveRequest { from: string; to: string }
export type Moved =
  | { ok: true; /** Folders of conversations renamed, and what went into one already there. */ conversations: number }
  /** `stuck`: some of it could not be put back; the next start tries again. */
  | { ok: false; code: 'refused' | 'failed' | 'stuck'; error: string };

type Entry = { key: string; before?: unknown; wrote: unknown };
type Step =
  /** A folder, or one entry of it that goes into another. `inode`: the one it had when the move was planned. */
  | { kind: 'folder'; from: string; to: string; inode: string }
  | { kind: 'entries'; file: string; entries: Entry[] }
  /** `backup`: the file that holds what it held; none, there was no file. `after`: the sha256 of what is written. */
  | { kind: 'file'; file: string; backup?: string; after: string };
interface Journal extends MoveRequest { version: 1; id: string; at: string; steps: Step[]; done?: true }

export interface MovePlan extends MoveRequest {
  id: string;
  steps: Step[];
  /** What each `file` step writes, and what it found, by its path. */
  texts: Map<string, { before?: string; after: string }>;
  conversations: number;
}

/** A list some versions of Claude Code keep of a folder's sessions, for their picker: the one there stays, and so does this one. */
const LEFT_THERE = new Set(['sessions-index.json']);
const JOURNAL = 'journal.json';
const MOVE_ID = /^mv-[0-9]+-[0-9a-f]{6}$/;
const movesDir = (deps: Pick<MoveDeps, 'privateDir'>) => path.join(deps.privateDir, 'project-moves');
const sha = (text: string) => crypto.createHash('sha256').update(text, 'utf8').digest('hex');
const isObj = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);
const reasonOf = (err: unknown) => (err as NodeJS.ErrnoException)?.code ?? (err instanceof Error ? err.message : String(err));
const IN_WORDS: Record<string, string> = {
  EACCES: 'permission denied', EPERM: 'permission denied', ENOSPC: 'the disk is full', EROFS: 'the disk is read only',
  EBUSY: 'another program is using one of its files', EEXIST: 'another program wrote there meanwhile',
};
/** The same for the person who reads it: never a code. */
const inWords = (err: unknown): string => {
  const code = (err as NodeJS.ErrnoException)?.code;
  return code ? IN_WORDS[code] ?? 'the disk answered with an error' : 'a step failed';
};

/** Something is there, a link that leads nowhere included; what cannot be looked at counts as there. */
function present(p: string): boolean {
  try { fs.lstatSync(p); return true; } catch (err) { return !['ENOENT', 'ENOTDIR'].includes((err as NodeJS.ErrnoException).code ?? ''); }
}

function textOf(file: string): string | undefined {
  try { return fs.readFileSync(file, 'utf8'); } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw new MoveRefused(`${path.basename(file)} could not be read: ${inWords(err)}. Nothing was changed.`);
  }
}
function parsed(file: string, text: string): unknown {
  try { return JSON.parse(text); } catch { throw new MoveRefused(`${path.basename(file)} could not be read: it is damaged. Nothing was changed.`); }
}

/** A path as the system names it: the real path of what is left of it, then the rest. A link to a folder that is gone is followed. */
export function realOf(p: string, realpath: (p: string) => string = fs.realpathSync.native, links = 8): string {
  try { return realpath(p); } catch { /* gone, or part of it */ }
  let link: string | undefined;
  try { if (links) link = fs.readlinkSync(p); } catch { /* no link */ }
  if (link !== undefined) return realOf(path.resolve(realOf(path.dirname(p), realpath, links - 1), link), realpath, links - 1);
  const up = path.dirname(p);
  return up === p ? p : path.join(realOf(up, realpath, links), path.basename(p));
}

const inodeOf = (p: string) => fs.lstatSync(p, { bigint: true }).ino.toString();
/** Still the file it was, by its number; some disks number none, and say 0. */
export const sameInode = (was: string, is: string) => was !== '0' && was === is;

/** One folder under two names: on a disk that takes `Atlas` and `atlas` as one. */
function sameEntry(a: string, b: string): boolean {
  try {
    const [x, y] = [fs.lstatSync(a, { bigint: true }), fs.lstatSync(b, { bigint: true })];
    return x.ino !== BigInt(0) && x.ino === y.ino && x.dev === y.dev;
  } catch { return false; }
}

const nothing = (v: unknown) => v === undefined || v === null || v === '' || (Array.isArray(v) && !v.length) || (isObj(v) && !Object.keys(v).length);
/** What a project's entry holds, with what it lacks from the one it had, its MCP servers by name: what is set there stays. */
const filled = (there: unknown, had: Record<string, unknown>): Record<string, unknown> => {
  if (!isObj(there)) return had;
  const all = { ...had, ...Object.fromEntries(Object.entries(there).filter(([k, v]) => !(nothing(v) && !nothing(had[k])))) };
  return isObj(there.mcpServers) && isObj(had.mcpServers) ? { ...all, mcpServers: { ...had.mcpServers, ...there.mcpServers } } : all;
};

/** A key as Claude Code writes it: on Windows, with `/` where it had some. */
const keyAt = (key: string, m: Mover) => { const next = m.at(key); return m.platform === 'win32' && next !== key && key.includes('/') && !key.includes('\\') ? next.replace(/\\/g, '/') : next; };

/** Everything the move will do, nothing of it done. Throws MoveRefused. */
export function planMove({ from, to }: MoveRequest, deps: MoveDeps): MovePlan {
  const platform = deps.platform ?? process.platform;
  const real = (p: string) => realOf(p, deps.realpath);
  const m = moverOf({ from, to, realFrom: real(from), realTo: real(to), platform });
  const now = (deps.now ?? Date.now)();
  const id = `mv-${now}-${crypto.randomBytes(3).toString('hex')}`;
  const steps: Step[] = [];

  const claudeText = textOf(deps.claudeJson);
  const claude = claudeText?.trim() ? parsed(deps.claudeJson, claudeText) : undefined;
  const known = isObj(claude) && isObj(claude.projects) ? claude.projects : {};

  // Each folder of the project a CLI may have worked in, under every name it may have been filed by.
  const isIts = (p: string) => m.at(p) !== p;
  const its = [...new Set([from, real(from), ...deps.folders(), ...deps.folders().map(real), ...Object.keys(known)])].filter(isIts);
  const others = [...new Set([...deps.projects(), ...Object.keys(known)])].filter(p => !isIts(p));
  // The project, and those inside it.
  const inside = deps.projects().filter(p => isIts(p) && !samePath(p, from, platform));
  const projects = [from, ...inside.filter((p, i) => inside.findIndex(q => samePath(p, q, platform)) === i)];
  // Back where it was once: what is left there is its own, and older.
  const back = formerPathsOf(from, path.join(deps.privateDir, 'project-registry.json'), deps.projects(), platform).some(p => samePath(p, to, platform));

  /** What will stand at a path once the steps planned so far are done, by where it is now; null, nothing will. */
  const standing = (p: string): string | null => {
    let at = p;
    for (const step of [...steps].reverse()) {
      if (step.kind !== 'folder') continue;
      if (samePath(at, step.to, platform) || isUnder(at, step.to, platform)) at = path.join(step.from, path.relative(step.to, at));
      else if (samePath(at, step.from, platform) || isUnder(at, step.from, platform)) return null;
    }
    return present(at) ? at : null;
  };
  const isFolder = (p: string) => fs.lstatSync(p).isDirectory();
  /** Into a folder already there, entry by entry; two of one name, `clash` says which. */
  const bring = (source: string, target: string, clash: (target: string) => MoveRefused): void => {
    const there = standing(target);
    if (there === null || sameEntry(source, there)) steps.push({ kind: 'folder', from: source, to: target, inode: inodeOf(source) });
    else if (isFolder(source) && isFolder(there)) for (const name of fs.readdirSync(source).sort()) bring(path.join(source, name), path.join(target, name), clash);
    else if (!LEFT_THERE.has(path.basename(source))) throw clash(target);
  };
  /** The folder `dir` keeps for each of these, under its new name. `together`: what a refusal calls them, whose entries may join those there. */
  const rename = (dir: string, nameOf: (p: string) => string, folders: string[], keeper: { who: string; together?: string }) => {
    // By their keys: on Windows, two spellings of a folder's name are one folder.
    const todo = new Map<string, { source: string; target: string; folder: string }>();
    for (const folder of folders) {
      const [was, will] = [nameOf(folder), nameOf(m.at(folder))];
      const source = path.join(dir, was);
      if (was === will || todo.has(pathKey(source, platform)) || !present(source)) continue;
      const shared = others.find(o => nameOf(o) === was);
      if (shared) throw new MoveRefused(`${shared} shares the folder its conversations are kept in, and Tars cannot tell whose they are.`);
      todo.set(pathKey(source, platform), { source, target: path.join(dir, will), folder });
    }
    while (todo.size) {
      // One that takes the name of another waits until that one has left it.
      const [key, { source, target, folder }] = [...todo].find(([k, t]) => pathKey(t.target, platform) === k || !todo.has(pathKey(t.target, platform))) ?? [...todo][0];
      todo.delete(key);
      const there = standing(target);
      if (keeper.together === undefined && there !== null && !sameEntry(source, there)) {
        throw new MoveRefused(samePath(there, target, platform)
          ? `${keeper.who} already keeps conversations for ${m.at(folder)}, and Tars cannot put the two together. Rename the project's folder, then choose it again.`
          : `${keeper.who} keeps its conversations under two names, and Tars cannot put the two together.`);
      }
      bring(source, target, at => new MoveRefused(`${keeper.who} has ${path.relative(target, at) || keeper.together} for both folders. Rename ${at}, then try again.`));
    }
  };
  for (const root of new Set(deps.claudeRoots())) rename(root, encodeClaudeProjectDir, its, { who: 'Claude Code', together: 'conversations' });
  const qwenName = (p: string) => (platform === 'win32' ? p.toLowerCase() : p).replace(/[^a-zA-Z0-9]/g, '-');
  rename(deps.qwenRoot(), qwenName, its, { who: 'Qwen Code' });
  const conversations = steps.length;
  rename(path.join(deps.dataDir, 'project-files'), p => projectFilesKey(p, platform) ?? '', projects, { who: 'Tars', together: 'reports' });
  rename(path.join(deps.dataDir, 'observations'), p => `${p.replace(/[^a-zA-Z0-9]/g, '-')}.jsonl`, [...new Set([...projects, ...projects.map(real)])], { who: 'Tars', together: 'observations' });

  // One entry for each folder, whatever spellings it is named by there.
  const entries = new Map<string, Entry>();
  for (const [key, had] of Object.entries(known)) {
    const next = keyAt(key, m);
    if (next === key || !isObj(had)) continue;
    const place = pathKey(next, platform);
    const one = entries.get(place);
    if (one) { one.wrote = filled(one.wrote, had); continue; }
    const there = Object.keys(known).find(k => pathKey(k, platform) === place);
    const held = there === undefined ? undefined : known[there];
    entries.set(place, { key: there ?? next, ...(there === undefined ? {} : { before: held }), wrote: back && isObj(held) ? { ...held, ...had } : filled(held, had) });
  }
  if (entries.size) steps.push({ kind: 'entries', file: deps.claudeJson, entries: [...entries.values()] });

  const texts: MovePlan['texts'] = new Map();
  const ctx = { lessonsKey: deps.lessonsKey, now, moveId: id, projects };
  for (const place of FILES) {
    const dir = place.in === 'data' ? deps.dataDir : deps.privateDir;
    const files = place.each ? namesIn(path.join(dir, place.each)).map(n => path.join(dir, place.each as string, n, place.name)) : [path.join(dir, place.name)];
    for (const file of files) {
      const before = textOf(file);
      if (before === undefined && !place.made) continue;
      let held: unknown;
      if (before !== undefined) {
        try { held = parsed(file, before); } catch (err) { if (place.spare) continue; throw err; }
      }
      const next = place.move(held, m, ctx);
      if (before !== undefined && JSON.stringify(next) === JSON.stringify(held)) continue;
      // As it was laid out: Tars writes some of them on one line.
      const after = before !== undefined && !/^\s*[[{]\s*\n/.test(before) ? JSON.stringify(next) : `${JSON.stringify(next, null, 2)}\n`;
      texts.set(file, { ...(before === undefined ? {} : { before }), after });
      steps.push({ kind: 'file', file, ...(before === undefined ? {} : { backup: `${texts.size}.json` }), after: sha(after) });
    }
  }
  return { id, from, to, steps, texts, conversations };
}

function namesIn(dir: string): string[] {
  try { return fs.readdirSync(dir).sort(); } catch { return []; }
}

/** On the disk itself, before what it guards is changed: a journal the power cut lost would guard nothing. */
function writeForSure(file: string, text: string): void {
  writeSecretFileSync(file, text);
  const fd = fs.openSync(file, 'r+');
  try { fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
}
const keepJournal = (dir: string, journal: Journal) => writeForSure(path.join(dir, JOURNAL), `${JSON.stringify(journal, null, 2)}\n`);
/** A move's own folder: its journal and its copies. */
const forget = (dir: string) => fs.rmSync(dir, { recursive: true, force: true });

/**
 * The move, a step at a time, each given before it is done. Its journal is on the disk before the first; it says "done"
 * after the last, once memory has read the files again.
 */
export function* movingSteps(plan: MovePlan, deps: MoveDeps): Generator<Step, void> {
  const dir = path.join(movesDir(deps), plan.id);
  for (const step of plan.steps) {
    const before = step.kind === 'file' ? plan.texts.get(step.file)?.before : undefined;
    if (step.kind === 'file' && step.backup && before !== undefined) writeForSure(path.join(dir, step.backup), before);
  }
  const journal: Journal = { version: 1, id: plan.id, from: plan.from, to: plan.to, at: new Date((deps.now ?? Date.now)()).toISOString(), steps: plan.steps };
  keepJournal(dir, journal);
  for (const [n, step] of plan.steps.entries()) {
    yield step;
    if (step.kind === 'folder') {
      if (present(step.to) && !sameEntry(step.from, step.to)) {
        // Not this move's: what puts it back must not take it for its own.
        keepJournal(dir, { ...journal, steps: plan.steps.slice(0, n) });
        throw Object.assign(new Error(`${step.to} was made meanwhile`), { code: 'EEXIST' });
      }
      fs.renameSync(step.from, step.to);
    }
    else if (step.kind === 'file') writeSecretFileSync(step.file, plan.texts.get(step.file)?.after ?? '');
    else writeEntries(step.file, projects => { for (const { key, wrote } of step.entries) projects[key] = wrote; });
  }
  deps.adopt();
  keepJournal(dir, { ...journal, done: true });
}

/** Claude Code's own file, changed as every other write of Tars's to it: under its lock, from what it holds now. */
function writeEntries(file: string, change: (projects: Record<string, unknown>) => void): void {
  const outcome = updateSharedJsonSync<Record<string, unknown>>(file, held => {
    const projects = { ...(isObj(held?.projects) ? held.projects : {}) };
    change(projects);
    return { ...held, projects };
  });
  if (outcome !== 'written' && outcome !== 'unchanged') throw new Error(`${path.basename(file)} is ${outcome}`);
}

/** Takes one step back. What somebody else changed since is left as it is, and named. */
function takeBack(step: Step, dir: string): string | undefined {
  if (step.kind === 'folder') {
    if (present(step.from) && !sameEntry(step.from, step.to)) {
      // Not renamed yet, its new name taken or not by what an earlier step was to take away; or renamed, and somebody has
      // made the old name again: neither is touched.
      if (present(step.to) && !sameInode(step.inode, inodeOf(step.from))) throw new Error(`both ${step.from} and ${step.to} are there`);
      return undefined;
    }
    fs.renameSync(step.to, step.from);
    return undefined;
  }
  if (step.kind === 'entries') {
    if (!present(step.file)) return undefined;
    let left = false;
    writeEntries(step.file, projects => {
      for (const { key, before, wrote } of step.entries) {
        // Changed since: a program works there, and it is its own.
        if (JSON.stringify(projects[key]) !== JSON.stringify(wrote)) {
          left ||= JSON.stringify(projects[key]) !== JSON.stringify(before);
          continue;
        }
        if (before === undefined) delete projects[key];
        else projects[key] = before;
      }
    });
    return left ? path.basename(step.file) : undefined;
  }
  const now = textOf(step.file);
  const before = step.backup ? fs.readFileSync(path.join(dir, step.backup), 'utf8') : undefined;
  if (now === before) return undefined;
  if (now === undefined || sha(now) !== step.after) return path.basename(step.file);
  if (before !== undefined) writeSecretFileSync(step.file, before);
  else fs.rmSync(step.file, { force: true });
  return undefined;
}

/** Takes back what was done, last first. What could not be stays in the journal, for the next start; `changed`: left as somebody else made it. */
function putBack(dir: string, journal: Journal): { whole: boolean; changed: string[] } {
  const left: Step[] = [];
  const changed: string[] = [];
  for (const step of [...journal.steps].reverse()) {
    try {
      const name = takeBack(step, dir);
      if (name) changed.push(name);
    } catch (err) {
      console.error(`[project-move] ${step.kind === 'folder' ? step.to : step.file} could not be put back: ${reasonOf(err)}`);
      left.unshift(step);
    }
  }
  if (left.length) keepJournal(dir, { ...journal, steps: left });
  else forget(dir);
  if (changed.length) console.warn(`[project-move] left as another program made it: ${changed.join(', ')}`);
  return { whole: !left.length, changed };
}

/** Why the move would be refused, in a sentence, or null. Everything is read, and nothing that is moved is changed. */
export function whyNotMoved(request: MoveRequest, deps: MoveDeps): string | null {
  const plan = planned(request, deps);
  return typeof plan === 'string' ? plan : null;
}

function planned(request: MoveRequest, deps: MoveDeps): MovePlan | string {
  try {
    if (namesIn(movesDir(deps)).some(n => MOVE_ID.test(n))) return 'an earlier move is not finished. Restart Tars, which puts it back.';
    deps.flush();
    return planMove(request, deps);
  } catch (err) {
    if (err instanceof MoveRefused) return err.message;
    console.error(`[project-move] ${request.from} to ${request.to} was not planned: ${reasonOf(err)}`);
    return `${inWords(err)}. Nothing was changed.`;
  }
}

/** Moves everything kept under `from` to `to`, or changes nothing. The caller has made sure none of its agents runs. */
export function moveProject(request: MoveRequest, deps: MoveDeps): Moved {
  const plan = planned(request, deps);
  if (typeof plan === 'string') return { ok: false, code: 'refused', error: plan };
  const dir = path.join(movesDir(deps), plan.id);
  let begun = 0;
  try {
    for (const step of movingSteps(plan, deps)) {
      void step;
      deps.beforeStep?.(begun);
      begun += 1;
    }
  } catch (err) {
    console.error(`[project-move] ${request.from} to ${request.to} stopped: ${reasonOf(err)}`);
    const journal = journalIn(dir);
    let { whole, changed } = { whole: true, changed: [] as string[] };
    if (journal) ({ whole, changed } = putBack(dir, journal));
    else forget(dir);
    if (journal) {
      try { deps.adopt(); } catch (again) { console.error(`[project-move] not read again: ${reasonOf(again)}`); whole = false; }
    }
    return whole
      ? { ok: false, code: 'failed', error: `${inWords(err)}. Everything is back as it was${changed.length ? `, but ${changed.join(' and ')}, which another program changed meanwhile` : ''}.` }
      : { ok: false, code: 'stuck', error: `${inWords(err)}, and some of it could not be put back. Restart Tars, which tries again.` };
  }
  try { forget(dir); } catch (err) { console.warn(`[project-move] ${dir} stays: ${reasonOf(err)}`); }
  return { ok: true, conversations: plan.conversations };
}

function journalIn(dir: string): Journal | null {
  try {
    const j = JSON.parse(fs.readFileSync(path.join(dir, JOURNAL), 'utf8')) as Journal;
    return j?.version === 1 && Array.isArray(j.steps) && typeof j.from === 'string' && typeof j.to === 'string' ? j : null;
  } catch { return null; }
}

/**
 * At the start, before anything reads the files: a move Tars stopped in the middle of is put back, one that was over
 * leaves its folder. A folder with no journal is one that had not begun.
 */
export function recoverMoves(deps: Pick<MoveDeps, 'privateDir'>): { putBack: MoveRequest[]; stuck: MoveRequest[] } {
  const out = { putBack: [] as MoveRequest[], stuck: [] as MoveRequest[] };
  for (const name of namesIn(movesDir(deps)).filter(n => MOVE_ID.test(n))) {
    const dir = path.join(movesDir(deps), name);
    const journal = journalIn(dir);
    try {
      if (!journal && present(path.join(dir, JOURNAL))) {
        console.error(`[project-move] ${path.join(dir, JOURNAL)} could not be read: left as it is`);
      } else if (!journal || journal.done) forget(dir);
      else (putBack(dir, journal).whole ? out.putBack : out.stuck).push({ from: journal.from, to: journal.to });
    } catch (err) { console.error(`[project-move] ${dir}: ${reasonOf(err)}`); }
  }
  return out;
}

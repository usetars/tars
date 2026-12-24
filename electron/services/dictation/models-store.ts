import * as fs from 'fs';
import * as path from 'path';
import { LAUNCH_MIN_FREE_BYTES } from '../../core/disk-space';
import type { Download, DownloadAsk } from '../../host/engine-host';
import { ownerOnlyDirSync } from '../../platform/owner-only';
import { isUnder, samePath } from '../../platform/path-compare';
import { renameReplacingSync, unlinkRetryingSync } from '../../platform/rename-replacing';
import { MANIFEST, PART, PARTIAL, type CatalogEntry, type CatalogFile } from './catalog';
import { FileSum, NO_FOLLOW, sumOfFile, sumOfHandle } from './checksum';

/**
 * The dictation models on the disk (3.0.0, FRO-851): fetched, checked, put in place, repaired and removed. Its failures
 * are listed in __tests__/electron/services/dictation/models-store.test.ts.
 *
 *   <root>/<id>/           a model in place: every file checked against the catalog, then the folder renamed in one step
 *   <root>/<id>.partial/   one being fetched, or left by a failure or a quit: `<file>` is whole, `<file>.part` is not
 *
 * What decides is the catalog compiled into Tars, never what sits beside the files: `manifest.json` is only a record.
 * A file's sha256 is read from its bytes each time it is used here, one left by an earlier run included.
 *
 * Tars writes and removes the names the catalog gives and its own two suffixes, in folders that are plain ones, and
 * nothing else: whatever else is in a model's folder stays. Only the window's click starts a download
 * (handlers/dictation-handlers.ts).
 */

export type DictationModelState =
  | { kind: 'absent' }
  | { kind: 'downloading'; received: number; total: number }
  | { kind: 'paused'; received: number; total: number }
  | { kind: 'verifying' }
  | { kind: 'installed' }
  | { kind: 'damaged'; why: string }
  | { kind: 'failed'; reason: string };

export interface DictationModelView {
  id: string;
  name: string;
  languages: readonly string[];
  license: string;
  attribution: string;
  sizeBytes: number;
  state: DictationModelState;
  /** The room on the disk: what is left to fetch, what Tars keeps free beyond it, what there is, and whether it is enough. */
  disk: { needed: number; kept: number; free: number | null; enough: boolean };
}

export type DictationAnswer = { ok: true } | { ok: false; reason: string };

/** What stays free on the disk: under it Tars starts no agent. */
export const KEEP_FREE_BYTES = LAUNCH_MIN_FREE_BYTES;
const MAX_REDIRECTS = 5;
const RETRY_AFTER_MS = [1000, 4000, 16_000];
/** A server that sends nothing for this long is given up, and asked again. */
const IDLE_MS = 60_000;
const PROGRESS_EVERY_MS = 250;

export interface ModelsStoreDeps {
  /** `<userData>/dictation-models`. */
  root: string;
  /** The folder every agent is handed: the models are never under it. */
  notUnder: string;
  catalog: readonly CatalogEntry[];
  download(url: string, ask: DownloadAsk): Promise<Download>;
  freeBytes(): number | null;
  say(id: string, state: DictationModelState): void;
  // For the tests.
  wait?: (ms: number, signal: AbortSignal) => Promise<void>;
  now?: () => number;
  idleMs?: number;
  platform?: NodeJS.Platform;
  io?: Partial<ModelsIo>;
}

interface ModelsIo {
  write(handle: fs.promises.FileHandle, chunk: Uint8Array, position: number): Promise<void>;
  rename(from: string, to: string): void;
  unlink(file: string): void;
  syncFolder(dir: string): void;
}

export interface ModelsStore {
  list(): DictationModelView[];
  /** `ok` once it has started: how it goes, and how it ends, is said by the model's state. */
  download(id: unknown): DictationAnswer;
  repair(id: unknown): DictationAnswer;
  cancel(id: unknown): Promise<{ ok: boolean }>;
  remove(id: unknown): Promise<DictationAnswer>;
  /** Settles once nothing is being fetched. */
  settled(): Promise<void>;
  /** Tars quits: what is being fetched stops where it is, and nothing starts any more. */
  stop(): Promise<void>;
}

/** A failure the window is told, in Tars's words: never a path, a code nor an address. */
class Refusal extends Error {}
/** A failure another try may mend. */
class Interrupted extends Error {}

const defaultIo: ModelsIo = {
  async write(handle, chunk, position) {
    for (let done = 0; done < chunk.length;) {
      done += (await handle.write(chunk, done, chunk.length - done, position + done)).bytesWritten;
    }
  },
  rename: renameReplacingSync,
  unlink: unlinkRetryingSync,
  syncFolder(dir) {
    const fd = fs.openSync(dir, fs.constants.O_RDONLY);
    try { fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
  },
};

const FULL = new Set(['ENOSPC', 'EDQUOT']);
const UNWRITABLE = new Set(['EIO', 'EACCES', 'EPERM', 'EBUSY', 'EROFS', 'EBADF']);

const pause = (ms: number, signal: AbortSignal): Promise<void> => new Promise((resolve, reject) => {
  const stop = () => { clearTimeout(timer); reject(new Error('stopped')); };
  const timer = setTimeout(() => { signal.removeEventListener('abort', stop); resolve(); }, ms);
  signal.addEventListener('abort', stop, { once: true });
});

const codeOf = (err: unknown): string => String((err as NodeJS.ErrnoException)?.code ?? '');
/** `670 MB`, `2.15 GB`: the units a disk and a model's host count in. */
const sizeWords = (bytes: number): string => (bytes < 1e9 ? `${Math.floor(bytes / 1e6)} MB` : `${(Math.floor(bytes / 1e7) / 100).toFixed(2)} GB`);

type Kind = 'none' | 'folder' | 'file' | 'other';
function kindOf(at: string): Kind {
  try {
    const stat = fs.lstatSync(at);
    return stat.isDirectory() ? 'folder' : stat.isFile() ? 'file' : 'other';
  } catch (err) {
    return codeOf(err) === 'ENOENT' ? 'none' : 'other';
  }
}
/** A plain file's size, or 0. */
const sizeOf = (at: string): number => {
  try {
    const stat = fs.lstatSync(at);
    return stat.isFile() ? stat.size : 0;
  } catch { return 0; }
};

interface Running {
  entry: CatalogEntry;
  repairing: boolean;
  /** A file of it was found missing or changed. */
  wrong?: true;
  received: number;
  saidAt: number;
  state: DictationModelState;
  abort: AbortController;
  done: Promise<void>;
}

export function createModelsStore(deps: ModelsStoreDeps): ModelsStore {
  const { root, catalog } = deps;
  if (samePath(root, deps.notUnder) || isUnder(root, deps.notUnder)) throw new Error('The dictation models cannot be kept where agents are handed');
  const platform = deps.platform ?? process.platform;
  const now = deps.now ?? Date.now;
  const wait = deps.wait ?? pause;
  const io: ModelsIo = { ...defaultIo, ...deps.io };
  const models = catalog.filter(e => e.engine !== 'vad');
  /** One at a time. */
  let running: Running | null = null;
  let stopped = false;
  /** How a model's last download failed, until something else is done with it. */
  const failed = new Map<string, string>();
  /** What a repair found or met, which the files' sizes do not say. */
  const damaged = new Map<string, string>();

  const inPlace = (e: CatalogEntry) => path.join(root, e.id);
  const partial = (e: CatalogEntry) => path.join(root, e.id + PARTIAL);
  const modelOf = (id: unknown) => models.find(m => m.id === id);
  const detectorOf = (e: CatalogEntry) => catalog.find(d => d.engine === 'vad' && d.id === e.vad)!;

  // ---- What is there ----

  const wholeIn = (dir: string, e: CatalogEntry) => (kindOf(dir) === 'folder' ? e.files.filter(f => sizeOf(path.join(dir, f.name)) === f.size) : []);
  const anyIn = (dir: string, e: CatalogEntry) => kindOf(dir) === 'folder' && e.files.some(f => kindOf(path.join(dir, f.name)) !== 'none');
  const isInPlace = (e: CatalogEntry) => wholeIn(inPlace(e), e).length === e.files.length;
  /** What an earlier run left of it, in bytes. */
  const leftBytes = (e: CatalogEntry) => (kindOf(partial(e)) !== 'folder' ? 0 : e.files.reduce((n, f) => (
    n + Math.min(f.size, sizeOf(path.join(partial(e), f.name)) || sizeOf(path.join(partial(e), f.name + PART)))), 0));
  const missingBytes = (e: CatalogEntry) => (isInPlace(e) ? 0 : Math.max(0, e.totalBytes - wholeIn(inPlace(e), e).reduce((n, f) => n + f.size, 0) - leftBytes(e)));

  /** What the files say, by their names and sizes alone: for the window. */
  function onDisk(e: CatalogEntry): DictationModelState {
    if (kindOf(root) === 'none') return { kind: 'absent' };
    if (anyIn(inPlace(e), e)) {
      if (!isInPlace(e)) return { kind: 'damaged', why: `A file of ${e.name} is missing or was changed. Repair it.` };
      if (!isInPlace(detectorOf(e))) return { kind: 'damaged', why: `A file ${e.name} works with is missing. Repair it.` };
      return { kind: 'installed' };
    }
    const received = leftBytes(e);
    return received > 0 ? { kind: 'paused', received, total: e.totalBytes } : { kind: 'absent' };
  }

  function stateOf(e: CatalogEntry): DictationModelState {
    if (running?.entry === e) return running.state;
    const why = damaged.get(e.id);
    if (why && anyIn(inPlace(e), e)) return { kind: 'damaged', why };
    const reason = failed.get(e.id);
    return reason ? { kind: 'failed', reason } : onDisk(e);
  }

  function diskFor(e: CatalogEntry): DictationModelView['disk'] {
    const needed = missingBytes(e) + missingBytes(detectorOf(e));
    const free = deps.freeBytes();
    // A disk that cannot be read refuses nothing, as for an agent's start (core/disk-space.ts).
    return { needed, kept: KEEP_FREE_BYTES, free, enough: needed === 0 || free === null || free >= needed + KEEP_FREE_BYTES };
  }

  // ---- What is written ----

  /** Before each write: a folder can be changed for a link at any time. */
  function requirePlain(...dirs: string[]): void {
    for (const dir of dirs) {
      if (!['none', 'folder'].includes(kindOf(dir))) throw new Refusal('Tars writes no dictation model there: its models folder is not a plain folder.');
    }
  }

  function makeFolder(dir: string): void {
    requirePlain(root);
    if (kindOf(root) === 'none') {
      fs.mkdirSync(root, { recursive: true, mode: 0o700 });
      ownerOnlyDirSync(root);
    }
    requirePlain(dir);
    if (kindOf(dir) === 'none') fs.mkdirSync(dir, { mode: 0o700 });
  }

  /** Removes Tars's own files of a model from one of its folders, then the folder once empty. False when one stays. */
  function clear(dir: string, e: CatalogEntry): boolean {
    if (kindOf(root) !== 'folder') return kindOf(root) === 'none';
    if (kindOf(dir) !== 'folder') return kindOf(dir) === 'none';
    let all = true;
    for (const name of [...e.files.flatMap(f => [f.name, f.name + PART]), MANIFEST]) {
      const at = path.join(dir, name);
      // A link is removed as a link. A folder there is none of Tars's.
      if (kindOf(at) === 'none' || kindOf(at) === 'folder') continue;
      try { io.unlink(at); } catch (err) {
        all = false;
        console.error(`[dictation] ${name} of ${e.id} was not removed: ${codeOf(err)}`);
      }
    }
    dropIfEmpty(dir);
    return all;
  }
  function dropIfEmpty(dir: string): void {
    if (kindOf(root) !== 'folder' || kindOf(dir) !== 'folder') return;
    // Not empty: what is left in it is not Tars's.
    try { fs.rmdirSync(dir); } catch { /* it stays */ }
  }

  /** The voice detector goes with the last model that uses it. */
  function dropDetector(e: CatalogEntry): void {
    const detector = detectorOf(e);
    const used = models.some(m => m.vad === detector.id && (running?.entry === m || anyIn(inPlace(m), m) || leftBytes(m) > 0));
    if (used) return;
    clear(inPlace(detector), detector);
    clear(partial(detector), detector);
  }

  // ---- What is fetched ----

  function say(e: CatalogEntry, state: DictationModelState): void {
    if (running?.entry === e) running.state = state;
    deps.say(e.id, state);
  }

  /** Never down: a file started over is counted again only past what was said. The end is always said. */
  function progress(run: Running, received: number, atOnce = false): void {
    if (received < run.received || (received === run.received && !atOnce)) return;
    run.received = received;
    const at = now();
    const state: DictationModelState = { kind: 'downloading', received, total: run.entry.totalBytes };
    if (!atOnce && at - run.saidAt < PROGRESS_EVERY_MS) {
      run.state = state;
      return;
    }
    run.saidAt = at;
    say(run.entry, state);
  }

  /** Whether a redirect may lead there: from the web, to https alone; from a test's own server, to this computer alone. */
  function mayFollow(file: CatalogFile, to: string): boolean {
    if (!URL.canParse(to)) return false;
    const { protocol, hostname } = new URL(to);
    return file.url.startsWith('http://127.0.0.1:') ? protocol === 'http:' && hostname === '127.0.0.1' : protocol === 'https:';
  }

  /**
   * One request for what is missing of a file, written after `sum`. Throws Interrupted when another may go on from there,
   * having emptied the file when what is in it is no use.
   */
  async function fetchRest(file: CatalogFile, handle: fs.promises.FileHandle, sum: FileSum, run: Running, before: number): Promise<FileSum> {
    const { name } = run.entry;
    const refused = new Refusal(`The host of ${name} refused the download. Tars can't fetch it now.`);
    const another = new Refusal(`The host of ${name} now has another file in its place, so Tars did not take it.`);
    const attempt = new AbortController();
    const stop = () => attempt.abort();
    run.abort.signal.addEventListener('abort', stop, { once: true });
    let idle: NodeJS.Timeout | undefined;
    const heard = () => { clearTimeout(idle); idle = setTimeout(stop, deps.idleMs ?? IDLE_MS); };
    /** Hugging Face names the file's sha256 beside a redirect, in quotes; a file it keeps in git, by a 40-hex mark. */
    const checkMark = (headers: Readonly<Record<string, string>>) => {
      const mark = headers['x-linked-etag']?.replace(/^W\//, '').replace(/^"|"$/g, '');
      if (mark && /^[0-9a-f]{64}$/.test(mark) && mark !== file.sha256) throw another;
    };
    try {
      heard();
      run.abort.signal.throwIfAborted();
      const from = sum.bytes;
      let hops = 0;
      const answer = await deps.download(file.url, {
        // As it is, never compressed on the way: the lengths and the ranges are the file's own.
        headers: { 'accept-encoding': 'identity', ...(from > 0 ? { range: `bytes=${from}-` } : {}) },
        signal: attempt.signal,
        follow(to, headers) {
          heard();
          hops += 1;
          if (hops > MAX_REDIRECTS || !mayFollow(file, to)) throw refused;
          checkMark(headers);
        },
      });
      checkMark(answer.headers);
      const { status } = answer;
      const goesOn = status === 206 && new RegExp(`^bytes ${from}-\\d+/(?:${file.size}|\\*)$`).test(answer.headers['content-range'] ?? '');
      if (status === 408 || status === 429 || status >= 500) throw new Interrupted(`the host answered ${status}`);
      if (status === 416 || (status === 206 && !goesOn)) {
        await handle.truncate(0);
        throw new Interrupted('the host did not give the end of the file');
      }
      if (status !== 200 && status !== 206) throw refused;
      let written = sum;
      // The whole file, whatever was asked: from its start.
      if (status === 200 && from > 0) {
        await handle.truncate(0);
        written = new FileSum();
      }
      for await (const chunk of answer.body) {
        heard();
        run.abort.signal.throwIfAborted();
        if (written.bytes + chunk.length > file.size) return tooLong();
        await io.write(handle, chunk, written.bytes);
        written.add(chunk);
        progress(run, before + written.bytes);
      }
      if (written.bytes < file.size) throw new Interrupted('the file ended early');
      return written;
    } finally {
      clearTimeout(idle);
      run.abort.signal.removeEventListener('abort', stop);
      attempt.abort();
    }
  }
  /** No file matches it. */
  const tooLong = () => new FileSum();

  /** Brings one file whole and checked into the partial folder. `before`: the model's bytes already counted. */
  async function bringFile(e: CatalogEntry, file: CatalogFile, run: Running, before: number): Promise<void> {
    const { signal } = run.abort;
    const { name } = run.entry;
    const dir = partial(e);
    const whole = path.join(dir, file.name);
    const part = whole + PART;
    const came = new Refusal(`The download of ${name} came out damaged and was removed. Try again.`);
    if (kindOf(whole) !== 'none') {
      requirePlain(root, dir);
      if ((await sumOfFile(whole, file.size, signal))?.matches(file)) return;
      requirePlain(root, dir);
      io.unlink(whole);
    }
    for (let tries = 0; ; tries++) {
      requirePlain(root, dir);
      // A link, a pipe, or a second name of a file elsewhere: writing in it would write there.
      const there = fs.lstatSync(part, { throwIfNoEntry: false });
      if (there && (!there.isFile() || there.nlink > 1)) io.unlink(part);
      const handle = await fs.promises.open(part, fs.constants.O_RDWR | fs.constants.O_CREAT | NO_FOLLOW, 0o600);
      let sum: FileSum | null = null;
      let drop = false;
      try {
        const opened = await handle.stat();
        if (!opened.isFile() || opened.nlink > 1) throw new Refusal('Tars writes no dictation model there: its models folder is not a plain folder.');
        sum = await sumOfHandle(handle, file.size, signal);
        if (!sum || (sum.bytes === file.size && !sum.matches(file))) {
          await handle.truncate(0);
          sum = new FileSum();
        }
        progress(run, before + sum.bytes);
        if (sum.bytes < file.size) sum = await fetchRest(file, handle, sum, run, before);
        if (!sum.matches(file)) {
          drop = true;
          throw came;
        }
        await handle.sync();
      } catch (err) {
        signal.throwIfAborted();
        // The disk's own no: the space is given back, and another try would not help.
        if (FULL.has(codeOf(err))) drop = true;
        if (err instanceof Refusal || FULL.has(codeOf(err)) || UNWRITABLE.has(codeOf(err))) throw err;
        // The network: dropped, silent, busy.
        if (tries >= RETRY_AFTER_MS.length) throw err instanceof Interrupted ? err : new Interrupted(codeOf(err));
        sum = null;
      } finally {
        const empty = await handle.stat().then(stat => stat.size === 0, () => false);
        await handle.close().catch(() => {});
        if (drop || empty) {
          // One that stays is read again by the next try: it must not hide how this one went.
          try {
            requirePlain(root, dir);
            io.unlink(part);
          } catch (err) { console.error(`[dictation] ${file.name}${PART} of ${e.id} was not removed: ${codeOf(err)}`); }
        }
      }
      if (sum) {
        // Tars stopped or cancelled meanwhile: the file stays, or goes, with the others.
        signal.throwIfAborted();
        requirePlain(root, dir);
        moveOver(e, name, part, whole);
        return;
      }
      signal.throwIfAborted();
      await wait(RETRY_AFTER_MS[tries], signal);
    }
  }

  function moveOver(e: CatalogEntry, name: string, from: string, to: string): void {
    try { io.rename(from, to); } catch (err) {
      console.error(`[dictation] ${path.basename(to)} of ${e.id} was not put in place: ${codeOf(err)}`);
      throw new Refusal(`${name} is downloaded, but Tars couldn't put it in place. Try again.`);
    }
  }

  /** The last step, all at once: nothing is waited for between its checks and its renames. */
  function putInPlace(e: CatalogEntry, model: string): void {
    const from = partial(e);
    const to = inPlace(e);
    requirePlain(root, from, to);
    // A name of its own first: written over the old one, it would go through a link.
    const manifest = path.join(from, MANIFEST);
    if (kindOf(manifest) !== 'none') io.unlink(manifest);
    fs.writeFileSync(manifest, `${JSON.stringify({ id: e.id, revision: e.revision, installedAt: new Date().toISOString() })}\n`, { flag: 'wx', mode: 0o600, flush: true });
    dropIfEmpty(to);
    if (kindOf(to) === 'none') moveOver(e, model, from, to);
    else {
      // A repair, or a folder that holds something of someone's: the files one by one, the rest left as it is.
      for (const name of [...e.files.map(f => f.name), MANIFEST]) {
        if (kindOf(path.join(from, name)) !== 'none') moveOver(e, model, path.join(from, name), path.join(to, name));
      }
      clear(from, e);
    }
    if (platform === 'win32') return;
    for (const dir of [to, root]) {
      // The files are there and checked: a folder that cannot be written down now is not a failed download.
      try { io.syncFolder(dir); } catch (err) { console.error(`[dictation] the folder of ${e.id} was not synced: ${codeOf(err)}`); }
    }
  }

  /** What is missing of it, or is not what the catalog says, fetched and put in place. */
  async function bring(e: CatalogEntry, run: Running): Promise<void> {
    const own = e === run.entry;
    const need: CatalogFile[] = [];
    let good = 0;
    requirePlain(root, inPlace(e), partial(e));
    for (const file of e.files) {
      const at = path.join(inPlace(e), file.name);
      if (kindOf(at) !== 'none' && (await sumOfFile(at, file.size, run.abort.signal))?.matches(file)) good += file.size;
      else {
        need.push(file);
        run.wrong = true;
      }
    }
    if (need.length === 0) return;
    // A repair has been checking until now; a download said where it was.
    if (own && run.repairing) progress(run, good, true);
    makeFolder(partial(e));
    for (const file of need) {
      // The voice detector's bytes are not the model's: the window counts the model alone.
      await bringFile(e, file, own ? run : { ...run, received: Infinity }, good);
      good += file.size;
      if (own) progress(run, good);
    }
    if (own) {
      progress(run, e.totalBytes, true);
      say(e, { kind: 'verifying' });
    }
    putInPlace(e, run.entry.name);
  }

  async function run(it: Running): Promise<void> {
    const { entry: e, repairing } = it;
    let end: { why: string } | 'interrupted' | null = null;
    try {
      await bring(detectorOf(e), it);
      await bring(e, it);
    } catch (err) {
      if (it.abort.signal.aborted) end = 'interrupted';
      else if (err instanceof Refusal) end = { why: err.message };
      else if (err instanceof Interrupted) {
        // With nothing to take up again, a click gave nothing: it says why.
        end = repairing || leftBytes(e) > 0 ? 'interrupted' : { why: `Tars could not reach the host of ${e.name}. Check your connection and try again.` };
      } else {
        console.error(`[dictation] ${e.id} was not written: ${codeOf(err) || (err as Error)?.name}`);
        end = { why: FULL.has(codeOf(err)) ? `The disk filled up while downloading ${e.name}.` : `Tars could not write the files of ${e.name}.` };
      }
      dropIfEmpty(partial(e));
      dropIfEmpty(partial(detectorOf(e)));
    }
    running = null;
    failed.delete(e.id);
    // A repair stopped before it found anything leaves what was known.
    const unread = repairing && end === 'interrupted' && !it.wrong;
    if (!unread) damaged.delete(e.id);
    // A repair that fails leaves a damaged model, never a failed download.
    if (repairing && end && !unread) damaged.set(e.id, end === 'interrupted' ? `The repair of ${e.name} was interrupted. Repair it again.` : end.why);
    else if (end && end !== 'interrupted') failed.set(e.id, end.why);
    // Whoever stopped it says what is left.
    if (!it.abort.signal.aborted) deps.say(e.id, stateOf(e));
  }

  function start(e: CatalogEntry, repairing: boolean): DictationAnswer {
    // What an earlier run left is read again first, and said meanwhile.
    const received = repairing ? 0 : leftBytes(e);
    const it: Running = {
      entry: e, repairing, received, saidAt: now(), abort: new AbortController(), done: Promise.resolve(),
      state: repairing ? { kind: 'verifying' } : { kind: 'downloading', received, total: e.totalBytes },
    };
    running = it;
    failed.delete(e.id);
    deps.say(e.id, it.state);
    it.done = run(it);
    return { ok: true };
  }

  /** What keeps a download or a repair from starting, before anything is asked of the network. */
  function refusal(e: CatalogEntry | undefined): string | null {
    if (!e) return 'Tars has no such dictation model.';
    if (stopped) return 'Tars is quitting.';
    if (running) return `${running.entry.name} is ${running.repairing ? 'being repaired' : 'downloading'}. One model downloads at a time.`;
    try { requirePlain(root, inPlace(e), partial(e)); } catch (err) { return (err as Error).message; }
    const { needed, kept, free, enough } = diskFor(e);
    if (!enough) return `${e.name} needs ${sizeWords(needed)} and Tars keeps ${sizeWords(kept)} free: this disk has ${sizeWords(free!)} left.`;
    return null;
  }

  /** Stops what is being fetched, once it has let go of its files. */
  async function halt(it: Running): Promise<void> {
    it.abort.abort();
    await it.done;
  }

  const store: ModelsStore = {
    list: () => models.map(e => ({
      id: e.id, name: e.name, languages: e.languages, license: e.license, attribution: e.attribution, sizeBytes: e.totalBytes,
      state: stateOf(e), disk: diskFor(e),
    })),

    download(id) {
      const e = modelOf(id);
      const no = refusal(e);
      if (no || !e) return { ok: false, reason: no ?? '' };
      if (anyIn(inPlace(e), e)) {
        return { ok: false, reason: stateOf(e).kind === 'installed' ? `${e.name} is already installed.` : `${e.name} is damaged. Repair it instead.` };
      }
      return start(e, false);
    },

    repair(id) {
      const e = modelOf(id);
      const no = refusal(e);
      if (no || !e) return { ok: false, reason: no ?? '' };
      if (!anyIn(inPlace(e), e)) return { ok: false, reason: `${e.name} is not installed.` };
      return start(e, true);
    },

    async cancel(id) {
      const e = modelOf(id);
      if (!e) return { ok: false };
      const going = running?.entry === e ? running : null;
      if (going) await halt(going);
      const had = going !== null || failed.has(e.id) || leftBytes(e) > 0;
      failed.delete(e.id);
      if (!had || running?.entry === e) return { ok: false };
      const cleared = clear(partial(e), e);
      dropDetector(e);
      deps.say(e.id, stateOf(e));
      return { ok: cleared };
    },

    async remove(id) {
      const e = modelOf(id);
      if (!e) return { ok: false, reason: 'Tars has no such dictation model.' };
      if (running?.entry === e) await halt(running);
      try { requirePlain(root, inPlace(e), partial(e)); } catch (err) { return { ok: false, reason: (err as Error).message }; }
      if (running?.entry === e) return { ok: false, reason: `${e.name} is downloading again.` };
      const cleared = [inPlace(e), partial(e)].map(dir => clear(dir, e)).every(Boolean);
      failed.delete(e.id);
      damaged.delete(e.id);
      dropDetector(e);
      deps.say(e.id, stateOf(e));
      return cleared ? { ok: true } : { ok: false, reason: `Tars could not remove every file of ${e.name}: another program may be using one. Try again.` };
    },

    async settled() {
      while (running) await running.done;
    },

    async stop() {
      stopped = true;
      if (running) await halt(running);
    },
  };
  return store;
}

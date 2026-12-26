import { isDeepStrictEqual } from 'util';
import { APP_SETTINGS_FILE, privatePath } from '../constants';
import type { AppSettings } from '../types';
import { FileNotReadError, clearToWrite, jsonObject, readKeptFile } from '../utils/kept-file';
import { describeSecretFileError } from '../utils/secret-file';
import { approvalsAsHeld } from './endpoint-approvals';
import { sentryTokenOutOf, sentryTokenReads, sentryTokenUnread, settingsToSave } from './sentry-token';
import { keysOf, migrateSecrets, readKeys, readSecretsFile, saveSettingsSplit, switchOnUntouched } from './settings-secrets';
import { retireTelegramBot, withoutRetiredSettings } from './telegram-retired';
import { traceSettingsOf } from './traces-runtime';

/**
 * The settings, between their files and what Tars holds in memory (main.ts), under the rule of utils/kept-file.ts:
 * a file that could not be read is never written over by a new install's values, nor by a Tars that holds no key.
 *
 * When app-settings.json, the keys' file or the Sentry token's could not be read at the start, Tars runs on a new
 * install's values for what it held, and remembers them. The file is read again before each save, and every few seconds:
 * once it reads, what it holds comes back, and what was changed meanwhile is put on it, setting by setting (mergeAsked).
 *
 * Until then a save is refused, and says why. While the keys alone are unread, one that changes no key is made, and
 * their file is not touched (saveSettingsSplit). A file that reads and holds nothing usable is copied into the private
 * folder, then written: for app-settings.json not in ~/.tars, where every copy of that file is erased at a start, since
 * it may hold a key (settings-secrets.ts, moveKeys).
 */

/** How often a file that could not be read is read again. */
const READ_AGAIN_MS = 5_000;

type SettingsFile = 'settings' | 'keys' | 'token';
/** Whether each file reads now, or is not there. */
const READS: Record<SettingsFile, () => boolean> = {
  settings: () => readKeptFile(APP_SETTINGS_FILE, jsonObject).is !== 'unreadable',
  keys: () => readKeys().is !== 'unreadable',
  token: sentryTokenReads,
};

interface Loaded { settings: AppSettings; unread: Set<SettingsFile> }

const plainObject = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);

/**
 * `real`, with what changed between `before` and `asked`: in an object each entry on its own, in a list each item added
 * or taken away. What did not change is `real`'s.
 */
export function mergeAsked(before: unknown, asked: unknown, real: unknown): unknown {
  if (isDeepStrictEqual(before, asked)) return real;
  if (plainObject(asked) && plainObject(real)) {
    const from = plainObject(before) ? before : {};
    const out = { ...real };
    for (const key of new Set([...Object.keys(from), ...Object.keys(asked)])) {
      const value = mergeAsked(from[key], asked[key], real[key]);
      if (value === undefined) delete out[key];
      else out[key] = value;
    }
    return out;
  }
  if (Array.isArray(asked) && Array.isArray(real)) {
    const from: unknown[] = Array.isArray(before) ? before : [];
    const has = (list: unknown[], item: unknown) => list.some((other) => isDeepStrictEqual(other, item));
    const added = asked.filter((item) => !has(from, item));
    const taken = from.filter((item) => !has(asked, item));
    return [...real.filter((item) => !has(taken, item) && !has(added, item)), ...added];
  }
  return asked;
}

/** The traces' settings are always handed whole, defaults included: what changed is told against those defaults. */
function settingsWithAsked(before: AppSettings, asked: AppSettings, real: AppSettings): AppSettings {
  const from = asked.traces && !before.traces ? { ...before, traces: traceSettingsOf(before) } : before;
  return mergeAsked(from, asked, real) as AppSettings;
}

/** The files, as Tars holds them: the keys out of ~/.tars first, before anything reads one. */
function readFiles(newInstall: AppSettings): Loaded {
  // Every key out of ~/.tars before anything reads one (settings-secrets.ts), then what a 2.0.4 left of Tars's own
  // Telegram bot (telegram-retired.ts).
  migrateSecrets();
  retireTelegramBot();
  const unread = new Set<SettingsFile>();
  const keys = readSecretsFile();
  if (!keys) unread.add('keys');
  const found = readKeptFile(APP_SETTINGS_FILE, jsonObject);
  if (found.is !== 'read') {
    if (found.is === 'unreadable') {
      unread.add('settings');
      console.error(`Failed to load app settings: ${found.why}`);
    }
    const settings = { ...newInstall, ...sentryTokenOutOf({}), ...keys };
    if (sentryTokenUnread()) unread.add('token');
    return { settings, unread };
  }
  const saved = found.value;
  // The Sentry token is kept in ~/.tars-private (sentry-token.ts), and so are the other secrets
  // (settings-secrets.json). One that cannot move there now is held as it was found.
  let plain: Record<string, unknown> = saved;
  try {
    plain = sentryTokenOutOf(saved);
  } catch (err) {
    console.error(`[settings] the Sentry token could not leave app-settings.json: ${describeSecretFileError(err)}`);
  }
  if (sentryTokenUnread()) unread.add('token');
  // A switch is on only for the boolean true: the file is in ~/.tars, which every agent can write, and "false" or 1
  // would read as on to a page that tests it for truth (the Audit's L1 on #360).
  // So is the owner's approval of each endpoint (endpoint-approvals.ts): the file alone approves none.
  // A service whose key was pasted and whose switch was never touched is on (switchOnUntouched): in memory, at each
  // start, never written by one.
  const settings = { ...newInstall, ...plain, ...keys, newInterface: saved.newInterface === true, chatsReadEachOther: saved.chatsReadEachOther === true } as unknown as AppSettings;
  return { settings: approvalsAsHeld(switchOnUntouched(settings), { atBoot: true }), unread };
}

export interface SettingsOnDiskDeps {
  /** The values of an install that has no settings yet. */
  newInstall(): AppSettings;
  /** What Tars holds in memory. */
  get(): AppSettings;
  set(settings: AppSettings): void;
  /** The real settings came back while Tars runs: what hangs on them reads them again. Never before `watch`. */
  back(): void;
}

export class SettingsOnDisk {
  /** What was held when the files were last read: what is asked since is told against it. */
  private asRead!: AppSettings;
  private unread = new Set<SettingsFile>();
  private watching = false;
  private timer: NodeJS.Timeout | null = null;
  /** The settings a caller wrote, and what they became with the real ones that came back in that very write. */
  private readonly became = new WeakMap<AppSettings, AppSettings>();

  constructor(private readonly deps: SettingsOnDiskDeps) {}

  /** At the start, before anything holds a setting. */
  load(): AppSettings {
    const loaded = readFiles(this.deps.newInstall());
    this.take(loaded);
    return loaded.settings;
  }

  private take(loaded: Loaded): void {
    this.asRead = loaded.settings;
    this.unread = loaded.unread;
  }

  /** Why app-settings.json is not what Tars holds: nobody may read it now, or what it holds is no settings. */
  unreadSettings(): 'refused' | 'damaged' | undefined {
    if (!this.unread.has('settings')) return undefined;
    const found = readKeptFile(APP_SETTINGS_FILE, jsonObject);
    return found.is === 'unreadable' && found.bytes ? 'damaged' : 'refused';
  }

  /** Whether everything the settings are made of was read. */
  allRead(): boolean {
    return this.unread.size === 0;
  }

  /** Held in memory. Settings written a moment ago, which came back with the real ones, are held as they were written. */
  hold(settings: AppSettings): void {
    this.deps.set(this.became.get(settings) ?? settings);
  }

  /** The files read again if one that could not be now can, and `asked` put on them; `asked` itself otherwise. */
  private withWhatCameBack(asked: AppSettings): AppSettings {
    if (this.allRead() || !this.readsNow()) return asked;
    const before = this.asRead;
    this.take(readFiles(this.deps.newInstall()));
    console.log('[settings] a file that could not be read is read again: its settings are back');
    return settingsWithAsked(before, asked, this.asRead);
  }

  private readsNow(): boolean {
    return [...this.unread].some((file) => READS[file]());
  }

  /**
   * The settings written, or a throw saying why, and then nothing was written over a file that could not be read. For a
   * caller that must not hold in memory what is not on disk (a consent to upload set in memory and never written was
   * answered ok, the Audit's L2 on #599).
   */
  write(settings: AppSettings): void {
    const held = this.deps.get();
    const before = this.asRead;
    const next = this.withWhatCameBack(settings);
    const cameBack = next !== settings;
    if (cameBack) {
      this.became.set(settings, next);
      this.deps.set(next);
    }
    try {
      this.save(next);
    } catch (err) {
      // The caller's change was not written: what came back stays, with what was already held.
      if (cameBack) {
        const kept = settingsWithAsked(before, held, this.asRead);
        this.became.set(settings, kept);
        this.deps.set(kept);
      }
      throw err;
    } finally {
      if (cameBack) this.tellBack();
    }
  }

  private save(settings: AppSettings): void {
    if (this.unread.has('settings')) {
      const found = readKeptFile(APP_SETTINGS_FILE, jsonObject);
      // It reads since a moment ago only, and what it holds is not in these settings: the next save, or the next look,
      // puts them together.
      if (found.is === 'read') throw new FileNotReadError(APP_SETTINGS_FILE, 'EAGAIN');
      clearToWrite(APP_SETTINGS_FILE, found, privatePath('app-settings.json'));
    }
    // 0600 and atomic. The secrets go to ~/.tars-private (settings-secrets.json, and the Sentry token's own file), the
    // rest to app-settings.json.
    const keysWritten = saveSettingsSplit(withoutRetiredSettings(settingsToSave(settings)) as AppSettings, { held: keysOf(this.asRead), unread: this.unread.has('keys') });
    this.unread.delete('settings');
    if (keysWritten) this.unread.delete('keys');
    if (!sentryTokenUnread()) this.unread.delete('token');
    this.asRead = settings;
  }

  /** The file read again, on its own: the real settings back in memory, and what was asked meanwhile written. */
  readAgain(): void {
    const held = this.deps.get();
    const next = this.withWhatCameBack(held);
    if (next === held) return;
    this.deps.set(next);
    if (!isDeepStrictEqual(next, this.asRead)) {
      try {
        this.save(next);
      } catch (err) {
        console.error(`Failed to save app settings: ${describeSecretFileError(err)}`);
      }
    }
    this.tellBack();
  }

  /** Once Tars has started: a file that could not be read is read again until it can be, and `back` is told. */
  watch(everyMs: number = READ_AGAIN_MS): void {
    this.watching = true;
    if (this.allRead() || this.timer) return;
    this.timer = setInterval(() => {
      this.readAgain();
      if (!this.allRead() || !this.timer) return;
      clearInterval(this.timer);
      this.timer = null;
    }, everyMs);
    this.timer.unref?.();
  }

  private tellBack(): void {
    if (this.watching) this.deps.back();
  }
}

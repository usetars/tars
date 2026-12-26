// First: the home's guard, before anything loads electron/constants (throwaway-home.ts).
import '../../setup/throwaway-home';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { APP_SETTINGS_FILE, DATA_DIR, PRIVATE_DIR } from '../../../electron/constants';
import { SettingsOnDisk } from '../../../electron/services/settings-on-disk';
import { SECRETS_FILE, keepRouteAtStart, saveSettingsSplit, setSecret } from '../../../electron/services/settings-secrets';
import { SENTRY_TOKEN_FILE } from '../../../electron/services/sentry-token';
import type { AppSettings } from '../../../electron/types';
import { assertThrowaway } from '../../setup/throwaway-dirs';
import { WINDOWS_ONLY, cutInTheMiddle, empty, heldByAnotherProgram, interruptedWrite, onWindows, refuseToRead } from '../../setup/unread-files';

/**
 * The keys, between their private file and what Tars holds (services/settings-on-disk.ts, settings-secrets.ts): a file
 * of keys that could not be read is never written over by a Tars that holds none of them. The keys here are invented.
 *
 * Every way it can fail, written before the code (2026-12-26):
 *  C1. The keys could not be read at the start and can be at the next save: that save writes the keys Tars holds, none.
 *  C2. They still cannot be read at the save: the file is written over, or moved away, with no copy anybody can use.
 *  C3. While they cannot be read, a setting that is no key cannot be saved either; or it is, and touches their file.
 *  C4. A key pasted meanwhile is said saved and is not; or, once the file reads, it is lost, or takes the others' place.
 *  C5. A file cut in the middle, or emptied, is written over with no copy, or although the copy could not be made.
 *  C6. The temporary file of a write that was stopped keeps the keys from being read or saved.
 *  C7. The Sentry token, in a file of its own: unread at the start, the next save of any setting removes it.
 *  C8. The keys were read at the start and cannot be at a save: a key changed then writes over what nobody can read.
 *  C9. A new install cannot save its first key.
 * C10. The settings and the keys both unread, one back before the other: what came back first is lost.
 * C11. Keys still in app-settings.json, which an older Tars wrote, while the private file cannot be read: a setting that
 *      is no key takes them off the disk, and they are nowhere once that file reads.
 * C12. A key refused is said to be saved once its file reads, and nothing writes it unless another setting is changed.
 * C13. The Sentry token alone is unread: the keys pass for unread too, and an agent kept on OpenRouter is not named.
 * C14. A key is in both files, a newer one in app-settings.json that could not move at the start: the older one is held,
 *      then written, and the newer one is on no disk.
 * C15. app-settings.json cannot be read at the very write, while the keys' file cannot either: it is written over, and a
 *      key it alone held is gone.
 * C16. A key refused is lost when Tars quits before its next look, although its file reads by then.
 */

assertThrowaway({ DATA_DIR, PRIVATE_DIR });

const NEW_INSTALL = { notificationsEnabled: true, sentryAuthToken: '', slackBotToken: '', deepSeekApiKey: '' } as unknown as AppSettings;
const KEYS = { slackBotToken: 'xoxb-invented-1', openRouterApiKey: 'invented-or-2', endpointKeys: { 'ep-1': 'invented-ep-3' } };
const PLAIN = { notificationsEnabled: false, terminalFontSize: 17 };
const TOKEN = 'invented-sentry-4';

const giveBacks: Array<() => void> = [];
const refuse = (file: string) => {
  const back = refuseToRead(file);
  let done = false;
  const once = () => { if (!done) { done = true; back(); } };
  giveBacks.push(once);
  return once;
};
const keysOnDisk = () => JSON.parse(fs.readFileSync(SECRETS_FILE, 'utf8')) as Record<string, unknown>;
const plainOnDisk = () => JSON.parse(fs.readFileSync(APP_SETTINGS_FILE, 'utf8')) as Record<string, unknown>;
const copies = () => fs.readdirSync(PRIVATE_DIR).filter(n => n.startsWith('settings-secrets.json.unreadable-'));

function start() {
  let held: AppSettings;
  const disk = new SettingsOnDisk({ newInstall: () => ({ ...NEW_INSTALL }), get: () => held, set: s => { held = s; }, back: () => {} });
  held = disk.load();
  const save = (asked: AppSettings) => { disk.hold(asked); disk.write(asked); };
  return {
    disk,
    held: () => held as unknown as Record<string, unknown>,
    change: (change: Record<string, unknown>) => save({ ...held, ...change } as AppSettings),
    /** A key pasted in Settings, or cleared (null), as secrets:set does it. */
    paste(field: string, value: string | null) {
      const r = setSecret(held, field, value);
      if (!r.ok) throw new Error(r.error);
      save(r.settings);
    },
  };
}

beforeEach(() => {
  fs.rmSync(DATA_DIR, { recursive: true, force: true });
  fs.rmSync(PRIVATE_DIR, { recursive: true, force: true });
  fs.mkdirSync(DATA_DIR, { recursive: true });
  fs.mkdirSync(PRIVATE_DIR, { recursive: true, mode: 0o700 });
  fs.writeFileSync(APP_SETTINGS_FILE, JSON.stringify(PLAIN, null, 2));
  fs.writeFileSync(SECRETS_FILE, JSON.stringify(KEYS, null, 2), { mode: 0o600 });
  fs.writeFileSync(SENTRY_TOKEN_FILE, TOKEN, { mode: 0o600 });
  vi.spyOn(console, 'error').mockImplementation(() => {});
  vi.spyOn(console, 'log').mockImplementation(() => {});
});
afterEach(() => {
  for (const back of giveBacks.splice(0)) back();
  vi.restoreAllMocks();
});

describe('(a) the keys whose rights are refused for a moment', () => {
  it('C1. unread at the start and readable at the save: every key stays, and comes back', () => {
    const giveBack = refuse(SECRETS_FILE);
    const tars = start();
    expect(tars.held().openRouterApiKey).toBeUndefined();
    giveBack();
    tars.change({ terminalFontSize: 20 });
    expect(keysOnDisk()).toEqual(KEYS);
    expect(tars.held()).toMatchObject({ ...KEYS, terminalFontSize: 20 });
    expect(plainOnDisk()).toMatchObject({ ...PLAIN, terminalFontSize: 20 });
  });

  it('C2, C3. still unread: a setting that is no key is saved, and their file is neither written nor moved', () => {
    const before = fs.readFileSync(SECRETS_FILE);
    const giveBack = refuse(SECRETS_FILE);
    const tars = start();
    tars.change({ terminalFontSize: 20 });
    expect(plainOnDisk()).toMatchObject({ ...PLAIN, terminalFontSize: 20 });
    expect(copies()).toEqual([]);
    giveBack();
    expect(fs.readFileSync(SECRETS_FILE).equals(before)).toBe(true);
  });

  it('C4. a key pasted meanwhile is refused with the reason, and joins the others once they read', () => {
    const before = fs.readFileSync(SECRETS_FILE);
    const giveBack = refuse(SECRETS_FILE);
    const tars = start();
    let said = '';
    try { tars.paste('deepSeekApiKey', 'invented-ds-5'); } catch (err) { said = (err as Error).message; }
    expect(said).toMatch(/cannot read settings-secrets\.json/);
    expect(said).not.toContain('invented');
    expect(plainOnDisk(), 'a refused save changes nothing').toEqual(PLAIN);
    giveBack();
    expect(fs.readFileSync(SECRETS_FILE).equals(before)).toBe(true);
    tars.disk.readAgain();
    expect(keysOnDisk()).toEqual({ ...KEYS, deepSeekApiKey: 'invented-ds-5' });
    expect(tars.held()).toMatchObject({ ...KEYS, deepSeekApiKey: 'invented-ds-5', deepSeekEnabled: true });
    expect(plainOnDisk()).toMatchObject({ ...PLAIN, deepSeekEnabled: true });
  });

  it('C8. read at the start, unread at the save: a setting is saved, a key is refused, and their file stays', () => {
    const before = fs.readFileSync(SECRETS_FILE);
    const tars = start();
    const giveBack = refuse(SECRETS_FILE);
    tars.change({ terminalFontSize: 20 });
    expect(plainOnDisk()).toMatchObject({ terminalFontSize: 20 });
    expect(() => tars.paste('openRouterApiKey', null)).toThrow(/cannot read settings-secrets\.json/);
    giveBack();
    expect(fs.readFileSync(SECRETS_FILE).equals(before)).toBe(true);
    expect(copies()).toEqual([]);
    // Asked again once it reads, the key is cleared, and the others stay.
    tars.change({ terminalFontSize: 21 });
    expect(keysOnDisk()).toEqual({ slackBotToken: KEYS.slackBotToken, endpointKeys: KEYS.endpointKeys });
  });

  it('C11. keys still in app-settings.json stay on the disk, and join the others once these read', () => {
    fs.writeFileSync(APP_SETTINGS_FILE, JSON.stringify({ ...PLAIN, mimoApiKey: 'invented-old-7' }));
    const before = fs.readFileSync(SECRETS_FILE);
    const giveBack = refuse(SECRETS_FILE);
    const tars = start();
    expect(tars.held().mimoApiKey).toBe('invented-old-7');
    tars.change({ terminalFontSize: 20 });
    expect(plainOnDisk()).toMatchObject({ ...PLAIN, terminalFontSize: 20, mimoApiKey: 'invented-old-7' });
    giveBack();
    expect(fs.readFileSync(SECRETS_FILE).equals(before)).toBe(true);
    tars.disk.readAgain();
    const all = { ...KEYS, mimoApiKey: 'invented-old-7' };
    expect(keysOnDisk()).toEqual(all);
    expect(tars.held()).toMatchObject({ ...all, terminalFontSize: 20 });
    expect(plainOnDisk()).toMatchObject({ ...PLAIN, terminalFontSize: 20 });
    expect(plainOnDisk()).not.toHaveProperty('mimoApiKey');
  });

  it('C12. a key refused while Tars runs is written by itself once the file reads', async () => {
    const tars = start();
    tars.disk.watch(20);
    const giveBack = refuse(SECRETS_FILE);
    expect(() => tars.paste('deepSeekApiKey', 'invented-ds-5')).toThrow(/cannot read settings-secrets\.json/);
    giveBack();
    await vi.waitFor(() => expect(keysOnDisk()).toEqual({ ...KEYS, deepSeekApiKey: 'invented-ds-5' }));
    await vi.waitFor(() => expect(plainOnDisk()).toMatchObject({ ...PLAIN, deepSeekEnabled: true }));
  });

  it('C14. a key in both files: the one in app-settings.json is held, then written, as the move has it', () => {
    fs.writeFileSync(APP_SETTINGS_FILE, JSON.stringify({ ...PLAIN, openRouterApiKey: 'invented-newer-9' }));
    // A folder at the name every write of the keys goes through first: they cannot move at this start.
    const tmp = `${SECRETS_FILE}.tmp`;
    fs.mkdirSync(tmp);
    fs.writeFileSync(path.join(tmp, 'in-the-way'), '');
    let tars: ReturnType<typeof start>;
    try {
      tars = start();
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
    expect(keysOnDisk(), 'the keys moved: this test proves nothing').toEqual(KEYS);
    expect(plainOnDisk().openRouterApiKey).toBe('invented-newer-9');
    expect(tars.held().openRouterApiKey).toBe('invented-newer-9');
    tars.change({ terminalFontSize: 20 });
    expect(keysOnDisk()).toEqual({ ...KEYS, openRouterApiKey: 'invented-newer-9' });
    expect(plainOnDisk()).toMatchObject({ ...PLAIN, terminalFontSize: 20 });
    expect(plainOnDisk()).not.toHaveProperty('openRouterApiKey');
  });

  it('C15. neither file read at the write: refused, and the key app-settings.json alone holds stays', () => {
    fs.writeFileSync(APP_SETTINGS_FILE, JSON.stringify({ ...PLAIN, mimoApiKey: 'invented-old-7' }));
    const before = fs.readFileSync(APP_SETTINGS_FILE);
    refuse(SECRETS_FILE);
    const giveBack = refuse(APP_SETTINGS_FILE);
    expect(() => saveSettingsSplit({ terminalFontSize: 20 } as unknown as AppSettings, { held: {}, unread: true })).toThrow(/cannot read app-settings\.json/);
    giveBack();
    expect(fs.readFileSync(APP_SETTINGS_FILE).equals(before)).toBe(true);
  });

  it('C16. a key refused is written as Tars quits, before the next look was due', () => {
    const tars = start();
    tars.disk.watch(60_000);
    const giveBack = refuse(SECRETS_FILE);
    expect(() => tars.paste('deepSeekApiKey', 'invented-ds-5')).toThrow(/cannot read settings-secrets\.json/);
    giveBack();
    tars.disk.lastLook();
    expect(keysOnDisk()).toEqual({ ...KEYS, deepSeekApiKey: 'invented-ds-5' });
    expect(plainOnDisk()).toMatchObject({ ...PLAIN, deepSeekEnabled: true });
  });

  it('C2. saveSettingsSplit on its own writes over no keys it cannot read, and moves nothing', () => {
    const giveBack = refuse(SECRETS_FILE);
    expect(() => saveSettingsSplit({ terminalFontSize: 20 } as unknown as AppSettings)).toThrow(/cannot read settings-secrets\.json/);
    expect(plainOnDisk()).toEqual(PLAIN);
    expect(copies()).toEqual([]);
    giveBack();
    expect(keysOnDisk()).toEqual(KEYS);
  });

  it.each([['the settings', APP_SETTINGS_FILE, SECRETS_FILE], ['the keys', SECRETS_FILE, APP_SETTINGS_FILE]] as const)('C10. both unread, %s back first: all is there at the end', (_name, first, second) => {
    const firstBack = refuse(first);
    const secondBack = refuse(second);
    const tars = start();
    expect(() => tars.change({ terminalFontSize: 20 })).toThrow();
    firstBack();
    tars.disk.readAgain();
    secondBack();
    tars.disk.readAgain();
    expect(tars.held()).toMatchObject({ ...PLAIN, ...KEYS, terminalFontSize: 20 });
    expect(keysOnDisk()).toEqual(KEYS);
    expect(plainOnDisk()).toMatchObject({ ...PLAIN, terminalFontSize: 20 });
  });
});

describe('the Sentry token, in a file of its own', () => {
  it('C7. (a) unread at the start, it is not removed by a save, and comes back', () => {
    const giveBack = refuse(SENTRY_TOKEN_FILE);
    const tars = start();
    expect(tars.held().sentryAuthToken).toBe('');
    tars.change({ terminalFontSize: 20 });
    expect(plainOnDisk()).toMatchObject({ terminalFontSize: 20 });
    giveBack();
    expect(fs.readFileSync(SENTRY_TOKEN_FILE, 'utf8')).toBe(TOKEN);
    tars.change({ terminalFontSize: 21 });
    expect(fs.readFileSync(SENTRY_TOKEN_FILE, 'utf8')).toBe(TOKEN);
    expect(tars.held().sentryAuthToken).toBe(TOKEN);
  });

  it('C13. unread alone, the keys are read all the same: the agents that stay on OpenRouter are named', () => {
    fs.writeFileSync(SECRETS_FILE, JSON.stringify({ ...KEYS, mimoApiKey: 'invented-mimo-8' }));
    refuse(SENTRY_TOKEN_FILE);
    const tars = start();
    expect(tars.disk.keysRead()).toBe(true);
    keepRouteAtStart(tars.held() as unknown as AppSettings, [{ id: 'a1', provider: 'mimo' }], tars.disk.keysRead());
    expect(plainOnDisk().keptOnOpenRouter).toEqual({ a1: 'mimo' });
  });

  it('C13. the keys unread, nobody is named', () => {
    refuse(SECRETS_FILE);
    expect(start().disk.keysRead()).toBe(false);
  });

  it('C7. cleared by the person once read, it goes', () => {
    const tars = start();
    tars.paste('sentryAuthToken', null);
    expect(fs.existsSync(SENTRY_TOKEN_FILE)).toBe(false);
  });
});

describe.each([['b', 'cut in the middle', cutInTheMiddle], ['c', 'of 0 byte', empty]] as const)('(%s) the keys %s', (_letter, _how, damage) => {
  it('C5. are copied byte for byte before a pasted key is written', () => {
    const bytes = damage(SECRETS_FILE);
    const tars = start();
    expect(fs.readFileSync(SECRETS_FILE).equals(bytes), 'a start writes nothing over them').toBe(true);
    tars.paste('deepSeekApiKey', 'invented-ds-5');
    expect(copies()).toHaveLength(1);
    expect(fs.readFileSync(path.join(PRIVATE_DIR, copies()[0])).equals(bytes)).toBe(true);
    expect(keysOnDisk()).toEqual({ deepSeekApiKey: 'invented-ds-5' });
  });

  it('C1. put right by hand while Tars runs, they all come back, and the pasted one joins them', () => {
    damage(SECRETS_FILE);
    const tars = start();
    fs.writeFileSync(SECRETS_FILE, JSON.stringify(KEYS));
    tars.paste('deepSeekApiKey', 'invented-ds-5');
    expect(keysOnDisk()).toEqual({ ...KEYS, deepSeekApiKey: 'invented-ds-5' });
    expect(copies()).toEqual([]);
  });
});

describe('(b) the keys cut in the middle, and no copy possible', () => {
  // A folder that takes a file and does not say what it holds: no copy can be made there, though a write would hold.
  it.runIf(!onWindows)('C5. nothing is written over them', () => {
    const bytes = cutInTheMiddle(SECRETS_FILE);
    const tars = start();
    fs.chmodSync(PRIVATE_DIR, 0o300);
    let lists = true;
    try { fs.readdirSync(PRIVATE_DIR); } catch { lists = false; }
    let threw = false;
    try { tars.paste('deepSeekApiKey', 'invented-ds-5'); } catch { threw = true; } finally { fs.chmodSync(PRIVATE_DIR, 0o700); }
    expect(lists, 'the folder still lists: this test proves nothing here').toBe(false);
    expect(threw).toBe(true);
    expect(fs.readFileSync(SECRETS_FILE).equals(bytes)).toBe(true);
    expect(plainOnDisk()).toEqual(PLAIN);
  });
});

describe('(d) a write that was stopped, and a new install', () => {
  it('C6. half a file under the temporary name changes nothing', () => {
    const tmp = interruptedWrite(SECRETS_FILE, JSON.stringify({ openRouterApiKey: 'invented-half-6' }));
    const tars = start();
    expect(tars.held()).toMatchObject(KEYS);
    tars.paste('deepSeekApiKey', 'invented-ds-5');
    expect(keysOnDisk()).toEqual({ ...KEYS, deepSeekApiKey: 'invented-ds-5' });
    expect(fs.existsSync(tmp)).toBe(false);
  });

  it('C9. a new install has no file, and saves its first key', () => {
    fs.rmSync(DATA_DIR, { recursive: true, force: true });
    fs.rmSync(PRIVATE_DIR, { recursive: true, force: true });
    const tars = start();
    tars.paste('deepSeekApiKey', 'invented-ds-5');
    expect(keysOnDisk()).toEqual({ deepSeekApiKey: 'invented-ds-5' });
    expect(plainOnDisk()).toMatchObject({ deepSeekEnabled: true });
  });
});

describe('(e) the keys another program holds open', () => {
  it.runIf(onWindows)(`${WINDOWS_ONLY}C1, C2, C4. their file stays, and they come back with the pasted one`, async () => {
    const before = fs.readFileSync(SECRETS_FILE);
    const letGo = await heldByAnotherProgram(SECRETS_FILE);
    let tars: ReturnType<typeof start>;
    try {
      tars = start();
      tars.change({ terminalFontSize: 20 });
      expect(() => tars.paste('deepSeekApiKey', 'invented-ds-5')).toThrow(/cannot read settings-secrets\.json/);
    } finally {
      await letGo();
    }
    expect(fs.readFileSync(SECRETS_FILE).equals(before)).toBe(true);
    tars.disk.readAgain();
    expect(keysOnDisk()).toEqual({ ...KEYS, deepSeekApiKey: 'invented-ds-5' });
  }, 60_000);
});

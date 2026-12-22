// First: the home's guard, before anything loads electron/constants (throwaway-home.ts).
import '../../setup/throwaway-home';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import * as fs from 'node:fs';
import * as path from 'node:path';

/**
 * The settings have one owner, electron/services/app-settings.ts (3.0.0, S1 of splitting main.ts, BAC-615). They were
 * a variable of main.ts, read and replaced from both sides, the engine's and the window's.
 *
 * Every way it can fail, written before the code (2026-12-22):
 *  1. A setting changed on one side is not seen on the other: a reader holds the settings of the start, or what follows
 *     a change (the error reports, keeping the computer awake) is told of some changes and not of others.
 *  2. A write erases another: two sides that each change their own setting leave only the last one, in memory, on disk,
 *     or at the next start.
 *  3. A read that fails erases everything: app-settings.json does not parse, or cannot be read, the app runs on its
 *     defaults, and the first save writes them over the owner's settings.
 *  4. What was kept aside of 3 is lost again: in ~/.tars, where the next start erases every copy of the settings
 *     (settings-secrets.ts), or where agents read it; or a second save keeps the defaults over it.
 *  5. It cannot be kept aside, and the save goes on over it.
 *  6. A save that fails is silent for who asked to know, or throws at who did not; or it changes what is in memory.
 *  7. One who follows the settings and fails stops the change, or the others who follow them.
 *  8. An absent file is taken for a failed read: something is set aside at a first start.
 *  9. main.ts keeps settings of its own, or writes the file another way.
 * 10. The settings are read before they were loaded: defaults would pass for the owner's.
 */

import { APP_SETTINGS_FILE, DATA_DIR, PRIVATE_DIR } from '../../../electron/constants';
import type { AppSettings } from '../../../electron/types';

type Owner = typeof import('../../../electron/services/app-settings');

/** A start of Tars: the module new, its settings read from the disk. */
async function start(): Promise<Owner> {
  vi.resetModules();
  const owner = await import('../../../electron/services/app-settings');
  owner.loadAppSettings();
  return owner;
}

const onDisk = () => JSON.parse(fs.readFileSync(APP_SETTINGS_FILE, 'utf8')) as Partial<AppSettings>;
const write = (text: string) => { fs.mkdirSync(DATA_DIR, { recursive: true }); fs.writeFileSync(APP_SETTINGS_FILE, text); };
const kept = (dir: string) => (fs.existsSync(dir) ? fs.readdirSync(dir) : []).filter(name => name.startsWith('app-settings.json.'));

beforeEach(() => {
  vi.restoreAllMocks();
  vi.spyOn(console, 'error').mockImplementation(() => {});
  vi.spyOn(console, 'log').mockImplementation(() => {});
  fs.rmSync(DATA_DIR, { recursive: true, force: true });
  fs.rmSync(PRIVATE_DIR, { recursive: true, force: true });
});

describe('the settings, for whoever reads or changes them', () => {
  it('1: a change made on one side is read on the other, by a getter handed out before it', async () => {
    const owner = await start();
    const engineReads = owner.getAppSettings;
    expect(engineReads().closeToTrayExplained).toBeUndefined();

    owner.setAppSettings({ ...owner.getAppSettings(), closeToTrayExplained: true });

    expect(engineReads().closeToTrayExplained).toBe(true);
  });

  it('1: whoever follows them is told of every change, once each, and reads the new ones', async () => {
    const owner = await start();
    const seen: unknown[] = [];
    owner.onAppSettingsChange(() => seen.push(owner.getAppSettings().keepAwake));

    owner.setAppSettings({ ...owner.getAppSettings(), keepAwake: 'always' });
    owner.setAppSettings({ ...owner.getAppSettings(), keepAwake: 'never' });

    expect(seen).toEqual(['always', 'never']);
  });

  it('2: two sides that change their own setting keep both, in memory, on disk and at the next start', async () => {
    const owner = await start();
    const change = (part: Partial<AppSettings>) => {
      owner.setAppSettings({ ...owner.getAppSettings(), ...part });
      owner.saveAppSettings(owner.getAppSettings());
    };
    change({ slackChannelId: 'C1' });
    change({ closeToTrayExplained: true });
    change({ slackBotToken: 'an-invented-token' });

    const both = { slackChannelId: 'C1', closeToTrayExplained: true };
    expect(owner.getAppSettings()).toMatchObject({ ...both, slackBotToken: 'an-invented-token' });
    expect(onDisk()).toMatchObject(both);
    expect(onDisk()).not.toHaveProperty('slackBotToken');
    expect((await start()).getAppSettings()).toMatchObject({ ...both, slackBotToken: 'an-invented-token' });
  });

  it('7: one who follows them and fails stops neither the change nor the next', async () => {
    const owner = await start();
    const next = vi.fn();
    owner.onAppSettingsChange(() => { throw new Error('no blocker'); });
    owner.onAppSettingsChange(next);

    expect(() => owner.setAppSettings({ ...owner.getAppSettings(), keepAwake: 'always' })).not.toThrow();

    expect(owner.getAppSettings().keepAwake).toBe('always');
    expect(next).toHaveBeenCalledTimes(1);
  });

  it('10: they are refused before they are loaded', async () => {
    vi.resetModules();
    const owner = await import('../../../electron/services/app-settings');
    expect(() => owner.getAppSettings()).toThrow(/loaded/);
  });
});

describe('a settings file that cannot be read', () => {
  const BROKEN = '{ "slackChannelId": "C1", "obsidianVaultPaths": ["/notes"], ';

  it.each([
    ['it does not parse', BROKEN],
    ['it is empty', ''],
    ['it holds no object', 'null'],
    ['it holds a list', '["C1"]'],
  ])('3: %s: Tars runs on its defaults, and the first save keeps it before it writes', async (_why, text) => {
    write(text);
    const owner = await start();
    expect(owner.getAppSettings().notificationsEnabled).toBe(true);
    expect(fs.readFileSync(APP_SETTINGS_FILE, 'utf8')).toBe(text);

    owner.saveAppSettings({ ...owner.getAppSettings(), notificationsEnabled: false });

    expect(onDisk().notificationsEnabled).toBe(false);
    const names = kept(PRIVATE_DIR);
    expect(names).toHaveLength(1);
    expect(fs.readFileSync(path.join(PRIVATE_DIR, names[0]), 'utf8')).toBe(text);
    if (process.platform !== 'win32') expect(fs.statSync(path.join(PRIVATE_DIR, names[0])).mode & 0o777).toBe(0o600);
  });

  it('4: it is still there after more saves and the next start, and nowhere in ~/.tars', async () => {
    write(BROKEN);
    const owner = await start();
    owner.saveAppSettings(owner.getAppSettings());
    owner.saveAppSettings({ ...owner.getAppSettings(), notifyOnStop: false });
    const again = await start();
    again.saveAppSettings(again.getAppSettings());

    expect(kept(DATA_DIR)).toEqual([]);
    expect(kept(PRIVATE_DIR).map(name => fs.readFileSync(path.join(PRIVATE_DIR, name), 'utf8'))).toEqual([BROKEN]);
    expect(again.getAppSettings().notifyOnStop).toBe(false);
  });

  it('5: when it cannot be kept, the save is refused and the file left as it is', async () => {
    write(BROKEN);
    const owner = await start();
    // Its place is taken, by a folder that holds something: the rest of the save could go on.
    vi.spyOn(Date, 'now').mockReturnValue(1);
    const taken = path.join(PRIVATE_DIR, 'app-settings.json.unreadable-1');
    fs.mkdirSync(path.join(taken, 'in-the-way'), { recursive: true });

    expect(() => owner.writeAppSettings(owner.getAppSettings())).toThrow();
    expect(fs.readFileSync(APP_SETTINGS_FILE, 'utf8')).toBe(BROKEN);

    // And the next save tries again.
    vi.mocked(Date.now).mockReturnValue(2);
    owner.writeAppSettings(owner.getAppSettings());
    expect(fs.readFileSync(path.join(PRIVATE_DIR, 'app-settings.json.unreadable-2'), 'utf8')).toBe(BROKEN);
    expect(onDisk().notificationsEnabled).toBe(true);
  });

  it('3: one that cannot even be copied is moved', async () => {
    fs.mkdirSync(path.join(APP_SETTINGS_FILE, 'in-it'), { recursive: true });
    const owner = await start();

    owner.writeAppSettings(owner.getAppSettings());

    expect(onDisk().notificationsEnabled).toBe(true);
    expect(kept(PRIVATE_DIR).map(name => fs.readdirSync(path.join(PRIVATE_DIR, name)))).toEqual([['in-it']]);
  });

  it('8: a first start, with no file, keeps nothing aside', async () => {
    const owner = await start();
    owner.saveAppSettings(owner.getAppSettings());
    expect(onDisk().notificationsEnabled).toBe(true);
    expect(kept(PRIVATE_DIR)).toEqual([]);
  });

  it('8: nor does a file that was read', async () => {
    write('{"slackChannelId":"C1"}');
    const owner = await start();
    owner.saveAppSettings(owner.getAppSettings());
    expect(onDisk()).toMatchObject({ slackChannelId: 'C1', notificationsEnabled: true });
    expect(kept(PRIVATE_DIR)).toEqual([]);
  });
});

describe('a save that fails', () => {
  it('6: is thrown at who writes, said in the log for who saves, and changes nothing in memory', async () => {
    const owner = await start();
    // A folder where the file goes: the write cannot take its place.
    fs.mkdirSync(path.join(APP_SETTINGS_FILE, 'in-the-way'), { recursive: true });
    const before = owner.getAppSettings();
    const next = { ...before, slackChannelId: 'C2' };

    expect(() => owner.writeAppSettings(next)).toThrow();
    expect(() => owner.saveAppSettings(next)).not.toThrow();

    expect(console.error).toHaveBeenCalledWith('Failed to save app settings:', expect.anything());
    expect(owner.getAppSettings()).toBe(before);
  });
});

describe('main.ts', () => {
  const main = fs.readFileSync(path.resolve(__dirname, '../../../electron/main.ts'), 'utf8');

  it('9: holds no settings of its own, and loads them once, before anything reads them', () => {
    expect(main).not.toMatch(/\b(let|var)\s+\w*[sS]ettings\b/);
    expect(main).not.toMatch(/saveSettingsSplit|sentryTokenOutOf|migrateSecrets\(/);
    expect(main.match(/^loadAppSettings\(\);$/gm)).toHaveLength(1);
    const body = main.slice(main.lastIndexOf('\nimport '));
    expect(body.search(/\bgetAppSettings\b/)).toBeGreaterThan(body.indexOf('\nloadAppSettings();'));
  });

  it('1: tells the error reports and the keep-awake of each change, whoever made it', () => {
    const follow = /onAppSettingsChange\(\(\) => \{([^}]*)\}\);/.exec(main)?.[1] ?? '';
    expect(follow).toContain('errorReports.sync()');
    expect(follow).toContain('keepAwake.sync()');
  });
});

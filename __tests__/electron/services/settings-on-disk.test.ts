// First: the home's guard, before anything loads electron/constants (throwaway-home.ts).
import '../../setup/throwaway-home';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { APP_SETTINGS_FILE, DATA_DIR, PRIVATE_DIR } from '../../../electron/constants';
import { SettingsOnDisk, mergeAsked, notSaved } from '../../../electron/services/settings-on-disk';
import { traceSettingsOf } from '../../../electron/services/traces-runtime';
import type { AppSettings } from '../../../electron/types';
import { FileNotReadError } from '../../../electron/utils/kept-file';
import { assertThrowaway } from '../../setup/throwaway-dirs';
import { WINDOWS_ONLY, cutInTheMiddle, empty, heldByAnotherProgram, interruptedWrite, onWindows, refuseToRead } from '../../setup/unread-files';

/**
 * The settings, between the file and what Tars holds (services/settings-on-disk.ts): a file that could not be read is
 * never written over by a new install's values.
 *
 * Every way it can fail, written before the code (2026-12-26):
 *  S1. app-settings.json could not be read at the start: the first setting changed writes the values of a new install
 *      over it.
 *  S2. Read again, it gives back the real settings and loses the change asked meanwhile, or keeps the change and loses
 *      a real one: another setting, another entry of the same object, another item of the same list.
 *  S3. Nothing reads it again until a setting is changed.
 *  S4. The refusal does not say so, or quotes the file.
 *  S5. A file cut in the middle, or emptied, is written over with no copy; or the copy goes in ~/.tars, where the next
 *      start erases every copy of that file; or a copy that cannot be made does not stop the write.
 *  S6. The temporary file of a write that was stopped keeps the settings from being read or saved.
 *  S7. No file at all, a new install: its settings cannot be saved.
 *  S8. A caller that writes first and holds after (the traces, the endpoints) puts back in memory the values it had
 *      read before the file came back, and the next save writes them.
 *  S9. The numbers that delete recorded sessions come back as a new install's.
 * S10. A save the disk refuses once the file came back loses the settings just read.
 * S11. What hangs on the settings is not told they came back, or is told before Tars has started.
 * S12. The settings were read at the start and cannot be at a save: that save writes over what nobody can read.
 * S13. The write that follows their return fails, and nothing tries it again.
 * S14. What the return itself changed in memory is lost when the caller that wrote holds its own settings after.
 * S15. A change refused is lost when Tars quits before its next look, although the file reads by then; or that last look
 *      starts again what the quit is stopping, or writes over a file that still cannot be read, or goes on looking.
 * S16. The window says the change will be saved, and not that Tars must stay open until then.
 */

assertThrowaway({ DATA_DIR, PRIVATE_DIR });

const NEW_INSTALL = {
  notificationsEnabled: true, slackEnabled: false, autoStartAgentsOnLaunch: true, sentryAuthToken: '',
  cliPaths: { claude: '', codex: '', additionalPaths: [] },
} as unknown as AppSettings;

const REAL = {
  notificationsEnabled: false, slackEnabled: false, autoStartAgentsOnLaunch: false, terminalFontSize: 17,
  cliPaths: { claude: '/opt/invented/claude', codex: '', additionalPaths: ['/opt/invented/bin'] },
  hiddenProjects: ['/work/one', '/work/two'],
  traces: { record: true, projects: [], pairs: [], keepAll: false, capBytes: 9 * 1024 ** 3, retentionDays: 400, excludeClosedModels: true },
};

const giveBacks: Array<() => void> = [];
const refuse = (file: string) => {
  const back = refuseToRead(file);
  let done = false;
  const once = () => { if (!done) { done = true; back(); } };
  giveBacks.push(once);
  return once;
};
const onDisk = () => JSON.parse(fs.readFileSync(APP_SETTINGS_FILE, 'utf8')) as Record<string, unknown>;
const copies = () => (fs.existsSync(PRIVATE_DIR) ? fs.readdirSync(PRIVATE_DIR) : []).filter(n => n.startsWith('app-settings.json.unreadable-'));

/** Tars as main.ts wires it: what it holds, and the window's save (held first, then written). */
function start() {
  let held: AppSettings;
  const back = vi.fn();
  const disk = new SettingsOnDisk({ newInstall: () => ({ ...NEW_INSTALL }), get: () => held, set: s => { held = s; }, back });
  held = disk.load();
  return {
    disk, back,
    held: () => held as unknown as Record<string, unknown>,
    change(change: Record<string, unknown>) {
      const asked = { ...held, ...change } as AppSettings;
      disk.hold(asked);
      disk.write(asked);
    },
  };
}

beforeEach(() => {
  fs.rmSync(DATA_DIR, { recursive: true, force: true });
  fs.rmSync(PRIVATE_DIR, { recursive: true, force: true });
  fs.mkdirSync(DATA_DIR, { recursive: true });
  fs.writeFileSync(APP_SETTINGS_FILE, JSON.stringify(REAL, null, 2));
  vi.spyOn(console, 'error').mockImplementation(() => {});
  vi.spyOn(console, 'log').mockImplementation(() => {});
});
afterEach(() => {
  for (const back of giveBacks.splice(0)) back();
  vi.restoreAllMocks();
});

describe('(a) the settings whose rights are refused for a moment', () => {
  it('S1, S4. nothing is written over them, and the refusal says why', () => {
    const before = fs.readFileSync(APP_SETTINGS_FILE);
    const giveBack = refuse(APP_SETTINGS_FILE);
    const tars = start();
    expect(tars.disk.unreadSettings()).toBe('refused');
    let said = '';
    try { tars.change({ terminalFontSize: 20 }); } catch (err) { said = (err as Error).message; }
    expect(said).toMatch(/cannot read app-settings\.json/);
    expect(said).not.toContain('invented');
    giveBack();
    expect(fs.readFileSync(APP_SETTINGS_FILE).equals(before)).toBe(true);
  });

  it('S2. once they read, the next save gives them all back with every change asked since', () => {
    const giveBack = refuse(APP_SETTINGS_FILE);
    const tars = start();
    expect(() => tars.change({ terminalFontSize: 20 })).toThrow();
    expect(() => tars.change({ hiddenProjects: ['/work/three'] })).toThrow();
    giveBack();
    tars.change({ cliPaths: { claude: '', codex: '/opt/invented/codex', additionalPaths: [] } });
    const expected = {
      ...REAL, terminalFontSize: 20, hiddenProjects: ['/work/one', '/work/two', '/work/three'],
      cliPaths: { claude: '/opt/invented/claude', codex: '/opt/invented/codex', additionalPaths: ['/opt/invented/bin'] },
    };
    expect(onDisk()).toMatchObject(expected);
    expect(tars.held()).toMatchObject(expected);
    expect(tars.disk.unreadSettings()).toBeUndefined();
    expect(copies()).toEqual([]);
  });

  it('S3, S11. they come back by themselves, the change asked is written, and what hangs on them is told once', async () => {
    const giveBack = refuse(APP_SETTINGS_FILE);
    const tars = start();
    expect(() => tars.change({ terminalFontSize: 20 })).toThrow();
    tars.disk.watch(20);
    giveBack();
    await vi.waitFor(() => expect(tars.back).toHaveBeenCalledTimes(1));
    expect(tars.held()).toMatchObject({ ...REAL, terminalFontSize: 20 });
    expect(onDisk()).toMatchObject({ ...REAL, terminalFontSize: 20 });
    await new Promise(resolve => { setTimeout(resolve, 100); });
    expect(tars.back).toHaveBeenCalledTimes(1);
  });

  it('S3. read again with nothing asked since, the file is not written at all', () => {
    const before = fs.readFileSync(APP_SETTINGS_FILE);
    const giveBack = refuse(APP_SETTINGS_FILE);
    const tars = start();
    tars.disk.readAgain();
    expect(tars.held()).toMatchObject({ notificationsEnabled: true });
    giveBack();
    tars.disk.readAgain();
    expect(tars.held()).toMatchObject(REAL);
    expect(fs.readFileSync(APP_SETTINGS_FILE).equals(before)).toBe(true);
  });

  it('S11. a file back before Tars has started tells nobody: the start reads what is held', () => {
    const giveBack = refuse(APP_SETTINGS_FILE);
    const tars = start();
    giveBack();
    tars.change({ terminalFontSize: 20 });
    expect(tars.back).not.toHaveBeenCalled();
    expect(onDisk()).toMatchObject({ ...REAL, terminalFontSize: 20 });
  });

  it('S8. a caller that writes first and holds after does not bring back what it had read before', () => {
    const giveBack = refuse(APP_SETTINGS_FILE);
    const tars = start();
    const written = { ...tars.held(), terminalFontSize: 20 } as unknown as AppSettings;
    giveBack();
    tars.disk.write(written);
    tars.disk.hold(written);
    expect(tars.held()).toMatchObject({ ...REAL, terminalFontSize: 20 });
    tars.change({ slackEnabled: true });
    expect(onDisk()).toMatchObject({ ...REAL, terminalFontSize: 20, slackEnabled: true });
  });

  it('S12. read at the start, unread at the save: nothing is written over them, and the change is, by itself, once they read', async () => {
    const before = fs.readFileSync(APP_SETTINGS_FILE);
    const tars = start();
    tars.disk.watch(20);
    const giveBack = refuse(APP_SETTINGS_FILE);
    expect(() => tars.change({ terminalFontSize: 20 })).toThrow(/cannot read app-settings\.json/);
    giveBack();
    expect(fs.readFileSync(APP_SETTINGS_FILE).equals(before)).toBe(true);
    await vi.waitFor(() => expect(onDisk()).toMatchObject({ ...REAL, terminalFontSize: 20 }));
  });

  it('S13. back, but not written at once: the change is written as soon as it can be', async () => {
    const giveBack = refuse(APP_SETTINGS_FILE);
    const tars = start();
    expect(() => tars.change({ terminalFontSize: 20 })).toThrow();
    // A folder at the name every write goes through first, as in S10.
    const tmp = `${APP_SETTINGS_FILE}.tmp`;
    fs.mkdirSync(tmp);
    fs.writeFileSync(path.join(tmp, 'in-the-way'), '');
    try {
      tars.disk.watch(20);
      giveBack();
      await vi.waitFor(() => expect(tars.back).toHaveBeenCalledTimes(1));
      expect(onDisk()).toEqual(REAL);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
    await vi.waitFor(() => expect(onDisk()).toMatchObject({ ...REAL, terminalFontSize: 20 }));
    expect(tars.back).toHaveBeenCalledTimes(1);
  });

  it('S14. what their return changed in memory stays when the caller that wrote holds after', () => {
    const giveBack = refuse(APP_SETTINGS_FILE);
    const tars = start();
    tars.disk.watch(60_000);
    tars.back.mockImplementation(() => tars.disk.hold({ ...tars.held(), keptOnOpenRouter: { a1: 'mimo' } } as unknown as AppSettings));
    const written = { ...tars.held(), terminalFontSize: 20 } as unknown as AppSettings;
    giveBack();
    tars.disk.write(written);
    tars.disk.hold(written);
    expect(tars.held()).toMatchObject({ ...REAL, terminalFontSize: 20, keptOnOpenRouter: { a1: 'mimo' } });
  });

  it('S15. a change refused is written as Tars quits, before the next look was due, and nothing is started again', () => {
    const giveBack = refuse(APP_SETTINGS_FILE);
    const tars = start();
    tars.disk.watch(60_000);
    expect(() => tars.change({ terminalFontSize: 20 })).toThrow();
    giveBack();
    tars.disk.lastLook();
    expect(onDisk()).toMatchObject({ ...REAL, terminalFontSize: 20 });
    expect(tars.back).not.toHaveBeenCalled();
  });

  it('S15. still unread as Tars quits: nothing is written over them, and nothing looks again', async () => {
    const before = fs.readFileSync(APP_SETTINGS_FILE);
    const giveBack = refuse(APP_SETTINGS_FILE);
    const tars = start();
    tars.disk.watch(20);
    expect(() => tars.change({ terminalFontSize: 20 })).toThrow();
    tars.disk.lastLook();
    giveBack();
    await new Promise(resolve => { setTimeout(resolve, 100); });
    expect(fs.readFileSync(APP_SETTINGS_FILE).equals(before)).toBe(true);
    expect(tars.back).not.toHaveBeenCalled();
  });

  it('S16. a change refused is said to need Tars open until the file reads, and another failure is not', () => {
    const refused = notSaved(new FileNotReadError(APP_SETTINGS_FILE, 'EACCES'));
    expect(refused).toMatch(/cannot read app-settings\.json \(EACCES\)/);
    expect(refused).toMatch(/keep Tars open until then/i);
    expect(notSaved(Object.assign(new Error('no space'), { code: 'ENOSPC' }))).toMatch(/ENOSPC.*until Tars quits/);
  });

  it('S9. a change of the traces keeps the numbers that delete recorded sessions', () => {
    const giveBack = refuse(APP_SETTINGS_FILE);
    const tars = start();
    const traces = traceSettingsOf(tars.held() as Partial<AppSettings>);
    expect(traces.retentionDays).toBe(30);
    expect(() => tars.change({ traces: { ...traces, uploadUrl: 'https://traces.example.invalid' } })).toThrow();
    giveBack();
    tars.disk.readAgain();
    expect(onDisk().traces).toMatchObject({ ...REAL.traces, uploadUrl: 'https://traces.example.invalid' });
  });

  it('S10. a save the disk refuses once they are back keeps what was read', () => {
    const giveBack = refuse(APP_SETTINGS_FILE);
    const tars = start();
    giveBack();
    // A folder at the name every write goes through first: no write of app-settings.json holds, on any system.
    const tmp = `${APP_SETTINGS_FILE}.tmp`;
    const asked = { ...tars.held(), terminalFontSize: 20 } as unknown as AppSettings;
    fs.mkdirSync(tmp);
    fs.writeFileSync(path.join(tmp, 'in-the-way'), '');
    try {
      expect(() => tars.disk.write(asked)).toThrow();
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
    expect(tars.held()).toMatchObject(REAL);
    tars.change({ slackEnabled: true });
    expect(onDisk()).toMatchObject({ ...REAL, slackEnabled: true });
  });
});

describe.each([['b', 'cut in the middle', cutInTheMiddle], ['c', 'of 0 byte', empty]] as const)('(%s) the settings %s', (_letter, _how, damage) => {
  it('S5. are copied byte for byte in the private folder before the first write, and the copy outlives the next start', () => {
    const bytes = damage(APP_SETTINGS_FILE);
    const tars = start();
    expect(tars.disk.unreadSettings()).toBe('damaged');
    expect(fs.readFileSync(APP_SETTINGS_FILE).equals(bytes), 'a start writes nothing over them').toBe(true);
    tars.change({ terminalFontSize: 20 });
    expect(copies()).toHaveLength(1);
    expect(onDisk()).toMatchObject({ terminalFontSize: 20 });
    expect(tars.disk.unreadSettings()).toBeUndefined();
    const again = start();
    expect(again.held()).toMatchObject({ terminalFontSize: 20 });
    expect(copies()).toHaveLength(1);
    expect(fs.readFileSync(path.join(PRIVATE_DIR, copies()[0])).equals(bytes)).toBe(true);
  });

  it('S5. are not written over when no copy can be made', () => {
    const bytes = damage(APP_SETTINGS_FILE);
    const tars = start();
    fs.rmSync(PRIVATE_DIR, { recursive: true, force: true });
    fs.writeFileSync(PRIVATE_DIR, ''); // A file where the private folder goes: no copy can be made there.
    try {
      expect(() => tars.change({ terminalFontSize: 20 })).toThrow();
      expect(fs.readFileSync(APP_SETTINGS_FILE).equals(bytes)).toBe(true);
    } finally {
      fs.rmSync(PRIVATE_DIR, { force: true });
    }
  });

  it('S2. put right by hand while Tars runs, they come back with the change asked', () => {
    damage(APP_SETTINGS_FILE);
    const tars = start();
    fs.writeFileSync(APP_SETTINGS_FILE, JSON.stringify(REAL));
    tars.change({ terminalFontSize: 20 });
    expect(onDisk()).toMatchObject({ ...REAL, terminalFontSize: 20 });
    expect(copies()).toEqual([]);
  });
});

describe('(d) a write that was stopped, and a new install', () => {
  it('S6. half a file under the temporary name changes nothing: the settings are read, and saved', () => {
    interruptedWrite(APP_SETTINGS_FILE, JSON.stringify({ ...REAL, terminalFontSize: 99 }));
    const tars = start();
    expect(tars.disk.unreadSettings()).toBeUndefined();
    expect(tars.held()).toMatchObject(REAL);
    interruptedWrite(APP_SETTINGS_FILE, JSON.stringify({ ...REAL, terminalFontSize: 98 }));
    tars.change({ terminalFontSize: 20 });
    expect(onDisk()).toMatchObject({ ...REAL, terminalFontSize: 20 });
  });

  it('S1, S6. half a file under the temporary name is never taken for the settings that cannot be read', () => {
    interruptedWrite(APP_SETTINGS_FILE, JSON.stringify({ ...REAL, terminalFontSize: 99 }));
    const giveBack = refuse(APP_SETTINGS_FILE);
    const tars = start();
    expect(() => tars.change({ slackEnabled: true })).toThrow();
    giveBack();
    tars.disk.readAgain();
    expect(onDisk()).toMatchObject({ ...REAL, slackEnabled: true });
  });

  it('S7. a new install has no file, and saves its first one', () => {
    fs.rmSync(APP_SETTINGS_FILE);
    const tars = start();
    expect(tars.disk.unreadSettings()).toBeUndefined();
    tars.change({ terminalFontSize: 20 });
    expect(onDisk()).toMatchObject({ notificationsEnabled: true, terminalFontSize: 20 });
    expect(copies()).toEqual([]);
  });
});

describe('what was asked, put on the settings read again', () => {
  it('S2. takes only what changed, entry by entry and item by item', () => {
    expect(mergeAsked({ a: 1, b: 1 }, { a: 1, b: 2 }, { a: 5, b: 5, c: 5 })).toEqual({ a: 5, b: 2, c: 5 });
    expect(mergeAsked({ a: 1 }, {}, { a: 5, c: 5 })).toEqual({ c: 5 });
    expect(mergeAsked(undefined, { x: 1 }, { y: 2 })).toEqual({ x: 1, y: 2 });
    expect(mergeAsked(['a', 'b'], ['b', 'c'], ['a', 'b', 'd'])).toEqual(['b', 'd', 'c']);
    expect(mergeAsked([{ id: 1, on: false }], [{ id: 1, on: true }], [{ id: 1, on: false }, { id: 2 }])).toEqual([{ id: 2 }, { id: 1, on: true }]);
    const real = { a: { b: [1] } };
    expect(mergeAsked({ a: { b: [] } }, { a: { b: [] } }, real)).toBe(real);
  });
});

describe('(e) the settings another program holds open', () => {
  it.runIf(onWindows)(`${WINDOWS_ONLY}S1, S2. nothing is written over them, and they come back whole with the change`, async () => {
    const before = fs.readFileSync(APP_SETTINGS_FILE);
    const letGo = await heldByAnotherProgram(APP_SETTINGS_FILE);
    let tars: ReturnType<typeof start>;
    try {
      tars = start();
      expect(tars.disk.unreadSettings()).toBe('refused');
      expect(() => tars.change({ terminalFontSize: 20 })).toThrow();
    } finally {
      await letGo();
    }
    expect(fs.readFileSync(APP_SETTINGS_FILE).equals(before)).toBe(true);
    tars.disk.readAgain();
    expect(onDisk()).toMatchObject({ ...REAL, terminalFontSize: 20 });
  }, 60_000);
});

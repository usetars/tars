import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * What the engine asks its host about the computer and the window in front of it (3.0.0, S2 of splitting main.ts,
 * BAC-615): keeping it awake, its power, its version and language, the page shown, the return to the front. And every
 * request the host answers, timed for the health samples.
 *
 * Every way it can fail, written before the code (2026-12-22):
 *  1. A request is not timed, its channel is not among those a report may name, or it is counted twice. Those of the
 *     desktop app itself included.
 *  2. The blocker or the power source is a copy: what wraps Electron's own afterwards (the E2E specs) is not reached,
 *     or a listener given to one is never removed from the other.
 *  3. The page shown is asked of a destroyed window, and throws; or of no window.
 *  4. The return to the front is not told, or hands Electron's event to the engine.
 *  5. With no window and no such system: the engine throws, says that it keeps the computer awake, or waits.
 *  6. main.ts still asks Electron what the host now answers: the engine's start could not leave it (S3).
 * How timing can change an answer is in health-monitor.test.ts.
 */

const electron = vi.hoisted(() => ({
  handlers: new Map<string, (...args: unknown[]) => unknown>(),
  onApp: [] as [string, (...args: unknown[]) => void][],
  blocker: { start: () => 7, stop: () => {}, isStarted: () => true },
  power: { on: () => {}, removeListener: () => {}, isOnBatteryPower: () => true },
}));

vi.mock('electron', () => ({
  app: { isPackaged: false, getSystemLocale: () => 'fr-FR', on: (name: string, fn: (...args: unknown[]) => void) => { electron.onApp.push([name, fn]); } },
  ipcMain: { handle: (channel: string, fn: (...args: unknown[]) => unknown) => { electron.handlers.set(channel, fn); } },
  powerSaveBlocker: electron.blocker,
  powerMonitor: electron.power,
}));
vi.mock('../../../electron/services/update-checker', () => ({ checkForUpdates: async () => 'checked', downloadUpdate: vi.fn(), quitAndInstall: vi.fn() }));

import { registerDesktopRequests } from '../../../electron/host/desktop-requests';
import { electronHost, setMainWindow } from '../../../electron/host/electron-host';
import { setHost } from '../../../electron/host/host';
import { ipcChannels, slowCalls } from '../../../electron/services/health/ipc-times';
import { createKeepAwake } from '../../../electron/services/keep-awake';
import { TestHost } from '../../setup/test-host';

beforeEach(() => {
  electron.handlers.clear();
  electron.onApp.length = 0;
  slowCalls.take();
  setHost(electronHost);
});
afterEach(() => {
  setMainWindow(() => null);
  vi.restoreAllMocks();
});

describe('the desktop app', () => {
  it('1: every request it answers is timed once, and its channel known', async () => {
    electronHost.handle('t:asked', () => 1);
    registerDesktopRequests({ getMainWindow: () => null });

    await electron.handlers.get('t:asked')!({});
    await electron.handlers.get('app:checkForUpdates')!({});

    expect(slowCalls.take().map(c => c.channel).sort()).toEqual(['app:checkForUpdates', 't:asked']);
    expect([...ipcChannels.known()]).toEqual(expect.arrayContaining([
      't:asked', 'tray:showMainWindow', 'desktop:setTitleBarOverlay', 'app:checkForUpdates', 'app:downloadUpdate', 'app:quitAndInstall',
    ]));
  });

  it('2: the blocker and the power source are Electron\'s own', () => {
    expect(electronHost.sleepBlocker).toBe(electron.blocker);
    expect(electronHost.power).toBe(electron.power);
    expect(electronHost.locale).toBe('fr-FR');
  });

  it('3: the page shown is the main window\'s, and none once it is closed or destroyed', () => {
    const webContents = { getURL: () => 'app://-/usage/index.html' };
    setMainWindow(() => ({ isDestroyed: () => false, webContents }) as never);
    expect(electronHost.shownPage()).toBe('app://-/usage/index.html');
    setMainWindow(() => ({ isDestroyed: () => true, get webContents(): never { throw new Error('Object has been destroyed'); } }) as never);
    expect(electronHost.shownPage()).toBeUndefined();
    setMainWindow(() => null);
    expect(electronHost.shownPage()).toBeUndefined();
  });

  it('4: the return to the front is told each time, with nothing of Electron\'s', () => {
    const told: unknown[][] = [];
    electronHost.onForeground((...args: unknown[]) => { told.push(args); });
    expect(electron.onApp.map(([name]) => name)).toEqual(['browser-window-focus']);
    electron.onApp[0][1]({ an: 'event' }, { a: 'window' });
    electron.onApp[0][1]({ an: 'event' }, { a: 'window' });
    expect(told).toEqual([[], []]);
  });
});

describe('with no window, on a system that cannot be kept awake', () => {
  it('5: the engine says it does not keep it awake, and goes on', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tars-machine-'));
    const alone = new TestHost(dir);
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const keepAwake = createKeepAwake({ blocker: alone.sleepBlocker, settings: () => ({ keepAwake: 'always' }), agents: () => [] });

    expect(keepAwake.sync()).toEqual({ mode: 'always', active: false, working: 0, refused: true });
    expect(alone.power).toBeUndefined();
    expect(alone.shownPage()).toBeUndefined();
    expect(() => alone.onForeground(() => {})).not.toThrow();
    fs.rmSync(dir, { recursive: true, force: true });
  });
});

describe('main.ts', () => {
  it('6: asks its host, not Electron', () => {
    const main = fs.readFileSync(path.resolve(__dirname, '../../../electron/main.ts'), 'utf8');
    const code = main.split('\n').filter(line => !/^\s*(\/\/|\*|\/\*)/.test(line)).join('\n');
    for (const name of [/\bipcMain\b/, /\bpowerMonitor\b/, /\bpowerSaveBlocker\b/, /getSystemLocale/, /getSystemVersion/, /app\.getVersion/, /app\.isPackaged/, /browser-window-focus/, /webContents\.getURL/]) {
      expect(code, String(name)).not.toMatch(name);
    }
  });
});

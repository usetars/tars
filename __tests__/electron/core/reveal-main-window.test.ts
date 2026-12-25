import { describe, it, expect, vi, beforeEach } from 'vitest';

const calls: string[] = [];

vi.mock('electron', () => ({
  app: {
    isPackaged: true, getAppPath: () => '/mock/app/path', getPath: () => '/mock',
    focus: vi.fn((opts?: unknown) => { calls.push(`app.focus:${JSON.stringify(opts ?? null)}`); }),
  },
  BrowserWindow: vi.fn(),
  Notification: vi.fn(),
  ipcMain: { handle: vi.fn() },
  protocol: { handle: vi.fn(), registerSchemesAsPrivileged: vi.fn() },
  shell: { openExternal: vi.fn() },
}));

import { reloadMainWindow, revealMainWindow, setMainWindow } from '../../../electron/core/window-manager';

/**
 * Bringing the main window forward (window-manager.ts revealMainWindow): what a second launch's hand-over and the
 * tray's Show Tars do (#429, the QA's L1 on its gate: removing the app's focus left every test green).
 *
 * How it fails:
 * 1. The app is not brought forward: on macOS a window's focus does not bring an app that is in the background to
 *    the front, so a second launch, made from the front, leaves the first Tars behind the app it was launched from.
 *    `app.focus({ steal: true })` does; without `steal` it does not.
 * 2. A minimized window is not restored, or a hidden one not shown, before it is focused.
 * 3. With no window (closed, destroyed), it throws, or steals the focus for nothing.
 *
 * A window whose process stopped, and the macOS menu's Reload (2.1.3), written before their code:
 * 4. A hidden window whose process stopped is shown again blank: on Windows closing hides the window, so Show Tars
 *    brings back that same one. The app must be loaded in it; a window that works must not be loaded again.
 * 5. Reload leaves the page the window is on (the Settings page goes back to the Dashboard), or reloads the page that
 *    says the window stopped instead of the app.
 * 6. Reload with no window throws.
 */

const APP = 'app://-/index.html';

function fakeWindow(minimized: boolean, destroyed = false, { crashed = false, url = APP } = {}) {
  return {
    isDestroyed: () => destroyed,
    isMinimized: () => minimized,
    restore: () => calls.push('win.restore'),
    show: () => calls.push('win.show'),
    focus: () => calls.push('win.focus'),
    webContents: {
      isCrashed: () => crashed,
      getURL: () => url,
      reload: () => calls.push('page.reload'),
      loadURL: (to: string) => { calls.push(`page.load:${to}`); return Promise.resolve(); },
    },
  };
}

beforeEach(() => {
  calls.length = 0;
});

describe('bringing the main window forward', () => {
  it('1-2. restores a minimized window, shows and focuses it, then brings the app forward with steal', () => {
    setMainWindow(fakeWindow(true) as never);
    revealMainWindow();
    expect(calls).toEqual(['win.restore', 'win.show', 'win.focus', 'app.focus:{"steal":true}']);
  });

  it('2. a window that is not minimized is shown and focused, not restored', () => {
    setMainWindow(fakeWindow(false) as never);
    revealMainWindow();
    expect(calls).toEqual(['win.show', 'win.focus', 'app.focus:{"steal":true}']);
  });

  it('3. no window, or a destroyed one: nothing done, nothing thrown', () => {
    setMainWindow(null);
    expect(() => revealMainWindow()).not.toThrow();
    setMainWindow(fakeWindow(false, true) as never);
    expect(() => revealMainWindow()).not.toThrow();
    expect(calls).toEqual([]);
  });
});

describe('a window whose process stopped, and Reload', () => {
  it('4. a stopped window gets the app before it is shown', () => {
    setMainWindow(fakeWindow(false, false, { crashed: true, url: 'data:text/html,x' }) as never);
    revealMainWindow();
    expect(calls).toEqual([`page.load:${APP}`, 'win.show', 'win.focus', 'app.focus:{"steal":true}']);
  });

  it('5. Reload loads the page again where the window is on the app, stopped or not', () => {
    for (const crashed of [false, true]) {
      calls.length = 0;
      setMainWindow(fakeWindow(false, false, { crashed, url: 'app://-/settings/' }) as never);
      reloadMainWindow();
      expect(calls).toEqual(['page.reload']);
    }
  });

  it('5. Reload brings the app back where the window says it stopped or did not open', () => {
    setMainWindow(fakeWindow(false, false, { url: 'data:text/html,x' }) as never);
    reloadMainWindow();
    expect(calls).toEqual([`page.load:${APP}`]);
  });

  it('6. no window, or a destroyed one: nothing done, nothing thrown', () => {
    setMainWindow(null);
    expect(() => reloadMainWindow()).not.toThrow();
    setMainWindow(fakeWindow(false, true) as never);
    expect(() => reloadMainWindow()).not.toThrow();
    expect(calls).toEqual([]);
  });
});

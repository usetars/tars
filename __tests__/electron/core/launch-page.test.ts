import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

/**
 * The page the window opens on (window-manager.ts, appStartUrl): Home, the start page of 3.0.0. `/` stays the
 * Workspace, one click away in the sidebar, and a reload stays where the user is: the choice is made where the window
 * is created, never by a redirect in the renderer, which cannot tell a launch from a spec's goto or a reload.
 *
 * DOROTHY_DEV_URL keeps its meaning when it names a path, even just `/` (the specs that open Workspace at
 * `${DEV_URL}/`, usage-speed.bench at `/usage`). A bare origin names no path, so the window opens on that dev
 * server's Home. resolveDevUrl itself stays the dev server's origin: the tray panel adds /tray-panel to it.
 *
 * How it fails, written before the code:
 * 1. A packaged build opens on the Workspace (app://-/index.html), not on Home (app://-/home/index.html).
 * 2. A packaged build takes its first page from the environment: NODE_ENV=development, or a DOROTHY_DEV_URL.
 * 3. A development run with no DOROTHY_DEV_URL (unset or empty) opens on the default dev server's root, not Home.
 * 4. A development run whose DOROTHY_DEV_URL is a bare origin (no path) opens on its root, not on its Home.
 * 5. A DOROTHY_DEV_URL that names a path (even `/`) is not loaded as given: /home added, path replaced, or the
 *    root sent to Home.
 * 6. A DOROTHY_DEV_URL the build ignores (not loopback http) is loaded, or leaves the window off the default dev
 *    server's Home.
 * 7. The dev server's address moves with the page: resolveDevUrl answers /home, and the tray panel loads
 *    /home/tray-panel.
 * 8. A page the main process opens (Settings...) loses the dev server's origin when DOROTHY_DEV_URL names a path:
 *    it loads /home/settings/ or another origin's page.
 */

const state = vi.hoisted(() => ({ isPackaged: true, loaded: [] as string[] }));
vi.mock('electron', () => {
  class FakeWindow {
    webContents = {
      on: vi.fn(), setWindowOpenHandler: vi.fn(), openDevTools: vi.fn(),
      isLoading: () => true, getURL: () => '', send: vi.fn(),
      session: {
        webRequest: { onBeforeRequest: vi.fn(), onHeadersReceived: vi.fn() },
        setPermissionRequestHandler: vi.fn(), setPermissionCheckHandler: vi.fn(),
      },
    };
    loadURL(url: string) { state.loaded.push(url); return Promise.resolve(); }
    on() { return this; }
    isDestroyed() { return false; }
    showInactive() {}
    setAlwaysOnTop() {}
  }
  return {
    app: { get isPackaged() { return state.isPackaged; }, getPath: () => '/tmp', getAppPath: () => '/tmp', on: vi.fn(), dock: { hide: vi.fn() } },
    BrowserWindow: FakeWindow,
    Menu: { buildFromTemplate: vi.fn(() => ({ popup: vi.fn() })) },
    screen: { getDisplayNearestPoint: () => ({ workArea: { x: 0, y: 0, width: 1000, height: 800 } }) },
    protocol: { handle: vi.fn(), registerSchemesAsPrivileged: vi.fn() },
    shell: { openExternal: vi.fn() },
    session: {
      defaultSession: {
        webRequest: { onBeforeRequest: vi.fn(), onHeadersReceived: vi.fn() },
        setPermissionRequestHandler: vi.fn(), setPermissionCheckHandler: vi.fn(),
      },
    },
    net: { fetch: vi.fn() },
  };
});

const KEYS = ['NODE_ENV', 'DOROTHY_DEV_URL', 'DOROTHY_E2E'] as const;
const envBefore = Object.fromEntries(KEYS.map((k) => [k, process.env[k]]));
beforeEach(() => {
  state.loaded.length = 0;
  vi.resetModules();
  delete process.env.DOROTHY_DEV_URL;
  delete process.env.DOROTHY_E2E;
  vi.spyOn(console, 'error').mockImplementation(() => {});
  vi.spyOn(console, 'log').mockImplementation(() => {});
});
afterEach(() => {
  for (const [k, v] of Object.entries(envBefore)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
  vi.restoreAllMocks();
});

/** What the real createWindow hands the window's first loadURL. */
async function windowOpensOn(devUrl?: string): Promise<string> {
  if (devUrl !== undefined) process.env.DOROTHY_DEV_URL = devUrl;
  const { createWindow } = await import('../../../electron/core/window-manager');
  createWindow();
  expect(state.loaded).toHaveLength(1);
  return state.loaded[0];
}

describe('the page the window opens on', () => {
  it('1. a packaged build opens on Home', async () => {
    state.isPackaged = true;
    expect(await windowOpensOn()).toBe('app://-/home/index.html');
  });

  it('2. a packaged build opens on Home whatever the environment says', async () => {
    state.isPackaged = true;
    process.env.NODE_ENV = 'development';
    expect(await windowOpensOn('http://localhost:3100')).toBe('app://-/home/index.html');
  });

  it('3. a development run with no DOROTHY_DEV_URL opens on the default dev server\'s Home', async () => {
    state.isPackaged = false;
    expect(await windowOpensOn()).toBe('http://localhost:3000/home');
    vi.resetModules();
    state.loaded.length = 0;
    expect(await windowOpensOn('')).toBe('http://localhost:3000/home');
  });

  it('4. a development run with a bare origin opens on that origin\'s Home', async () => {
    state.isPackaged = false;
    for (const origin of ['http://localhost:3100', 'http://127.0.0.1:3100', 'http://localhost:3000']) {
      vi.resetModules();
      state.loaded.length = 0;
      expect(await windowOpensOn(origin)).toBe(`${origin}/home`);
    }
  });

  it('5. a DOROTHY_DEV_URL that names a path is loaded as given, even the root /', async () => {
    state.isPackaged = false;
    for (const given of [
      'http://localhost:3100/',
      'http://localhost:3100/home',
      'http://localhost:3100/usage',
      'http://127.0.0.1:3100/settings?section=hermes',
    ]) {
      vi.resetModules();
      state.loaded.length = 0;
      expect(await windowOpensOn(given)).toBe(given);
    }
  });

  it('6. a DOROTHY_DEV_URL the build ignores is not loaded, and the window opens on Home', async () => {
    state.isPackaged = false;
    for (const ignored of ['https://example.com', 'http://example.com:3000/home', 'file:///etc/passwd', 'not a url']) {
      vi.resetModules();
      state.loaded.length = 0;
      expect(await windowOpensOn(ignored)).toBe('http://localhost:3000/home');
    }
  });

  it('7. the dev server\'s address stays its origin: the tray panel still loads /tray-panel on it', async () => {
    state.isPackaged = false;
    const { resolveDevUrl } = await import('../../../electron/core/window-manager');
    expect(resolveDevUrl('')).toBe('http://localhost:3000');
    process.env.DOROTHY_DEV_URL = 'http://127.0.0.1:3100';
    expect(resolveDevUrl()).toBe('http://127.0.0.1:3100');
    const { createTrayPanel } = await import('../../../electron/core/tray-panel-manager');
    createTrayPanel();
    expect(state.loaded.at(-1)).toBe('http://127.0.0.1:3100/tray-panel');
  });

  it('8. a page the main process opens keeps the dev server\'s origin when DOROTHY_DEV_URL names a path', async () => {
    state.isPackaged = false;
    process.env.DOROTHY_DEV_URL = 'http://localhost:3100/usage';
    const { BrowserWindow } = await import('electron');
    const { openPageInMainWindow, setMainWindow } = await import('../../../electron/core/window-manager');
    setMainWindow(new BrowserWindow());
    openPageInMainWindow('/settings');
    expect(state.loaded.at(-1)).toBe('http://localhost:3100/settings/');
    state.isPackaged = true;
    process.env.DOROTHY_DEV_URL = 'http://localhost:3100/usage';
    openPageInMainWindow('/settings');
    expect(state.loaded.at(-1)).toBe('app://-/settings/');
  });
});

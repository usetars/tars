import { describe, it, expect, vi, beforeEach } from 'vitest';

/**
 * The menu bar's panel (tray-panel-manager.ts) when the process that draws it stops: a crash, no memory left. The panel
 * is made once and only hidden after that, so it stayed blank until Tars was started again (2.1.3).
 *
 * How it fails, written before the code:
 * 1. Opened after its process stopped, it is shown as it is: blank.
 * 2. It is loaded again at each opening, when it works: it would lose the agent chosen in it and flash.
 * 3. It is loaded by the click that closes it, for nothing, or a second panel is made beside it.
 * 4. It is given another page than the panel's own.
 */

const state = vi.hoisted(() => ({ made: 0, visible: false, crashed: false, loaded: [] as string[] }));
vi.mock('electron', () => {
  class FakeWindow {
    webContents = {
      on: vi.fn(), setWindowOpenHandler: vi.fn(), isCrashed: () => state.crashed,
      session: { webRequest: { onBeforeRequest: vi.fn(), onHeadersReceived: vi.fn() }, setPermissionRequestHandler: vi.fn(), setPermissionCheckHandler: vi.fn() },
    };
    constructor() { state.made += 1; }
    loadURL(url: string) { state.loaded.push(url); state.crashed = false; return Promise.resolve(); }
    on() { return this; }
    isDestroyed() { return false; }
    isVisible() { return state.visible; }
    setPosition() { /* where it is shown is not what is asked here */ }
    show() { state.visible = true; }
    hide() { state.visible = false; }
  }
  const display = { bounds: { x: 0, y: 0, width: 1000, height: 800 }, workArea: { x: 0, y: 0, width: 1000, height: 760 } };
  return {
    app: { isPackaged: true, getPath: () => '/tmp', on: vi.fn() },
    BrowserWindow: FakeWindow,
    screen: { getDisplayNearestPoint: () => display, getDisplayMatching: () => display, getCursorScreenPoint: () => ({ x: 0, y: 0 }) },
    protocol: { handle: vi.fn(), registerSchemesAsPrivileged: vi.fn() },
    shell: { openExternal: vi.fn() },
    session: { defaultSession: { webRequest: { onBeforeRequest: vi.fn() } } },
    net: { fetch: vi.fn() },
  };
});

const PANEL = 'app://-/tray-panel/index.html';
const ICON = { x: 500, y: 0, width: 24, height: 24 };

beforeEach(() => { Object.assign(state, { made: 0, visible: false, crashed: false, loaded: [] }); vi.resetModules(); });

describe('the menu bar\'s panel, once its process stopped', () => {
  it('1, 3, 4. opened again, it is loaded again, the same panel on its own page', async () => {
    const { toggleTrayPanel } = await import('../../../electron/core/tray-panel-manager');
    toggleTrayPanel(ICON);
    state.crashed = true;
    toggleTrayPanel(ICON);
    expect(state).toMatchObject({ visible: false, loaded: [PANEL] });
    toggleTrayPanel(ICON);
    expect(state).toMatchObject({ made: 1, visible: true, loaded: [PANEL, PANEL] });
  });

  it('2. while it works, opening it again loads nothing', async () => {
    const { toggleTrayPanel } = await import('../../../electron/core/tray-panel-manager');
    for (let click = 0; click < 5; click += 1) toggleTrayPanel(ICON);
    expect(state).toMatchObject({ made: 1, visible: true, loaded: [PANEL] });
  });
});

import type { BrowserWindow, IpcMainInvokeEvent } from 'electron';
import { isWindowsShell, parseTitleBarOverlay, TITLE_BAR_OVERLAY_HEIGHT } from '../platform/desktop-shell';
import { host } from './host';
import { checkForUpdates, downloadUpdate, quitAndInstall } from '../services/update-checker';

/**
 * What the page asks of the desktop app itself, which the engine has no part in: its window, and the update of the app.
 * Everything else a page asks is the engine's to answer, through the same handle, which times them all.
 */
export function registerDesktopRequests(deps: { getMainWindow: () => BrowserWindow | null; platform?: NodeJS.Platform }): void {
  const platform = deps.platform ?? process.platform;

  // The tray panel's.
  host().handle('tray:showMainWindow', async () => {
    const win = deps.getMainWindow();
    if (win) {
      win.show();
      win.focus();
    }
    return { success: true };
  });

  // The caption buttons' colours, pushed by the shell when the theme changes. Honoured for the main window only, on
  // Windows only, and only for two `#rrggbb` colours.
  host().handle('desktop:setTitleBarOverlay', (event, colours: unknown) => {
    const win = deps.getMainWindow();
    if (!isWindowsShell(platform) || !win || win.isDestroyed() || win.webContents !== (event as unknown as IpcMainInvokeEvent).sender) {
      return { success: false, error: 'no title bar overlay here' };
    }
    const parsed = parseTitleBarOverlay(colours);
    if (!parsed) return { success: false, error: 'expected two #rrggbb colours' };
    win.setTitleBarOverlay({ ...parsed, height: TITLE_BAR_OVERLAY_HEIGHT });
    return { success: true };
  });

  host().handle('app:checkForUpdates', async () => checkForUpdates());
  host().handle('app:downloadUpdate', async () => downloadUpdate());
  // An update that goes through quits Tars, and its quit marks the run as ended (before-quit). Never here: an install
  // that fails without a throw leaves Tars running, and a crash after it would read as a quit.
  host().handle('app:quitAndInstall', async () => quitAndInstall());
}

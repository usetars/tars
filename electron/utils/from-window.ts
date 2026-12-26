import type { BrowserWindow, IpcMainInvokeEvent } from 'electron';

/** Whether a call comes from Tars's main window: its own web contents and its top frame, nothing else. */
export function fromMainWindow(event: IpcMainInvokeEvent, win: BrowserWindow | null): win is BrowserWindow {
  // Its top frame too: a subframe shares the window's web contents (the Audit's I-1 at fdd82ca3d).
  return !!win && !win.isDestroyed() && event.sender === win.webContents && event.senderFrame === win.webContents.mainFrame;
}

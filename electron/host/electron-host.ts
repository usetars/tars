import { app, clipboard, dialog, ipcMain, net, powerMonitor, powerSaveBlocker, safeStorage, shell, type BrowserWindow, type IpcMainInvokeEvent } from 'electron';
import type { Readable } from 'node:stream';
import { timed } from '../services/health/ipc-times';
import type { Download, DownloadAsk, EngineHost, PowerSource } from './engine-host';

let mainWindow: () => BrowserWindow | null = () => null;

/** The window whose page is the owner's, and which every dialog is over. Given by main.ts as it loads. */
export function setMainWindow(get: () => BrowserWindow | null): void {
  mainWindow = get;
}

function openMainWindow(): BrowserWindow | null {
  const win = mainWindow();
  return win && !win.isDestroyed() ? win : null;
}

/** What onQuit was given and the quit has not run yet. */
const atQuit: (() => void | Promise<void>)[] = [];

/**
 * will-quit: the windows are gone and Node is not torn down yet. Held while anything is left to wait for, and the app
 * then exits by itself, since a prevented quit does not start again.
 */
function runAtQuit(event: { preventDefault(): void }): void {
  const pending = atQuit.splice(0).map(fn => fn()).filter(result => result instanceof Promise);
  if (pending.length === 0) return;
  event.preventDefault();
  void Promise.allSettled(pending).then(() => app.exit(0));
}

const headersOf = (raw: Record<string, string | string[]>): Record<string, string> =>
  Object.fromEntries(Object.entries(raw).map(([name, value]) => [name.toLowerCase(), Array.isArray(value) ? value.join(', ') : value]));

/** Chromium's own network, by `net.request`: `net.fetch` follows a redirect or fails on it, and shows none. */
const download = (url: string, { headers, follow, signal }: DownloadAsk): Promise<Download> => new Promise((resolve, reject) => {
  signal.throwIfAborted();
  const request = net.request({ url, redirect: 'manual', credentials: 'omit', cache: 'no-store', headers: { ...headers } });
  let body: Readable | undefined;
  const stop = () => {
    reject(new Error('the download was stopped'));
    request.abort();
    body?.destroy(new Error('the download was stopped'));
  };
  // Heard until the signal goes: the request says `close` once it is sent, before its answer, so nothing here says it is over.
  signal.addEventListener('abort', stop, { once: true });
  request.on('redirect', (_status, _method, to, told) => {
    try {
      follow(to, headersOf(told));
    } catch (refused) {
      reject(refused);
      request.abort();
      return;
    }
    request.followRedirect();
  });
  request.on('response', (response) => {
    // Electron's answer is a Node stream, which its types do not say.
    body = response as unknown as Readable;
    // Whoever reads it is told of an error by the reading. Unread, it must not end the app.
    body.on('error', () => {});
    resolve({ status: response.statusCode, headers: headersOf(response.headers), body });
  });
  request.on('error', reject);
  request.end();
});

/**
 * The desktop app as the engine's host. Each member asks Electron when it is read: the E2E specs move
 * process.resourcesPath while Tars runs.
 */
export const electronHost: EngineHost = {
  paths: {
    get userData() { return app.getPath('userData'); },
    get app() { return app.getAppPath(); },
    get resources() { return process.resourcesPath; },
  },
  get version() { return app.getVersion(); },
  get isPackaged() { return app.isPackaged; },
  // The app's binary is a Node with this variable set. It relies on the RunAsNode fuse (utils/mcp-node.ts).
  get nodeForChildren() { return { command: process.execPath, env: { ELECTRON_RUN_AS_NODE: '1' } }; },

  get systemVersion() { return process.getSystemVersion(); },
  get locale() { return app.getSystemLocale(); },
  get sleepBlocker() { return powerSaveBlocker; },
  get power() { return powerMonitor as PowerSource; },

  // The asynchronous calls only: the others are deprecated in Electron 45 and gone in 46.
  canSeal: () => safeStorage.isAsyncEncryptionAvailable(),
  seal: plain => safeStorage.encryptStringAsync(plain),
  async unseal(sealed) {
    const { result, shouldReEncrypt } = await safeStorage.decryptStringAsync(sealed);
    return { plain: result, sealAgain: shouldReEncrypt };
  },

  onQuit(fn) {
    if (atQuit.push(fn) === 1) app.once('will-quit', runAtQuit);
  },
  quit: () => app.quit(),

  // Electron's own event is the caller, passed as it came.
  handle: (channel, answer) => ipcMain.handle(channel, timed(channel, answer) as unknown as Parameters<typeof ipcMain.handle>[1]),
  fromOwner(caller) {
    const { sender, senderFrame } = caller as unknown as IpcMainInvokeEvent;
    const win = openMainWindow();
    // Its top frame too: a subframe shares the window's web contents (the Audit's I-1 at fdd82ca3d).
    return !!win && sender === win.webContents && senderFrame === win.webContents.mainFrame;
  },

  shownPage: () => openMainWindow()?.webContents.getURL(),
  onForeground(fn) {
    app.on('browser-window-focus', () => fn());
  },

  async pickFiles({ title, folder, several, filters }) {
    const options: Electron.OpenDialogOptions = {
      ...(title ? { title } : {}),
      properties: [folder ? 'openDirectory' : 'openFile', ...(several ? ['multiSelections' as const] : [])],
      ...(filters ? { filters: filters.map(f => ({ name: f.name, extensions: [...f.extensions] })) } : {}),
    };
    const win = openMainWindow();
    const { canceled, filePaths } = await (win ? dialog.showOpenDialog(win, options) : dialog.showOpenDialog(options));
    return canceled || filePaths.length === 0 ? null : filePaths;
  },
  async pickSaveFile(suggested) {
    const win = openMainWindow();
    const options = { defaultPath: suggested };
    const { canceled, filePath } = await (win ? dialog.showSaveDialog(win, options) : dialog.showSaveDialog(options));
    return canceled || !filePath ? null : filePath;
  },
  async showMessage({ message, detail, buttons }) {
    const options: Electron.MessageBoxOptions = {
      type: 'info', message, detail, buttons: [...buttons], defaultId: 0, cancelId: buttons.length - 1, noLink: true,
    };
    const win = openMainWindow();
    return (await (win ? dialog.showMessageBox(win, options) : dialog.showMessageBox(options))).response;
  },

  copyText(text) {
    clipboard.writeText(text);
    return true;
  },
  openInBrowser: href => shell.openExternal(href),
  openPath: path => shell.openPath(path),
  async showInFolder(path) {
    shell.showItemInFolder(path);
    return '';
  },
  trash: path => shell.trashItem(path),

  download,

  errorReportsSdk: () => import('@sentry/electron/main'),
};

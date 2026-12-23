import { app, safeStorage } from 'electron';
import type { EngineHost } from './engine-host';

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
};

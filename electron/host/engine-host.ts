/**
 * What the engine asks the program it runs in (3.0.0, E1): everything it used to ask Electron.
 *
 * The engine is every file under electron/ but the window's own (__tests__/electron/engine-boundary.test.ts holds the
 * list and the rule). It reads its host through host() (host.ts) and never imports Electron, so that it can also run
 * where there is no window. The desktop app's host is electron-host.ts.
 *
 * DATA_DIR and PRIVATE_DIR are not here: constants/index.ts works them out without Electron.
 */
export interface EngineHost {
  /** Where things are, as they are now: read at each use, never kept. */
  readonly paths: {
    /** The app's own data folder, which no agent is handed. */
    readonly userData: string;
    /**
     * The app's folder: its archive, `app.asar`, once packaged. What a program outside the app must read is in
     * `app.asar.unpacked`, which the caller names (hooksPathFor, getResourcePath).
     */
    readonly app: string;
    /**
     * What ships beside the app: the MCP servers' bundles and the state mod. In a development run of the desktop app
     * it is Electron's own folder, which holds neither.
     */
    readonly resources: string;
  };
  readonly version: string;
  /** Whether this is a build given to users: every test and development switch is refused in one. */
  readonly isPackaged: boolean;
  /** The Node that Tars's own servers run on, and what its environment must hold to be one. */
  readonly nodeForChildren: { command: string; env: Record<string, string> };

  /** Whether this machine has a store to seal a secret with. */
  canSeal(): Promise<boolean>;
  /** Seals `plain`, or rejects: a host with no store to seal with never gives the text back in clear. */
  seal(plain: string): Promise<Buffer>;
  /** The text again, and whether the store asks for it to be sealed anew. Rejects when it does not unseal. */
  unseal(sealed: Buffer): Promise<{ plain: string; sealAgain: boolean }>;

  /** Runs `fn` once, as the process is about to end. When it returns a promise, the process waits for it to settle. */
  onQuit(fn: () => void | Promise<void>): void;
  /** Quits Tars, its agents ended first. */
  quit(): void;
}

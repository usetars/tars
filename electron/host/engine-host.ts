declare const caller: unique symbol;
/** Who sent a request, as the host knows them. The engine reads nothing in it: it hands it back to the host (fromOwner). */
export interface Caller { readonly [caller]: true }

/** What answers a request: its caller, then what was sent. `never`, so that each names the types it takes. */
export type Answer = (caller: Caller, ...args: never[]) => unknown;

/** What a file dialog offers: one file, unless told several or a folder. */
export interface FilesToPick {
  readonly title?: string;
  readonly folder?: boolean;
  readonly several?: boolean;
  readonly filters?: readonly { readonly name: string; readonly extensions: readonly string[] }[];
}

/** What keeps the computer from sleeping (services/keep-awake.ts). `start` gives the hold's id, or throws when refused. */
export interface SleepBlocker {
  start(type: 'prevent-app-suspension'): number;
  stop(id: number): void;
  isStarted(id: number): boolean;
}

/** The computer's power: 'suspend', 'resume', 'on-battery' and 'on-ac' as they happen, and whether it is on its battery. */
export interface PowerSource {
  on(event: string, listener: () => void): unknown;
  removeListener(event: string, listener: () => void): unknown;
  isOnBatteryPower(): boolean;
}

/** How a file is asked for on the web. */
export interface DownloadAsk {
  readonly headers: Readonly<Record<string, string>>;
  /** Told of each redirect before it is followed: where to, and what came with it. It throws to stop there. */
  follow(to: string, headers: Readonly<Record<string, string>>): void;
  /** Ends the request, and the body being read. The caller aborts it once done with a body it did not read whole. */
  readonly signal: AbortSignal;
}

/** The answer: its headers by their names in lower case, and its bytes as they come. */
export interface Download {
  readonly status: number;
  readonly headers: Readonly<Record<string, string>>;
  readonly body: AsyncIterable<Uint8Array>;
}

/** What Tars uses of Sentry's SDK (services/error-reports/index.ts), whichever one the host runs on. */
export interface ErrorReportsSdk {
  init(options: never): void;
  captureException(error: unknown, hint?: never): string;
  captureEvent(event: never, hint?: never): string;
  flush(timeoutMs?: number): PromiseLike<boolean>;
  onUncaughtExceptionIntegration(): unknown;
  onUnhandledRejectionIntegration(): unknown;
  linkedErrorsIntegration(): unknown;
  readonly IPCMode: { readonly Classic: unknown };
  readonly makeElectronTransport: unknown;
}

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

  /** The system's own version: macOS's 15.7.2, not Darwin's 24.6.0. */
  readonly systemVersion: string;
  /** The system's language and region, `fr-FR`; empty when it does not say. */
  readonly locale: string;
  readonly sleepBlocker: SleepBlocker;
  /** Undefined where nothing tells of it. */
  readonly power: PowerSource | undefined;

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

  /**
   * Answers what a client asks on `channel`. A channel has one answer: a second throws. Each is timed for the health
   * samples (services/health/ipc-times.ts).
   */
  handle(channel: string, answer: Answer): void;
  /** Whether a request is the owner's own click: it comes from the main window's page, not another window nor a frame. */
  fromOwner(caller: Caller): boolean;

  /** The address of the page the main window shows, or undefined when there is none. */
  shownPage(): string | undefined;
  /** Runs `fn` each time the person comes back to Tars from another program. Never, where there is no window. */
  onForeground(fn: () => void): void;

  // What is asked of the person at Tars, over its main window. With nobody there, or a dialog they close: null.
  /** The files, or the folder, they choose. Never empty. */
  pickFiles(what: FilesToPick): Promise<string[] | null>;
  /** Where they choose to write a file, `suggested` its first name. */
  pickSaveFile(suggested: string): Promise<string | null>;
  /** Which button they press, from 0. The first is Enter's, the last is what closing it means. */
  showMessage(what: { message: string; detail: string; buttons: readonly string[] }): Promise<number | null>;

  // What is asked of their desktop. A program with none says so, as each says, and never that it is done.
  /** Puts it on their clipboard: false when there is none. */
  copyText(text: string): boolean;
  /** Opens a web page. For utils/external-url.ts alone, which decides what may be opened. Rejects when it did not. */
  openInBrowser(href: string): Promise<void>;
  /** Opens a folder, or a file with its application: '' once done, else why not. */
  openPath(path: string): Promise<string>;
  /** Shows a file in its folder: '' once done, else why not. */
  showInFolder(path: string): Promise<string>;
  /** Moves it to the Trash. Rejects when it is not there. */
  trash(path: string): Promise<void>;

  /**
   * Asks for a file on the web, through the system's own proxy, with no cookie and no saved sign-in, and nothing kept.
   * Rejects when nothing answers, and with what `follow` threw.
   */
  download(url: string, ask: DownloadAsk): Promise<Download>;

  /** Sentry's SDK for this program, loaded when asked; undefined where error reports have none. */
  errorReportsSdk(): Promise<ErrorReportsSdk | undefined>;
}

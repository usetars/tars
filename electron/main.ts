/**
 * Tars - Main Electron Entry Point
 *
 * This file initializes and wires together all the modular components:
 * - Window management and protocol handling
 * - Agent state and PTY management
 * - IPC handlers for renderer communication
 * - External services (Slack, Discord, the HTTP API, the relay to Hermes)
 * - MCP orchestrator integration
 */

// First of all: a test build on the account's own home stops before anything reads it.
import { SANDBOX_BUILD } from './core/sandbox-guard';
// Then: every module required after it is compiled from the cache it keeps.
import './core/compile-cache';
// Then the guard that keeps an uncaught exception from freezing main behind
// Electron's error box, before any other module loads (core/uncaught-guard.ts).
import { uncaught } from './uncaught';
// Then, before any module that starts something: a packaged build quits on a debugging switch or a changed file
// of its own (core/packaged-guard.ts, the Audit's H2 and H3 on #591). Only the three above run before it, and none
// starts anything; the uncaught guard is in place for it.
import './core/packaged-guard';
// Then the program the engine runs in, which it asks for its paths and its version as it loads (host/host.ts).
import './host/install';
import { closeEngine, endEngine, openEngine, prepareEngine, startEngine } from './host/engine';

import { app, dialog, Notification } from 'electron';
import { applyAppMenu } from './core/devtools-policy';

// Types

// Constants
import { DATA_DIR_MOVE, GITHUB_REPO } from './constants';

// Core modules
import {
  createWindow,
  registerProtocolSchemes,
  setupProtocolHandler,
  getMainWindow,
  isDevBuild,
  revealMainWindow,
  openPageInMainWindow,
} from './core/window-manager';
import { claimSingleInstance, installDesktopShell } from './core/desktop-lifecycle';
import { openExternalUrl, OPENS_HTTPS } from './utils/external-url';

import { agents } from './core/agent-manager';

import { guardRendererBridge } from './services/error-reports/window-bridge';

import { runShutdownSteps } from './core/shutdown';
import { initTray, destroyTray } from './core/tray-manager';

// Services
import { watchAgentsLoad } from './core/agents-load-notice';

// Handlers
import { initAutoUpdater, checkForUpdates, setMainWindowGetter } from './services/update-checker';
import { checksForUpdates } from './core/sandbox-build';
import { getAppSettings, saveAppSettings, setAppSettings } from './services/app-settings';

import { showEngineEvents } from './host/desktop-events';
import { registerDesktopRequests } from './host/desktop-requests';
import { setMainWindow } from './host/electron-host';

// Utils
import { cliEnv, currentFolderLookupsOff, nodeMissing } from './platform';

// ============== App Settings Management ==============

// A closed stdout/stderr pipe (e.g. the launching shell exited) must never
// crash the app: console.log would otherwise throw an uncaught EPIPE.
for (const stream of [process.stdout, process.stderr]) {
  stream.on('error', (err: NodeJS.ErrnoException) => {
    if (err.code !== 'EPIPE') throw err;
  });
}

// On Windows, nothing Tars starts by a bare name is looked up in the folder
// it is started in, which is often a project's (platform/git-command.ts).
Object.assign(process.env, currentFolderLookupsOff());

// What the engine announces, shown in this app's windows and notifications, from here until it quits.
showEngineEvents(getMainWindow);
// And what the engine asks of the person at it, over this window.
setMainWindow(getMainWindow);
// The engine's settings and its error reports, before the app is ready (host/engine.ts).
openEngine({ onFatalError: uncaught.onFatalError, guardRenderer: guardRendererBridge });

// ============== App Initialization ==============

// One Tars per profile, on every platform. A second launch shows the first
// one's window and ends here: it has read app-settings.json and nothing else,
// and it writes nothing and starts nothing.
const isPrimaryInstance = claimSingleInstance(showMainWindow);
if (!isPrimaryInstance) app.exit(0);

// Register protocol schemes before app is ready
registerProtocolSchemes();

/** How often the app looks for a new version while it is running. */
const UPDATE_CHECK_INTERVAL_MS = 30 * 60 * 1000;

app.whenReady().then(async () => {
  if (!isPrimaryInstance) return;
  console.log('App ready, initializing...');
  // The engine first, up to its agents loaded: the window opens on them.
  const prepared = await prepareEngine();

  // Setup protocol handler for production
  setupProtocolHandler();

  // Create the main window
  // Tars's menu on macOS, none on Windows and Linux (core/devtools-policy.ts).
  applyAppMenu({
    openSettings: () => {
      remakeMainWindow();
      getMainWindow()?.show();
      openPageInMainWindow('/settings');
    },
    openRepository: () => { openExternalUrl(`https://github.com/${GITHUB_REPO}`, OPENS_HTTPS, 'the Help menu'); },
    reportIssue: () => { openExternalUrl(`https://github.com/${GITHUB_REPO}/issues/new`, OPENS_HTTPS, 'the Help menu'); },
  });
  createWindow();
  uncaught.windowOpened();
  watchAgentsLoad(getMainWindow()!);
  // Two data folders (core/data-dir-move.ts): which one Tars runs on is said
  // where the user sees it, once per start, and the window can ask for it
  // (app:dataDir). Never from an E2E run, which must put nothing on the screen.
  if (DATA_DIR_MOVE.notice && process.env.DOROTHY_E2E !== '1' && Notification.isSupported()) {
    new Notification({ title: 'Tars: two data folders', body: DATA_DIR_MOVE.notice }).show();
  }
  // Windows: no menu, toasts, close to the tray (desktop-lifecycle.ts).
  installDesktopShell({
    getMainWindow,
    explanation: {
      explained: () => getAppSettings().closeToTrayExplained === true,
      markExplained: () => {
        setAppSettings({ ...getAppSettings(), closeToTrayExplained: true });
        saveAppSettings(getAppSettings());
      },
    },
  });

  // Initialize macOS menu bar tray with custom popup panel
  initTray();

  // Windows: the hooks and the bundled tools run on Node, which a native
  // claude.exe does not bring. Said at each launch until it is installed.
  const noNode = nodeMissing(cliEnv() ?? process.env);
  if (noNode) void dialog.showMessageBox({ type: 'warning', ...noNode });

  // What the engine asks of the desktop (host/desktop-requests.ts), then the engine's own start: the page's first
  // question finds every answer, nothing waits before they are all there.
  registerDesktopRequests({ getMainWindow });
  await startEngine(prepared);

  // Initialize electron-updater (wires up IPC events for progress, downloaded, error)
  initAutoUpdater(getMainWindow);
  setMainWindowGetter(getMainWindow);

  // Updates: once shortly after launch, then on a timer.
  //
  // It used to be the launch check alone, which is the one moment it helps
  // least: Tars is left open for days at a time, so someone who never quits
  // never learned there was a new version. Half an hour is well inside
  // GitHub's unauthenticated rate limit and the check itself is one request.
  //
  // "Check for updates" is read at every tick, not once at launch: turning it
  // off stops the next check, and turning it on starts one within half an hour,
  // without a restart. It is the one switch for these and the CLIs' below.
  const check = () => {
    if (getAppSettings().autoCheckUpdates === false || !checksForUpdates({ sandbox: SANDBOX_BUILD })) return;
    checkForUpdates().catch((err) => {
      console.error('Auto-update check failed:', err);
    });
  };
  setTimeout(check, 5000).unref?.();
  const timer = setInterval(check, UPDATE_CHECK_INTERVAL_MS);
  // Never hold the process open for a version check.
  timer.unref?.();

});

// Quit when all windows are closed (except on macOS)
app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') {
    app.quit();
  }
});

// Re-create window on macOS when dock icon is clicked
/**
 * The main window made again when it was closed: on macOS Tars keeps running
 * without one. Not before the app is ready, when nothing can be made yet. Asked
 * of the window manager, not of the window count: the tray panel is a window
 * too, kept hidden once it exists.
 */
function remakeMainWindow(): void {
  if (!app.isReady()) return;
  const win = getMainWindow();
  if (win && !win.isDestroyed()) return;
  createWindow();
  watchAgentsLoad(getMainWindow()!);
}

/** A second launch's hand-over (claimSingleInstance): the window brought forward, made again first if it was closed. */
function showMainWindow(): void {
  remakeMainWindow();
  revealMainWindow();
}

app.on('activate', remakeMainWindow);

// Save agents and end every terminal before quitting. In two passes: the
// first saves, stops what writes, and holds the quit while the terminals'
// process trees end and node-pty delivers their exits (endAllTerminals, at
// most TERMINAL_GRACE_MS plus half a second); then it quits again, and the
// second closes what the terminals no longer need. Their exits used to come
// after a synchronous before-quit, one of them during Electron's final
// cleanup, where it aborted the app (the crash report of #231's proof).
let terminalsEnded = false;
let endingTerminals = false;
app.on('before-quit', (event) => {
  if (!terminalsEnded) {
    event.preventDefault();
    if (endingTerminals) return;
    endingTerminals = true;
    console.log('App quitting, saving agents and ending every terminal...');
    // The engine first: it writes what is only in memory before it waits for anything (host/engine.ts).
    void endEngine()
      .catch(err => console.error('Failed to end the engine on quit:', err))
      .finally(() => {
        terminalsEnded = true;
        app.quit();
      });
    runShutdownSteps([['destroyTray', destroyTray]]);
    return;
  }
  // The quit is going through now.
  closeEngine();
});

/**
 * Loopback hosts whose TLS errors may be waived, and only in a dev build.
 *
 * This used to be `url.startsWith('https://localhost')` - a raw prefix test on
 * the whole URL, not a host comparison. `https://localhost.attacker.example/x`
 * and `https://localhostess.example` both match that prefix, so Chromium was
 * told to accept an expired, self-signed or wrong-host certificate for a host
 * the attacker owns; any subresource the renderer pulls from it (an <img> in a
 * note whose markdown an agent wrote, say) then travels over a connection whose
 * certificate was never validated, with no interstitial. The handler also had
 * no build guard despite its "in development" comment, so it shipped enabled in
 * the signed release. Now: parse the URL, compare the hostname exactly, and
 * only ever waive in an unpackaged build - see isDevBuild().
 */
const TLS_WAIVER_HOSTS = new Set(['localhost', '127.0.0.1', '::1']);

function mayWaiveCertificateError(url: string): boolean {
  if (!isDevBuild()) return false;
  let hostname: string;
  try {
    ({ hostname } = new URL(url));
  } catch {
    return false;
  }
  // URL keeps IPv6 literals bracketed ("[::1]"); strip so the set matches.
  if (hostname.startsWith('[') && hostname.endsWith(']')) {
    hostname = hostname.slice(1, -1);
  }
  return TLS_WAIVER_HOSTS.has(hostname.toLowerCase());
}

// Handle certificate errors in development
app.on('certificate-error', (event, webContents, url, error, certificate, callback) => {
  if (mayWaiveCertificateError(url)) {
    event.preventDefault();
    callback(true);
  } else {
    callback(false);
  }
});

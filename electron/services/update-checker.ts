import { autoUpdater, UpdateInfo } from 'electron-updater';
import { BrowserWindow, app } from 'electron';
import { GITHUB_REPO } from '../constants';
import { installerAssetFor, feedHasFileFor, isNewer, systemName } from '../platform';

// Don't download until user clicks "Download"
autoUpdater.autoDownload = false;
// Install on next quit after download completes
autoUpdater.autoInstallOnAppQuit = true;
// The app's latest release only, never a prerelease, whatever the app's own version. electron-updater turns
// allowPrerelease on by itself for an app whose version is a prerelease (AppUpdater.js), and then reads GitHub's feed
// of releases instead of /releases/latest: an x.y.z-0 build took the feed's first entry, and from 3.0.0 that is the
// engine's prerelease engine-latest, in the same repository (the Audit's note, reports/server/CT-REVIEW-TARS.md). Tars
// publishes no prerelease of the app (scripts/release.mjs: v<x.y.z>, as the latest). The fallback below and the
// site's download link read /releases/latest too.
autoUpdater.allowPrerelease = false;

/**
 * The notes of the app's release v<version>, read from that release, as the fallback below reads them. Not
 * electron-updater's: it takes them from releases.atom, the entry of the tag or else the feed's first, and that feed
 * keeps about the 10 newest releases of the repository, the engine's prereleases among them (3.0.0). Past ten engine
 * releases after the app's last one, the window showed an engine release's notes over the app's update. '' when
 * GitHub does not answer: no notes rather than another release's. Never rejects.
 */
async function releaseNotesOf(version: string): Promise<string> {
  try {
    const response = await fetch(`https://api.github.com/repos/${GITHUB_REPO}/releases/tags/v${encodeURIComponent(version)}`, {
      headers: { 'Accept': 'application/vnd.github.v3+json', 'User-Agent': 'Tars-App' },
    });
    if (!response?.ok) return '';
    const data = await response.json();
    return typeof data?.body === 'string' ? data.body : '';
  } catch {
    return '';
  }
}

/**
 * The architecture whose files this app can take: an Intel Tars on Apple silicon takes that Mac's own too. Windows on
 * ARM says it translates as well, and there the x64 app keeps to its own installer.
 */
const machineArch = () => (process.platform === 'darwin' && app.runningUnderARM64Translation ? 'arm64' : process.arch);

/** A newer version is out and has no file for this system: said as it is, never as "Up to date". */
function sayNoFile(window: BrowserWindow | null, currentVersion: string, latestVersion: string) {
  window?.webContents.send('app:update-not-available', {
    currentVersion,
    latestVersion,
    noFileFor: systemName(process.platform, machineArch()),
  });
}

export function initAutoUpdater(getMainWindow: () => BrowserWindow | null) {
  autoUpdater.on('update-available', async (info: UpdateInfo) => {
    // A list of files that cannot be read is a check that failed: said as one, remembered, and never thrown out of this listener.
    const files: unknown = info.files;
    if (files !== undefined && !(Array.isArray(files) && files.every(f => typeof f?.url === 'string'))) {
      checkFailed();
      return;
    }
    // No list is no file: what cannot be named cannot be downloaded.
    if (!feedHasFileFor((files ?? []) as Array<{ url: string }>, process.platform, machineArch())) {
      sayNoFile(getMainWindow(), autoUpdater.currentVersion.version, info.version);
      return;
    }
    const releaseNotes = await releaseNotesOf(info.version);
    getMainWindow()?.webContents.send('app:update-available', {
      currentVersion: autoUpdater.currentVersion.version,
      latestVersion: info.version,
      releaseNotes,
      hasUpdate: true,
    });
  });

  autoUpdater.on('update-not-available', (info: UpdateInfo) => {
    getMainWindow()?.webContents.send('app:update-not-available', {
      currentVersion: autoUpdater.currentVersion.version,
      latestVersion: info.version,
    });
  });

  autoUpdater.on('download-progress', (progress) => {
    getMainWindow()?.webContents.send('app:update-progress', {
      percent: progress.percent,
      bytesPerSecond: progress.bytesPerSecond,
      transferred: progress.transferred,
      total: progress.total,
    });
  });

  autoUpdater.on('update-downloaded', () => {
    getMainWindow()?.webContents.send('app:update-downloaded');
  });

  autoUpdater.on('error', (err) => {
    // Don't broadcast error if we're going to fall back to GitHub API
    // The fallback is handled in checkForUpdates()
    console.error('autoUpdater error:', err.message);
  });
}

/**
 * Fallback: check GitHub releases API directly (same as pre-electron-updater).
 * Used when autoUpdater fails (e.g. a release with no feed file for this system).
 * Null when GitHub's answer does not say which version is out, or what it holds:
 * the check failed, and nothing is said of the version installed.
 */
async function checkGitHubRelease(mainWindow: BrowserWindow | null) {
  const currentVersion = app.getVersion();
  const url = `https://api.github.com/repos/${GITHUB_REPO}/releases/latest`;
  const response = await fetch(url, {
    headers: {
      'Accept': 'application/vnd.github.v3+json',
      'User-Agent': 'Tars-App',
    },
  });

  if (!response.ok) return null;

  const data = await response.json();
  const tagName: string = data.tag_name || '';
  if (!/^v?\d+(\.\d+)+$/.test(tagName)) return null;
  const latestVersion = tagName.replace(/^v/, '');

  const hasUpdate = isNewer(latestVersion, currentVersion);

  // This platform's own file, since one release carries every system's side by side.
  let installer: { name: string; browser_download_url?: string } | undefined;
  if (hasUpdate) {
    if (!Array.isArray(data.assets)) return null;
    installer = installerAssetFor<{ name: string; browser_download_url?: string }>(data.assets, process.platform, machineArch());
  }

  const info = {
    currentVersion,
    latestVersion,
    downloadUrl: installer?.browser_download_url || data.html_url || '',
    releaseUrl: data.html_url || '',
    releaseNotes: data.body || '',
    hasUpdate,
  };

  if (hasUpdate && !installer) {
    sayNoFile(mainWindow, currentVersion, latestVersion);
  } else if (hasUpdate) {
    mainWindow?.webContents.send('app:update-available', info);
  } else {
    mainWindow?.webContents.send('app:update-not-available', { currentVersion, latestVersion });
  }

  return info;
}

// Store a reference so the fallback can access mainWindow
let _getMainWindow: (() => BrowserWindow | null) | null = null;

export function setMainWindowGetter(fn: () => BrowserWindow | null) {
  _getMainWindow = fn;
}

/** Whether the last check failed: Settings asks when it opens, since an automatic check can fail before it is there to hear it. */
let lastFailed = false;
export const lastCheckFailed = () => lastFailed;

/** The window is told of every check that failed, the automatic ones too: an "Up to date" on the screen is not known any more. */
function checkFailed() {
  lastFailed = true;
  _getMainWindow?.()?.webContents.send('app:update-check-failed');
  return { error: true };
}

export async function checkForUpdates() {
  try {
    // autoUpdater.checkForUpdates() returns null when app is not packed (dev mode), and in a packaged app it cannot
    // replace by itself (on Linux, one that is not an AppImage): GitHub still says whether a newer version is out.
    lastFailed = false;
    const result = await autoUpdater.checkForUpdates();
    if (result === null) {
      if (!app.isPackaged) return { devMode: true, currentVersion: app.getVersion() };
      throw new Error('it does not update this kind of install');
    }
    // The update-available listener can fail while the check runs: the check did not go through, and its failure stays.
    return lastFailed ? { error: true } : { devMode: false };
  } catch (err) {
    // autoUpdater failed (e.g. a release with no feed file for this system).
    // Fall back to direct GitHub API check.
    console.warn('autoUpdater failed, falling back to GitHub API:', (err as Error).message);
    try {
      const mainWindow = _getMainWindow?.() ?? null;
      const info = await checkGitHubRelease(mainWindow);
      if (!info) return checkFailed();
      lastFailed = false;
      return { devMode: false, fallback: true };
    } catch (fallbackErr) {
      console.error('GitHub API fallback also failed:', fallbackErr);
      return checkFailed();
    }
  }
}

/** Never rejects: a download that fails is said to the window, which otherwise stays on its percentage. */
export async function downloadUpdate() {
  try {
    return await autoUpdater.downloadUpdate();
  } catch (err) {
    console.error('update download failed:', err);
    _getMainWindow?.()?.webContents.send('app:update-error', 'the download failed');
  }
}

/**
 * Hand over to the downloaded update.
 *
 * This can fail and used to fail silently: it was called and never awaited or
 * caught, so a refusal left the window sitting on "Restarting" forever. On
 * macOS the common refusal is an unsigned build, where the updater cannot
 * validate what it downloaded and declines to swap it in.
 *
 * It also returns when it succeeds only in the sense that the process is about
 * to die, so the caller cannot treat "returned" as "worked". What it can do is
 * report a throw, which is the case that leaves the user staring at a spinner.
 */
export function quitAndInstall(): { started: boolean; error?: string } {
  try {
    autoUpdater.quitAndInstall();
    return { started: true };
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    console.error('quitAndInstall refused:', message);
    return { started: false, error: message };
  }
}

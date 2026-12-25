/**
 * What a platform takes from a GitHub release: the decisions behind
 * services/update-checker.ts, which calls these and decides nothing of its own.
 *
 * Every platform reads the same releases: GITHUB_REPO, the repository of
 * package.json build.publish, which electron-builder bakes into the macOS and
 * the Windows builds alike for electron-updater. One release carries the macOS
 * dmg and zip and the Windows installer and zip side by side, and the Windows
 * files are added to it after the macOS ones, so each platform has to pick its
 * own file, and any of them can meet a release that has none for it, for a while
 * or for good. Such a release is not offered, and Tars says so (systemName): it is
 * never "Up to date" while a newer version is out.
 */

/** `state` is GitHub's: anything but `uploaded` is a file it is still receiving. */
type ReleaseAsset = { name: string; browser_download_url?: string; state?: string };

/** The Windows zip, `Tars-Windows-<version>-<arch>.zip` (package.json build.win.artifactName). */
const WINDOWS_ZIP = /^Tars-Windows-.*\.zip$/i;

const FOR_ARM = /arm64|aarch64/i;

/**
 * The asset of a release this platform installs, and nothing rather than another
 * platform's file. win32: the setup .exe, this architecture's first. linux: this
 * architecture's AppImage. darwin: the .dmg, then the .zip that is not the Windows
 * one; an Intel Mac runs nothing made for Apple silicon, which runs both.
 */
export function installerAssetFor<T extends ReleaseAsset>(assets: T[], platform: NodeJS.Platform, arch: string): T | undefined {
  const there = assets.filter(a => a.state === undefined || a.state === 'uploaded');
  if (platform === 'win32') {
    const setups = there.filter(a => /setup/i.test(a.name) && /\.exe$/i.test(a.name));
    return setups.find(a => a.name.toLowerCase().includes(arch.toLowerCase())) ?? setups[0];
  }
  if (platform === 'linux') {
    return there.find(a => /\.AppImage$/i.test(a.name) && FOR_ARM.test(a.name) === (arch === 'arm64'));
  }
  const runs = there.filter(a => arch === 'arm64' || !FOR_ARM.test(a.name));
  const dmgAsset = runs.find(a => a.name.endsWith('.dmg'));
  const zipAsset = runs.find(a => a.name.endsWith('.zip') && !WINDOWS_ZIP.test(a.name));
  return dmgAsset || zipAsset;
}

/**
 * Whether the update electron-updater found can be installed here. Its feed is one
 * per system, so only a Mac can be given files it cannot run: electron-updater
 * announces the update, then finds nothing to download (MacUpdater.js,
 * filterFilesForArch).
 */
export function feedHasFileFor(files: ReadonlyArray<{ url: string }>, platform: NodeJS.Platform, arch: string): boolean {
  return platform !== 'darwin' || arch === 'arm64' || files.some(f => !FOR_ARM.test(f.url));
}

/** The system a release has no file for, as the window names it. */
export function systemName(platform: NodeJS.Platform, arch: string): string {
  if (platform === 'win32') return 'Windows';
  if (platform === 'darwin') return arch === 'arm64' ? 'Mac' : 'Intel Mac';
  return 'Linux';
}

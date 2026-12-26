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
const FOR_X64 = /x64|x86_64|amd64/i;

/** The architecture a file names, or undefined: made for every one. */
const archNamed = (name: string) => (FOR_ARM.test(name) ? 'arm64' : FOR_X64.test(name) ? 'x64' : undefined);

/**
 * The asset of a release this platform installs, and nothing rather than another
 * platform's file. win32: the setup .exe, this architecture's first, then one that
 * names none, never another's. linux: this architecture's AppImage. darwin: nothing
 * without the .zip that is not the Windows one, the only file electron-updater installs
 * there (MacUpdater.js), then the .dmg first, for a person who installs it by hand; an
 * Intel Mac runs nothing made for Apple silicon, which takes the Intel files only when
 * the release has none of its own, as electron-updater does.
 */
export function installerAssetFor<T extends ReleaseAsset>(assets: T[], platform: NodeJS.Platform, arch: string): T | undefined {
  const there = assets.filter(a => a.state === undefined || a.state === 'uploaded');
  if (platform === 'win32') {
    const setups = there.filter(a => /setup/i.test(a.name) && /\.exe$/i.test(a.name));
    return setups.find(a => archNamed(a.name) === arch) ?? setups.find(a => !archNamed(a.name));
  }
  if (platform === 'linux') {
    return there.find(a => /\.AppImage$/i.test(a.name) && FOR_ARM.test(a.name) === (arch === 'arm64'));
  }
  const macFiles = there.filter(a => a.name.endsWith('.dmg') || (a.name.endsWith('.zip') && !WINDOWS_ZIP.test(a.name)));
  const armOnly = arch === 'arm64' && macFiles.some(a => FOR_ARM.test(a.name));
  const files = macFiles.filter(a => FOR_ARM.test(a.name) === armOnly);
  const zip = files.find(a => a.name.endsWith('.zip'));
  return zip && (files.find(a => a.name.endsWith('.dmg')) ?? zip);
}

/**
 * Whether the update electron-updater found can be installed here, by the rules of
 * installerAssetFor: electron-updater announces a version whatever files its feed
 * lists, then takes one that does not run here (Provider.js, findFile), or none
 * (MacUpdater.js, filterFilesForArch).
 */
export function feedHasFileFor(files: ReadonlyArray<{ url: string }>, platform: NodeJS.Platform, arch: string): boolean {
  return installerAssetFor(files.map(f => ({ name: f.url.slice(f.url.lastIndexOf('/') + 1) })), platform, arch) !== undefined;
}

/**
 * Whether `latest`, the version of a release (numbers and dots), is newer than the
 * installed one, which can be a test version: 2.1.4-beta.1 comes before 2.1.4, and
 * after 2.1.3.
 */
export function isNewer(latest: string, installed: string): boolean {
  const numbers = (version: string) => version.split(/[-+]/)[0].split('.').map(Number);
  const theirs = numbers(latest);
  const ours = numbers(installed);
  for (let i = 0; i < Math.max(theirs.length, ours.length); i++) {
    const apart = (theirs[i] || 0) - (ours[i] || 0);
    if (apart !== 0) return apart > 0;
  }
  return /^[\d.]+-/.test(installed);
}

/** The system a release has no file for, as the window names it. */
export function systemName(platform: NodeJS.Platform, arch: string): string {
  if (platform === 'win32') return 'Windows';
  if (platform === 'darwin') return arch === 'arm64' ? 'Mac' : 'Intel Mac';
  return 'Linux';
}

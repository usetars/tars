import { describe, it, expect } from 'vitest';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { installerAssetFor, feedHasFileFor, systemName } from '../../../electron/platform/update-feed';

/**
 * Which asset of a release a platform installs, if any, and what the system is
 * called when there is none: the decisions behind update-checker.ts, pure.
 *
 * One release carries the macOS dmg and zip and the Windows installer and zip
 * side by side, the Windows files added after the macOS ones, and every
 * platform reads it from the same repository.
 *
 * How it can fail, each case below:
 *  - Windows given a feed of its own (build.win.publish), or a build.publish
 *    that is not the repository GITHUB_REPO names: electron-updater and the
 *    fallback would then read different releases on Windows;
 *  - a .dmg, a .zip or a blockmap offered on win32, or the other
 *    architecture's installer, or a macOS file when there is no setup .exe;
 *  - darwin no longer gets the .dmg first, then the .zip, or is offered the
 *    Windows zip listed beside the macOS one;
 *  - an Intel Mac offered a file for Apple silicon, which it cannot run;
 *  - linux offered a macOS file, or the other architecture's AppImage;
 *  - a file GitHub is still receiving offered as if it were there.
 */

const ROOT = path.join(__dirname, '..', '..', '..');
const asset = (name: string) => ({ name, browser_download_url: `https://example.com/${name}` });

describe('which repository feeds Windows', () => {
  it('the one macOS reads: package.json build.publish, which GITHUB_REPO names, and no feed of its own', () => {
    const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));
    const constants = fs.readFileSync(path.join(ROOT, 'electron', 'constants', 'index.ts'), 'utf8');
    const repo = /export const GITHUB_REPO = '([^']+)'/.exec(constants)?.[1];
    expect(repo).toBeTruthy();
    expect(`${pkg.build.publish.owner}/${pkg.build.publish.repo}`).toBe(repo);
    expect(pkg.build.win).toBeTruthy();
    expect(pkg.build.win.publish).toBeUndefined();
    expect(pkg.build.nsis?.publish).toBeUndefined();
  });
});

describe('which asset is offered', () => {
  const release = [asset('Tars-1.9.6-arm64.dmg'), asset('Tars-1.9.6-arm64-mac.zip'), asset('latest-mac.yml'),
    asset('Tars-Setup-1.9.6.exe.blockmap'), asset('Tars-Setup-1.9.6.exe'), asset('Tars-Windows-1.9.6-x64.zip'), asset('latest.yml')];

  it('win32: the setup .exe, never the .dmg, a .zip or the blockmap', () => {
    expect(installerAssetFor(release, 'win32', 'x64')?.name).toBe('Tars-Setup-1.9.6.exe');
  });

  it('win32: nothing when the release has no setup .exe, rather than a macOS file', () => {
    expect(installerAssetFor(release.filter(a => !a.name.includes('Setup')), 'win32', 'x64')).toBeUndefined();
  });

  it('win32: this architecture\'s setup first, then any setup', () => {
    const both = [asset('Tars-Setup-2.0.0-arm64.exe'), asset('Tars-Setup-2.0.0-x64.exe')];
    expect(installerAssetFor(both, 'win32', 'x64')?.name).toBe('Tars-Setup-2.0.0-x64.exe');
    expect(installerAssetFor(both, 'win32', 'arm64')?.name).toBe('Tars-Setup-2.0.0-arm64.exe');
    expect(installerAssetFor([asset('tars-setup-2.0.0.EXE')], 'win32', 'x64')?.name).toBe('tars-setup-2.0.0.EXE');
  });

  it('darwin: the .dmg, then the .zip', () => {
    expect(installerAssetFor(release, 'darwin', 'arm64')?.name).toBe('Tars-1.9.6-arm64.dmg');
    expect(installerAssetFor([asset('Tars-1.9.6-arm64-mac.zip')], 'darwin', 'arm64')?.name).toBe('Tars-1.9.6-arm64-mac.zip');
  });

  it('darwin x64: a file that is not for Apple silicon alone, or nothing', () => {
    expect(installerAssetFor(release, 'darwin', 'x64')).toBeUndefined();
    expect(installerAssetFor([...release, asset('Tars-1.9.6.dmg')], 'darwin', 'x64')?.name).toBe('Tars-1.9.6.dmg');
  });

  it('linux: this architecture\'s AppImage, never a macOS file', () => {
    expect(installerAssetFor(release, 'linux', 'x64')).toBeUndefined();
    const both = [...release, asset('Tars-1.9.6-arm64.AppImage'), asset('Tars-1.9.6-x86_64.AppImage')];
    expect(installerAssetFor(both, 'linux', 'x64')?.name).toBe('Tars-1.9.6-x86_64.AppImage');
    expect(installerAssetFor(both, 'linux', 'arm64')?.name).toBe('Tars-1.9.6-arm64.AppImage');
  });

  it('a file GitHub is still receiving is not there yet', () => {
    expect(installerAssetFor([{ ...asset('Tars-Setup-1.9.6.exe'), state: 'open' }], 'win32', 'x64')).toBeUndefined();
    expect(installerAssetFor([{ ...asset('Tars-Setup-1.9.6.exe'), state: 'uploaded' }], 'win32', 'x64')?.name).toBe('Tars-Setup-1.9.6.exe');
  });

  it('darwin: with no .dmg, the macOS zip, never the Windows zip listed beside it', () => {
    const windowsFirst = [asset('Tars-Windows-1.9.6-x64.zip'), asset('Tars-1.9.6-arm64-mac.zip'), asset('Tars-Setup-1.9.6.exe')];
    expect(installerAssetFor(windowsFirst, 'darwin', 'arm64')?.name).toBe('Tars-1.9.6-arm64-mac.zip');
    expect(installerAssetFor([asset('Tars-Windows-1.9.6-x64.zip'), asset('Tars-Setup-1.9.6.exe')], 'darwin', 'arm64')).toBeUndefined();
  });

  it('names the installer and the zip the way package.json has electron-builder name them, so each platform takes its own', () => {
    const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));
    const named = String(pkg.build.nsis.artifactName).replace('${version}', '1.9.6').replace('${ext}', 'exe');
    const zip = String(pkg.build.win.artifactName).replace('${version}', '1.9.6').replace('${arch}', 'x64').replace('${ext}', 'zip');
    expect(installerAssetFor([asset(zip), asset(named)], 'win32', 'x64')?.name).toBe(named);
    expect(installerAssetFor([asset(zip), asset(named)], 'darwin', 'arm64')).toBeUndefined();
  });
});

describe('electron-updater\'s own feed', () => {
  const arm = [{ url: 'Tars-1.9.6-arm64-mac.zip' }, { url: 'Tars-1.9.6-arm64.dmg' }];
  it('has nothing for an Intel Mac when every file is for Apple silicon, as electron-updater itself decides', () => {
    expect(feedHasFileFor(arm, 'darwin', 'x64')).toBe(false);
    expect(feedHasFileFor([...arm, { url: 'Tars-1.9.6-mac.zip' }], 'darwin', 'x64')).toBe(true);
  });

  it('is this system\'s own file everywhere else', () => {
    expect(feedHasFileFor(arm, 'darwin', 'arm64')).toBe(true);
    expect(feedHasFileFor([{ url: 'Tars-Setup-1.9.6.exe' }], 'win32', 'x64')).toBe(true);
    expect(feedHasFileFor([{ url: 'Tars-1.9.6-arm64.AppImage' }], 'linux', 'arm64')).toBe(true);
  });
});

describe('what the system is called', () => {
  it.each([['win32', 'x64', 'Windows'], ['linux', 'arm64', 'Linux'], ['darwin', 'arm64', 'Mac'], ['darwin', 'x64', 'Intel Mac']] as const)(
    '%s %s: %s', (platform, arch, name) => expect(systemName(platform, arch)).toBe(name));
});

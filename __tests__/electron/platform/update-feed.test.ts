import { describe, it, expect } from 'vitest';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { installerAssetFor, feedHasFileFor, isNewer, systemName } from '../../../electron/platform/update-feed';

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
 *  - a file GitHub is still receiving offered as if it were there;
 *  - an Apple silicon Mac given the Intel file because it is listed first;
 *  - what electron-updater found taken without a look: another system's files, or none, offered as an update;
 *  - a release offered to a Mac without the .zip electron-updater installs there: a .dmg alone, or a .dmg for this
 *    architecture beside a .zip for the other one, whose download can only fail. Over-correction: the .dmg no longer
 *    offered first when both are there, or another system's rule changed;
 *  - 2.1.4-beta.1 read as older than 2.1.3, or as 2.1.4 itself.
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

  it('win32: this architecture\'s setup first, then one that names none', () => {
    const both = [asset('Tars-Setup-2.0.0-arm64.exe'), asset('Tars-Setup-2.0.0-x64.exe')];
    expect(installerAssetFor(both, 'win32', 'x64')?.name).toBe('Tars-Setup-2.0.0-x64.exe');
    expect(installerAssetFor(both, 'win32', 'arm64')?.name).toBe('Tars-Setup-2.0.0-arm64.exe');
    expect(installerAssetFor([asset('tars-setup-2.0.0.EXE')], 'win32', 'x64')?.name).toBe('tars-setup-2.0.0.EXE');
    for (const arch of ['x64', 'arm64']) {
      const other = arch === 'x64' ? 'Tars-Setup-2.0.0-arm64.exe' : 'Tars-Setup-2.0.0-x64.exe';
      expect(installerAssetFor([asset(other), asset('Tars-Setup-2.0.0.exe')], 'win32', arch)?.name).toBe('Tars-Setup-2.0.0.exe');
    }
  });

  it.each([
    ['x64', 'Tars-Setup-2.0.0-arm64.exe'], ['x64', 'Tars-Setup-2.0.0-AArch64.exe'],
    ['arm64', 'Tars-Setup-2.0.0-x64.exe'], ['arm64', 'Tars-Setup-2.0.0-x86_64.exe'],
  ])('win32 %s: never %s, made for another architecture', (arch, name) => {
    expect(installerAssetFor([asset(name)], 'win32', arch)).toBeUndefined();
  });

  it('darwin: the .dmg, then the .zip', () => {
    expect(installerAssetFor(release, 'darwin', 'arm64')?.name).toBe('Tars-1.9.6-arm64.dmg');
    expect(installerAssetFor([asset('Tars-1.9.6-arm64-mac.zip')], 'darwin', 'arm64')?.name).toBe('Tars-1.9.6-arm64-mac.zip');
  });

  it('darwin arm64: its own file first, wherever it is listed, then the Intel one, which it runs too', () => {
    const both = [asset('Tars-1.9.6.dmg'), asset('Tars-1.9.6-mac.zip'), asset('Tars-1.9.6-arm64-mac.zip'), asset('Tars-1.9.6-arm64.dmg')];
    expect(installerAssetFor(both, 'darwin', 'arm64')?.name).toBe('Tars-1.9.6-arm64.dmg');
    expect(installerAssetFor(both.slice(0, 3), 'darwin', 'arm64')?.name).toBe('Tars-1.9.6-arm64-mac.zip');
    expect(installerAssetFor(both.slice(0, 2), 'darwin', 'arm64')?.name).toBe('Tars-1.9.6.dmg');
  });

  it('darwin x64: a file that is not for Apple silicon alone, or nothing', () => {
    expect(installerAssetFor(release, 'darwin', 'x64')).toBeUndefined();
    expect(installerAssetFor([...release, asset('Tars-1.9.6.dmg'), asset('Tars-1.9.6-mac.zip')], 'darwin', 'x64')?.name).toBe('Tars-1.9.6.dmg');
  });

  // [the Mac, its own files, the other architecture's]
  describe.each([
    ['arm64', ['Tars-1.9.6-arm64.dmg', 'Tars-1.9.6-arm64-mac.zip'], ['Tars-1.9.6.dmg', 'Tars-1.9.6-mac.zip']],
    ['x64', ['Tars-1.9.6.dmg', 'Tars-1.9.6-mac.zip'], ['Tars-1.9.6-arm64.dmg', 'Tars-1.9.6-arm64-mac.zip']],
  ] as const)('darwin %s: a release is offered with the .zip this Mac installs, and not without it', (arch, [dmg, zip], [otherDmg, otherZip]) => {
    const offered = (...names: string[]) => [
      installerAssetFor(names.map(asset), 'darwin', arch)?.name,
      feedHasFileFor(names.map(url => ({ url })), 'darwin', arch),
    ];

    it.each([
      ['its .dmg alone', [dmg]],
      ['its .dmg and the .zip of the other architecture', [dmg, otherZip]],
      ['its .dmg and both files of the other architecture', [otherDmg, otherZip, dmg]],
      ['its .dmg and the Windows .zip', [dmg, 'Tars-Windows-1.9.6-x64.zip']],
    ])('not with %s', (_, names) => expect(offered(...names)).toEqual([undefined, false]));

    it.each([
      ['its .dmg and its .zip', [dmg, zip], dmg],
      ['its .zip alone', [zip], zip],
      ['the files of both architectures', [otherDmg, otherZip, zip, dmg], dmg],
    ])('with %s', (_, names, link) => expect(offered(...names)).toEqual([link, true]));

    it('not while GitHub is still receiving its .zip', () => {
      expect(installerAssetFor([asset(dmg), { ...asset(zip), state: 'open' }], 'darwin', arch)).toBeUndefined();
    });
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
  const OWN = [
    ['darwin', 'arm64', 'Tars-1.9.6-arm64-mac.zip'], ['darwin', 'x64', 'Tars-1.9.6-mac.zip'],
    ['win32', 'x64', 'Tars-Setup-1.9.6.exe'], ['linux', 'x64', 'Tars-1.9.6-x86_64.AppImage'], ['linux', 'arm64', 'Tars-1.9.6-arm64.AppImage'],
  ] as const;

  it.each(OWN)('%s %s: has a file for it with %s, alone or among the others', (platform, arch, own) => {
    expect(feedHasFileFor([{ url: own }], platform, arch)).toBe(true);
    expect(feedHasFileFor(OWN.map(([, , url]) => ({ url })), platform, arch)).toBe(true);
  });

  // Each system's own file, given to every other: only an Apple silicon Mac runs another one's, the Intel Mac's.
  it.each(OWN)('%s %s: has none with another system\'s files, or with no file at all', (platform, arch, own) => {
    const runs = platform === 'darwin' && arch === 'arm64' ? [own, 'Tars-1.9.6-mac.zip'] : [own];
    const others = OWN.map(([, , url]) => url as string).filter(url => !runs.includes(url));
    expect(others.length).toBeGreaterThanOrEqual(3);
    for (const url of others) expect(feedHasFileFor([{ url }], platform, arch), url).toBe(false);
    expect(feedHasFileFor(others.map(url => ({ url })), platform, arch)).toBe(false);
    expect(feedHasFileFor([], platform, arch)).toBe(false);
  });

  it('reads a file given by its whole address', () => {
    expect(feedHasFileFor([{ url: 'https://example.com/v1.9.6-arm64/Tars-Setup-1.9.6.exe' }], 'win32', 'x64')).toBe(true);
    expect(feedHasFileFor([{ url: 'https://example.com/setup/Tars-1.9.6-arm64.dmg' }], 'win32', 'x64')).toBe(false);
  });
});

describe('whether a release is newer than the installed version', () => {
  it.each([
    ['2.1.3', '2.1.2', true], ['2.10.0', '2.9.9', true], ['3.0', '2.9.9', true],
    ['2.1.2', '2.1.2', false], ['2.1.1', '2.1.2', false], ['2.9.9', '2.10.0', false],
    // A test version comes before its own release, and after the one before.
    ['2.1.3', '2.1.4-beta.1', false], ['2.1.4', '2.1.4-beta.1', true], ['2.1.5', '2.1.4-beta.1', true],
    ['2.1.3', '2.1.3-0', true], ['2.1.4', '2.1.4+build.7', false],
  ])('%s over %s: %s', (latest, installed, newer) => expect(isNewer(latest, installed)).toBe(newer));
});

describe('what the system is called', () => {
  it.each([['win32', 'x64', 'Windows'], ['linux', 'arm64', 'Linux'], ['darwin', 'arm64', 'Mac'], ['darwin', 'x64', 'Intel Mac']] as const)(
    '%s %s: %s', (platform, arch, name) => expect(systemName(platform, arch)).toBe(name));
});

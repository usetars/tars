import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

/**
 * What Tars says of its own version when the latest release has no file for the system it runs on. A release is made for
 * macOS first and the Windows files are added after it, or never: from 2.0.5 on, an app on Windows said "Up to date"
 * while newer versions were out.
 *
 * How it can fail, each case below, on macOS (Apple silicon and Intel), Windows and Linux:
 *  1. The latest release is newer and has no file for this system: Tars says it is up to date, names the installed
 *     version as the latest, or offers another system's file.
 *  2. The release has this system's file: no update is offered, or another system's file is.
 *  3. The files are arriving one by one: a file GitHub is still receiving is offered.
 *  4. GitHub does not answer, or answers something that cannot be read (no version, no list of files): Tars says it is
 *     up to date, when it does not know.
 *  5. The installed version is the latest, or newer than it: Tars speaks of a missing file, when nothing is missed.
 *  6. electron-updater finds the update in its own feed, whose files are all for other systems, or which lists none: it
 *     is offered, and its download can only fail. A Mac with Apple silicon that runs the Intel app can take either;
 *     Windows on ARM that runs the x64 app keeps to the x64 one. On a Mac it is offered with a .dmg and no .zip for
 *     this architecture, the one file electron-updater installs there.
 *  7. electron-updater does not look at all in a packaged app (on Linux, one that is not an AppImage): Tars takes it
 *     for a development run.
 *  8. A check that fails, the automatic one among them, is not said to the window: an "Up to date" from an earlier
 *     check stays on the screen, when Tars no longer knows.
 *  9. A download that fails is not said to the window, which stays on its percentage, or rejects into the page.
 * 10. The automatic check failed before Settings was opened: nothing says so there. Or it is still said once a later
 *     check went through.
 * 11. electron-updater's list of files cannot be read (not a list, an entry that is null or has no url, a url that is
 *     not text): the check is said to have failed and remembered as failed, as one that could not be asked, and no
 *     error comes out of the listener.
 */

const { updater, electronApp } = vi.hoisted(() => ({
  updater: { on: vi.fn(), checkForUpdates: vi.fn(), downloadUpdate: vi.fn(), currentVersion: { version: '2.1.2' } },
  electronApp: { getVersion: () => '2.1.2', isPackaged: true, runningUnderARM64Translation: false },
}));
vi.mock('electron-updater', () => ({ autoUpdater: updater }));
vi.mock('electron', () => ({ BrowserWindow: vi.fn(), app: electronApp }));
vi.mock('../../electron/constants', () => ({ GITHUB_REPO: 'usetars/tars' }));

import { checkForUpdates, downloadUpdate, initAutoUpdater, lastCheckFailed, setMainWindowGetter } from '../../electron/services/update-checker';

const SYSTEMS = [
  ['darwin', 'arm64', 'Mac', 'Tars-2.1.3-arm64.dmg'],
  ['darwin', 'x64', 'Intel Mac', 'Tars-2.1.3.dmg'],
  ['win32', 'x64', 'Windows', 'Tars-Setup-2.1.3.exe'],
  ['win32', 'arm64', 'Windows', 'Tars-Setup-2.1.3-arm64.exe'],
  ['linux', 'x64', 'Linux', 'Tars-2.1.3-x86_64.AppImage'],
  ['linux', 'arm64', 'Linux', 'Tars-2.1.3-arm64.AppImage'],
] as const;
/** What a release holds for the systems other than this one. */
const OTHERS: Record<string, string[]> = {
  'darwin arm64': ['Tars-Setup-2.1.3.exe', 'Tars-Windows-2.1.3-x64.zip', 'latest.yml', 'Tars-2.1.3-x86_64.AppImage'],
  'darwin x64': ['Tars-2.1.3-arm64.dmg', 'Tars-2.1.3-arm64-mac.zip', 'latest-mac.yml', 'Tars-Windows-2.1.3-x64.zip'],
  'win32 x64': ['Tars-2.1.3-arm64.dmg', 'Tars-2.1.3-arm64-mac.zip', 'latest-mac.yml', 'Tars-Windows-2.1.3-x64.zip', 'Tars-Setup-2.1.3-arm64.exe'],
  'win32 arm64': ['Tars-2.1.3-arm64.dmg', 'Tars-2.1.3-arm64-mac.zip', 'latest-mac.yml', 'Tars-Windows-2.1.3-x64.zip', 'Tars-Setup-2.1.3-x64.exe'],
  'linux x64': ['Tars-2.1.3-arm64.dmg', 'Tars-2.1.3-arm64-mac.zip', 'Tars-Setup-2.1.3.exe', 'Tars-2.1.3-arm64.AppImage'],
  'linux arm64': ['Tars-2.1.3-arm64.dmg', 'Tars-2.1.3-arm64-mac.zip', 'Tars-Setup-2.1.3.exe', 'Tars-2.1.3-x86_64.AppImage'],
};
/** What a Mac installs the update from, beside the .dmg it is offered by hand. */
const ZIP: Record<string, string> = { 'darwin arm64': 'Tars-2.1.3-arm64-mac.zip', 'darwin x64': 'Tars-2.1.3-mac.zip' };
const asset = (name: string, state = 'uploaded') => ({ name, state, browser_download_url: `https://example.com/${name}` });

const platform = Object.getOwnPropertyDescriptor(process, 'platform')!;
const arch = Object.getOwnPropertyDescriptor(process, 'arch')!;
const runOn = (system: string, cpu: string) => {
  Object.defineProperty(process, 'platform', { ...platform, value: system });
  Object.defineProperty(process, 'arch', { ...arch, value: cpu });
};
const send = vi.fn();
const answer = (body: unknown) => vi.stubGlobal('fetch', vi.fn(async () => ({ ok: true, json: async () => body })));
const release = (tag: string, assets: unknown) => ({ tag_name: tag, html_url: `https://example.com/${tag}`, body: 'notes', assets });

beforeEach(() => {
  vi.clearAllMocks();
  electronApp.runningUnderARM64Translation = false;
  electronApp.isPackaged = true;
  updater.checkForUpdates.mockRejectedValue(new Error('Cannot find the feed file in the latest release artifacts'));
  setMainWindowGetter(() => ({ webContents: { send } }) as never);
});
afterEach(() => {
  Object.defineProperty(process, 'platform', platform);
  Object.defineProperty(process, 'arch', arch);
  vi.unstubAllGlobals();
});

describe.each(SYSTEMS)('on %s %s', (system, cpu, named, file) => {
  const others = OTHERS[`${system} ${cpu}`].map(name => asset(name));
  const zip = ZIP[`${system} ${cpu}`];
  const own = [file, ...(zip ? [zip] : [])];
  beforeEach(() => runOn(system, cpu));

  it('1. a newer release with no file for it: says which version is out, and for which system the file is missing', async () => {
    answer(release('v2.1.3', others));
    await checkForUpdates();
    expect(send.mock.calls).toEqual([['app:update-not-available', { currentVersion: '2.1.2', latestVersion: '2.1.3', noFileFor: named }]]);
  });

  it('2. a newer release with its file: that file is offered', async () => {
    answer(release('v2.1.3', [...others, ...own.map(name => asset(name))]));
    await checkForUpdates();
    expect(send.mock.calls).toEqual([['app:update-available', expect.objectContaining({
      currentVersion: '2.1.2', latestVersion: '2.1.3', hasUpdate: true, downloadUrl: `https://example.com/${file}`,
    })]]);
  });

  it('3. its file is still being received: not offered yet', async () => {
    answer(release('v2.1.3', [...others, ...own.map(name => asset(name, 'open'))]));
    await checkForUpdates();
    expect(send.mock.calls).toEqual([['app:update-not-available', { currentVersion: '2.1.2', latestVersion: '2.1.3', noFileFor: named }]]);
  });

  it.each([
    ['no answer', () => vi.stubGlobal('fetch', vi.fn(async () => { throw new Error('offline'); }))],
    ['a refusal', () => vi.stubGlobal('fetch', vi.fn(async () => ({ ok: false, status: 403 })))],
    ['no version', () => answer({ message: 'Moved' })],
    ['a version that is not one', () => answer(release('engine-latest', []))],
    ['a test version, which Tars never publishes', () => answer(release('v2.1.4-beta.1', []))],
    ['no list of files', () => answer(release('v2.1.3', undefined))],
  ])('4 and 8. %s: a failed check, said as one to the window and as nothing else', async (_, github) => {
    github();
    expect(await checkForUpdates()).toEqual({ error: true });
    expect(send.mock.calls).toEqual([['app:update-check-failed']]);
  });

  it.each(['v2.1.2', 'v2.1.1', 'v2.0.9'])('5. %s is the latest release, without its file: nothing is missed', async tag => {
    answer(release(tag, others));
    await checkForUpdates();
    expect(send.mock.calls).toEqual([['app:update-not-available', { currentVersion: '2.1.2', latestVersion: tag.slice(1) }]]);
  });

  it('7. electron-updater does not look in this packaged app: GitHub is asked instead', async () => {
    updater.checkForUpdates.mockResolvedValue(null);
    answer(release('v2.1.3', others));
    expect(await checkForUpdates()).toEqual({ devMode: false, fallback: true });
    expect(send.mock.calls[0][1]).toMatchObject({ noFileFor: named });
  });
});

/** What the window is told once electron-updater reports the update with these files. */
const heardWith = async (files: unknown) => {
  answer({ body: 'notes' });
  initAutoUpdater(() => ({ webContents: { send } }) as never);
  const heard = updater.on.mock.calls.find(([name]) => name === 'update-available')![1];
  await heard({ version: '2.1.3', files });
  return send.mock.calls;
};

describe('6. what electron-updater found in its own feed', () => {
  const found = async (...urls: string[]) => (await heardWith(urls.map(url => ({ url }))))[0];
  const noFile = (named: string) => ['app:update-not-available', { currentVersion: '2.1.2', latestVersion: '2.1.3', noFileFor: named }];

  it.each(SYSTEMS)('%s %s: the other systems\' files only, no file, or no list: no file for it, and nothing offered', async (system, cpu, named) => {
    runOn(system, cpu);
    for (const files of [OTHERS[`${system} ${cpu}`].map(url => ({ url })), [], undefined]) {
      vi.clearAllMocks();
      expect(await heardWith(files)).toEqual([noFile(named)]);
    }
  });

  it.each([
    ['Apple silicon, its .dmg alone', 'arm64', 'Mac', ['Tars-2.1.3-arm64.dmg']],
    ['Apple silicon, its .dmg and the Intel .zip', 'arm64', 'Mac', ['Tars-2.1.3-arm64.dmg', 'Tars-2.1.3-mac.zip']],
    ['an Intel Mac, its .dmg alone', 'x64', 'Intel Mac', ['Tars-2.1.3.dmg']],
    ['an Intel Mac, its .dmg and the Apple silicon .zip', 'x64', 'Intel Mac', ['Tars-2.1.3.dmg', 'Tars-2.1.3-arm64-mac.zip']],
  ] as const)('%s: not offered, from its own feed or from GitHub', async (_, cpu, named, names) => {
    runOn('darwin', cpu);
    expect(await heardWith(names.map(url => ({ url })))).toEqual([noFile(named)]);
    send.mockClear();
    answer(release('v2.1.3', names.map(name => asset(name))));
    await checkForUpdates();
    expect(send.mock.calls).toEqual([noFile(named)]);
  });

  it.each([
    ['an Intel Mac, with a file of its own', 'darwin', 'x64', false, ['Tars-2.1.3-arm64-mac.zip', 'Tars-2.1.3-mac.zip']],
    ['Apple silicon', 'darwin', 'arm64', false, ['Tars-2.1.3-arm64-mac.zip']],
    ['Apple silicon running the Intel app', 'darwin', 'x64', true, ['Tars-2.1.3-arm64-mac.zip']],
    ['Windows', 'win32', 'x64', false, ['Tars-Setup-2.1.3.exe']],
    ['Windows on ARM running the x64 app', 'win32', 'x64', true, ['Tars-Setup-2.1.3-x64.exe']],
    ['Linux', 'linux', 'arm64', false, ['Tars-2.1.3-arm64.AppImage']],
  ] as const)('%s: the update is offered', async (_, system, cpu, translated, urls) => {
    runOn(system, cpu);
    electronApp.runningUnderARM64Translation = translated;
    expect((await found(...urls))[0]).toBe('app:update-available');
  });
});

describe('11. a list of files that cannot be read', () => {
  it.each([
    ['null', null],
    ['a text', 'Tars-2.1.3-arm64.dmg'],
    ['an object', { url: 'Tars-2.1.3-arm64.dmg' }],
    ['a list with a null entry', [null]],
    ['an entry without url', [{}]],
    ['a url that is a number', [{ url: 42 }]],
  ])('11. %s: the check is said to have failed and remembered as failed, and no error comes out of the listener', async (_, files) => {
    runOn('darwin', 'arm64');
    await expect(heardWith(files)).resolves.toEqual([['app:update-check-failed']]);
    expect(lastCheckFailed()).toBe(true);
  });

  it('11. a check that resolves after its listener failed is still a failed check, remembered as one', async () => {
    runOn('darwin', 'arm64');
    initAutoUpdater(() => ({ webContents: { send } }) as never);
    const heard = updater.on.mock.calls.find(([name]) => name === 'update-available')![1];
    updater.checkForUpdates.mockImplementation(async () => {
      // As electron-updater emits it: while the check runs, which then resolves.
      void heard({ version: '2.1.3', files: [{ url: 42 }] }).catch(() => {});
      return { isUpdateAvailable: true, updateInfo: { version: '2.1.3' } };
    });
    expect(await checkForUpdates()).toEqual({ error: true });
    expect(send.mock.calls).toEqual([['app:update-check-failed']]);
    expect(lastCheckFailed()).toBe(true);
  });
});

describe('10. a check that failed before Settings was opened', () => {
  it('is still known, and no longer once a check went through, with GitHub or with electron-updater', async () => {
    runOn('win32', 'x64');
    const fails = async () => {
      vi.stubGlobal('fetch', vi.fn(async () => { throw new Error('offline'); }));
      updater.checkForUpdates.mockRejectedValue(new Error('offline'));
      await checkForUpdates();
      expect(lastCheckFailed()).toBe(true);
    };
    await fails();
    answer(release('v2.1.2', []));
    await checkForUpdates();
    expect(lastCheckFailed()).toBe(false);
    await fails();
    updater.checkForUpdates.mockResolvedValue({ updateInfo: { version: '2.1.3' } });
    await checkForUpdates();
    expect(lastCheckFailed()).toBe(false);
  });
});

describe('9. a download', () => {
  it('that fails is said to the window, in words of its own, and never rejects into the page', async () => {
    updater.downloadUpdate.mockRejectedValue(new Error('net::ERR_CONNECTION_RESET\n    at SimpleURLLoaderWrapper'));
    await expect(downloadUpdate()).resolves.toBeUndefined();
    expect(send.mock.calls).toEqual([['app:update-error', 'the download failed']]);
  });

  it('that goes through says nothing of a failure', async () => {
    updater.downloadUpdate.mockResolvedValue(['Tars-2.1.3-arm64-mac.zip']);
    await downloadUpdate();
    expect(send).not.toHaveBeenCalled();
  });
});

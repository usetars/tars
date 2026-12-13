import { describe, it, expect, vi, beforeEach } from 'vitest';
import * as path from 'path';

/**
 * getHooksPath (electron/utils/hooks-path.ts): the folder of Tars's hooks, which every CLI's settings name. Written by
 * QA on 13/12, before the fix (t-bc905baa), from what run s902b showed: launched from a folder named
 * `app.asar.unpacked`, Tars named `app.asar.unpacked.unpacked/hooks`, a folder that is not there, and wired no hook.
 *
 * How it fails:
 * H1. A packaged app (its path `…/resources/app.asar`) is not given `…/resources/app.asar.unpacked/hooks`, where the
 *     CLIs can run the files.
 * H2. A path already `…/app.asar.unpacked` is given `app.asar.unpacked.unpacked`: the suffix doubled.
 * H3. A path with a space (macOS's "Tars Sandbox.app", a home with a space) is cut or changed anywhere but its end.
 * H4. A checkout (no asar anywhere) is not given its own `hooks` folder.
 * H5. A folder above the app whose name holds `app.asar` is changed, rather than the app's own `app.asar` alone.
 * H6. Windows: the same, with its separators (`C:\…\resources\app.asar`), whatever system runs the tests; a separator
 *     at the end is no segment of its own.
 */

const { appPath } = vi.hoisted(() => ({ appPath: { value: '' } }));
vi.mock('electron', () => ({ app: { getAppPath: () => appPath.value } }));

async function hooksFor(p: string): Promise<string> {
  return (await load(p)).getHooksPath();
}

/** The module, with the app at `p`: for hooksPathFor, which takes the system's path rules (H6). */
async function load(p = ''): Promise<typeof import('../../../electron/utils/hooks-path')> {
  appPath.value = p;
  return import('../../../electron/utils/hooks-path');
}

beforeEach(() => { vi.resetModules(); });

describe('getHooksPath: the hooks folder every CLI is pointed at', () => {
  it('H1. a packaged app gets the hooks unpacked beside its archive', async () => {
    expect(await hooksFor('/tmp/.mount_TarsAb12Cd/resources/app.asar')).toBe(path.join('/tmp/.mount_TarsAb12Cd/resources/app.asar.unpacked', 'hooks'));
    expect(await hooksFor('/opt/Tars/resources/app.asar')).toBe(path.join('/opt/Tars/resources/app.asar.unpacked', 'hooks'));
  });

  it('H2. a path already in app.asar.unpacked is never given the suffix twice', async () => {
    expect(await hooksFor('/tmp/.mount_TarsAb12Cd/resources/app.asar.unpacked')).toBe(path.join('/tmp/.mount_TarsAb12Cd/resources/app.asar.unpacked', 'hooks'));
  });

  it('H3. a path with a space keeps it, the asar turned into its unpacked folder only at its end', async () => {
    expect(await hooksFor('/Users/someone/Tars Sandbox.app/Contents/Resources/app.asar'))
      .toBe(path.join('/Users/someone/Tars Sandbox.app/Contents/Resources/app.asar.unpacked', 'hooks'));
    expect(await hooksFor('/home/some one/tars')).toBe(path.join('/home/some one/tars', 'hooks'));
  });

  it('H4. a checkout gets its own hooks folder', async () => {
    expect(await hooksFor('/home/someone/work/tars')).toBe(path.join('/home/someone/work/tars', 'hooks'));
  });

  it('H5. a folder above the app named with app.asar is left as it is', async () => {
    expect(await hooksFor('/srv/app.asar.backups/Tars/resources/app.asar')).toBe(path.join('/srv/app.asar.backups/Tars/resources/app.asar.unpacked', 'hooks'));
  });

  it('H6. Windows separators: only the app\'s own app.asar, never twice, a folder above left as it is', async () => {
    const { hooksPathFor } = await load();
    const w = path.win32;
    const app = 'C:\\Users\\some one\\AppData\\Local\\Programs\\Tars\\resources';
    expect(hooksPathFor(`${app}\\app.asar`, w)).toBe(`${app}\\app.asar.unpacked\\hooks`);
    expect(hooksPathFor(`${app}\\app.asar.unpacked`, w)).toBe(`${app}\\app.asar.unpacked\\hooks`);
    expect(hooksPathFor('D:\\app.asar.old\\Tars\\resources\\app.asar', w)).toBe('D:\\app.asar.old\\Tars\\resources\\app.asar.unpacked\\hooks');
    expect(hooksPathFor(`${app}\\app.asar\\`, w)).toBe(`${app}\\app.asar.unpacked\\hooks`);
    expect(hooksPathFor('C:\\src\\tars', w)).toBe('C:\\src\\tars\\hooks');
  });

  it('H6. a separator at the end is no segment of its own (posix)', async () => {
    const { hooksPathFor } = await load();
    expect(hooksPathFor('/opt/Tars/resources/app.asar/', path.posix)).toBe('/opt/Tars/resources/app.asar.unpacked/hooks');
  });
});

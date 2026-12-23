import * as electron from 'electron';
import type { EngineHost } from '../engine-host';
import { electronHost } from '../electron-host';

/**
 * Tests only (__tests__/setup/engine-host.ts): never compiled into the app, whose main.ts sets the real one.
 *
 * With no host set, the Electron host over the test file's mock of `electron`. Two members answer where such a mock is
 * partial or absent, as the engine's own `app?.` did: a build that is not packaged, a version of 'unknown'.
 */
let set: EngineHost | undefined;

/** vitest throws on a name the file's mock does not define. */
function mockedApp(): Partial<Electron.App> | undefined {
  try { return electron.app; } catch { return undefined; }
}

const overTheMock: EngineHost = Object.create(electronHost, {
  isPackaged: { get: () => mockedApp()?.isPackaged === true },
  version: { get: () => mockedApp()?.getVersion?.() ?? 'unknown' },
});

export function setHost(next: EngineHost): void {
  set = next;
}

export function host(): EngineHost {
  return set ?? overTheMock;
}

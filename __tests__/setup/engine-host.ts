import { vi } from 'vitest';

/**
 * Every test file gets an engine host without setting one.
 *
 * The engine asks electron/host/host.ts for its paths, its version, its secrets; main.ts sets it at boot, and no test
 * runs main.ts. So the holder is replaced, for the whole suite, by electron/host/__mocks__/host.ts: the host a test
 * set, else the Electron host over the file's own `vi.mock('electron')`. A file that mocks `electron` therefore gives
 * the engine the values it always gave it, after vi.resetModules() and vi.doMock() too, both modules being loaded
 * again with the rest. A test of the holder itself says vi.unmock('.../electron/host/host').
 */
vi.mock('../../electron/host/host');

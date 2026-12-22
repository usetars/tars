import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

/**
 * Error reports go to Tars Cloud's GlitchTip, which receives Windows builds
 * too (BAC-1034). The Settings row is offered there (renderer), and main
 * starts the SDK on win32 like on every platform when the setting is on.
 *
 * How it fails, written before the code (2026-12-20):
 * 1. On win32 with `errorReportsEnabled` true, the SDK is not loaded or started.
 * 2. The same when the setting is turned on while Tars runs (sync()).
 * 3. Over-correction: darwin or linux with the setting on no longer start it.
 * 4. The decision is not the platform layer's: errorReportsAvailable answers
 *    otherwise than true on every platform, Windows included.
 */

const loaded = vi.hoisted(() => ({ count: 0 }));
const init = vi.hoisted(() => vi.fn());
vi.mock('@sentry/electron/main', () => {
  const integration = (name: string) => () => ({ name });
  return {
    // Counted where it is read: the module itself is loaded once per file.
    get init() { loaded.count++; return init; },
    IPCMode: { Classic: 1, Protocol: 2, Both: 3 },
    sentryMinidumpIntegration: integration('SentryMinidump'),
    onUncaughtExceptionIntegration: integration('OnUncaughtException'),
    onUnhandledRejectionIntegration: integration('OnUnhandledRejection'),
    linkedErrorsIntegration: integration('LinkedErrors'),
    makeElectronTransport: vi.fn(() => ({ send: vi.fn(), flush: vi.fn() })),
  };
});
vi.mock('electron', async () => {
  const { EventEmitter } = await import('node:events');
  // ipcMain: the start guards the SDK's renderer channels (since 1.9.2).
  return {
    app: { getVersion: () => '1.9.1', isReady: () => false, getPath: () => '/tmp', isPackaged: false },
    ipcMain: new EventEmitter(),
  };
});

import { errorReportsAvailable } from '../../../electron/platform';

beforeEach(() => {
  loaded.count = 0;
  init.mockReset();
  vi.resetModules();
  vi.stubEnv('DOROTHY_ERROR_REPORTS_DSN', 'http://key@127.0.0.1:9/1');
});
afterEach(() => { vi.unstubAllEnvs(); });

async function fresh() {
  return (await import('../../../electron/services/error-reports')).startErrorReports;
}

describe('error reports on a Windows build', () => {
  it('1. load and start the SDK, with the setting on', async () => {
    const start = await fresh();
    const reports = start(() => true, 'win32');
    await reports.sync();
    expect(loaded.count).toBe(1);
    expect(init).toHaveBeenCalledTimes(1);
    expect(reports.refusal()).toBeNull();
  });

  it('2. and when the setting is turned on while Tars runs', async () => {
    let on = false;
    const start = await fresh();
    const reports = start(() => on, 'win32');
    on = true;
    await reports.sync();
    await reports.sync();
    expect(loaded.count).toBe(1);
    expect(init).toHaveBeenCalledTimes(1);
  });

  it.each(['darwin', 'linux'] as const)('3. still start on %s with the setting on', async (platform) => {
    const start = await fresh();
    await start(() => true, platform).sync();
    expect(loaded.count).toBe(1);
    expect(init).toHaveBeenCalledTimes(1);
  });

  it('4. are available on every platform, Windows included', () => {
    expect(errorReportsAvailable('win32')).toBe(true);
    for (const platform of ['darwin', 'linux', 'freebsd'] as const) expect(errorReportsAvailable(platform)).toBe(true);
  });
});

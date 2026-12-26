import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { REPORT_KINDS } from '../../../electron/services/error-reports/report';
import { hasPosixModes } from '../../setup/platform-limits';

/**
 * What Tars met that the privacy page does not announce stays on this computer (2.1.3): a run that ended without
 * quitting, a CLI that exited at its launch, a task that never started, a route's 500. Until 2.1.2 they left as error
 * reports; error-report-announced.test.ts holds that they no longer can, and this file that they are still kept.
 *
 * How it fails, written before the code (2026-12-25):
 * 1. The line is not kept: a packaged Tars has no console anyone reads, so the information would be lost.
 * 2. The file can be read by another account, or grows without end.
 * 3. A folder that cannot be written throws into the code that met the failure.
 * 4. The window or the budget still names the kinds that no longer exist.
 * 5. The window can still ask main to send one: a channel, or its bridge, is left.
 */

const dataDir = vi.hoisted(() => ({ path: '' }));
vi.mock('../../../electron/constants', async (original) => ({
  ...(await original<typeof import('../../../electron/constants')>()),
  get DATA_DIR() { return dataDir.path; },
}));

beforeEach(() => {
  dataDir.path = fs.mkdtempSync(path.join(os.tmpdir(), 'tars-local-log-'));
  vi.resetModules();
  vi.spyOn(console, 'log').mockImplementation(() => undefined);
});
afterEach(() => vi.restoreAllMocks());

const LINE = '[agent] codex exited with code 2, 0.4 s after its launch';

describe('the local log', () => {
  it('1, 2. keeps a line, for its user only, and moves a grown file aside', async () => {
    const { logLocally, LOCAL_LOG } = await import('../../../electron/services/local-log');
    expect(LOCAL_LOG).toBe(path.join(dataDir.path, 'logs', 'tars.log'));
    logLocally(LINE);
    expect(fs.readFileSync(LOCAL_LOG, 'utf8')).toMatch(/^\d{4}-\d\d-\d\dT[\d:.]+Z \[agent\] codex exited with code 2, 0\.4 s after its launch\n$/);
    if (hasPosixModes()) expect(fs.statSync(LOCAL_LOG).mode & 0o077).toBe(0);
    fs.appendFileSync(LOCAL_LOG, 'x'.repeat(300 * 1024));
    logLocally(LINE);
    expect(fs.statSync(LOCAL_LOG).size).toBeLessThan(1024);
    expect(fs.existsSync(`${LOCAL_LOG}.1`)).toBe(true);
  });

  it('3. a folder that cannot be written never throws', async () => {
    fs.writeFileSync(path.join(dataDir.path, 'logs'), 'a file where the folder goes');
    const { logLocally } = await import('../../../electron/services/local-log');
    expect(() => logLocally(LINE)).not.toThrow();
  });
});

describe('what no longer leaves', () => {
  it('4. is no kind of report', () => {
    expect([...REPORT_KINDS].sort()).toEqual(['agent-tool', 'error', 'handled']);
  });

  it('5. has no way out from the window, nor from main', () => {
    const read = (file: string) => fs.readFileSync(path.join(__dirname, '../../..', file), 'utf8');
    for (const file of ['electron/preload.ts', 'electron/main.ts', 'src/types/electron.d.ts', 'electron/services/error-reports/index.ts']) {
      expect(read(file), file).not.toMatch(/diagnostic:send|sendHealth|DiagnosticAnswer/);
    }
    expect(read('electron/main.ts')).toContain('logLocally(`[health] the last run ended without quitting:');
  });
});

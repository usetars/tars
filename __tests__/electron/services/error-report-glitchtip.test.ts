import { describe, it, expect, vi, beforeEach } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

const ipc = vi.hoisted(() => ({ handlers: new Map<string, (...args: unknown[]) => unknown>() }));
vi.mock('electron', () => ({
  ipcMain: {
    handle: (channel: string, handler: (...args: unknown[]) => unknown) => { ipc.handlers.set(channel, handler); },
  },
}));

import { registerDiagnosticHandlers } from '../../../electron/handlers/diagnostic-handlers';
import { REPORT_KINDS, reportFingerprint, reportKind, toReport, type ReportFacts } from '../../../electron/services/error-reports/report';
import { REPORTS_PER_DAY, ReportBudget } from '../../../electron/services/error-reports/budget';
import { errorReportsAvailable } from '../../../electron/platform/error-reports';

/**
 * Error reports to Tars Cloud's GlitchTip, with Windows and native crashes included (BAC-1034, part 1).
 *
 * How it fails, written before the code (2026-12-20):
 * 1. A planted secret, prompt, home path, host name or user name reaches a report; a quoted prompt stays whole;
 *    or a field outside the whitelist (extra, request, message, breadcrumbs, tags.project, contexts.electron,
 *    attachments) is copied.
 * 2. Windows stays excluded: errorReportsAvailable says no on win32, or the reports never start there.
 * 3. A native crash (renderer, main, GPU, unknown, or a minidump found at startup with no exception) does not become
 *    a report, or carries crashpad annotations, the crashed URL, a V8 OOM stack or message, attachments, or anything
 *    the crash's process held. A clean exit is reported as a crash.
 * 4. A native crash report is not closed: an unknown process or reason is copied through, an exit code that is not an
 *    integer is kept, an exit code of 0 is dropped, or a second pass over the report changes it.
 * 5. A native crash escapes the daily budget, is counted twice for one fingerprint, or cannot be kept as the last
 *    report's kind.
 * 6. The reports start on by default with the GlitchTip DSN, but an empty DSN still loads or starts the SDK, or the
 *    native crash integration is missing from the SDK's integrations.
 * 7. The setting and its IPC channel do not exist or do not persist and follow live: errorReports:get, errorReports:set,
 *    preload.ts and src/types/electron.d.ts disagree, a non-boolean is accepted, or main does not write the setting
 *    before syncing the reports.
 * 8. The renderer still hides error reports on Windows.
 */

const HOME = '/Users/somebody';
const PROMPT = 'please refactor the billing module for Acme Corp';
const KEY = 'sk-ant-api03-AbCdEfGhIjKlMnOpQrStUvWxYz0123456789';
const FACTS: ReportFacts = {
  installId: '3b1f6c2e-5d7a-4e8b-9c0d-1a2b3c4d5e6f',
  release: 'tars@2.1.1',
  home: HOME,
  host: 'MacBook-Pro-de-Somebody.local',
  os: { name: 'macOS', version: '26.0' },
  electron: '44.10.0',
};

let dir: string;
beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tars-report-glitchtip-'));
  ipc.handlers.clear();
});

describe('what a report may carry', () => {
  it('1. masks the machine and secrets, shortens a quoted prompt, and copies only whitelisted fields', () => {
    const event = {
      event_id: 'a'.repeat(32),
      timestamp: 1_790_000_000,
      platform: 'node',
      level: 'error',
      message: PROMPT,
      logentry: { message: PROMPT },
      request: { data: KEY },
      extra: { prompt: PROMPT },
      breadcrumbs: [{ message: PROMPT }],
      tags: { project: `${HOME}/clients/acme`, process: 'main' },
      contexts: { electron: { crashed_url: 'app://-/clients/acme' }, tars: { note: PROMPT } },
      user: { email: 'demo@example.com' },
      exception: {
        values: [{
          type: 'Error',
          value: `ENOENT: no such file ${HOME}/clients/acme/notes.md on MacBook-Pro-de-Somebody.local for "${PROMPT}" with ${KEY}`,
          mechanism: { type: 'onuncaughtexception', handled: false, data: { prompt: PROMPT } },
          stacktrace: {
            frames: [{
              filename: `${HOME}/Applications/Tars.app/electron/dist/main.js`,
              function: 'run',
              lineno: 1,
              colno: 2,
              in_app: true,
              vars: { prompt: PROMPT },
            }],
          },
        }],
      },
    };

    const report = toReport(event, FACTS)!;
    expect(report).not.toBeNull();
    expect(report.exception.values[0].value).toBe(
      `ENOENT: no such file ~/clients/acme/notes.md on <host> for "[48 characters]" with sk-a[redacted]6789`,
    );
    expect(report.exception.values[0].stacktrace!.frames[0].filename).toBe('~/Applications/Tars.app/electron/dist/main.js');
    expect(Object.keys(report).sort()).toEqual([
      'contexts', 'event_id', 'exception', 'level', 'platform', 'release', 'tags', 'timestamp', 'user',
    ]);
    expect(report.tags).toEqual({ process: 'main' });
    expect(report.contexts).toEqual({
      os: { name: 'macOS', version: '26.0' },
      runtime: { name: 'Electron', version: '44.10.0' },
    });
    const bytes = JSON.stringify(report);
    for (const absent of [HOME, PROMPT, KEY, 'MacBook-Pro-de-Somebody', 'demo@example.com', '"extra"', '"request"', '"message"', '"breadcrumbs"', 'app://-/clients/acme']) {
      expect(bytes, absent).not.toContain(absent);
    }
  });

  it('1. a non-native event with no exception is still not a report', () => {
    expect(toReport({ platform: 'node', message: PROMPT }, FACTS)).toBeNull();
  });

  it('1. an ordinary node error keeps its type, message and frames', () => {
    const report = toReport({ platform: 'node', level: 'error', exception: { values: [{ type: 'TypeError', value: 'cannot read x' }] } }, FACTS)!;
    expect(report.exception.values[0]).toEqual({ type: 'TypeError', value: 'cannot read x' });
    expect(report.tags).toEqual({ process: 'main' });
    expect(report.platform).toBe('node');
  });
});

describe('native crashes', () => {
  const native = (overrides: Record<string, unknown> = {}) => ({
    level: 'fatal',
    platform: 'native',
    tags: { 'event.environment': 'native', 'event.process': 'renderer', 'exit.reason': 'crashed' },
    contexts: {
      electron: {
        crashed_url: `app://-/clients/acme?token=${KEY}`,
        details: { reason: 'crashed', exitCode: 139, type: 'Renderer' },
        'crashpad.process_type': 'renderer',
        'crashpad.electron.v8-oom.stack': PROMPT,
      },
    },
    extra: { prompt: PROMPT },
    ...overrides,
  });

  it('3. rebuilds a renderer crash from closed facts and drops the crashpad annotations and crashed URL', () => {
    const report = toReport(native(), FACTS)!;
    expect(report).not.toBeNull();
    expect(report.platform).toBe('native');
    expect(report.level).toBe('fatal');
    expect(report.tags).toEqual({ process: 'renderer', kind: 'native-crash' });
    expect(report.contexts.tars).toEqual({ process: 'renderer', reason: 'crashed', exitCode: 139 });
    expect(report.exception.values).toEqual([{
      type: 'TarsNativeCrash',
      value: 'Tars native crash in renderer: crashed (exit 139)',
      mechanism: { type: 'tars-native-crash', handled: false },
    }]);
    expect(reportKind(report)).toBe('native-crash');
    expect(REPORT_KINDS.has('native-crash')).toBe(true);
    const bytes = JSON.stringify(report);
    for (const absent of ['crashpad', 'crashed_url', 'clients/acme', KEY, PROMPT, 'Renderer']) expect(bytes, absent).not.toContain(absent);
  });

  it.each([
    ['browser', 'main', 'main'],
    ['main', 'main', 'main'],
    ['GPU', 'gpu', 'main'],
    ['gpu', 'gpu', 'main'],
    ['Utility', 'unknown', 'main'],
    ['', 'unknown', 'main'],
  ] as const)('3. maps process %j to %s (tag process %s)', (rawProcess, process, tagProcess) => {
    const report = toReport(native({
      tags: { 'event.environment': 'native', ...(rawProcess ? { 'event.process': rawProcess } : {}), 'exit.reason': 'oom' },
      contexts: { electron: { details: { reason: 'oom' } } },
    }), FACTS)!;
    expect(report.contexts.tars).toEqual({ process, reason: 'oom' });
    expect(report.tags).toEqual({ process: tagProcess, kind: 'native-crash' });
    expect(report.exception.values[0].value).toBe(`Tars native crash in ${process}: oom`);
  });

  it('3. turns a startup minidump with no exception into a closed report', () => {
    const report = toReport({
      level: 'fatal',
      platform: 'native',
      release: 'tars@0.0.0',
      tags: { 'event.environment': 'native', 'event.process': 'renderer' },
      contexts: { electron: { 'crashpad.process_type': 'renderer' } },
    }, FACTS)!;
    expect(report).not.toBeNull();
    expect(report.contexts.tars).toEqual({ process: 'renderer', reason: 'unknown' });
    expect(report.exception.values[0].value).toBe('Tars native crash in renderer: unknown');
    expect(report.release).toBe('tars@2.1.1');
  });

  it('3. a V8 OOM event leaves as a closed native crash, with none of its exception or stack', () => {
    const report = toReport(native({
      tags: { 'event.environment': 'native', 'event.process': 'renderer', 'exit.reason': 'oom' },
      exception: { values: [{ type: 'OutOfMemoryError', value: 'Renderer reached heap limit', stacktrace: { frames: [{ filename: `${HOME}/secret.ts` }] } }] },
    }), FACTS)!;
    expect(report.exception.values).toEqual([{
      type: 'TarsNativeCrash',
      value: 'Tars native crash in renderer: oom (exit 139)',
      mechanism: { type: 'tars-native-crash', handled: false },
    }]);
    const bytes = JSON.stringify(report);
    expect(bytes).not.toContain('OutOfMemoryError');
    expect(bytes).not.toContain('heap limit');
    expect(bytes).not.toContain('secret.ts');
  });

  it('3. drops a clean exit', () => {
    expect(toReport(native({
      tags: { 'event.environment': 'native', 'event.process': 'renderer', 'exit.reason': 'clean-exit' },
      contexts: { electron: { details: { reason: 'clean-exit' } } },
    }), FACTS)).toBeNull();
  });

  it('4. keeps only integer exit codes, including zero, and keeps the report unchanged on a second pass', () => {
    const zero = toReport(native({
      tags: { 'event.environment': 'native', 'event.process': 'gpu', 'exit.reason': 'killed' },
      contexts: { electron: { details: { reason: 'killed', exitCode: 0 } } },
    }), FACTS)!;
    expect(zero.contexts.tars).toEqual({ process: 'gpu', reason: 'killed', exitCode: 0 });

    for (const exitCode of ['139', 139.5, null, undefined]) {
      const report = toReport(native({
        tags: { 'event.environment': 'native', 'event.process': 'renderer', 'exit.reason': 'abnormal-exit' },
        contexts: { electron: { details: { reason: 'abnormal-exit', exitCode } } },
      }), FACTS)!;
      expect(report.contexts.tars).toEqual({ process: 'renderer', reason: 'abnormal-exit' });
    }

    const once = toReport(native(), FACTS)!;
    expect(toReport(once, FACTS)).toEqual(once);
    expect(toReport(once, FACTS)).not.toBeNull();
  });

  it('4. an unknown exit reason becomes unknown', () => {
    const report = toReport(native({
      tags: { 'event.environment': 'native', 'event.process': 'renderer', 'exit.reason': 'something-else' },
      contexts: {},
    }), FACTS)!;
    expect(report.contexts.tars).toEqual({ process: 'renderer', reason: 'unknown' });
  });
});

describe('the daily budget for native crashes', () => {
  it('5. counts a native crash once per fingerprint, keeps its kind as the last answer, and refunds it', () => {
    const file = path.join(dir, 'error-reports.json');
    const budget = new ReportBudget(file);
    const report = toReport({
      platform: 'native',
      tags: { 'event.environment': 'native', 'event.process': 'renderer', 'exit.reason': 'crashed' },
      contexts: { electron: { details: { reason: 'crashed' } } },
    }, FACTS)!;
    const fingerprint = reportFingerprint(report);
    const at = budget.admitAt(fingerprint, 'native-crash');
    expect(at).not.toBeNull();
    expect(budget.admit(fingerprint, 'native-crash')).toBe(false);
    budget.noteAnswer('native-crash', 200);
    expect(budget.last).toMatchObject({ kind: 'native-crash', status: 200 });
    expect(new ReportBudget(file).last).toMatchObject({ kind: 'native-crash', status: 200 });
    budget.refund(fingerprint, at!);
    expect(budget.admit(fingerprint, 'native-crash')).toBe(true);
  });

  it('5. holds native crashes to the 20 reports a day, and does not take the agents tools share', () => {
    const budget = new ReportBudget(path.join(dir, 'error-reports.json'));
    for (let i = 0; i < 10; i++) expect(budget.admit(`tool-${i}`, 'agent-tool')).toBe(true);
    expect(budget.admit('native-crash', 'native-crash')).toBe(true);
    for (let i = 0; i < REPORTS_PER_DAY - 11; i++) expect(budget.admit(`crash-${i}`, 'native-crash')).toBe(true);
    expect(budget.admit('one-more', 'native-crash')).toBe(false);
  });
});

describe('the setting and its IPC channel', () => {
  it('7. serves errorReports:get and errorReports:set beside the existing channels', () => {
    const reports = { refusal: () => null, sendHealth: vi.fn(), lastReport: () => null };
    const set = vi.fn((on: unknown) => (typeof on === 'boolean' ? { success: true, on } : { success: false, on: true, error: 'on or off: true or false' }));
    registerDiagnosticHandlers({
      reports,
      samplesFile: path.join(dir, 'health-samples.jsonl'),
      getErrorReportsEnabled: () => true,
      setErrorReportsEnabled: set,
    });
    expect(ipc.handlers.has('diagnostic:send')).toBe(true);
    expect(ipc.handlers.has('errorReports:last')).toBe(true);
    expect(ipc.handlers.get('errorReports:get')!({})).toEqual({ on: true });
    expect(ipc.handlers.get('errorReports:set')!({}, false)).toEqual({ success: true, on: false });
    expect(ipc.handlers.get('errorReports:set')!({}, 'yes')).toEqual({ success: false, on: true, error: 'on or off: true or false' });
    expect(set).toHaveBeenNthCalledWith(1, false);
    expect(set).toHaveBeenNthCalledWith(2, 'yes');
  });

  it('7. main starts with reports on and follows the switch by writing the setting before syncing', () => {
    const main = fs.readFileSync(path.join(__dirname, '../../../electron/main.ts'), 'utf-8');
    expect(main).toMatch(/errorReportsEnabled: true,/);
    expect(main).not.toMatch(/errorReportsEnabled: false,/);
    expect(main).toMatch(/startErrorReports\(\(\) => appSettings\.errorReportsEnabled === true, process\.platform, \{/);
    expect(main).toContain('getErrorReportsEnabled: () => appSettings.errorReportsEnabled === true');
    expect(main).toContain('setErrorReportsEnabled');
    const setter = main.match(/function setErrorReportsEnabled\([^)]*\)[^{]*\{[\s\S]*?\n\}/);
    expect(setter, 'setErrorReportsEnabled in main.ts').not.toBeNull();
    expect(setter![0]).toContain("typeof on !== 'boolean'");
    expect(setter![0]).toContain('writeAppSettingsFile(next)');
    expect(setter![0]).toContain('appSettings = next');
    expect(setter![0]).toContain('void errorReports.sync()');
  });

  it('7. preload and the renderer types expose get and set in the same contract', () => {
    const preload = fs.readFileSync(path.join(__dirname, '../../../electron/preload.ts'), 'utf-8');
    const types = fs.readFileSync(path.join(__dirname, '../../../src/types/electron.d.ts'), 'utf-8');
    expect(preload).toMatch(/errorReports:\s*\{[\s\S]*?get:\s*\(\)\s*=>\s*ipcRenderer\.invoke\('errorReports:get'\)/);
    expect(preload).toMatch(/errorReports:\s*\{[\s\S]*?set:\s*\(on:\s*boolean\)\s*=>\s*ipcRenderer\.invoke\('errorReports:set',\s*on\)/);
    expect(types).toMatch(/get:\s*\(\)\s*=>\s*Promise<ErrorReportsState>/);
    expect(types).toMatch(/set:\s*\(on:\s*boolean\)\s*=>\s*Promise<ErrorReportsSetResult>/);
    expect(types).toContain("'native-crash'");
  });

  it('2. offers error reports on every platform, Windows included', () => {
    for (const platform of ['darwin', 'win32', 'linux', 'freebsd'] as const) expect(errorReportsAvailable(platform)).toBe(true);
  });
});


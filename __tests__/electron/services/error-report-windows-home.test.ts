import { describe, it, expect } from 'vitest';
import { toReport, type ReportFacts } from '../../../electron/services/error-reports/report';

/**
 * An error report from Windows keeps the home folder and the user name out,
 * as one from macOS does (error-report-shape.test.ts, #221). None leaves a
 * Windows build today (error-report-windows-off.test.ts); this holds the day
 * one does.
 *
 * How it fails, written before the code (2026-09-28, then 2026-12-25 when a
 * message stopped being searched and stopped leaving):
 * 1. The user name leaves in a message: `somebody@DESKTOP-1`.
 * 2 to 5. The home leaves in a message in one of its spellings: forward
 *    slashes, backslashes doubled, URL-encoded, another case.
 * 6. A file of Tars leaves with the folder it is in, which on Windows is
 *    under the user's own.
 * 7. Over-correction: a file of Tars is not known for one, whose path has
 *    backslashes or is written as a file URL, and the report says no place.
 */

const facts: ReportFacts = {
  installId: '3b1f6c2e-5d7a-4e8b-9c0d-1a2b3c4d5e6f',
  release: 'tars@1.9.1',
  app: 'C:\\Users\\somebody\\AppData\\Local\\Programs\\Tars\\resources\\app.asar',
  os: { name: 'Windows', version: '10.0.26200' },
  electron: '44.4.4',
};

/** The report of one error with this message and this frame file name. */
function reported(message: string, filename: string) {
  const report = toReport({
    exception: { values: [{
      type: 'Error', value: message, mechanism: { type: 'generic', handled: false },
      stacktrace: { frames: [{ filename, function: 'startAgent', lineno: 1, colno: 1, in_app: true }] },
    }] },
  }, facts);
  expect(report).not.toBeNull();
  expect(JSON.stringify(report)).not.toMatch(/somebody|DESKTOP|acme|AppData/i);
  return report!.exception.values[0];
}

describe('an error report from Windows', () => {
  it.each([
    ['1. the user name', 'ssh: somebody@DESKTOP-1 refused, and DESKTOP-1\\somebody has no key'],
    ['2. forward slashes', 'ENOENT: no such file C:/Users/somebody/projects/acme/notes.md'],
    ['3. doubled backslashes', 'Unexpected token in JSON at position 3: {"cwd":"C:\\\\Users\\\\somebody\\\\acme"}'],
    ['4. URL-encoded', 'GET app://-/open?path=C%3A%5CUsers%5Csomebody%5Cacme failed'],
    ['5. another case', 'EPERM: c:\\users\\SOMEBODY\\.tars\\agents.json'],
  ])('%s does not leave', (_what, message) => {
    expect(reported(message, `${facts.app}\\electron\\dist\\main.js`).value).toBe('(message not sent)');
  });

  it("6, 7. a file of Tars leaves without its folder, however it is written, and another file does not", () => {
    for (const file of [
      `${facts.app}\\electron\\dist\\main.js`,
      'file:///C:/Users/somebody/AppData/Local/Programs/Tars/resources/app.asar/electron/dist/main.js',
    ]) expect(reported('x', file).stacktrace?.frames[0].filename, file).toBe('electron/dist/main.js');
    expect(reported('x', 'C:\\Users\\somebody\\acme\\electron\\dist\\main.js').stacktrace).toBeUndefined();
  });
});

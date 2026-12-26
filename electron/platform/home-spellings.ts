/**
 * How a home folder is written where it has to be found again, to take it out
 * of a text. An error report did until 2.1.3, which sends no text at all
 * (electron/services/error-reports/allowed.ts); utils/report-path.ts does.
 *
 * A macOS or Linux home has one spelling, `/Users/somebody`. A Windows home,
 * `C:\Users\somebody`, reaches an error in several: with forward slashes (a
 * file URL, an ES module's stack frame), with its backslashes doubled (a path
 * quoted in JSON), URL-encoded. And its user name is what follows its last
 * backslash.
 */

/** The other spellings of a Windows home; none for a POSIX one. */
export function windowsHomeSpellings(home: string): string[] {
  if (!home.includes('\\')) return [];
  const forward = home.replace(/\\/g, '/');
  return [forward, home.replace(/\\/g, '\\\\'), encodeURIComponent(home), encodeURIComponent(forward)];
}

/** The user name a home ends with: its last part, after a `/` or, on Windows, a `\`. */
export function homeUserName(home: string): string {
  return home.split(home.includes('\\') ? /[\\/]/ : '/').filter(Boolean).pop() ?? '';
}

/**
 * Whether this platform's build may send error reports at all.
 *
 * Since BAC-1034 the reports go to Tars Cloud's GlitchTip, which receives
 * Windows builds too. Every platform is available, and the Settings row is
 * offered everywhere (src/lib/error-reports.ts holds the renderer's half).
 */
export function errorReportsAvailable(_platform: NodeJS.Platform = process.platform): boolean {
  return true;
}

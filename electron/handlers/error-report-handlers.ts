import { ipcMain } from 'electron';
import type { ErrorReports } from '../services/error-reports';

/** The last report's answer (2.0.4, F2), for Settings' line beside the switch: when, which kind, the HTTP status; null when none was kept. */
export function registerErrorReportHandlers(reports: Pick<ErrorReports, 'lastReport'>): void {
  ipcMain.handle('errorReports:last', () => reports.lastReport());
}

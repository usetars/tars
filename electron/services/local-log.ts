import * as path from 'path';
import { DATA_DIR } from '../constants';
import { retentionLog } from './agent-tmp';

/**
 * What Tars met that no error report carries (2.1.3): a CLI that exited at its launch, a task that never started, a
 * route's 500, a run that ended without quitting, and, while the reports are on, the IPC handler that failed. Kept on
 * this computer, where the person can read it; nothing sends it. Moved to `.1` past 256 KB.
 */
export const LOCAL_LOG = path.join(DATA_DIR, 'logs', 'tars.log');

/** One line, on the console and in the file. Never throws. */
export function logLocally(line: string): void {
  retentionLog(line, LOCAL_LOG);
}

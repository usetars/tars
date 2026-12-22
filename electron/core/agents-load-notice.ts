import { dialog, shell, type BrowserWindow } from 'electron';
import * as fs from 'fs';
import * as path from 'path';
import { agentsLoadFailure, retryAgentsLoad, takeBackupUse } from './agent-manager';

/**
 * The person told, once the main window has loaded, that Tars could not read its agents (BAC-1089). On each load while
 * it cannot: Try again reads the file again and, read, reloads the window so that every page lists the agents; Show
 * the file opens its folder and asks again; Close leaves it so, nothing saved over the file and no agent created. Once
 * a start when the backup was used in its place.
 */
export function watchAgentsLoad(win: BrowserWindow): void {
  let asking = false; // One dialog at a time: a reload while it is open queues no second one.
  win.webContents.on('did-finish-load', () => {
    if (asking) return;
    asking = true;
    void tell(win)
      .catch((err) => console.warn('[agents] the dialog could not be shown:', err))
      .finally(() => { asking = false; });
  });
}

async function tell(win: BrowserWindow): Promise<void> {
  const ask = async (message: string, detail: string, buttons: string[]) => buttons[(await dialog.showMessageBox(win, {
    type: 'warning', message, detail, buttons, defaultId: 0, cancelId: buttons.length - 1, noLink: true,
  })).response];

  let failure = agentsLoadFailure();
  while (failure && !win.isDestroyed()) {
    const answer = await ask('Tars could not read your agents', `The file ${failure.reason}. Tars will not write over it.`,
      ['Try again', 'Show the file', 'Close']);
    if (answer === 'Show the file') {
      // Moved away since: its folder still opens.
      if (fs.existsSync(failure.file)) shell.showItemInFolder(failure.file);
      else await shell.openPath(path.dirname(failure.file));
      continue;
    }
    if (answer !== 'Try again') return;
    failure = retryAgentsLoad();
    if (!failure && !win.isDestroyed()) {
      win.webContents.reload(); // Its load says whether the backup was used.
      return;
    }
  }

  const used = takeBackupUse();
  if (!used) return;
  const answer = await ask('Tars could not read your agents and used its backup. Your latest changes may be missing.', '',
    used.damaged ? ['Show the damaged file', 'Close'] : ['Close']);
  if (answer === 'Show the damaged file') shell.showItemInFolder(used.damaged!);
}

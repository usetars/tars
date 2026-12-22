import { dialog, type BrowserWindow } from 'electron';
import { agentsLoadFailure, retryAgentsLoad, type AgentsLoadFailure } from './agent-manager';

/**
 * The person told, on each load of the main window, that Tars could not read agents.json (BAC-1089): what could not be
 * read, that nothing was erased, and Try again, which reads the file again and, read, reloads the window so that every
 * page lists the agents. Close leaves it so: nothing is saved over the file and no agent can be created.
 */
export function watchAgentsLoad(win: BrowserWindow): void {
  let asking = false; // One dialog at a time: a reload while it is open queues no second one.
  win.webContents.on('did-finish-load', () => {
    if (asking || !agentsLoadFailure()) return;
    asking = true;
    void ask(win)
      .catch((err) => console.warn('[agents] the dialog could not be shown:', err))
      .finally(() => { asking = false; });
  });
}

async function ask(win: BrowserWindow): Promise<void> {
  let failure = agentsLoadFailure();
  while (failure && !win.isDestroyed()) {
    const { response } = await dialog.showMessageBox(win, {
      type: 'error', message: 'Tars could not read your agents', detail: detailOf(failure),
      buttons: ['Try again', 'Close'], defaultId: 0, cancelId: 1, noLink: true,
    });
    if (response !== 0) return;
    failure = retryAgentsLoad();
    if (!failure && !win.isDestroyed()) win.webContents.reload();
  }
}

function detailOf(failure: AgentsLoadFailure): string {
  return `The file agents.json ${failure.reason}. Nothing was erased, and Tars will not write over it.`
    + (failure.copy ? `\n\nA copy is kept here: ${failure.copy}` : '');
}

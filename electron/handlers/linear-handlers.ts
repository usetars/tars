import { host } from '../host/host';
import type { LinearProblem, LinearStatus } from '../services/linear/types';

/** Linear, for the window alone: no route of the local API and no MCP tool reaches any of it. Not connected yet. */
export function registerLinearHandlers(): void {
  const status: LinearStatus = { connected: false, signedOut: false, workspace: null, user: null, projects: [] };
  const none = async (): Promise<LinearProblem> => ({ success: false, code: 'not-connected', error: 'Linear is not connected.', at: new Date().toISOString() });

  host().handle('linear:status', async () => status);
  host().handle('linear:connect', none);
  host().handle('linear:disconnect', none);
  host().handle('linear:set-team', none);
  host().handle('linear:teams', none);
  host().handle('linear:team', none);
  host().handle('linear:issues', none);
  host().handle('linear:issue', none);
  host().handle('linear:create', none);
  host().handle('linear:update', none);
  host().handle('linear:comment', none);
  host().handle('linear:links', async () => []);
  host().handle('linear:link', none);
}

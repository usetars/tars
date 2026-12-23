import { host } from '../host/host';

/**
 * The window's channels for taking a project off Tars: projects:remove, projects:removed, and the event
 * 'projects:removed-changed'. IPC only: no route of the local API and no MCP tool reaches them.
 */
export function registerProjectsHandlers(): void {
  host().handle('projects:remove', async () => ({ success: false as const, code: 'busy' as const, error: 'This build cannot remove a project yet.' }));
  host().handle('projects:removed', async (): Promise<string[]> => []);
}

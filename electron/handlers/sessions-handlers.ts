import { host } from '../host/host';

/**
 * The window's channels for the conversations the CLIs keep of a project, read only: sessions:list and sessions:read.
 * IPC only: no route of the local API and no MCP tool reaches them, so no agent reads the user's other conversations.
 */
export function registerSessionsHandlers(): void {
  host().handle('sessions:list', async () => ({ sessions: [], total: 0, unread: [{ provider: 'claude' as const, error: 'This build does not read past sessions yet.' }] }));
  host().handle('sessions:read', async () => ({ success: false as const, code: 'not-found' as const, error: 'This build does not read past sessions yet.' }));
}

import { ipcMain } from 'electron';
import { agents, saveAgents } from '../core/agent-manager';
import { stopAgent } from '../core/agent-stop';
import { defaultMachineLinks } from '../services/machine-link';
import { broadcastToAllWindows } from '../utils/broadcast';
import { scheduleTick } from '../utils/agents-tick';

/**
 * The window's hold on linked machines (3.0.0, BAC-968 and BAC-881; services/machine-link.ts). Only the window links,
 * renames or revokes a machine: no route of the API does, since a linked machine is where an agent's code and context go.
 *
 * machineLink:list                    -> LinkedMachine[]
 * machineLink:begin(name)             -> { success: true, id, command, expiresAt } | { success: false, error, code }
 * machineLink:probe(address)          -> { success: true, fingerprint } | { success: false, error, code }
 * machineLink:inspect({ linkId, address, fingerprint }) -> { success: true, fingerprint, code } | { success: false, error, code }
 * machineLink:complete({ linkId, address, fingerprint, code }) -> { success: true, machine } | { success: false, error, code }
 * machineLink:cancel(linkId)          -> { success: boolean }
 * machineLink:rename(id, name)        -> { success: true, machine } | { success: false, error, code }
 * machineLink:agents(id)              -> { success: true, count } | { success: false, error, code }
 * machineLink:revoke(id)              -> { success: true, id, name, agents, stopped, remote, removeLine?, error? } | { success: false, error, code }
 * machineLink:changed (pushed)        -> LinkedMachine[]
 */
export function registerMachineLinkHandlers(): void {
  const links = defaultMachineLinks({
    agentsOn: (machineId) => [...agents.values()].filter((a) => a.remote?.hostId === machineId).map((a) => a.id),
    stopAgents: async (machineId) => {
      for (const agent of [...agents.values()].filter((a) => a.remote?.hostId === machineId)) {
        if (agent.status === 'stopped') continue;
        await stopAgent(agent, { by: 'you', reason: 'its machine was revoked' }, {
          save: saveAgents,
          announce: (stopped) => {
            broadcastToAllWindows('agent:status', {
              type: 'status',
              agentId: stopped.id,
              status: stopped.status,
              timestamp: stopped.lastActivity,
            });
            scheduleTick();
          },
        });
      }
    },
  });
  const publicMachine = (m: { id: string; name: string; address: string; fingerprint: string; linkedAt: string }) => ({
    id: m.id, name: m.name, address: m.address, fingerprint: m.fingerprint, linkedAt: m.linkedAt,
  });
  const publicList = () => links.list().map((m) => publicMachine(m));
  const changed = () => broadcastToAllWindows('machineLink:changed', publicList());
  const fail = (r: { error: string; code: string }) => ({ success: false as const, error: r.error, code: r.code });

  ipcMain.handle('machineLink:list', () => publicList());
  ipcMain.handle('machineLink:begin', async (_e, name: unknown) => {
    const r = await links.begin({ name });
    return r.ok ? { success: true as const, id: r.id, command: r.command, expiresAt: r.expiresAt } : fail(r);
  });
  ipcMain.handle('machineLink:probe', async (_e, address: unknown) => {
    const r = await links.probe(address);
    return r.ok ? { success: true as const, fingerprint: r.fingerprint } : fail(r);
  });
  ipcMain.handle('machineLink:inspect', async (_e, input: unknown) => {
    const asked = (input && typeof input === 'object' ? input : {}) as { linkId: unknown; address: unknown; fingerprint: unknown };
    const r = await links.inspect(asked);
    return r.ok ? { success: true as const, fingerprint: r.fingerprint, code: r.code } : fail(r);
  });
  ipcMain.handle('machineLink:complete', async (_e, input: unknown) => {
    const asked = (input && typeof input === 'object' ? input : {}) as { linkId: unknown; address: unknown; fingerprint: unknown; code: unknown };
    const r = await links.complete(asked);
    if (!r.ok) return fail(r);
    changed();
    return { success: true as const, machine: publicMachine(r.machine) };
  });
  ipcMain.handle('machineLink:cancel', (_e, linkId: unknown) => ({ success: links.cancel(linkId) }));
  ipcMain.handle('machineLink:rename', (_e, id: unknown, name: unknown) => {
    const r = links.rename(typeof id === 'string' ? id : '', name);
    if (!r.ok) return fail(r);
    changed();
    return { success: true as const, machine: publicMachine(r.machine) };
  });
  ipcMain.handle('machineLink:agents', (_e, id: unknown) => {
    if (typeof id !== 'string' || !links.get(id)) {
      return { success: false as const, error: 'No machine is linked under this id.', code: 'unknown_machine' };
    }
    return { success: true as const, count: links.countAgents(id) };
  });
  ipcMain.handle('machineLink:revoke', async (_e, id: unknown) => {
    if (typeof id !== 'string') return { success: false as const, error: 'No machine was named.', code: 'unknown_machine' };
    const r = await links.revoke(id);
    if (!r.ok) return fail(r);
    changed();
    return {
      success: true as const,
      id: r.id,
      name: r.name,
      agents: r.agents,
      stopped: r.stopped,
      remote: r.remote,
      ...(r.removeLine ? { removeLine: r.removeLine } : {}),
      ...(r.error ? { error: r.error } : {}),
    };
  });
}

import * as fs from 'fs';
import * as path from 'path';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => {
  const root = `${process.env.TMPDIR?.replace(/\/$/, '') || '/tmp'}/tars-machine-revoke-${process.pid}-${Date.now()}`;
  return {
    root,
    dir: `${root}/machines`,
    handlers: new Map<string, (...args: unknown[]) => unknown>(),
    agents: new Map<string, Record<string, unknown>>(),
    hosts: new Map<string, { fingerprint: string; hostKey: string; secret?: string }>(),
    stopCalls: [] as string[],
    stopBehavior: null as null | ((agent: Record<string, unknown>) => Promise<boolean> | boolean),
    stopInFlight: null as null | ((agentId: string) => Promise<void>),
  };
});

vi.mock('electron', () => ({
  ipcMain: { handle: (channel: string, fn: (...args: unknown[]) => unknown) => { h.handlers.set(channel, fn); } },
}));
vi.mock('../../../electron/core/agent-manager', () => ({ agents: h.agents, saveAgents: vi.fn() }));
vi.mock('../../../electron/core/agent-stop', () => ({
  stopAgent: async (agent: Record<string, unknown>) => {
    h.stopCalls.push(String(agent.id));
    if (!h.stopBehavior) throw new Error('no stop behavior set');
    return h.stopBehavior(agent);
  },
  stopsInFlightOf: async (agentId: string) => {
    if (h.stopInFlight) await h.stopInFlight(agentId);
  },
}));
vi.mock('../../../electron/utils/broadcast', () => ({ broadcastToAllWindows: vi.fn() }));
vi.mock('../../../electron/utils/agents-tick', () => ({ scheduleTick: vi.fn() }));
vi.mock('../../../electron/services/remote-agents', () => ({
  endRemoteSession: async () => ({ ended: false, host: 'workshop-pc', why: 'the host did not answer in 20 s' }),
}));
vi.mock('../../../electron/services/machine-link', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../electron/services/machine-link')>();
  const fsMod = await import('node:fs');
  fsMod.mkdirSync(h.dir, { recursive: true, mode: 0o700 });
  return {
    ...actual,
    defaultMachineLinks: (extra: Partial<import('../../../electron/services/machine-link').MachineLinkOptions> = {}) =>
      actual.createMachineLinks({
        dir: h.dir,
        transport: {
          async connect(target) {
            const host = h.hosts.get(target.address);
            if (!host) throw Object.assign(new Error('Connection refused'), { code: 'connection_lost' });
            if (target.fingerprint && target.fingerprint !== host.fingerprint) {
              throw Object.assign(new Error(`the machine answered ${host.fingerprint}, not ${target.fingerprint}`), { code: 'fingerprint_mismatch' });
            }
            return { fingerprint: host.fingerprint, hostKey: host.hostKey };
          },
          async run(target, argv) {
            const host = h.hosts.get(target.address);
            if (!host) throw Object.assign(new Error('Connection refused'), { code: 'connection_lost' });
            if (argv[0] === 'sh' && typeof argv[2] === 'string' && argv[2].includes('.secret')) {
              return { code: 0, stdout: `${host.secret ?? ''}\n`, stderr: '' };
            }
            return { code: 0, stdout: '', stderr: '' };
          },
          async close() {},
        },
        makeKey: async () => ({
          publicKey: 'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAITarsMachineKey tars-link',
          privateKey: '-----BEGIN OPENSSH PRIVATE KEY-----\nfake\n-----END OPENSSH PRIVATE KEY-----\n',
        }),
        ...extra,
      }),
  };
});

import { registerMachineLinkHandlers } from '../../../electron/handlers/machine-link-handlers';
import { decodeLinkCommand, shortCode } from '../../../electron/services/machine-link';

/**
 * Revoking a linked machine stops the agents placed on it (3.0.0, BAC-968/BAC-881; Audit's five Low notes of
 * audit-v3-link-a-machine.md). Written failures first.
 *
 * How it fails, written before the code:
 * 1. The count misses an agent at rest on the machine, or counts an agent on another machine or on this computer.
 * 2. Revoking reports more agents stopped than it actually stopped (an already stopped agent counted as stopped).
 * 3. A stop that fails, leaving the session on the machine in stopProcesses.kept, is swallowed and the machine is
 *    deleted locally anyway. The first call must name each agent it could not stop and why, and delete nothing.
 * 4. A stop that throws is swallowed the same way.
 * 5. Revoking anyway (anyway: true) does not revoke on Tars's side, does not say which agents may still run there,
 *    claims the key line may still be on the machine when it was removed, or omits it when it could not be removed.
 * 6. A stop of an agent already going on is not waited for, or the agent whose remote session is kept is passed over
 *    silently and the machine is revoked without naming it.
 * 7. A stop that returned false and kept its session on the machine is passed over silently.
 */

function invoke(channel: string, ...args: unknown[]): Promise<any> {
  const fn = h.handlers.get(channel);
  if (!fn) throw new Error(`no handler registered for ${channel}`);
  return Promise.resolve(fn({}, ...args));
}

function place(id: string, name: string, status: string, remote?: { hostId: string; folder: string }): Record<string, unknown> {
  const agent = { id, name, status, remote };
  h.agents.set(id, agent);
  return agent;
}

async function linkMachine(name: string, address: string): Promise<string> {
  const begin = await invoke('machineLink:begin', name);
  expect(begin).toMatchObject({ success: true });
  const script = decodeLinkCommand(begin.command);
  const secret = /SECRET='([^']+)'/.exec(script)?.[1];
  const id = /LINK_ID='([^']+)'/.exec(script)?.[1];
  if (!secret || !id) throw new Error('the link script does not hold its values');
  const host = { fingerprint: 'SHA256:machinefingerprint', hostKey: `${address} ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIHostKey`, secret };
  h.hosts.set(address, host);
  expect(await invoke('machineLink:inspect', { linkId: id, address, fingerprint: host.fingerprint })).toMatchObject({ success: true });
  expect(await invoke('machineLink:complete', { linkId: id, address, fingerprint: host.fingerprint, code: shortCode(secret) })).toMatchObject({ success: true });
  return id;
}

beforeAll(() => {
  registerMachineLinkHandlers();
});

afterEach(async () => {
  h.agents.clear();
  h.stopCalls = [];
  h.stopBehavior = null;
  h.stopInFlight = null;
  const listed = await invoke('machineLink:list');
  for (const m of listed ?? []) await invoke('machineLink:revoke', m.id, { anyway: true });
  h.hosts.clear();
});

afterAll(() => fs.rmSync(h.root, { recursive: true, force: true }));

describe('agents on a linked machine', () => {
  it('1. counts every agent placed on the machine, working or at rest, and no other', async () => {
    const id = await linkMachine('workshop-pc', 'agent@buildbox');
    const remote = { hostId: id, folder: '/home/agent/tars/p' };
    place('a1', 'Running', 'running', remote);
    place('a2', 'Stopped', 'stopped', remote);
    place('b1', 'Elsewhere', 'running', { hostId: 'm-other', folder: '/home/agent/tars/p' });
    place('c1', 'Here', 'running');
    expect(await invoke('machineLink:agents', id)).toEqual({ success: true, count: 2 });
  });

  it('2. revoking stops every agent there and reports only the agents it actually stopped', async () => {
    const id = await linkMachine('workshop-pc', 'agent@buildbox');
    const remote = { hostId: id, folder: '/home/agent/tars/p' };
    place('a1', 'Running', 'running', remote);
    place('a2', 'Stopped', 'stopped', remote);
    place('a3', 'Waiting', 'waiting', remote);
    h.stopBehavior = async (agent) => { agent.status = 'stopped'; return true; };
    const r = await invoke('machineLink:revoke', id);
    expect(r).toMatchObject({ success: true, id, agents: 3, stopped: 2, remote: 'removed' });
    expect(h.stopCalls.sort()).toEqual(['a1', 'a3']);
    expect(await invoke('machineLink:list')).toEqual([]);
  });

  it('3. a stop that fails is named on the first call and blocks revocation; anyway revokes and says who may still run there', async () => {
    const id = await linkMachine('workshop-pc', 'agent@buildbox');
    const remote = { hostId: id, folder: '/home/agent/tars/p' };
    place('a1', 'Running', 'running', remote);
    place('a2', 'Builder', 'running', remote);
    place('a3', 'Stopped', 'stopped', remote);
    const kept = "its CLI's session on workshop-pc goes on there: the host did not answer in 20 s. End it on that host with ~/.tars-remote/bin/tars-remote stop a2";
    h.stopBehavior = async (agent) => {
      agent.status = 'stopped';
      if (agent.id === 'a2') agent.stopProcesses = { ended: [], kept: [kept], containers: [] };
      return true;
    };
    const first = await invoke('machineLink:revoke', id);
    expect(first).toMatchObject({ success: false, code: 'stop_failed' });
    expect(first.failed).toEqual([{ id: 'a2', name: 'Builder', why: 'the host did not answer in 20 s' }]);
    expect(first.error).toContain('Builder');
    expect(first.error).toContain('the host did not answer in 20 s');
    expect(first.error).toMatch(/not revoked/i);
    expect(await invoke('machineLink:list')).toHaveLength(1);
    expect(fs.existsSync(path.join(h.dir, id))).toBe(true);

    const again = await invoke('machineLink:revoke', id, { anyway: true });
    expect(again).toMatchObject({ success: true, id, agents: 3, stopped: 0, remote: 'removed' });
    expect(again.failed).toEqual([{ id: 'a2', name: 'Builder', why: 'the host did not answer in 20 s' }]);
    expect(again.warning).toContain('Builder');
    expect(again.warning).toMatch(/may still run/i);
    expect(again.warning).not.toMatch(/key line may still be on that machine/i);
    expect(await invoke('machineLink:list')).toEqual([]);
    expect(fs.existsSync(path.join(h.dir, id))).toBe(false);
  });

  it('4. a stop that throws is caught, named with its reason, and blocks revocation until anyway', async () => {
    const id = await linkMachine('workshop-pc', 'agent@buildbox');
    place('a1', 'Worker', 'running', { hostId: id, folder: '/home/agent/tars/p' });
    h.stopBehavior = () => { throw new Error('the terminal would not end'); };
    const first = await invoke('machineLink:revoke', id);
    expect(first).toMatchObject({ success: false, code: 'stop_failed' });
    expect(first.failed).toEqual([{ id: 'a1', name: 'Worker', why: 'the terminal would not end' }]);
    expect(first.error).toContain('Worker');
    expect(first.error).toContain('the terminal would not end');
    expect(await invoke('machineLink:list')).toHaveLength(1);

    const again = await invoke('machineLink:revoke', id, { anyway: true });
    expect(again).toMatchObject({ success: true, id, remote: 'removed' });
    expect(again.warning).toContain('Worker');
    expect(again.warning).toMatch(/may still run/i);
    expect(again.warning).not.toMatch(/key line may still be on that machine/i);
    expect(await invoke('machineLink:list')).toEqual([]);
  });

  it('5. revoking anyway on a machine that does not answer says which agents may still run there and that the key line may still be on it', async () => {
    const id = await linkMachine('workshop-pc', 'agent@buildbox');
    place('a1', 'Builder', 'running', { hostId: id, folder: '/home/agent/tars/p' });
    h.stopBehavior = () => { throw new Error('the terminal would not end'); };
    h.hosts.delete('agent@buildbox');
    const again = await invoke('machineLink:revoke', id, { anyway: true });
    expect(again).toMatchObject({ success: true, id, remote: 'left' });
    expect(again.failed).toEqual([{ id: 'a1', name: 'Builder', why: 'the terminal would not end' }]);
    expect(again.warning).toContain('Builder');
    expect(again.warning).toMatch(/may still run/i);
    expect(again.warning).toMatch(/key line may still be on that machine/i);
    expect(typeof again.removeLine).toBe('string');
    expect(await invoke('machineLink:list')).toEqual([]);
  });

  it('6. waits for a stop already going on, and names the agent when its session is kept', async () => {
    const id = await linkMachine('workshop-pc', 'agent@buildbox');
    const remote = { hostId: id, folder: '/home/agent/tars/p' };
    const agent = place('a1', 'Builder', 'stopped', remote);
    const kept = "its CLI's session on workshop-pc goes on there: the host did not answer in 20 s. End it on that host with ~/.tars-remote/bin/tars-remote stop a1";
    h.stopInFlight = async (agentId) => {
      if (agentId !== 'a1') return;
      await new Promise((r) => setTimeout(r, 10));
      agent.stopProcesses = { ended: [], kept: [kept], containers: [] };
    };
    const r = await invoke('machineLink:revoke', id);
    expect(r).toMatchObject({ success: false, code: 'stop_failed' });
    expect(r.failed).toEqual([{ id: 'a1', name: 'Builder', why: 'the host did not answer in 20 s' }]);
    expect(r.error).toContain('Builder');
    expect(r.error).toMatch(/not revoked/i);
    expect(await invoke('machineLink:list')).toHaveLength(1);
    expect(fs.existsSync(path.join(h.dir, id))).toBe(true);
  });

  it('7. names an agent whose stop returned false and kept its session on the machine', async () => {
    const id = await linkMachine('workshop-pc', 'agent@buildbox');
    const remote = { hostId: id, folder: '/home/agent/tars/p' };
    const agent = place('a1', 'Builder', 'running', remote);
    const kept = "its CLI's session on workshop-pc goes on there: the host did not answer in 20 s. End it on that host with ~/.tars-remote/bin/tars-remote stop a1";
    h.stopBehavior = (a) => {
      a.status = 'stopped';
      return false;
    };
    h.stopInFlight = async (agentId) => {
      if (agentId !== 'a1') return;
      await new Promise((r) => setTimeout(r, 10));
      agent.stopProcesses = { ended: [], kept: [kept], containers: [] };
    };
    const r = await invoke('machineLink:revoke', id);
    expect(r).toMatchObject({ success: false, code: 'stop_failed' });
    expect(r.failed).toEqual([{ id: 'a1', name: 'Builder', why: 'the host did not answer in 20 s' }]);
    expect(r.error).toMatch(/not revoked/i);
    expect(await invoke('machineLink:list')).toHaveLength(1);
    expect(fs.existsSync(path.join(h.dir, id))).toBe(true);
  });
});

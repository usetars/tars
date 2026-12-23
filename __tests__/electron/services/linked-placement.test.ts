import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { spawnSync } from 'child_process';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('electron', () => ({ app: { isPackaged: false, getAppPath: () => process.cwd() } }));

import { allRemoteHosts, linkedRemoteHost, remoteHostById } from '../../../electron/services/placement-hosts';
import { defaultMachineLinks, decodeLinkCommand, shortCode, type MachineTransport, type MachineTarget } from '../../../electron/services/machine-link';
import { remoteHosts } from '../../../electron/services/remote-hosts';
import { privatePath } from '../../../electron/constants';
import { parseAgentRemote, sshArgv } from '../../../electron/core/remote-launch';
import { endRemoteSession, prepareRemoteProject, remoteLaunchFor, remoteTerminal } from '../../../electron/services/remote-agents';

/**
 * Agents on a linked machine (3.0.0, BAC-968/BAC-881): the bridge between linked machines (services/machine-link.ts)
 * and where an agent runs (services/remote-agents.ts). Written failures first.
 *
 * How it fails, written before the code:
 * 1. linkedRemoteHost does not give the machine's own key, known-hosts file and work folder, or sends root to
 *    /home/root/tars instead of /root/tars.
 * 2. A launch on a linked machine reads the user's ~/.ssh/config, id_* or known_hosts instead of the machine's key and
 *    pinned known hosts.
 * 3. A machine linked after Tars started is not seen by allRemoteHosts or remoteHostById.
 * 4. An unknown or revoked machine is launched anyway, or the refusal has no sentence saying why.
 * 5. A linked machine whose fingerprint changed is launched: preparation must refuse it before any terminal starts.
 * 6. An account whose home is not /home/<account> (or /root for root) is prepared under a folder it does not have.
 * 7. An old remote host (remote-hosts.json) loses its ssh config, or gains a -i/-F it never had.
 * 8. Ending an agent's session on a linked machine does not use the machine's own key, or keeps the sandbox ssh config.
 */

interface FakeHost {
  address: string;
  fingerprint: string;
  hostKey: string;
  secret?: string;
  reachable: boolean;
}

let tmp: string;
let dir: string;
let bin: string;
let sshLog: string;
let hosts: Map<string, FakeHost>;
let connectCalls: MachineTarget[];
let runCalls: { target: MachineTarget; argv: string[] }[];
const pathBefore = process.env.PATH;

const transport: MachineTransport = {
  async connect(target) {
    connectCalls.push(target);
    const h = hosts.get(target.address);
    if (!h || !h.reachable) throw Object.assign(new Error('Connection refused'), { code: 'connection_lost' });
    if (target.fingerprint && target.fingerprint !== h.fingerprint) {
      throw Object.assign(new Error(`the machine answered ${h.fingerprint}, not ${target.fingerprint}`), { code: 'fingerprint_mismatch' });
    }
    return { fingerprint: h.fingerprint, hostKey: h.hostKey };
  },
  async run(target, argv) {
    runCalls.push({ target, argv });
    const h = hosts.get(target.address);
    if (!h || !h.reachable) throw Object.assign(new Error('Connection refused'), { code: 'connection_lost' });
    if (argv[0] === 'sh' && typeof argv[2] === 'string' && argv[2].includes('.secret')) {
      return { code: 0, stdout: `${h.secret ?? ''}\n`, stderr: '' };
    }
    return { code: 0, stdout: '', stderr: '' };
  },
  async close() {},
};

const makeKey = async () => ({
  publicKey: 'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAITarsMachineKey tars-link',
  privateKey: '-----BEGIN OPENSSH PRIVATE KEY-----\nfake\n-----END OPENSSH PRIVATE KEY-----\n',
});

function sshStub(): void {
  bin = fs.mkdtempSync(path.join(tmp, 'bin-'));
  sshLog = path.join(bin, 'ssh.args');
  fs.writeFileSync(path.join(bin, 'ssh'), [
    '#!/bin/sh',
    `printf '%s\\n' "$@" >> '${sshLog}'`,
    `echo --- >> '${sshLog}'`,
    'for a in "$@"; do last="$a"; done',
    'case "$last" in',
    `  'sh -s') cat > '${sshLog}.stdin'; printf '%s\\n' "\${FAKE_SSH_OUT:-TARS_PROJECT=missing}" ;;`,
    `  'printf %s "$HOME"') printf '%s\\n' "\${FAKE_SSH_HOME:-/home/agent}" ;;`,
    'esac',
    'exit "${FAKE_SSH_EXIT:-0}"',
    '',
  ].join('\n'), { mode: 0o755 });
  process.env.PATH = `${bin}:${pathBefore}`;
}

async function linkMachine(name: string, address: string, opts: { fingerprint?: string } = {}) {
  const links = defaultMachineLinks();
  const b = await links.begin({ name });
  if (!b.ok) throw new Error(b.error);
  const script = decodeLinkCommand(b.command);
  const secret = /SECRET='([^']+)'/.exec(script)?.[1];
  const id = /LINK_ID='([^']+)'/.exec(script)?.[1];
  if (!secret || !id) throw new Error('the link script does not hold its values');
  const normalized = address.replace(/\[([^\]]+)\]/, '$1');
  const host: FakeHost = {
    address: normalized,
    fingerprint: opts.fingerprint ?? 'SHA256:machinefingerprint',
    hostKey: `${normalized} ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIHostKey`,
    secret,
    reachable: true,
  };
  hosts.set(normalized, host);
  expect(await links.inspect({ linkId: id, address, fingerprint: host.fingerprint })).toMatchObject({ ok: true });
  const done = await links.complete({ linkId: id, address, fingerprint: host.fingerprint, code: shortCode(secret) });
  expect(done).toMatchObject({ ok: true });
  const record = links.get(id)!;
  return { id, host, record };
}

function gitProject(name: string): string {
  const p = path.join(tmp, name);
  fs.mkdirSync(p, { recursive: true });
  const env = {
    ...process.env, GIT_CONFIG_NOSYSTEM: '1', GIT_TERMINAL_PROMPT: '0',
    GIT_AUTHOR_NAME: 'Tars test', GIT_AUTHOR_EMAIL: 'test@example.invalid',
    GIT_COMMITTER_NAME: 'Tars test', GIT_COMMITTER_EMAIL: 'test@example.invalid',
  };
  for (const args of [['init', '-q', '-b', 'main'], ['add', 'README.md'], ['commit', '-q', '-m', 'first']]) {
    if (args[0] === 'add') fs.writeFileSync(path.join(p, 'README.md'), 'project-a\n');
    const r = spawnSync('git', ['-C', p, ...args], { encoding: 'utf8', env });
    if (r.status !== 0) throw new Error(`git ${args.join(' ')}: ${r.stderr}`);
  }
  return p;
}

beforeAll(() => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'linked-placement-'));
  dir = privatePath('machines');
  defaultMachineLinks({ dir, transport, makeKey });
});

beforeEach(() => {
  hosts = new Map();
  connectCalls = [];
  runCalls = [];
  sshStub();
});

afterEach(async () => {
  process.env.PATH = pathBefore;
  delete process.env.DOROTHY_E2E;
  delete process.env.DOROTHY_E2E_SSH_CONFIG;
  delete process.env.FAKE_SSH_HOME;
  delete process.env.FAKE_SSH_OUT;
  delete process.env.FAKE_SSH_EXIT;
  remoteHosts().remove('old-1');
  const links = defaultMachineLinks();
  for (const m of links.list()) await links.revoke(m.id, { anyway: true });
  fs.rmSync(bin, { recursive: true, force: true });
});

afterAll(() => {
  fs.rmSync(tmp, { recursive: true, force: true });
  fs.rmSync(dir, { recursive: true, force: true });
});

describe('the bridge from a linked machine to a host', () => {
  it('1. gives the machine\'s own key, known-hosts file and work folder, with /root/tars for root', () => {
    const base = { fingerprint: 'SHA256:x', keyFile: '/k/id_ed25519', knownHostsFile: '/k/known_hosts', linkedAt: '2026-12-22T00:00:00.000Z' };
    expect(linkedRemoteHost({ id: 'm-1', name: 'Workshop', address: 'agent@buildbox', ...base })).toEqual({
      id: 'm-1', name: 'Workshop', sshTarget: 'agent@buildbox', workRoot: '/home/agent/tars',
      keyFile: '/k/id_ed25519', knownHostsFile: '/k/known_hosts',
    });
    expect(linkedRemoteHost({ id: 'm-2', name: 'Root box', address: 'root@buildbox', ...base }).workRoot).toBe('/root/tars');
    expect(linkedRemoteHost({ id: 'm-3', name: 'Bare box', address: 'buildbox', ...base }).workRoot)
      .toBe(`/home/${os.userInfo().username}/tars`);
  });

  it('2. a launch on a linked machine uses the machine\'s key and pinned known hosts, never the user\'s ssh config or keys', async () => {
    process.env.DOROTHY_E2E = '1';
    process.env.DOROTHY_E2E_SSH_CONFIG = path.join(tmp, 'sandbox-ssh-config');
    const { id, record } = await linkMachine('workshop-pc', 'agent@buildbox');
    const host = remoteHostById(id)!;
    expect(host.keyFile).toBe(record.keyFile);
    const term = remoteTerminal({ host, agentId: 'a1', folder: `${host.workRoot}/p`, ports: [41000], apiPort: 31415 }, 'claude', {});
    const line = term.args[1];
    expect(line).toContain(`'-i' '${record.keyFile}'`);
    expect(line).toContain(`UserKnownHostsFile="${record.knownHostsFile}"`);
    expect(line).toContain("'IdentitiesOnly=yes'");
    expect(line).toContain("'IdentityAgent=none'");
    expect(line).toContain("'-F' '/dev/null'");
    expect(line).not.toContain(process.env.DOROTHY_E2E_SSH_CONFIG);
    expect(line).not.toContain('~/.ssh/config');
    expect(line).not.toContain('~/.ssh/id_');
    expect(line).not.toContain('~/.ssh/known_hosts');
    fs.rmSync(term.prepFile, { force: true });

    const project = gitProject('proj-launch');
    const prepared = await prepareRemoteProject({ host, agentId: 'a1', folder: `${host.workRoot}/proj-launch`, projectPath: project, who: 'Remote One' });
    expect(prepared).toMatchObject({ ok: true });
    const args = fs.readFileSync(sshLog, 'utf8');
    expect(args).toContain(record.keyFile);
    expect(args).toContain('IdentitiesOnly=yes');
    expect(args).toContain('IdentityAgent=none');
    expect(args).toContain('/dev/null');
    expect(args).toContain('agent@buildbox');
    expect(args).not.toContain(process.env.DOROTHY_E2E_SSH_CONFIG);
  });

  it('3. sees a machine linked after the start at once, and places an agent under its work root', async () => {
    const before = allRemoteHosts().map((h) => h.id);
    const { id } = await linkMachine('workshop-pc', 'agent@buildbox');
    expect(before).not.toContain(id);
    expect(allRemoteHosts().map((h) => h.id)).toContain(id);
    expect(remoteHostById(id)).toMatchObject({ id, name: 'workshop-pc', sshTarget: 'agent@buildbox', workRoot: '/home/agent/tars' });
    expect(parseAgentRemote({ hostId: id }, allRemoteHosts(), '/home/agent/work/myproj')).toEqual({
      ok: true, remote: { hostId: id, folder: '/home/agent/tars/myproj' },
    });
    expect(parseAgentRemote({ hostId: 'm-0000000000000000' }, allRemoteHosts(), '/home/agent/work/myproj'))
      .toMatchObject({ ok: false, code: 'unknown_host' });
    const launch = remoteLaunchFor(
      { id: 'a1', name: 'Placed', remote: { hostId: id, folder: '/home/agent/tars/myproj' } },
      { providerId: 'claude', leads: false },
    );
    expect(launch).toMatchObject({ ok: true, launch: { folder: '/home/agent/tars/myproj' } });
  });

  it('4. refuses an agent placed on a missing or revoked machine with a sentence saying why', async () => {
    const missing = remoteLaunchFor(
      { id: 'a1', name: 'Placed', remote: { hostId: 'm-0000000000000000', folder: '/home/agent/tars/p' } },
      { providerId: 'claude', leads: false },
    );
    expect(missing).toMatchObject({ ok: false, status: 409, code: 'remote_host_gone' });
    expect(missing && !missing.ok && missing.error).toMatch(/Placed.*no longer has.*m-0000000000000000/i);

    const { id, record } = await linkMachine('workshop-pc', 'agent@buildbox');
    expect(remoteHostById(id)).toBeDefined();
    const r = await defaultMachineLinks().revoke(id);
    expect(r).toMatchObject({ ok: true, remote: 'removed' });
    expect(remoteHostById(id)).toBeUndefined();
    expect(allRemoteHosts().map((h) => h.id)).not.toContain(id);
    expect(fs.existsSync(record.keyFile)).toBe(false);
    expect(fs.existsSync(record.knownHostsFile)).toBe(false);
    expect(fs.existsSync(path.join(dir, id))).toBe(false);
    const gone = remoteLaunchFor(
      { id: 'a1', name: 'Placed', remote: { hostId: id, folder: '/home/agent/tars/p' } },
      { providerId: 'claude', leads: false },
    );
    expect(gone).toMatchObject({ ok: false, status: 409, code: 'remote_host_gone' });
    expect(gone && !gone.ok && gone.error).toMatch(/no longer has/i);
  });

  it('5. refuses a launch when the machine answers another fingerprint than the pinned one, before any terminal starts', async () => {
    const { id, host } = await linkMachine('workshop-pc', 'agent@buildbox');
    const placed = remoteHostById(id)!;
    const project = gitProject('proj-fingerprint');
    fs.rmSync(sshLog, { force: true });
    host.fingerprint = 'SHA256:otherfingerprint';
    const r = await prepareRemoteProject({ host: placed, agentId: 'a1', folder: `${placed.workRoot}/proj-fingerprint`, projectPath: project, who: 'Remote One' });
    expect(r).toMatchObject({ ok: false, code: 'fingerprint_mismatch' });
    expect(r.ok === false && r.error).toMatch(/different fingerprint/i);
    expect(r.ok === false && r.error).toContain('SHA256:machinefingerprint');
    expect(fs.existsSync(sshLog)).toBe(false);
  });

  it('6. refuses a linked machine whose account home is not /home/<account> (or /root), with a clear sentence', async () => {
    const { id } = await linkMachine('workshop-pc', 'agent@buildbox');
    const host = remoteHostById(id)!;
    const project = gitProject('proj-home');
    process.env.FAKE_SSH_HOME = '/srv/agent';
    const wrong = await prepareRemoteProject({ host, agentId: 'a1', folder: `${host.workRoot}/proj-home`, projectPath: project, who: 'Remote One' });
    expect(wrong).toMatchObject({ ok: false, code: 'remote_home_unknown' });
    expect(wrong.ok === false && wrong.error).toMatch(/\/srv\/agent/);
    expect(wrong.ok === false && wrong.error).toMatch(/\/home\/agent/);

    process.env.FAKE_SSH_HOME = '/home/agent';
    expect(await prepareRemoteProject({ host, agentId: 'a1', folder: `${host.workRoot}/proj-home`, projectPath: project, who: 'Remote One' }))
      .toMatchObject({ ok: true });

    const root = await linkMachine('root-box', 'root@rootbox');
    const rootHost = remoteHostById(root.id)!;
    expect(rootHost.workRoot).toBe('/root/tars');
    process.env.FAKE_SSH_HOME = '/root';
    expect(await prepareRemoteProject({ host: rootHost, agentId: 'a2', folder: '/root/tars/proj-home', projectPath: project, who: 'Remote Two' }))
      .toMatchObject({ ok: true });
  });

  it('7. an old remote host keeps its ssh config, no -i/-F, and its placement and messages', async () => {
    remoteHosts().set({ id: 'old-1', name: 'Old host', sshTarget: 'oldbox', workRoot: '/srv/old' });
    expect(remoteHostById('old-1')).toMatchObject({ id: 'old-1', sshTarget: 'oldbox', workRoot: '/srv/old' });
    expect(allRemoteHosts().map((h) => h.id)).toContain('old-1');
    const argv = sshArgv({ sshTarget: 'oldbox' }, { apiPort: 31415, tty: false, command: 'true' });
    expect(argv).not.toContain('-i');
    expect(argv).not.toContain('-F');
    expect(argv.join(' ')).not.toContain('IdentitiesOnly');
    process.env.DOROTHY_E2E = '1';
    process.env.DOROTHY_E2E_SSH_CONFIG = path.join(tmp, 'sandbox-ssh-config');
    const term = remoteTerminal({ host: remoteHostById('old-1')!, agentId: 'a1', folder: '/srv/old/p', ports: [41000], apiPort: 31415 }, 'claude', {});
    expect(term.args[1]).toContain(`'-F' '${process.env.DOROTHY_E2E_SSH_CONFIG}'`);
    fs.rmSync(term.prepFile, { force: true });
    expect(parseAgentRemote({ hostId: 'old-1' }, allRemoteHosts(), '/srv/old/myproj')).toEqual({
      ok: true, remote: { hostId: 'old-1', folder: '/srv/old/myproj' },
    });
  });

  it('8. ending an agent\'s session on a linked machine uses the machine\'s own key and skips the sandbox ssh config', async () => {
    process.env.DOROTHY_E2E = '1';
    process.env.DOROTHY_E2E_SSH_CONFIG = path.join(tmp, 'sandbox-ssh-config');
    const { id, record } = await linkMachine('workshop-pc', 'agent@buildbox');
    const r = await endRemoteSession({ id: 'a1', remote: { hostId: id, folder: '/home/agent/tars/p' } });
    expect(r).toEqual({ ended: true, host: 'workshop-pc' });
    const args = fs.readFileSync(sshLog, 'utf8');
    expect(args).toContain(record.keyFile);
    expect(args).toContain('/dev/null');
    expect(args).not.toContain(process.env.DOROTHY_E2E_SSH_CONFIG);
    expect(args).toContain('agent@buildbox');
    expect(args).toMatch(/tars-remote 'stop' 'a1'/);
  });
});

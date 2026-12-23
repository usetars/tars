import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { spawnSync } from 'child_process';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  createMachineLinks, decodeLinkCommand, formatCode, shortCode, sshTransport, LINK_TTL_MS,
  type MachineTransport, type MachineTarget,
} from '../../../electron/services/machine-link';

const held = vi.hoisted(() => ({ calls: [] as { file: string; args: string[] }[] }));
vi.mock('../../../electron/core/held-exec', () => ({
  execFileHeldAsync: async (file: string, args: readonly string[] = []) => {
    held.calls.push({ file, args: [...args] });
    return { stdout: '', stderr: '' };
  },
  execFileHeld: () => { throw new Error('not used in these tests'); },
  execHeldAsync: () => { throw new Error('not used in these tests'); },
}));

/**
 * Linking a Linux machine to Tars (3.0.0, BAC-968/BAC-881). Written failures first.
 *
 * How it fails, written before the code:
 * 1. A line used twice still completes, or is accepted after Tars forgot it.
 * 2. An expired line still works, or its key stays in ~/.tars-private.
 * 3. A cancelled line still works, or its key stays.
 * 4. A machine answering with a wrong fingerprint is trusted, or a linked machine whose fingerprint changes is not
 *    refused with a sentence the user can read.
 * 5. The pasted line writes anything on a system that is not Linux.
 * 6. A connection cut in the middle leaves a half-linked machine or burns the line; retrying completes.
 * 7. Revoking while an agent works there does not stop it, or does not remove the key on both sides.
 * 8. Revoking while the machine is away fails on our side, or leaves no line that clears it there.
 * 9. Two machines may carry the same name.
 * 10. An address or a name holding a quote, a space, a dash first or a line break reaches ssh or a file.
 * 11. The three-method interface (connect, run, close) does not carry the linked machine's key and pinned fingerprint.
 * 12. The code is printed in one run of eight, or a code typed with the space the machine shows, without it or in
 *     another case does not complete.
 * 13. A machine with agents is revoked without stopping them when no stop is attached.
 */

let tmp: string;
let dir: string;
let hostsRoot: string;

interface FakeHost {
  address: string;
  home: string;
  fingerprint: string;
  hostKey: string;
  reachable: boolean;
  failOn?: (argv: string[]) => boolean;
}

let hosts: Map<string, FakeHost>;
let connectCalls: MachineTarget[];
let closeCalls: string[];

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
  async run(target, argv, input) {
    const h = hosts.get(target.address);
    if (!h || !h.reachable) throw Object.assign(new Error('Connection refused'), { code: 'connection_lost' });
    if (h.failOn?.(argv)) throw Object.assign(new Error('Connection reset by peer'), { code: 'connection_lost' });
    const r = spawnSync(argv[0], argv.slice(1), {
      encoding: 'utf8', input, env: { ...process.env, HOME: h.home },
    });
    if (r.error) throw r.error;
    return { code: r.status ?? 1, stdout: r.stdout, stderr: r.stderr };
  },
  async close(target) {
    closeCalls.push(target.address);
  },
};

const makeKey = async () => ({
  publicKey: 'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAITarsMachineKey tars-link',
  privateKey: '-----BEGIN OPENSSH PRIVATE KEY-----\nfake\n-----END OPENSSH PRIVATE KEY-----\n',
});

function makeHost(address: string, opts: { fingerprint?: string } = {}): FakeHost {
  const home = fs.mkdtempSync(path.join(hostsRoot, 'home-'));
  fs.mkdirSync(path.join(home, '.ssh'), { recursive: true, mode: 0o700 });
  fs.mkdirSync(path.join(home, '.tars-link'), { recursive: true, mode: 0o700 });
  const host: FakeHost = {
    address, home, reachable: true,
    fingerprint: opts.fingerprint ?? 'SHA256:machinefingerprint',
    hostKey: `${address} ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIHostKey`,
  };
  hosts.set(address, host);
  return host;
}

function stubs(uname: string): string {
  const bin = fs.mkdtempSync(path.join(tmp, 'stubs-'));
  const put = (name: string, body: string) => fs.writeFileSync(path.join(bin, name), `#!/bin/sh\n${body}\n`, { mode: 0o755 });
  put('uname', `echo ${uname}`);
  put('id', 'echo agent');
  put('hostname', 'echo buildbox');
  put('date', 'echo 20261222180000Z');
  put('ssh-keygen', 'echo "256 SHA256:machinekey (ED25519)"');
  return bin;
}

function engine(extra: Partial<Parameters<typeof createMachineLinks>[0]> = {}) {
  return createMachineLinks({ dir, transport, makeKey, ...extra });
}

async function beginFor(links: ReturnType<typeof engine>, name: string) {
  const b = await links.begin({ name });
  expect(b.ok).toBe(true);
  if (!b.ok) throw new Error(b.error);
  const script = decodeLinkCommand(b.command);
  const pub = /PUBKEY='([^']+)'/.exec(script)?.[1];
  const secret = /SECRET='([^']+)'/.exec(script)?.[1];
  const id = /LINK_ID='([^']+)'/.exec(script)?.[1];
  if (!pub || !secret || !id) throw new Error(`the script does not hold its values:\n${script}`);
  return { ...b, script, pub, secret, id };
}

function plant(host: FakeHost, link: { id: string; pub: string; secret: string }) {
  fs.writeFileSync(
    path.join(host.home, '.ssh', 'authorized_keys'),
    `restrict,pty,port-forwarding,expiry-time="20261222180000Z" ${link.pub} tars-link-${link.id}\n`,
    { mode: 0o600 },
  );
  fs.writeFileSync(path.join(host.home, '.tars-link', `${link.id}.secret`), `${link.secret}\n`, { mode: 0o600 });
}

async function linkMachine(links: ReturnType<typeof engine>, name: string, address: string) {
  const link = await beginFor(links, name);
  const host = makeHost(address);
  plant(host, link);
  const probe = await links.probe(address);
  expect(probe).toMatchObject({ ok: true, fingerprint: host.fingerprint });
  const seen = await links.inspect({ linkId: link.id, address, fingerprint: host.fingerprint });
  expect(seen).toMatchObject({ ok: true, fingerprint: host.fingerprint, code: shortCode(link.secret) });
  const done = await links.complete({ linkId: link.id, address, fingerprint: host.fingerprint, code: shortCode(link.secret) });
  expect(done).toMatchObject({ ok: true });
  return { link, host, done };
}

beforeEach(() => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'machine-link-'));
  dir = path.join(tmp, 'private');
  hostsRoot = path.join(tmp, 'hosts');
  fs.mkdirSync(hostsRoot, { recursive: true });
  hosts = new Map();
  connectCalls = [];
  closeCalls = [];
});
afterEach(() => fs.rmSync(tmp, { recursive: true, force: true }));

describe('the line to copy', () => {
  it('1. is a base64 script that holds the public key and one-time secret, and writes nothing on a system that is not Linux', async () => {
    const links = engine();
    const link = await beginFor(links, 'workshop-pc');
    expect(link.command).toMatch(/^sh -c "\$\(echo [A-Za-z0-9+/=]+ \| base64 -d\)"$/);
    expect(link.script).toContain("if [ \"$(uname -s)\" != \"Linux\" ]");
    expect(link.script).toContain(`PUBKEY='${link.pub}'`);
    expect(link.script).toContain(`SECRET='${link.secret}'`);
    expect(link.script).toContain('restrict,pty,port-forwarding');
    expect(link.script).toContain('expiry-time=');
    expect(link.script).toContain('chmod 600');

    const host = makeHost('agent@buildbox');
    const scriptFile = path.join(tmp, 'link.sh');
    fs.writeFileSync(scriptFile, link.script, { mode: 0o700 });
    const r = spawnSync('sh', [scriptFile], {
      encoding: 'utf8',
      env: { ...process.env, HOME: host.home, PATH: `${stubs('Darwin')}:${process.env.PATH}` },
    });
    expect(r.status).not.toBe(0);
    expect(r.stderr).toMatch(/Linux/);
    expect(fs.existsSync(path.join(host.home, '.ssh', 'authorized_keys'))).toBe(false);
    expect(fs.readdirSync(path.join(host.home, '.tars-link'))).toEqual([]);
  });

  it('2. on Linux writes the key with an expiry and the secret at 0600, then prints the address, code and fingerprint', async () => {
    const links = engine();
    const link = await beginFor(links, 'workshop-pc');
    const host = makeHost('agent@buildbox');
    const scriptFile = path.join(tmp, 'link.sh');
    fs.writeFileSync(scriptFile, link.script, { mode: 0o700 });
    const r = spawnSync('sh', [scriptFile], {
      encoding: 'utf8',
      env: { ...process.env, HOME: host.home, PATH: `${stubs('Linux')}:${process.env.PATH}` },
    });
    expect(r.status, r.stderr).toBe(0);
    expect(r.stdout).toContain('agent@buildbox');
    expect(r.stdout).toContain(`code: ${formatCode(shortCode(link.secret))}`);
    expect(r.stdout).toMatch(/code: [0-9A-F]{4} [0-9A-F]{4}\n/);
    expect(r.stdout).toContain('fingerprint: SHA256:machinekey');
    const ak = fs.readFileSync(path.join(host.home, '.ssh', 'authorized_keys'), 'utf8');
    expect(ak).toContain(`restrict,pty,port-forwarding,expiry-time="20261222180000Z" ${link.pub} tars-link-${link.id}`);
    const secretFile = path.join(host.home, '.tars-link', `${link.id}.secret`);
    expect(fs.readFileSync(secretFile, 'utf8').trim()).toBe(link.secret);
    expect((fs.statSync(secretFile).mode & 0o777).toString(8)).toBe('600');
  });
});

describe('linking', () => {
  it('3. shows the fingerprint first, then the code, then removes the expiry, deletes the secret and pins the machine', async () => {
    const links = engine();
    const { link, host, done } = await linkMachine(links, 'workshop-pc', 'agent@buildbox');
    expect(done).toMatchObject({ ok: true, machine: { id: link.id, name: 'workshop-pc', address: 'agent@buildbox', fingerprint: host.fingerprint } });
    expect(links.list()).toHaveLength(1);
    const ak = fs.readFileSync(path.join(host.home, '.ssh', 'authorized_keys'), 'utf8');
    expect(ak).toContain(`restrict,pty,port-forwarding ${link.pub} tars-link-${link.id}`);
    expect(ak).not.toContain('expiry-time');
    expect(fs.existsSync(path.join(host.home, '.tars-link', `${link.id}.secret`))).toBe(false);
    const keyFile = links.get(link.id)!.keyFile;
    expect(fs.existsSync(keyFile)).toBe(true);
    expect((fs.statSync(keyFile).mode & 0o777).toString(8)).toBe('600');
    const known = links.get(link.id)!.knownHostsFile;
    expect(fs.readFileSync(known, 'utf8')).toContain(host.hostKey);
    expect((fs.statSync(known).mode & 0o777).toString(8)).toBe('600');
  });

  it('4. a line works once: a second completion is refused as used', async () => {
    const links = engine();
    const { link, host } = await linkMachine(links, 'workshop-pc', 'agent@buildbox');
    const again = await links.complete({ linkId: link.id, address: 'agent@buildbox', fingerprint: host.fingerprint, code: shortCode(link.secret) });
    expect(again).toMatchObject({ ok: false, code: 'link_used' });
    expect(await links.inspect({ linkId: link.id, address: 'agent@buildbox', fingerprint: host.fingerprint })).toMatchObject({ ok: false, code: 'link_used' });
  });

  it('5. an expired line is refused and its key forgotten', async () => {
    let now = 1_000_000;
    const links = engine({ now: () => now });
    const link = await beginFor(links, 'workshop-pc');
    const host = makeHost('agent@buildbox');
    plant(host, link);
    now += LINK_TTL_MS + 1;
    expect(await links.inspect({ linkId: link.id, address: 'agent@buildbox', fingerprint: host.fingerprint })).toMatchObject({ ok: false, code: 'link_expired' });
    expect(fs.existsSync(path.join(dir, link.id))).toBe(false);
  });

  it('6. a cancelled line is refused and its key forgotten', async () => {
    const links = engine();
    const link = await beginFor(links, 'workshop-pc');
    const host = makeHost('agent@buildbox');
    plant(host, link);
    expect(links.cancel(link.id)).toBe(true);
    expect(links.cancel(link.id)).toBe(false);
    expect(await links.complete({ linkId: link.id, address: 'agent@buildbox', fingerprint: host.fingerprint, code: shortCode(link.secret) })).toMatchObject({ ok: false, code: 'link_cancelled' });
    expect(fs.existsSync(path.join(dir, link.id))).toBe(false);
  });

  it('7. refuses a machine answering with a wrong fingerprint, and a linked machine whose fingerprint changes', async () => {
    const links = engine();
    const link = await beginFor(links, 'workshop-pc');
    const host = makeHost('agent@buildbox');
    plant(host, link);
    const wrong = await links.inspect({ linkId: link.id, address: 'agent@buildbox', fingerprint: 'SHA256:othermachine' });
    expect(wrong).toMatchObject({ ok: false, code: 'fingerprint_mismatch' });
    expect(wrong.ok === false && wrong.error).toMatch(/fingerprint/i);

    // The refusal left the line usable: the same machine, under its own fingerprint, is linked with it.
    expect(await links.complete({ linkId: link.id, address: 'agent@buildbox', fingerprint: host.fingerprint, code: shortCode(link.secret) })).toMatchObject({ ok: true });
    expect(await links.connect(link.id)).toEqual({ fingerprint: host.fingerprint });
    host.fingerprint = 'SHA256:changed';
    await expect(links.connect(link.id)).rejects.toMatchObject({ code: 'fingerprint_mismatch' });
    await expect(links.run(link.id, ['true'])).rejects.toMatchObject({ code: 'fingerprint_mismatch' });
  });

  it('8. a connection cut in the middle keeps the line usable and does not leave a half-linked machine', async () => {
    const links = engine();
    const link = await beginFor(links, 'workshop-pc');
    const host = makeHost('agent@buildbox');
    plant(host, link);
    expect(await links.probe('agent@buildbox')).toMatchObject({ ok: true });
    expect(await links.inspect({ linkId: link.id, address: 'agent@buildbox', fingerprint: host.fingerprint })).toMatchObject({ ok: true });
    host.failOn = (argv) => argv[0] === 'sh' && argv[1] === '-c' && String(argv[2]).includes('authorized_keys');
    const cut = await links.complete({ linkId: link.id, address: 'agent@buildbox', fingerprint: host.fingerprint, code: shortCode(link.secret) });
    expect(cut).toMatchObject({ ok: false, code: 'connection_lost' });
    expect(links.list()).toEqual([]);
    expect(fs.existsSync(path.join(host.home, '.tars-link', `${link.id}.secret`))).toBe(true);
    host.failOn = undefined;
    const retry = await links.complete({ linkId: link.id, address: 'agent@buildbox', fingerprint: host.fingerprint, code: shortCode(link.secret) });
    expect(retry).toMatchObject({ ok: true });
    expect(links.list()).toHaveLength(1);
  });
});

describe('revoking', () => {
  it('9. stops the agents there first, removes the key on both sides, and deletes the pinned fingerprint and private half', async () => {
    const stopAgents = vi.fn(async () => ({ stopped: 2, failed: [] }));
    const links = engine({ agentsOn: () => ['a1', 'a2'], stopAgents });
    const { link, host } = await linkMachine(links, 'workshop-pc', 'agent@buildbox');
    const r = await links.revoke(link.id);
    expect(stopAgents).toHaveBeenCalledWith(link.id);
    expect(r).toMatchObject({ ok: true, agents: 2, stopped: 2, remote: 'removed' });
    const ak = fs.readFileSync(path.join(host.home, '.ssh', 'authorized_keys'), 'utf8');
    expect(ak).not.toContain(`tars-link-${link.id}`);
    expect(fs.existsSync(path.join(host.home, '.tars-link', `${link.id}.secret`))).toBe(false);
    expect(links.list()).toEqual([]);
    expect(fs.existsSync(path.join(dir, link.id))).toBe(false);
  });

  it('10. a machine that does not answer is revoked here at once, and the answer gives the line that clears it there', async () => {
    const links = engine({ agentsOn: () => ['a1'] });
    const { link, host } = await linkMachine(links, 'workshop-pc', 'agent@buildbox');
    host.reachable = false;
    const r = await links.revoke(link.id);
    expect(r).toMatchObject({ ok: true, agents: 1, remote: 'left' });
    if (!r.ok) throw new Error(r.error);
    expect(r.removeLine).toMatch(/^sh -c "\$\(echo [A-Za-z0-9+/=]+ \| base64 -d\)"$/);
    const script = decodeLinkCommand(r.removeLine!);
    expect(script).toContain('authorized_keys');
    expect(script).toContain(`tars-link-${link.id}`);
    expect(script).toContain('rm -f');
    expect(links.list()).toEqual([]);
    expect(fs.existsSync(path.join(dir, link.id))).toBe(false);
  });

  it('14. reports only the agents it actually stopped, not the ones already stopped', async () => {
    const links = engine({ agentsOn: () => ['a1', 'a2'], stopAgents: async () => ({ stopped: 1, failed: [] }) });
    const { link } = await linkMachine(links, 'workshop-pc', 'agent@buildbox');
    const r = await links.revoke(link.id);
    expect(r).toMatchObject({ ok: true, agents: 2, stopped: 1, remote: 'removed' });
  });

  it('15. a stop that fails is named and deletes nothing; revoking anyway revokes here and says who may still run there', async () => {
    const failed = [{ id: 'a2', name: 'Builder', why: 'the host did not answer in 20 s' }];
    const stopAgents = vi.fn(async () => ({ stopped: 1, failed }));
    const links = engine({ agentsOn: () => ['a1', 'a2'], stopAgents });
    const { link, host } = await linkMachine(links, 'workshop-pc', 'agent@buildbox');
    const first = await links.revoke(link.id);
    expect(first).toMatchObject({ ok: false, code: 'stop_failed', failed });
    expect(first.ok === false && first.error).toContain('Builder');
    expect(first.ok === false && first.error).toContain('the host did not answer in 20 s');
    expect(links.list()).toHaveLength(1);
    expect(fs.existsSync(path.join(dir, link.id))).toBe(true);
    expect(fs.readFileSync(path.join(host.home, '.ssh', 'authorized_keys'), 'utf8')).toContain(`tars-link-${link.id}`);

    const again = await links.revoke(link.id, { anyway: true });
    expect(again).toMatchObject({ ok: true, id: link.id, agents: 2, stopped: 1, failed });
    if (!again.ok) throw new Error(again.error);
    expect(again.warning).toContain('Builder');
    expect(again.warning).toMatch(/may still run/i);
    expect(again.warning).toMatch(/key line may still be on that machine/i);
    expect(links.list()).toEqual([]);
    expect(fs.existsSync(path.join(dir, link.id))).toBe(false);
  });

  it('16. a stop that throws is caught and named, and nothing is deleted until anyway', async () => {
    const links = engine({
      agentsOn: () => ['a1'],
      stopAgents: async () => { throw new Error('the terminal would not end'); },
    });
    const { link } = await linkMachine(links, 'workshop-pc', 'agent@buildbox');
    const first = await links.revoke(link.id);
    expect(first).toMatchObject({ ok: false, code: 'stop_failed' });
    expect(first.ok === false && first.failed).toEqual([{ id: 'a1', name: 'a1', why: 'the terminal would not end' }]);
    expect(links.list()).toHaveLength(1);
    expect(fs.existsSync(path.join(dir, link.id))).toBe(true);
    expect(await links.revoke(link.id, { anyway: true })).toMatchObject({ ok: true, id: link.id });
    expect(links.list()).toEqual([]);
  });

  it('17. a machine with agents is not revoked unless its agents are stopped first', async () => {
    const links = engine({ agentsOn: () => ['a1'] });
    const { link, host } = await linkMachine(links, 'workshop-pc', 'agent@buildbox');
    const r = await links.revoke(link.id);
    expect(r).toMatchObject({ ok: false, code: 'stop_failed' });
    if (r.ok) throw new Error('revoked without stopping its agents');
    expect(r.failed).toEqual([{ id: 'a1', name: 'a1', why: 'its agents must be stopped before the machine is revoked' }]);
    expect(r.error).toMatch(/not revoked/i);
    expect(links.list()).toHaveLength(1);
    expect(fs.existsSync(path.join(dir, link.id))).toBe(true);
    expect(fs.readFileSync(path.join(host.home, '.ssh', 'authorized_keys'), 'utf8')).toContain(`tars-link-${link.id}`);
  });
});

describe('names, addresses and the transport', () => {
  it('11. refuses two machines with the same name, on linking and on renaming', async () => {
    const links = engine();
    await linkMachine(links, 'workshop-pc', 'agent@buildbox');
    const again = await links.begin({ name: 'workshop-pc' });
    expect(again).toMatchObject({ ok: false, code: 'duplicate_name' });
    const second = await linkMachine(links, 'other-pc', 'agent@otherbox');
    expect(await links.rename(second.link.id, 'workshop-pc')).toMatchObject({ ok: false, code: 'duplicate_name' });
    expect(await links.rename(second.link.id, 'renamed-pc')).toMatchObject({ ok: true });
    // A name whose line still waits is taken too.
    await beginFor(links, 'waiting-pc');
    expect(await links.begin({ name: 'waiting-pc' })).toMatchObject({ ok: false, code: 'duplicate_name' });
  });

  it('12. refuses an address or a name with a quote, a space, a dash first or a line break before any connection', async () => {
    const links = engine();
    const bads = ["a'b", 'a"b', 'a b', '-lead', 'a\nb'];
    for (const bad of bads) {
      expect(await links.begin({ name: bad })).toMatchObject({ ok: false, code: 'invalid_name' });
      expect(await links.probe(`${bad}@host`)).toMatchObject({ ok: false, code: 'invalid_address' });
      expect(await links.probe(`user@${bad}`)).toMatchObject({ ok: false, code: 'invalid_address' });
      expect(await links.inspect({ linkId: 'x', address: `${bad}@host`, fingerprint: 'SHA256:x' })).toMatchObject({ ok: false, code: 'invalid_address' });
    }
    expect(connectCalls).toEqual([]);
  });

  it('13. connect, run and close carry the linked machine\'s own key and pinned fingerprint', async () => {
    const links = engine();
    const { link, host } = await linkMachine(links, 'workshop-pc', 'agent@buildbox');
    const c = await links.connect(link.id);
    expect(c).toMatchObject({ fingerprint: host.fingerprint });
    const r = await links.run(link.id, ['sh', '-c', 'printf %s "$HOME"']);
    expect(r.stdout).toBe(host.home);
    await links.close(link.id);
    expect(closeCalls).toEqual(['agent@buildbox']);
    const last = connectCalls[connectCalls.length - 1];
    expect(last.keyFile).toBe(links.get(link.id)!.keyFile);
    expect(last.knownHostsFile).toBe(links.get(link.id)!.knownHostsFile);
    expect(last.fingerprint).toBe(host.fingerprint);
    held.calls = [];
    const real = sshTransport();
    await real.run({ address: 'agent@buildbox', keyFile: last.keyFile, knownHostsFile: last.knownHostsFile, fingerprint: host.fingerprint }, ['sh', '-c', 'true']);
    const ssh = held.calls.find((c) => c.file === 'ssh');
    expect(ssh).toBeDefined();
    const args = ssh!.args;
    const nullDevice = process.platform === 'win32' ? 'NUL' : '/dev/null';
    expect(args[args.indexOf('-F') + 1]).toBe(nullDevice);
    expect(args[args.indexOf('-i') + 1]).toBe(last.keyFile);
    expect(args).toContain('IdentitiesOnly=yes');
    expect(args).toContain('IdentityAgent=none');
    expect(args).toContain('BatchMode=yes');
    expect(args).toContain('StrictHostKeyChecking=yes');
    expect(args).toContain(`UserKnownHostsFile="${last.knownHostsFile}"`);
    expect(args).toContain(`GlobalKnownHostsFile=${nullDevice}`);
  });

  it('17. bracketed IPv6 is accepted and stored, pinned and passed to ssh without its brackets', async () => {
    const links = engine();
    const link = await beginFor(links, 'workshop-pc');
    const host = makeHost('agent@::1');
    plant(host, link);
    expect(await links.inspect({ linkId: link.id, address: 'agent@[::1]', fingerprint: host.fingerprint })).toMatchObject({ ok: true });
    expect(await links.complete({ linkId: link.id, address: 'agent@[::1]', fingerprint: host.fingerprint, code: shortCode(link.secret) })).toMatchObject({ ok: true });
    expect(links.get(link.id)).toMatchObject({ address: 'agent@::1' });
    expect(fs.readFileSync(links.get(link.id)!.knownHostsFile, 'utf8')).toContain('::1 ssh-ed25519');
    expect(fs.readFileSync(links.get(link.id)!.knownHostsFile, 'utf8')).not.toContain('[::1]');
    expect(host.address).toBe('agent@::1');
  });

  it('18. complete refuses an address or fingerprint other than the one inspect bound, and the line stays usable', async () => {
    const links = engine();
    const link = await beginFor(links, 'workshop-pc');
    const host = makeHost('agent@buildbox');
    plant(host, link);
    expect(await links.inspect({ linkId: link.id, address: 'agent@buildbox', fingerprint: host.fingerprint })).toMatchObject({ ok: true });
    const otherHost = makeHost('agent@otherbox', { fingerprint: 'SHA256:othermachine' });
    const wrongAddress = await links.complete({ linkId: link.id, address: 'agent@otherbox', fingerprint: host.fingerprint, code: shortCode(link.secret) });
    expect(wrongAddress).toMatchObject({ ok: false, code: 'link_mismatch' });
    expect(wrongAddress.ok === false && wrongAddress.error).toMatch(/not the machine you confirmed/i);
    const wrongPrint = await links.complete({ linkId: link.id, address: 'agent@buildbox', fingerprint: otherHost.fingerprint, code: shortCode(link.secret) });
    expect(wrongPrint).toMatchObject({ ok: false, code: 'link_mismatch' });
    expect(links.list()).toEqual([]);
    expect(await links.complete({ linkId: link.id, address: 'agent@buildbox', fingerprint: host.fingerprint, code: shortCode(link.secret) })).toMatchObject({ ok: true });
  });

  it('19. the machine prints the code in two groups of four, and complete accepts it typed with or without the space, in either case', async () => {
    const links = engine();
    const link = await beginFor(links, 'workshop-pc');
    const host = makeHost('agent@buildbox');
    plant(host, link);
    const seen = await links.inspect({ linkId: link.id, address: 'agent@buildbox', fingerprint: host.fingerprint });
    expect(seen).toMatchObject({ ok: true, code: formatCode(shortCode(link.secret)) });
    const shown = formatCode(shortCode(link.secret));
    expect(shown).toMatch(/^[0-9A-F]{4} [0-9A-F]{4}$/);
    const flipped = (shown[0] === '0' ? '1' : '0') + shown.slice(1);
    expect(await links.complete({ linkId: link.id, address: 'agent@buildbox', fingerprint: host.fingerprint, code: flipped })).toMatchObject({ ok: false, code: 'codes_did_not_match' });
    expect(await links.complete({ linkId: link.id, address: 'agent@buildbox', fingerprint: host.fingerprint, code: shown.replace(' ', '').toLowerCase() })).toMatchObject({ ok: true });
    const second = await beginFor(links, 'workshop-pc-2');
    const host2 = makeHost('agent@buildbox2');
    plant(host2, second);
    expect(await links.complete({ linkId: second.id, address: 'agent@buildbox2', fingerprint: host2.fingerprint, code: formatCode(shortCode(second.secret)).toLowerCase() })).toMatchObject({ ok: true });
  });
});

import * as os from 'os';
import type { RemoteHost } from '../core/remote-launch';
import { defaultMachineLinks, type MachineRecord } from './machine-link';
import { remoteHosts } from './remote-hosts';

/**
 * Where an agent may be placed (3.0.0, BAC-968/BAC-881): the owner's remote hosts (remote-hosts.json) and the machines
 * linked to Tars (services/machine-link.ts), behind one shape. Nothing outside this module needs to know there are two.
 *
 * A linked machine carries its own key and known-hosts file, set by code and never by user JSON, and its work folder is
 * /home/<account>/tars, or /root/tars for root. The account comes from the address; without one ssh uses this computer's
 * account. The link script prints `account@host`, so the address names the account on the machine.
 */
export function linkedRemoteHost(m: MachineRecord): RemoteHost {
  const at = m.address.lastIndexOf('@');
  const account = at >= 0 ? m.address.slice(0, at) : os.userInfo().username;
  const workRoot = account === 'root' ? '/root/tars' : `/home/${account}/tars`;
  return {
    id: m.id, name: m.name, sshTarget: m.address, workRoot,
    keyFile: m.keyFile, knownHostsFile: m.knownHostsFile,
  };
}

/** Every host an agent may be placed on: the owner's old remote hosts, then the linked machines as they are now. */
export function allRemoteHosts(): RemoteHost[] {
  return [...remoteHosts().list(), ...defaultMachineLinks().list().map(linkedRemoteHost)];
}

/** One host by id, old or linked; undefined when the owner no longer has it (removed or revoked). */
export function remoteHostById(id: string): RemoteHost | undefined {
  const old = remoteHosts().get(id);
  if (old) return old;
  const linked = defaultMachineLinks().get(id);
  return linked ? linkedRemoteHost(linked) : undefined;
}

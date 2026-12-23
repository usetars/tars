import * as crypto from 'crypto';
import * as fs from 'fs';
import * as path from 'path';
import { app } from 'electron';
import { API_PORT, privatePath } from '../constants';
import { execFileHeld, execFileHeldAsync } from '../core/held-exec';
import { defaultMachineLinks } from './machine-link';
import { remoteHostById } from './placement-hosts';
import { getHooksPath } from '../utils/hooks-path';
import { writeSecretFileSync } from '../utils/secret-file';
import { CLAUDE_HOOK_FILES } from '../providers/claude-hook-files';
import {
  parseAgentRemote, PORT_MARK, remoteAttachCommand, remoteBootstrap, remoteCommand, remoteEnvFile, remoteHasCommand, remoteHookSettings,
  remoteLaunchLine, remoteMcpConfig, remoteOriginTarget, remotePort, remoteProjectCommand, remoteProjectKey,
  remoteStartCommand, remoteWorktreeBranch, remoteWrapperInstall, sshArgv, type AgentRemote, type RemoteFile,
  type RemoteHost,
} from '../core/remote-launch';
import type { AgentStatus } from '../types';

/**
 * Agents whose CLI runs on one of the owner's remote hosts (2.0.7, item 14, part B): what runs ssh for them. What is
 * handed to ssh and the host is built in core/remote-launch.ts.
 *
 * A remote agent is still one terminal of this Tars: spawnAgentSession asks remoteLaunchFor, and spawnAgentPty, the
 * one place an agent's terminal starts, runs remoteTerminal with the environment it composed. The terminal is
 * `/bin/sh -c`: ssh prepares the host from a file Tars wrote for it in ~/.tars-private (0600, removed at once, it holds
 * the agent's token), the host choosing a free port for the tunnel among the agent's; then ssh -tt starts the CLI in
 * tmux there, Tars reached back through a reverse tunnel from the host's loopback to the tunnel's own listener here
 * (api-server.ts), which answers nothing without the token of an agent placed on a host. A stop, a removal and a change
 * of place end the tmux session (endRemoteSession).
 *
 * Not yet (reports/remote-agents/PLAN.md): the readers of the CLI's own files there, the window's views.
 */

/**
 * Test runs only, never a packaged build: the ssh config of the sandbox's home. ssh takes its home from the password
 * database, not from HOME, so a sandboxed Tars would otherwise read the owner's own ~/.ssh/config.
 */
export function sshConfigArgs(): string[] {
  const file = process.env.DOROTHY_E2E_SSH_CONFIG;
  return process.env.DOROTHY_E2E === '1' && app?.isPackaged !== true && file ? ['-F', file] : [];
}

/** A linked machine carries its own ssh material (keyFile): ssh then reads no config at all, not even the sandbox's. */
function sshPrefix(host: Pick<RemoteHost, 'keyFile'>): string[] {
  return host.keyFile ? [] : sshConfigArgs();
}

/** How many ports the host is offered for an agent's tunnel, in its own order (the Audit's L4 on #600). */
const PORT_CANDIDATES = 6;

export interface RemoteLaunch {
  host: RemoteHost;
  agentId: string;
  folder: string;
  /** The tunnel's candidate ports on the host: it takes the first nothing listens on. */
  ports: number[];
  /** The agent's MCP role file (services/mcp-roles.ts), read for Tars's servers on its API. */
  mcpConfigPath?: string;
  /** The port of the tunnel's own listener on this computer (api-tunnel.ts), which the tunnel reaches. */
  apiPort?: number;
}

export type RemoteLaunchAsk = { ok: true; launch: RemoteLaunch } | { ok: false; status: number; code: string; error: string };

/**
 * Where an agent's next CLI runs: undefined on this computer; else the launch on its host, or why it cannot be one.
 * Only a worker runs elsewhere (an orchestrator and a chat's runner keep their instructions and tools here), only Claude
 * Code (its hooks and MCP servers are handed per launch, claude-provider.ts), and only from macOS or Linux.
 */
export function remoteLaunchFor(
  agent: Pick<AgentStatus, 'id' | 'name' | 'remote'>,
  o: { providerId: string; leads: boolean; mcpConfigPath?: string; platform?: NodeJS.Platform },
): RemoteLaunchAsk | undefined {
  if (!agent.remote) return undefined;
  const who = agent.name || agent.id;
  const host = remoteHostById(agent.remote.hostId);
  if (!host) {
    return { ok: false, status: 409, code: 'remote_host_gone', error: `${who} is placed on a remote host the owner no longer has (${agent.remote.hostId}): place it again, or bring it back to this computer (update_agent with remote null).` };
  }
  const placement = parseAgentRemote({ hostId: agent.remote.hostId, folder: agent.remote.folder }, [host], '');
  if (!placement.ok || !placement.remote) {
    return { ok: false, status: 409, code: 'remote_folder_invalid', error: `${who} is placed in a folder on ${host.name} that is not under that host's work root: place it again, or bring it back to this computer (update_agent with remote null).` };
  }
  if ((o.platform ?? process.platform) === 'win32') {
    return { ok: false, status: 409, code: 'remote_platform', error: `${who} runs on ${host.name}, which Tars reaches from macOS or Linux only in this version.` };
  }
  if (o.providerId !== 'claude') {
    return { ok: false, status: 409, code: 'remote_cli', error: `${who} runs on ${host.name}: only Claude Code runs on a remote host in this version, not a provider of another CLI or one that re-points its binary.` };
  }
  if (o.leads) {
    return { ok: false, status: 409, code: 'remote_lead', error: `${who} has an orchestrator's powers: an orchestrator and a chat's runner run on this computer, only a worker on a remote host.` };
  }
  const ports = [...new Set(Array.from({ length: PORT_CANDIDATES }, (_, i) => remotePort(agent.id, i)))];
  return { ok: true, launch: { host, agentId: agent.id, folder: placement.remote.folder, ports, mcpConfigPath: o.mcpConfigPath } };
}

/** The wrapper this build ships (electron/resources/tars-remote.sh). */
function wrapperPath(): string {
  const shipped = path.join(__dirname, '..', '..', 'resources', 'tars-remote.sh').replace('app.asar', 'app.asar.unpacked');
  return fs.existsSync(shipped) ? shipped : path.join(__dirname, '..', 'resources', 'tars-remote.sh');
}

/** What a launch puts on the host: the wrapper, Tars's hook scripts and what they source, the agent's two files. */
function remoteFiles(launch: RemoteLaunch): RemoteFile[] {
  const files: RemoteFile[] = [{ path: 'bin/tars-remote', content: fs.readFileSync(wrapperPath(), 'utf8'), executable: true }];
  const hooks = getHooksPath();
  for (const name of new Set(['tars-hook.sh', ...CLAUDE_HOOK_FILES.map((h) => h.file)])) {
    const file = path.join(hooks, name);
    if (fs.existsSync(file)) files.push({ path: `hooks/${name}`, content: fs.readFileSync(file, 'utf8'), executable: true });
  }
  let roleFile: string | undefined;
  try {
    roleFile = launch.mcpConfigPath ? fs.readFileSync(launch.mcpConfigPath, 'utf8') : undefined;
  } catch {
    roleFile = undefined;
  }
  files.push({ path: `agents/${launch.agentId}/settings.json`, content: remoteHookSettings(CLAUDE_HOOK_FILES) });
  // The MCP file with PORT_MARK: the wrapper writes mcp.json from it once the tunnel's port is known.
  files.push({ path: `agents/${launch.agentId}/mcp.tmpl`, content: remoteMcpConfig(roleFile, { apiPort: API_PORT }) });
  return files;
}

/** What ssh itself gets of the agent's environment on this computer: what it needs to find the owner's keys, no token. */
const SSH_ENV_KEYS = ['PATH', 'HOME', 'USER', 'LOGNAME', 'SHELL', 'TERM', 'LANG', 'LC_ALL', 'LC_CTYPE', 'SSH_AUTH_SOCK'];

/** Where the files that prepare a host wait, each for the moment its launch takes. */
export const PREP_DIR = () => privatePath('remote-launch');

/**
 * The agent's terminal for a launch on its host: the program, its arguments and its environment, and the file that
 * prepares the host (removed by the terminal at once; forgetPrepFile when the terminal ended before it could).
 * `env` is the environment spawnAgentPty composed for the CLI: it goes to the host, never to ssh here.
 */
export function remoteTerminal(launch: RemoteLaunch, cliCommand: string, env: Record<string, string | undefined>): {
  shell: string; args: string[]; env: Record<string, string>; prepFile: string;
} {
  if (launch.apiPort === undefined) throw new Error('the tunnel has no listener to reach on this computer');
  const apiPort = launch.apiPort;
  const prepFile = path.join(PREP_DIR(), `${launch.agentId}-${crypto.randomBytes(8).toString('hex')}.sh`);
  fs.mkdirSync(PREP_DIR(), { recursive: true, mode: 0o700 });
  writeSecretFileSync(prepFile, remoteBootstrap({
    agentId: launch.agentId, folder: launch.folder, files: remoteFiles(launch), env: remoteEnvFile(env), ports: launch.ports,
  }));
  const ssh = (o: { tty: boolean; rport?: string; command: string }) => ['ssh', ...sshPrefix(launch.host), ...sshArgv(launch.host, { apiPort, ...o })];
  const line = remoteLaunchLine({
    prepare: ssh({ tty: false, command: 'sh -s' }),
    prepFile,
    terminal: ssh({ tty: true, rport: PORT_MARK, command: remoteStartCommand({ agentId: launch.agentId, folder: launch.folder, cliCommand }) }),
    reconnect: {
      has: ssh({ tty: false, command: remoteHasCommand({ agentId: launch.agentId }) }),
      attach: ssh({ tty: true, rport: PORT_MARK, command: remoteAttachCommand({ agentId: launch.agentId }) }),
    },
  });
  const sshEnv: Record<string, string> = {};
  for (const key of SSH_ENV_KEYS) if (env[key] !== undefined) sshEnv[key] = env[key] as string;
  return { shell: '/bin/sh', args: ['-c', line], env: sshEnv, prepFile };
}

/** The prepare file of a terminal that ended before removing it. */
export function forgetPrepFile(file: string): void {
  try { fs.rmSync(file, { force: true }); } catch { /* gone */ }
}

/**
 * At Tars's start (the Audit's I-e on #600): the files that prepare a host left by a Tars that died between writing one
 * and its terminal's start. No launch is under way yet, and the token each holds died with that Tars. How many went.
 */
export function sweepPrepFiles(): number {
  let names: string[];
  try {
    names = fs.readdirSync(PREP_DIR());
  } catch {
    return 0;
  }
  let removed = 0;
  for (const name of names) {
    try {
      fs.rmSync(path.join(PREP_DIR(), name), { force: true });
      removed++;
    } catch { /* left for the next start */ }
  }
  return removed;
}

export type RemoteProjectResult =
  | { ok: true; key: string; branch: string; source: 'origin' | 'bundle' }
  | {
    ok: false;
    code: 'remote_not_git' | 'remote_no_commit' | 'remote_origin' | 'remote_project_failed'
      | 'remote_host_gone' | 'fingerprint_mismatch' | 'remote_home_unknown' | 'connection_lost' | 'machine_unreachable';
    error: string;
  };

/**
 * Makes the agent's folder on its host a worktree of its project: a bare repository under ~/.tars-remote/projects/<key>,
 * cloned by the host from the project's network origin, or from a bundle of the local repository over ssh's stdin.
 * Nothing secret leaves this computer: an origin URL with credentials is refused before ssh is called.
 */
export async function prepareRemoteProject(o: {
  host: RemoteHost; agentId: string; folder: string; projectPath: string; who: string;
}): Promise<RemoteProjectResult> {
  const { host, agentId, folder, projectPath, who } = o;
  if (host.keyFile) {
    try {
      await defaultMachineLinks().connect(host.id);
    } catch (err) {
      const e = err as { code?: string; message?: string };
      if (e?.code === 'unknown_machine') {
        return {
          ok: false, code: 'remote_host_gone',
          error: `${who} is placed on a remote host the owner no longer has (${host.id}): place it again, or bring it back to this computer (update_agent with remote null).`,
        };
      }
      if (e?.code === 'fingerprint_mismatch') {
        const pinned = defaultMachineLinks().get(host.id)?.fingerprint;
        const error = /different fingerprint/i.test(e?.message ?? '')
          ? e.message!
          : `The machine ${host.name} (${host.sshTarget}) answered with a different fingerprint than the one pinned${pinned ? ` (${pinned})` : ''}.`;
        return { ok: false, code: 'fingerprint_mismatch', error };
      }
      const code = e?.code === 'connection_lost' ? 'connection_lost' : 'machine_unreachable';
      return {
        ok: false, code,
        error: e?.message || `The machine ${host.name} could not be verified before ${who} started there.`,
      };
    }
  }
  const git = (args: string[]) => execFileHeldAsync('git', args, { timeout: 30_000 });
  let branch: string;
  try {
    branch = remoteWorktreeBranch(agentId);
  } catch (err) {
    return { ok: false, code: 'remote_project_failed', error: `${who} cannot run on ${host.name}: ${err instanceof Error ? err.message : String(err)}` };
  }
  let inside: string;
  try {
    inside = (await git(['-C', projectPath, 'rev-parse', '--is-inside-work-tree'])).stdout.trim();
  } catch {
    return { ok: false, code: 'remote_not_git', error: `${who}'s project (${projectPath}) is not a git repository on this computer.` };
  }
  if (inside !== 'true') {
    return { ok: false, code: 'remote_not_git', error: `${who}'s project (${projectPath}) is not a git repository on this computer.` };
  }
  try {
    await git(['-C', projectPath, 'rev-parse', '--verify', '--quiet', 'HEAD']);
  } catch {
    return { ok: false, code: 'remote_no_commit', error: `${who}'s project (${projectPath}) has no commit yet: make a first commit before running the agent on ${host.name}.` };
  }
  let origin: string | undefined;
  try {
    origin = (await git(['-C', projectPath, 'remote', 'get-url', 'origin'])).stdout.trim() || undefined;
  } catch {
    origin = undefined;
  }
  const target = remoteOriginTarget(origin);
  if (target.kind === 'refuse') {
    const credentials = /credential/i.test(target.reason);
    return {
      ok: false,
      code: 'remote_origin',
      error: credentials
        ? `${who}'s project origin holds credentials in its URL: remove them (use a credential helper) before running the agent on ${host.name}.`
        : `${who}'s project origin cannot be cloned by ${host.name}: ${target.reason}.`,
    };
  }
  const key = remoteProjectKey(target.kind === 'origin' ? target.url : projectPath);
  let command: string;
  try {
    command = remoteProjectCommand({ key, folder, branch, source: target.kind === 'origin' ? { kind: 'origin', url: target.url } : { kind: 'bundle' } });
  } catch (err) {
    return { ok: false, code: 'remote_project_failed', error: `${who} cannot run on ${host.name}: ${err instanceof Error ? err.message : String(err)}` };
  }
  let wrapper: string;
  try {
    wrapper = fs.readFileSync(wrapperPath(), 'utf8');
  } catch (err) {
    return { ok: false, code: 'remote_project_failed', error: `${host.name} could not be prepared for ${who}: Tars's wrapper is missing (${err instanceof Error ? err.message : String(err)}).` };
  }
  const ssh = (remote: string) => [...sshPrefix(host), ...sshArgv(host, { apiPort: API_PORT, tty: false, command: remote })];
  const failed = (err: unknown, stderr: string): RemoteProjectResult => {
    const e = err as { killed?: boolean; message?: string } | undefined;
    if (e?.killed) return { ok: false, code: 'remote_project_failed', error: `${host.name} did not answer in time while preparing the project for ${who}.` };
    const words = String(stderr ?? '').trim().split('\n').map((line) => line.trim()).filter(Boolean).pop() ?? (e?.message ?? 'ssh failed');
    return { ok: false, code: 'remote_project_failed', error: `${host.name} could not prepare the project for ${who}: ${words}` };
  };
  if (host.keyFile) {
    const expectedHome = path.dirname(host.workRoot);
    let actualHome: string;
    try {
      actualHome = (await execFileHeldAsync('ssh', ssh('printf %s "$HOME"'), { timeout: 30_000 })).stdout.trim();
    } catch (err) {
      return failed(err, String((err as { stderr?: string })?.stderr ?? ''));
    }
    if (actualHome !== expectedHome) {
      return {
        ok: false, code: 'remote_home_unknown',
        error: `The account on ${host.name} has its home at ${actualHome || 'an unknown folder'}, not ${expectedHome}: Tars puts an agent's folders under /home/<account>/tars, or /root/tars for root, so it cannot place ${who} on this machine.`,
      };
    }
  }
  if (target.kind === 'origin') {
    try {
      await execFileHeldAsync('ssh', ssh('sh -s'), { timeout: 180_000, input: `${remoteWrapperInstall(wrapper)}${command}\n` });
    } catch (err) {
      return failed(err, String((err as { stderr?: string })?.stderr ?? ''));
    }
    return { ok: true, key, branch, source: 'origin' };
  }
  const probe = `${remoteWrapperInstall(wrapper)}if [ -f "$HOME/.tars-remote/projects/${key}/repo.git/HEAD" ]; then\n`
    + `  ${command} || exit $?\n  printf 'TARS_PROJECT=present\\n'\nelse\n  printf 'TARS_PROJECT=missing\\n'\nfi\n`;
  let probeOut: string;
  try {
    probeOut = (await execFileHeldAsync('ssh', ssh('sh -s'), { timeout: 60_000, input: probe })).stdout;
  } catch (err) {
    return failed(err, String((err as { stderr?: string })?.stderr ?? ''));
  }
  const state = /^TARS_PROJECT=(present|missing)$/m.exec(probeOut)?.[1];
  if (state === 'present') return { ok: true, key, branch, source: 'bundle' };
  if (state !== 'missing') {
    return { ok: false, code: 'remote_project_failed', error: `${host.name} did not say whether it has the project's repository: ${probeOut.trim() || 'no answer'}` };
  }
  let ref: string;
  try {
    const head = (await execFileHeldAsync('git', ['-C', projectPath, 'symbolic-ref', '--short', '-q', 'HEAD'], { timeout: 30_000 })).stdout.trim();
    ref = head ? `refs/heads/${head}` : 'HEAD';
  } catch {
    ref = 'HEAD';
  }
  fs.mkdirSync(PREP_DIR(), { recursive: true, mode: 0o700 });
  const file = path.join(PREP_DIR(), `bundle-${crypto.randomBytes(8).toString('hex')}.bundle`);
  let bundle: Buffer;
  try {
    await execFileHeldAsync('git', ['-C', projectPath, 'bundle', 'create', file, ref], { timeout: 120_000 });
    bundle = fs.readFileSync(file);
  } catch (err) {
    return { ok: false, code: 'remote_project_failed', error: `${who}'s project could not be bundled for ${host.name}: ${err instanceof Error ? err.message : String(err)}` };
  } finally {
    try { fs.rmSync(file, { force: true }); } catch { /* gone */ }
  }
  try {
    await execFileHeldAsync('ssh', ssh(command), { timeout: 300_000, input: bundle });
  } catch (err) {
    return failed(err, String((err as { stderr?: string })?.stderr ?? ''));
  }
  return { ok: true, key, branch, source: 'bundle' };
}

/** What ending a session on a host came to: ended, or why not, in ssh's words when it was ssh. */
export type RemoteEnd = { ended: true; host: string } | { ended: false; host?: string; why: string };

/**
 * End the agent's tmux session on a host (a stop, a removal, a change of place): its CLI and what runs under it.
 * `place` is the place to end, the agent's own by default; a change of place passes the former one. Never throws; gives
 * up after 20 s.
 */
export function endRemoteSession(agent: Pick<AgentStatus, 'id' | 'remote'>, place: AgentRemote | undefined = agent.remote): Promise<RemoteEnd> {
  if (!place) return Promise.resolve({ ended: false, why: 'it is placed on no remote host' });
  const host = remoteHostById(place.hostId);
  if (!host) return Promise.resolve({ ended: false, why: `its host (${place.hostId}) is no longer one of the owner's hosts` });
  return new Promise((resolve) => {
    execFileHeld(
      'ssh',
      [...sshPrefix(host), ...sshArgv(host, { apiPort: API_PORT, tty: false, command: remoteCommand('stop', [agent.id]) })],
      { timeout: 20_000 },
      (err, _stdout, stderr) => {
        if (!err) { resolve({ ended: true, host: host.name }); return; }
        if (err.killed) { resolve({ ended: false, host: host.name, why: 'the host did not answer in 20 s' }); return; }
        if (typeof err.code === 'string') { resolve({ ended: false, host: host.name, why: `ssh could not start: ${err.message}` }); return; }
        const words = String(stderr ?? '').trim().split('\n').filter(Boolean).pop() ?? '';
        resolve({ ended: false, host: host.name, why: words || `ssh ended with ${err.code ?? err.signal ?? 'no code'}` });
      },
    );
  });
}

/**
 * Whether a host's tunnel listener takes a call (the Audit's gate of #600): only from an agent placed on that host, by
 * its own token, on every route, /api/health and /api/local-file included. Never the shared token, Tars's own pass,
 * a Hermes gateway's secret, an agent of this computer or of another host, or no token at all.
 */
export function tunnelAdmits(
  caller: { ok: boolean; agentId?: string },
  agentOf: (id: string) => { remote?: { hostId: string } } | undefined,
  hostId: string,
): boolean {
  if (!caller.ok || !caller.agentId) return false;
  return agentOf(caller.agentId)?.remote?.hostId === hostId;
}

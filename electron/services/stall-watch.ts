import * as fs from 'fs';
import * as path from 'path';
import { execFileHeld } from '../core/held-exec';
import type { AgentStatus } from '../types';
import { agents } from '../core/agent-manager';
import { ptyProcesses } from '../core/pty-manager';
import { emitAgentStatus } from './agent-events';
import { reportStall } from './agent-watch';
import { spellingsOf, transcriptPath } from '../utils/resume-session';
import { broadcastToAllWindows } from '../utils/broadcast';
import { scheduleTick } from '../utils/agents-tick';
import { modBeatFor } from './state-mod';
import { requestInFlightCount } from './endpoint-activity';
import { isConfiguredMcpServer, mcpServersFor, type McpServerSpec } from './cli-mcp-servers';
import { grokTranscriptPath } from './terminal-answer';

export { mcpServersFor, type McpServerSpec } from './cli-mcp-servers';

/**
 * A running agent that is doing nothing (PLAN-1.9.2.md item B).
 *
 * Measured on 28/09: a Claude Code 2.1.283 froze mid-turn, its main thread in
 * openat, 0 % CPU, one child a zombie nobody reaped; Tars showed it running
 * all night, and the messages sent to it were never read. Measured on 01/10
 * over 21 live claude processes: during a turn each keeps a
 * `caffeinate -i -t 300` child, renewed (all under 300 s old); a Bash tool runs
 * as a `<shell> -c source ...shell-snapshots...` child; the MCP servers are
 * children too. A frozen event loop renews nothing: the last caffeinate exits
 * and stays a zombie.
 *
 * So an agent is stalled when it is `running`, its transcript has had no write
 * for STALL_AFTER_MS, nothing works under its CLI but its MCP servers and
 * caffeinate, and no caffeinate there is live and renewed (signOfLife: a long
 * MCP wait or a subagent shows nothing else, the Audit's gate of #283). A long Bash command writes nothing to the transcript while it
 * runs, and it is a live process under the CLI: not a stall. An MCP server is
 * known from the CLI's own MCP configuration, not from a command-line pattern:
 * a server another app declared (ChatGPT's node_repl) is still an MCP server,
 * while a real tool under the CLI is always work.
 *
 * Claude Code only, whose transcript Tars knows where to find. Checked every
 * CHECK_EVERY_MS; `stalledSince` (the last write) is set on the agent, the
 * window is told, and so is whoever handed it the work, or else its project's
 * orchestrator, once per stall. An ordinary agent keeps the status its CLI
 * gave it. One on an inference endpoint leaves `running` for `error` while
 * the stall lasts (BAC-964). A write, or a status other than running, ends it.
 *
 * An agent on an inference endpoint (BAC-964) can freeze while its event loop
 * stays alive: Claude Code in auto mode waits on a server classifier the
 * endpoint never answers, so the mod's heartbeat keeps coming with no tool in
 * flight and no request open, while the transcript never moves. That case is
 * judged by the transcript alone.
 */

export const STALL_AFTER_MS = 30 * 60_000;
export const CHECK_EVERY_MS = 60_000;

/** `age`: seconds since the process started, from ps's etime. */
export type Proc = { pid: number; ppid: number; stat: string; age?: number; command: string };

/** ps's elapsed time, `[[dd-]hh:]mm:ss`, in seconds. */
function seconds(etime: string): number | undefined {
  const m = /^(?:(\d+)-)?(?:(\d+):)?(\d+):(\d+)$/.exec(etime);
  return m ? Number(m[1] ?? 0) * 86_400 + Number(m[2] ?? 0) * 3600 + Number(m[3]) * 60 + Number(m[4]) : undefined;
}

/** `ps -A -o pid=,ppid=,stat=,etime=,command=`, read: the command keeps its spaces. */
export function parseProcesses(out: string): Proc[] {
  const procs: Proc[] = [];
  for (const line of out.split('\n')) {
    const m = /^\s*(\d+)\s+(\d+)\s+(\S+)\s+(\S+)\s+(.*)$/.exec(line);
    const age = m ? seconds(m[4]) : undefined;
    if (m && age !== undefined) procs.push({ pid: Number(m[1]), ppid: Number(m[2]), stat: m[3], age, command: m[5].trim() });
  }
  return procs;
}

export function readProcesses(): Promise<Proc[] | undefined> {
  return new Promise(done => {
    execFileHeld('ps', ['-A', '-o', 'pid=,ppid=,stat=,etime=,command='], { maxBuffer: 16 * 1024 * 1024, timeout: 5_000 }, (err, stdout) => {
      done(err ? undefined : parseProcesses(String(stdout)));
    });
  });
}

/** claude itself (`claude.exe` on Windows), or the script node runs for it: Claude Code installed by npm is `node <...>/bin/claude`. */
const isClaude = (command: string) => {
  const [first, second] = command.split(/\s+/).map(word => word.split(/[\\/]/).pop() ?? '');
  return /^claude(?:\.exe)?$/i.test(first) || (first === 'node' && second === 'claude');
};
const isCaffeinate = (command: string) => /(^|\/|\()caffeinate\b/.test(command);
const isZombie = (proc: Proc) => proc.stat.startsWith('Z');

function childrenOf(pid: number, procs: Proc[]): Proc[] {
  return procs.filter(proc => proc.ppid === pid);
}

/** A codex process: its binary, or node running it (`node .../codex`, `node .../codex.js`). */
const isCodex = (command: string) => {
  const [first, second] = command.split(/\s+/).map(word => path.basename(word));
  return first === 'codex' || (first === 'node' && (second === 'codex' || second === 'codex.js'));
};

/** An agy process: Google's native binary (`agy`, `agy.exe` on Windows), never under node. */
const isAgy = (command: string) => {
  const first = command.split(/\s+/)[0] ?? '';
  return /(^|[\\/])agy(\.exe)?$/i.test(first);
};

/**
 * Another CLI by its binary's name (qwen, pi): the binary itself (`qwen`, `qwen.exe`), or node running its script
 * (`node /usr/local/bin/qwen`, node's own options before it skipped).
 */
const isNamed = (name: string) => (command: string): boolean => {
  const words = command.split(/\s+/).map(word => path.basename(word));
  const own = (word: string | undefined) => !!word && word.replace(/\.(exe|cmd|js|mjs)$/i, '') === name;
  if (own(words[0])) return true;
  if (words[0]?.replace(/\.exe$/i, '') !== 'node') return false;
  return own(words.slice(1).find(word => !word.startsWith('-')));
};

/**
 * The CLI process of a terminal, by the name of the binary its provider runs (getProvider(...).binaryName): claude's
 * by default, codex's (the sleep pass, 2.0.4), agy's (2.0.7), or another's by its name (qwen, pi; BAC-906): the
 * terminal's own process when the shell exec'd it, else the first under it.
 */
export function cliProcess(terminalPid: number, procs: Proc[], binary = 'claude'): Proc | undefined {
  const isCli = binary === 'codex' ? isCodex : binary === 'agy' ? isAgy : binary === 'claude' ? isClaude : isNamed(binary);
  const relaunch = RELAUNCHED[binary];
  const queue = procs.filter(proc => proc.pid === terminalPid);
  for (let i = 0; i < queue.length && i < 64; i++) {
    if (!isCli(queue[i].command)) {
      queue.push(...childrenOf(queue[i].pid, procs));
      continue;
    }
    // The CLI npm starts may be a node that starts the real one, which is then the CLI, and what runs under it its
    // tools (measured on the VM, 17/12): codex's wrapper starts its native binary (`.../vendor/.../codex`), and
    // Qwen Code relaunches itself in a second node with more memory (its cli.js). Read as a tool at work, the real
    // one kept the agent `busy` at every pass.
    let cli = queue[i];
    for (let depth = 0; depth < 4; depth++) {
      const again = childrenOf(cli.pid, procs).find(c => !isZombie(c) && (isCli(c.command) || !!relaunch?.test(c.command)));
      if (!again) break;
      cli = again;
    }
    return cli;
  }
  return undefined;
}

/** A CLI that relaunches itself under a command its own name does not show: node running its package's script. */
const RELAUNCHED: Record<string, RegExp> = {
  qwen: /^\S*node(\.exe)?\s(?:-\S+\s+)*\S*[\\/]@qwen-code[\\/]qwen-code[\\/][^\s\\/]+\.js(\s|$)/i,
};

/** A process and every process under it, nearest first: a CLI and what it started (codex's own binary under npm's node). */
export function processTreeOf(pid: number, procs: Proc[]): number[] {
  const tree = [pid];
  for (let i = 0; i < tree.length && i < 512; i++) tree.push(...childrenOf(tree[i], procs).map(proc => proc.pid));
  return tree;
}

/** grok's background service, node running its script, or the `sh` that starts and guards it with that line. */
const GROK_SERVICE = /^(?:\S*\/)?(?:node|sh)\s.*\/xai-grok-agent-host\.cjs(?:\s|$)/;

/**
 * A part of grok itself, under its terminal's grok (measured on 2.0.21, one service per window): a launcher `sh`, the
 * service under it, and beside it a guard, a `sh` and a `cat`, that ends them all with grok. Its MCP servers and each of
 * its tools run under the service. Any other line is no part of it.
 */
function partOfGrok(proc: Proc, procs: Proc[]): boolean {
  if (GROK_SERVICE.test(proc.command)) return true;
  // The guard's own, under its `sh`: a `cat` under the service's node is a tool.
  return proc.command === 'cat' && procs.some(p => p.pid === proc.ppid && /^(?:\S*\/)?sh\s/.test(p.command) && GROK_SERVICE.test(p.command));
}

/**
 * The command of a live process under the CLI that is neither an MCP server nor caffeinate, if any. `grok`: grok's own
 * service is looked through, and what runs under it is read; the sleep rule asks for it (agent-sleep.ts), and the stall
 * watch goes on taking the service for work.
 */
export function toolAtWork(cliPid: number, procs: Proc[], mcpServers: readonly McpServerSpec[] = [], opts: { grok?: boolean } = {}): string | undefined {
  const queue = childrenOf(cliPid, procs);
  for (let i = 0; i < queue.length && i < 512; i++) {
    const proc = queue[i];
    if (isZombie(proc)) continue;
    if (isCaffeinate(proc.command) || isConfiguredMcpServer(proc.command, mcpServers)) continue;
    if (opts.grok && partOfGrok(proc, procs)) {
      queue.push(...childrenOf(proc.pid, procs));
      continue;
    }
    return proc.command;
  }
  return undefined;
}

/**
 * How long a turn's caffeinate lives: Claude Code starts `caffeinate -i -t 300`
 * and starts another while its event loop runs.
 */
const CAFFEINATE_SECONDS = 300;

/**
 * A live caffeinate under the CLI, younger than its 300 s: its event loop is
 * renewing it, so the CLI is alive. That is what an agent inside a long MCP
 * call (wait_for_agent, delegate_task) or a subagent shows, with nothing else
 * at work and nothing written to its transcript (the Audit's gate of #283). A
 * frozen loop renews nothing: the last one exits and stays a zombie (28/09).
 * Linux has no caffeinate, and the rule is then silence and no tool at work.
 */
export function signOfLife(cliPid: number, procs: Proc[]): boolean {
  return childrenOf(cliPid, procs).some(proc => isCaffeinate(proc.command) && !isZombie(proc)
    && (proc.age === undefined || proc.age < CAFFEINATE_SECONDS));
}

/**
 * How long the state mod's heartbeat may be silent (it beats every 15 s from
 * the CLI's own event loop) before a running session is stalled: twenty missed
 * beats, so a loop busy for a moment is never one.
 */
export const MOD_SILENCE_MS = 5 * 60_000;

/**
 * When the agent's stall began, or undefined when it is not stalled or nothing
 * is known. A session that runs the state mod (`beatAt`, its last heartbeat)
 * is judged by that alone: a frozen event loop stops it, a long tool, an MCP
 * wait or a subagent do not. Every other session by its transcript and what
 * runs under its CLI.
 */
export function stallOf(input: {
  status: string;
  provider?: string;
  transcriptWrittenAt: number | undefined;
  terminalPid: number | undefined;
  procs: Proc[] | undefined;
  now: number;
  beatAt?: number;
  beatTool?: string | null;
  endpoint?: boolean;
  requestInFlight?: boolean;
  mcpServers?: readonly McpServerSpec[];
}): number | undefined {
  if (input.status !== 'running') return undefined;
  const binary = input.provider === 'grok' ? 'grok' : 'claude';
  if (input.beatAt !== undefined) {
    if (input.now - input.beatAt >= MOD_SILENCE_MS) {
      if (input.terminalPid === undefined || !input.procs) return undefined;
      return cliProcess(input.terminalPid, input.procs, binary) ? input.beatAt : undefined;
    }
    // A live heartbeat spares an ordinary session. On an endpoint it only
    // spares one that is actually doing something: a tool named in the beat,
    // a request open, or a transcript written less than STALL_AFTER_MS ago.
    if (!input.endpoint || input.beatTool !== null || input.requestInFlight) return undefined;
    if (input.transcriptWrittenAt === undefined || input.terminalPid === undefined || !input.procs) return undefined;
    if (input.now - input.transcriptWrittenAt < STALL_AFTER_MS) return undefined;
    const cli = cliProcess(input.terminalPid, input.procs, binary);
    if (!cli || toolAtWork(cli.pid, input.procs, input.mcpServers)) return undefined;
    return input.transcriptWrittenAt;
  }
  if (input.provider && input.provider !== 'claude' && input.provider !== 'grok') return undefined;
  if (input.transcriptWrittenAt === undefined || input.terminalPid === undefined || !input.procs) return undefined;
  if (input.now - input.transcriptWrittenAt < STALL_AFTER_MS) return undefined;
  const cli = cliProcess(input.terminalPid, input.procs, binary);
  if (!cli) return undefined;
  if (toolAtWork(cli.pid, input.procs, input.mcpServers)) return undefined;
  if (signOfLife(cli.pid, input.procs)) return undefined;
  return input.transcriptWrittenAt;
}

/** The last write to the agent's current transcript, from the folder its CLI runs in. */
export function transcriptWrittenAt(agent: AgentStatus): number | undefined {
  const sessionId = agent.currentSessionId;
  if (!sessionId) return undefined;
  let latest: number | undefined;
  for (const root of [agent.ptyCwd, agent.worktreePath, agent.projectPath]) {
    if (!root) continue;
    for (const spelling of spellingsOf(root)) {
      const file = agent.provider === 'grok' ? grokTranscriptPath(spelling, sessionId) : transcriptPath(spelling, sessionId);
      if (!file) continue;
      try {
        const written = fs.statSync(file).mtimeMs;
        latest = latest === undefined ? written : Math.max(latest, written);
      } catch { /* not this spelling */ }
    }
  }
  return latest;
}

function announce(agent: AgentStatus): void {
  emitAgentStatus(agent.id);
  broadcastToAllWindows('agent:status', { type: 'status', agentId: agent.id, status: agent.status, timestamp: new Date().toISOString() });
  scheduleTick();
}

/** One look at the fleet. `procs` and `writtenAt` for the tests; ps and the transcripts otherwise. */
/** The state mod's last heartbeat for the agent's current session, when it runs the mod. */
function beatOf(agent: AgentStatus): { at: number; tool: string | null } | undefined {
  const beat = modBeatFor(agent.id);
  return beat && beat.sessionId === agent.currentSessionId ? beat : undefined;
}

export async function checkStalls(
  now: number = Date.now(),
  read: {
    procs?: () => Promise<Proc[] | undefined>;
    writtenAt?: (agent: AgentStatus) => number | undefined;
    mcpServers?: (agent: AgentStatus) => readonly McpServerSpec[];
  } = {},
): Promise<void> {
  const candidates = [...agents.values()].filter(a => a.ptyId && (a.status === 'running' || !!a.stalledSince));
  const procs = candidates.length ? await (read.procs ?? readProcesses)() : undefined;
  for (const agent of agents.values()) {
    if (!agent.ptyId) continue;
    const wasStalled = !!agent.stalledSince;
    if (agent.status !== 'running' && !wasStalled) continue;
    const beat = beatOf(agent);
    const since = stallOf({
      status: 'running',
      provider: agent.provider,
      transcriptWrittenAt: (read.writtenAt ?? transcriptWrittenAt)(agent),
      terminalPid: ptyProcesses.get(agent.ptyId)?.pid,
      procs,
      now,
      beatAt: beat?.at,
      beatTool: beat?.tool,
      endpoint: !!agent.endpointId,
      requestInFlight: requestInFlightCount(agent.id) > 0,
      mcpServers: (read.mcpServers ?? (a => mcpServersFor(a.provider === 'grok' ? 'grok' : 'claude', a)))(agent),
    });
    const sinceIso = since === undefined ? undefined : new Date(since).toISOString();

    if (wasStalled) {
      if (agent.status === 'error' && agent.endpointId) {
        if (sinceIso !== undefined) continue;
        // The transcript moved or the CLI spoke: back to running.
        agent.stalledSince = undefined;
        agent.status = 'running';
        agent.error = undefined;
        agent.waitingReason = undefined;
        announce(agent);
        continue;
      }
      if (agent.status !== 'running') {
        agent.stalledSince = undefined;
        if (agent.endpointId) agent.error = undefined;
        announce(agent);
        continue;
      }
      // An ordinary agent keeps the status its CLI gave it: the same silence
      // keeps its mark, and a write, another status or a new silence is read
      // as it always was.
      if (sinceIso !== undefined && sinceIso === agent.stalledSince) continue;
      if (sinceIso === undefined) {
        agent.stalledSince = undefined;
        announce(agent);
        continue;
      }
      const minutes = Math.floor((now - since!) / 60_000);
      agent.stalledSince = sinceIso;
      announce(agent);
      reportStall(agent, minutes);
      continue;
    }

    if (sinceIso === undefined) continue;
    const minutes = Math.floor((now - since!) / 60_000);
    agent.stalledSince = sinceIso;
    if (agent.provider === 'grok') agent.hooksHeard = false;
    if (agent.endpointId) {
      agent.status = 'error';
      agent.error = `This agent looks frozen: it has written nothing to its transcript for ${minutes} minutes and has no tool running. Read its output; if nothing moves, stop it and start it again with a brief of what is already done.`;
      agent.lastActivity = new Date().toISOString();
    }
    announce(agent);
    reportStall(agent, minutes);
  }
}

let timer: ReturnType<typeof setInterval> | undefined;

export function startStallWatch(): void {
  if (timer) return;
  timer = setInterval(() => {
    checkStalls().catch(err => console.warn('[stall-watch] check failed:', err));
  }, CHECK_EVERY_MS);
  timer.unref?.();
}

export function stopStallWatch(): void {
  if (timer) clearInterval(timer);
  timer = undefined;
}

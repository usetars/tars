import * as path from 'path';
import type * as pty from 'node-pty';
import { DATA_DIR } from '../constants';
import { dialogShown, sessionStarting } from '../core/agent-launch';
import { agents } from '../core/agent-manager';
import { cliStoppedIn } from '../core/agent-pty';
import { fieldInUse, ptyProcesses, writeProgrammaticInput } from '../core/pty-manager';
import { claudeFieldShown } from '../core/terminal-mirror';
import { toolsHeardIn } from '../core/tools-heard';
import { getProvider } from '../providers';
import type { AgentStatus } from '../types';
import { broadcastToAllWindows } from '../utils/broadcast';
import { versionAtLeast } from '../utils/version';
import { retentionLog } from './agent-tmp';
import { lastLocalCommandAt } from './agent-truth';
import { SHARED_MCP_SERVERS, sharedMcpTarget } from './mcp-shared';

/**
 * An open agent has its tools again after Tars, or one of its shared tool servers, was away.
 *
 * Claude Code tries a server that stopped answering five times, about 80 s in all, then never again in that session
 * (measured on 2.1.358, 2026-12-25). Its own `/mcp reconnect all` (2.1.284) tries every failed server again and keeps
 * the conversation. So once Tars answers again after more than OUTAGE_MS, that command is typed into each open Claude
 * Code that has Tars's tools: at rest, its field empty and on the screen, nothing asked there; in doubt nothing is
 * typed and the next look decides. MAX_TRIES per return, each in ~/.tars/logs/tools.log, then the window is told.
 *
 * What proves the tools: every server the agent uses has answered since; or the command is on record and each server it
 * asked answered. Tars is up by then, so a command that asked for nothing had nothing to reconnect.
 *
 * The other CLIs run copies of the servers of their own, and have no such command here: after Tars was held, theirs are
 * `unknown` until one of their tools calls Tars.
 */

export const OUTAGE_MS = 45_000;
export const LOOK_EVERY_MS = 5_000;
/** How long the servers still away are waited for once Tars is back: they return one after the other, one return in all. */
const OTHERS_WAIT_MS = 30_000;
/** How long a try has to bring the tools back. */
const TRY_WAIT_MS = 60_000;
const MAX_TRIES = 2;
const API = 'api';
const COMMAND = '/mcp reconnect all';
const COMMAND_SINCE = '2.1.284';

/** `waiting`: Tars is bringing them back. `cut`: it could not. `unknown`: a CLI that says nothing of them. */
export type ToolsState = 'waiting' | 'cut' | 'unknown';
export interface AgentTools { agentId: string; state: ToolsState }
type Owed = AgentTools & { backAt: number; tries: number; typedAt?: number; atRest?: boolean };

const owed = new Map<pty.IPty, Owed>();
const log = (agent: AgentStatus | undefined, id: string, what: string) =>
  retentionLog(`[tools] ${agent?.name || 'an agent'} (${id}): ${what}`, path.join(DATA_DIR, 'logs', 'tools.log'));
const terminalOf = (agent: AgentStatus | undefined) => (agent?.ptyId ? ptyProcesses.get(agent.ptyId) : undefined);
const canReconnect = (terminal: pty.IPty) => versionAtLeast(toolsHeardIn(terminal)?.version ?? '0.0.0', COMMAND_SINCE);

/** The agent's tools as the window and the log have them: null once they are back, or its CLI is gone. */
function say(o: Owed, state: ToolsState | null): void {
  if (state) o.state = state;
  broadcastToAllWindows('agent:tools', { agentId: o.agentId, state });
  log(agents.get(o.agentId), o.agentId, state ?? 'back, or its CLI has ended');
}

/** Tars answers again: each open agent whose tools may be cut. `whole`: Tars itself was away, not one server alone. */
function comeBack(whole: boolean): void {
  for (const agent of agents.values()) {
    const terminal = terminalOf(agent);
    if (!terminal || cliStoppedIn(terminal)) continue;
    const shares = !!toolsHeardIn(terminal)?.servers.size;
    if (!shares && (!whole || getProvider(agent.provider).binaryName === 'claude')) continue;
    const o: Owed = { agentId: agent.id, state: !shares ? 'unknown' : canReconnect(terminal) ? 'waiting' : 'cut', tries: 0, backAt: Date.now() };
    owed.set(terminal, o);
    say(o, o.state);
  }
}

function toolsAnswer(terminal: pty.IPty, agent: AgentStatus, o: Owed): boolean {
  const heard = toolsHeardIn(terminal);
  if (o.state === 'unknown') return (heard?.calledAt ?? 0) >= o.backAt;
  const servers = [...(heard?.servers.values() ?? [])];
  if (servers.every(s => s.ok && s.at >= o.backAt)) return true;
  const typedAt = o.typedAt;
  return typedAt !== undefined && (lastLocalCommandAt(agent) ?? 0) >= typedAt && servers.every(s => s.ok || s.at < typedAt);
}

/** Nothing runs, is typed, asked or shown there but the CLI's own empty field. */
function free(agent: AgentStatus, terminal: pty.IPty): boolean {
  return agent.status !== 'running' && !sessionStarting(agent) && !dialogShown(agent, terminal) && claudeFieldShown(terminal) && !fieldInUse(terminal);
}

function look(terminal: pty.IPty, o: Owed): void {
  const agent = agents.get(o.agentId);
  if (!agent || terminalOf(agent) !== terminal || cliStoppedIn(terminal) || toolsAnswer(terminal, agent, o)) {
    say(o, null);
    owed.delete(terminal);
    return;
  }
  if (o.state !== 'waiting' || (o.typedAt !== undefined && Date.now() - o.typedAt < TRY_WAIT_MS)) return;
  if (o.tries >= MAX_TRIES) return say(o, 'cut');
  // Seen free twice in a row: a turn that has just ended may still be ending, or the next about to begin.
  const before = o.atRest;
  o.atRest = free(agent, terminal);
  if (!before || !o.atRest) return;
  o.atRest = false;
  o.typedAt = Date.now();
  o.tries++;
  const outcome = writeProgrammaticInput(terminal, COMMAND, true, { agentId: agent.id, from: 'Tars', gesture: true, settles: true });
  log(agent, agent.id, `${COMMAND} ${outcome}, try ${o.tries} of ${MAX_TRIES}`);
}

/** What the window shows of each agent whose tools are not known to work; an agent absent from it has them. */
export function toolsStates(): AgentTools[] {
  return [...owed.values()].map(({ agentId, state }) => ({ agentId, state }));
}

/** The window's button: two more tries, at rest as ever. `restart`: this CLI has no such command, a restart does it. */
export function retryTools(agentId: string): { success: boolean; restart?: true } {
  const terminal = terminalOf(agents.get(agentId));
  const o = terminal && owed.get(terminal);
  if (!o) return { success: false };
  if (!canReconnect(terminal)) return { success: false, restart: true };
  Object.assign(o, { tries: 0, typedAt: undefined, atRest: false });
  say(o, 'waiting');
  return { success: true };
}

export function startToolsComeBack(opts: {
  /** Electron's powerMonitor: the computer asleep stops the agents with Tars, so its sleep is no absence. */
  power: { on(event: 'suspend' | 'resume', listener: () => void): unknown };
  /** Whether Tars's API listens: every CLI's tools go through it. */
  apiAnswers: () => boolean;
  now?: () => number;
}): () => void {
  const now = opts.now ?? (() => performance.now());
  let last = now();
  let asleep = false;
  let back: { at: number; whole: boolean } | undefined;
  /** The API and each shared server that answered once and does not now, since when. */
  const away = new Map<string, number>();
  const answered = new Set<string>();
  opts.power.on('suspend', () => { asleep = true; });
  opts.power.on('resume', () => { asleep = false; last = now(); });
  const timer = setInterval(() => {
    const at = now();
    const held = !asleep && at - last - LOOK_EVERY_MS > OUTAGE_MS;
    last = at;
    if (held) back = { at, whole: true };
    for (const name of [API, ...SHARED_MCP_SERVERS]) {
      const since = away.get(name);
      if (name === API ? opts.apiAnswers() : sharedMcpTarget(name)) {
        answered.add(name);
        away.delete(name);
        if (since !== undefined && at - since > OUTAGE_MS) back ??= { at, whole: name === API };
      } else if (answered.has(name) && since === undefined) away.set(name, at);
    }
    if (back && !held && (!away.size || at - back.at >= OTHERS_WAIT_MS)) {
      comeBack(back.whole);
      back = undefined;
    }
    for (const [terminal, o] of [...owed]) look(terminal, o);
  }, LOOK_EVERY_MS);
  timer.unref?.();
  return () => { clearInterval(timer); owed.clear(); };
}

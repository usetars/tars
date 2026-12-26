import type * as pty from 'node-pty';
import type { AgentStatus } from '../types';
import { ptyProcesses } from './pty-manager';

/**
 * What Tars heard of the tools of the CLI in each agent's terminal: which of the shared servers it asked, whether each
 * answered last time, and the version Claude Code says of itself on every such request (`claude-code/2.1.358 (cli)`).
 * Kept by the terminal, so a CLI started in another begins with nothing heard. Read by services/tools-come-back.ts.
 *
 * The version (`User-Agent`) and `x-tars-client` are what the caller says, and whoever holds an agent's token can say
 * anything there. The agent is not: it is the token's own (resolveCaller), and a server's name is one of
 * SHARED_MCP_SERVERS. So the worst is about that agent alone: one fixed command typed into its own Claude Code at rest,
 * its field empty, twice at most per return of Tars, or its own cut tools shown as working. Nothing of what the caller
 * sends is ever typed, and no other agent is touched.
 */
export interface ToolsHeard {
  version?: string;
  servers: Map<string, { at: number; ok: boolean }>;
  /** The last call one of Tars's tools made for this agent, whatever its CLI. */
  calledAt?: number;
}

const heard = new WeakMap<pty.IPty, ToolsHeard>();
type Asking = Pick<AgentStatus, 'ptyId'> | undefined;

function of(agent: Asking): ToolsHeard | undefined {
  const terminal = agent?.ptyId ? ptyProcesses.get(agent.ptyId) : undefined;
  if (!terminal) return undefined;
  let known = heard.get(terminal);
  if (!known) heard.set(terminal, known = { servers: new Map() });
  return known;
}

/** One request of its CLI to a shared server, once answered. A GET is a stream left open and a DELETE a goodbye: neither says a tool answers. */
export function noteToolsRequest(agent: Asking, server: string, method: string | undefined, status: number, userAgent: string | undefined): void {
  const known = method === 'POST' ? of(agent) : undefined;
  if (!known) return;
  known.version = /^claude-code\/(\d+\.\d+\.\d+)/.exec(userAgent ?? '')?.[1];
  known.servers.set(server, { at: Date.now(), ok: status < 400 });
}

/** One of Tars's tools called Tars back for this agent: they work, on any CLI. */
export function noteToolsCall(agent: Asking): void {
  const known = of(agent);
  if (known) known.calledAt = Date.now();
}

export const toolsHeardIn = (terminal: pty.IPty): ToolsHeard | undefined => heard.get(terminal);

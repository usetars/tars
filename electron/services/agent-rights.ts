import { agents } from '../core/agent-manager';
import { hasOrchestratorPowers } from '../core/agent-role';
import { replyTargetOf } from '../core/reply-target';
import { agentInbox } from './agent-inbox';
import type { AgentStatus } from '../types';

/**
 * What an agent may do, from Tars's own record of it (BAC-1243).
 *
 * An orchestrator creates agents and writes to Slack and Discord. A worker
 * does neither: it asks its orchestrator. Two cases keep what a worker needs:
 * the only agent of a project that has no orchestrator keeps all three, and a
 * worker a person last wrote to from Slack or Discord may answer there, in
 * that channel (and thread, on Slack) only. Nothing here reads a header: the
 * caller is the agent its bearer token names.
 */

/** What a caller refused on Slack or Discord is told: the rule, and whom to ask, who is somebody "orchestrator" reaches. */
export function writeRefusal(callerAgentId: string | undefined): string {
  if (!callerAgentId || !agents.has(callerAgentId)) {
    return 'Only an agent of Tars writes to Slack or Discord, with its own token: an orchestrator, or a worker where a person last wrote to it.';
  }
  const rule = 'A worker writes to Slack or Discord only where a person last wrote to it';
  return replyTargetOf('orchestrator', callerAgentId, agents)
    ? `${rule}: ask the project's orchestrator (send_message to "orchestrator").`
    : `${rule}, and this project has no orchestrator: the user can make one in the Agents page of Tars.`;
}

export type ChannelReply = { channel: 'Slack' | 'Discord'; channelId: string; threadTs?: string };

export interface AgentRights {
  /** The project's orchestrator, or a chat's runner, which has its powers. */
  orchestrator: boolean;
  /** The only agent of a project that has no orchestrator. */
  lone: boolean;
  /** The Slack or Discord message a person last sent this agent, when there is one. */
  reply?: ChannelReply;
}

/** The channel a person last wrote to this agent from, if that is the newest message in its inbox. */
function replyOf(agentId: string): ChannelReply | undefined {
  const entries = agentInbox().list(agentId);
  const last = entries[entries.length - 1];
  if (!last || last.sender.kind !== 'channel') return undefined;
  const { channel, channelId, threadTs } = last.sender;
  if ((channel !== 'Slack' && channel !== 'Discord') || !channelId) return undefined;
  return { channel, channelId, ...(threadTs ? { threadTs } : {}) };
}

export function rightsOf(agent: AgentStatus): AgentRights {
  if (hasOrchestratorPowers(agent)) return { orchestrator: true, lone: false };
  let hasOrchestrator = false;
  let others = 0;
  for (const other of agents.values()) {
    if (other.projectPath !== agent.projectPath) continue;
    if (hasOrchestratorPowers(other)) { hasOrchestrator = true; break; }
    if (other.id !== agent.id && other.kind !== 'chat') others++;
  }
  const lone = !hasOrchestrator && others === 0;
  if (lone) return { orchestrator: false, lone: true };
  const reply = replyOf(agent.id);
  return { orchestrator: false, lone: false, ...(reply ? { reply } : {}) };
}

/** The rights of the agent a token names, or nothing for the shared token and an agent Tars does not know. */
export function callerRights(callerAgentId: string | undefined): AgentRights | undefined {
  const agent = callerAgentId ? agents.get(callerAgentId) : undefined;
  return agent ? rightsOf(agent) : undefined;
}

export function mayCreateAgent(rights: AgentRights): boolean {
  return rights.orchestrator || rights.lone;
}

export function mayWriteSlack(rights: AgentRights): boolean {
  return rights.orchestrator || rights.lone || rights.reply?.channel === 'Slack';
}

export function mayWriteDiscord(rights: AgentRights): boolean {
  return rights.orchestrator || rights.lone || rights.reply?.channel === 'Discord';
}

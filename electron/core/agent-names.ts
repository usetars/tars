import { hasOrchestratorPowers } from './agent-role';
import { envelopeValue } from '../utils/envelope-value';

/**
 * Which agent a caller writes, and what it reads when it wrote none (BAC-890, a team's trial of 2026-12-16: a lead on
 * a small model wrote its own id, then a teammate's name, and was told nothing it could use).
 *
 * A name is for the caller's own project only, the one of the agent its token names, and must be the agent's, exactly:
 * a near one reaches nobody, and one that two agents have is refused, never chosen between. Every sentence here names
 * that project's agents and no other, and says the same words whether or not the name, or the id, exists elsewhere.
 * Each name is quoted as envelopeValue does: it is free text, chosen by a person or an agent.
 */
export interface NamedAgent { id: string; name?: string; projectPath: string; role?: string; kind?: string }

export type Written<A> = { agent: A } | { shared: A[] } | undefined;

/** The agent `written` names for `caller`: by its id, else by its exact name in the caller's project. */
export function agentWritten<A extends NamedAgent>(written: string, caller: A | undefined, fleet: ReadonlyMap<string, A>): Written<A> {
  const byId = fleet.get(written);
  if (byId) return { agent: byId };
  if (!caller) return undefined;
  const named = [...fleet.values()].filter((a) => a.projectPath === caller.projectPath && a.kind !== 'chat' && !!a.name && a.name === written);
  return named.length > 1 ? { shared: named } : named.length ? { agent: named[0] } : undefined;
}

/** The other agents of `caller`'s project, a chat's runner left out, as every team Tars lists. */
export function teamOf<A extends NamedAgent>(caller: A, fleet: ReadonlyMap<string, A>): A[] {
  return [...fleet.values()].filter((a) => a.projectPath === caller.projectPath && a.id !== caller.id && a.kind !== 'chat');
}

/** How many agents a refusal names: past them, list_agents. */
const NAMED_MAX = 20;

function named(team: ReadonlyArray<NamedAgent>): string {
  const more = team.length - NAMED_MAX;
  return team.slice(0, NAMED_MAX).map((a) => `${envelopeValue(a.name || a.id)} (${a.id})`).join(', ')
    + (more > 0 ? `, and ${more} more that list_agents shows` : '');
}

/** An id or a name that is nobody's in the caller's project. Never repeats what was written, nor says where else it is. */
export function unknownAgentText(caller: NamedAgent | undefined, team: ReadonlyArray<NamedAgent>): string {
  if (!caller) return 'Agent not found';
  return team.length
    ? `Agent not found: no agent of your project has that id, or exactly that name. The other agents of your project: ${named(team)}.`
    : 'Agent not found: your project has no other agent.';
}

/** A name several agents of the caller's project have. */
export function sharedNameText(shared: ReadonlyArray<NamedAgent>): string {
  return `${shared.length} agents of your project have that name: nothing was sent. Write the id of the one you mean: ${named(shared)}.`;
}

/**
 * A task an agent hands itself: never taken, since the task would wait for the caller's turn to end, and that turn for
 * the task. Who leads most likely wrote the wrong id, and is given its team's. A worker hands work to nobody.
 */
export function selfOrderRefusal(caller: NamedAgent, team: ReadonlyArray<NamedAgent>): string {
  const you = `${envelopeValue(caller.name || caller.id)} (${caller.id}) is you, the agent making this call: a task you hand yourself waits for your turn to end, `
    + 'and your turn for the task. Nothing was handed over.';
  if (!hasOrchestratorPowers(caller)) return `${you} Do it yourself, in this turn.`;
  if (!team.length) return `${you} Your project has no other agent: do it yourself, or make one with create_agent.`;
  return `${you} Hand it to another agent of your project, by its id: ${named(team)}.`;
}

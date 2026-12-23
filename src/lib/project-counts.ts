import type { AgentStatus } from '@/types/electron';
import { blockedReason } from './blocked-reason';

/**
 * What an agent is doing, and how many of a project's agents do it: the one place that works it out, for the sidebar and
 * for Home. Every agent of the project counts once, its orchestrator and the ones that run its chats included.
 */

export type RowState = 'working' | 'asks' | 'error' | 'waking' | 'asleep' | 'stopped' | 'rest';

type Stated = Pick<AgentStatus, 'status'> & Partial<Pick<AgentStatus, 'waitingOn' | 'permissionAsk' | 'restSince' | 'programStatus'>> & {
  /** Who wakes it, or only that somebody does, as a chat's record says it. */
  waking?: AgentStatus['waking'] | boolean;
};

/**
 * "Asks you" is a permission or a question. A CLI at its prompt is `waiting` too, and is at rest: only then does the
 * record keep `restSince`. A wait Tars cannot name still asks, rather than being passed over. So does an agent whose CLI
 * says it is blocked (OSC 7501), whatever its turns say, as its panel's word does.
 */
export function stateOf(agent: Stated): RowState {
  if (agent.waking) return 'waking';
  switch (agent.status) {
    case 'running': return blockedReason(agent) ? 'asks' : 'working';
    case 'waiting': return blockedReason(agent) || agent.waitingOn || agent.permissionAsk || !agent.restSince ? 'asks' : 'rest';
    case 'error': return 'error';
    case 'asleep': return 'asleep';
    case 'stopped': return 'stopped';
    default: return 'rest';
  }
}

/** One path for a folder, however it was saved. */
export const pathOf = (path: string) => path.replace(/[\\/]+$/, '') || path;

export type ProjectCounts = Record<RowState, number>;

export function countsOf(agents: readonly AgentStatus[], projectPath: string): ProjectCounts {
  const counts: ProjectCounts = { asks: 0, working: 0, error: 0, waking: 0, stopped: 0, asleep: 0, rest: 0 };
  const project = pathOf(projectPath);
  for (const agent of agents) if (agent.projectPath && pathOf(agent.projectPath) === project) counts[stateOf(agent)] += 1;
  return counts;
}

/** `1 asks you · 2 working`: who asks first; those at rest only when nobody works or asks. */
export function countsLine(counts: ProjectCounts): string {
  const busy = counts.asks + counts.working > 0;
  const say = (n: number, one: string, many = one) => (n > 0 ? [`${n} ${n === 1 ? one : many}`] : []);
  return [
    ...say(counts.asks, 'asks you', 'ask you'),
    ...say(counts.working, 'working'),
    ...say(counts.error, 'error', 'errors'),
    ...say(counts.waking, 'waking'),
    ...say(counts.stopped, 'stopped'),
    ...(busy ? [] : [...say(counts.asleep, 'asleep'), ...say(counts.rest, 'idle')]),
  ].join(' · ');
}

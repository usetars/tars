import type { AgentStatus } from '@/types/electron';
import { getProviderDef } from './providers';
import { pathOf, stateOf, type RowState } from './project-counts';

/**
 * What the Agents page says and keeps (7.35 of design/b/agents.pen): the line over its title, its filters, and what an
 * agent's detail shows. Its failures are listed, and pinned, in __tests__/lib/agents-page.test.ts.
 */

/** A filter of the page. One that wakes is under Idle, whose word its status is until its CLI is up. */
export type AgentFilter = 'all' | Exclude<RowState, 'waking'>;

export const AGENT_FILTERS: ReadonlyArray<{ value: AgentFilter; label: string }> = [
  { value: 'all', label: 'All' },
  { value: 'working', label: 'Working' },
  { value: 'asks', label: 'Asks you' },
  { value: 'rest', label: 'Idle' },
  { value: 'asleep', label: 'Asleep' },
  { value: 'stopped', label: 'Stopped' },
  { value: 'error', label: 'Error' },
];

function filterOf(agent: AgentStatus): Exclude<AgentFilter, 'all'> {
  const state = stateOf(agent);
  return state === 'waking' ? 'rest' : state;
}

const inProject = (agent: AgentStatus, project: string | null) => project === null || pathOf(agent.projectPath) === pathOf(project);

export function filterCounts(agents: readonly AgentStatus[], project: string | null): Record<AgentFilter, number> {
  const counts: Record<AgentFilter, number> = { all: 0, working: 0, asks: 0, rest: 0, asleep: 0, stopped: 0, error: 0 };
  for (const agent of agents) {
    if (!inProject(agent, project)) continue;
    counts.all += 1;
    counts[filterOf(agent)] += 1;
  }
  return counts;
}

export interface AgentsKept { project: string | null; state: AgentFilter; query: string }

export function keepAgent(agent: AgentStatus, { project, state, query }: AgentsKept): boolean {
  if (!inProject(agent, project) || (state !== 'all' && filterOf(agent) !== state)) return false;
  const words = query.trim().toLowerCase();
  return !words || [agent.name, agent.branchName].some(said => said?.toLowerCase().includes(words));
}

const count = (n: number, one: string) => `${n} ${one}${n === 1 ? '' : 's'}`;
export const agentCount = (n: number) => count(n, 'agent');

/** `2 at work · 1 asks you · 7 agents in 3 projects`. */
export function agentsLine(agents: readonly AgentStatus[]): string {
  if (agents.length === 0) return agentCount(0);
  const { working, asks } = filterCounts(agents, null);
  const projects = new Set(agents.map(agent => pathOf(agent.projectPath))).size;
  return [
    working > 0 && `${working} at work`,
    asks > 0 && `${asks} ${asks === 1 ? 'asks' : 'ask'} you`,
    `${agentCount(agents.length)} in ${count(projects, 'project')}`,
  ].filter(Boolean).join(' · ');
}

export type DetailTab = 'team' | 'git' | 'memory' | 'skills' | 'approvals';

export const DETAIL_TABS: Record<DetailTab, string> = { team: 'Team', git: 'Git', memory: 'Memory', skills: 'Skills', approvals: 'Approvals' };

export const detailTabs = (agent: Pick<AgentStatus, 'role'>): DetailTab[] =>
  agent.role === 'orchestrator' ? ['team', 'git', 'memory', 'approvals'] : ['git', 'memory', 'skills', 'approvals'];

/** Whether its CLI is the claude binary: Claude Code, and every provider reached with a key. */
export function runsClaude(provider: AgentStatus['provider']): boolean {
  const def = provider ? getProviderDef(provider) : undefined;
  return !provider || provider === 'claude' || (!!def && !def.requiresCli);
}

/** The file of instructions the agent's CLI reads at the top of its project, among the project's files. */
export function instructionsFile(files: readonly string[], provider: AgentStatus['provider']): string | null {
  const read = runsClaude(provider) ? ['CLAUDE.md', 'AGENTS.md'] : provider === 'gemini' ? ['GEMINI.md', 'AGENTS.md'] : ['AGENTS.md'];
  return read.find(name => files.includes(name)) ?? null;
}

const TEAM: ReadonlyArray<{ word: string; states: ReadonlyArray<AgentFilter> }> = [
  { word: 'Working', states: ['asks', 'working'] },
  { word: 'Idle', states: ['rest'] },
  { word: 'Asleep', states: ['asleep'] },
  { word: 'Stopped', states: ['stopped'] },
  { word: 'Error', states: ['error'] },
];

/** The other agents of an orchestrator's project, by what they do. */
export function teamByState(agents: readonly AgentStatus[], lead: Pick<AgentStatus, 'id' | 'projectPath'>): Array<{ word: string; agents: AgentStatus[] }> {
  const team = agents.filter(agent => agent.id !== lead.id && inProject(agent, lead.projectPath));
  return TEAM
    .map(({ word, states }) => ({ word, agents: states.flatMap(state => team.filter(agent => filterOf(agent) === state)) }))
    .filter(group => group.agents.length > 0);
}

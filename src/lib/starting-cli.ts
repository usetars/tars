import type { AgentPermissionMode } from '@/types/agent';
import type { AgentProvider, AgentStatus, TeamTemplate } from '@/types/electron';
import { KEY_PROVIDERS } from '@/lib/key-providers';
import { PROGRAMS, usable, type ProgramId, type ProgramState } from '@/lib/setup-programs';

/**
 * What a new agent, a built-in team and a built-in template open on (BAC-1174: no CLI is the main one). A built-in is
 * written for Claude Code in main; it is shown, and made, on what the user has. Whether a program can run is its state in
 * lib/setup-programs.ts, the one the setup assistant shows.
 */
export interface StartingRun {
  provider: AgentProvider;
  /** Absent: the program's own choice. */
  model?: string;
  /** The user's server of models it runs on. */
  endpointId?: string;
}

/** What can be started on Ollama, a provider's key or a server of one's own, the first one first. Any other program is its own. */
export type Runs = Partial<Record<ProgramId, readonly StartingRun[]>>;

/** `pending`: a program that could change the answer is still looked for. */
export interface Starting { pending: boolean; run: StartingRun | null }

type Made = Pick<AgentStatus, 'provider' | 'createdAt' | 'kind' | 'endpointId'>;

const HOSTED: readonly ProgramId[] = ['ollama', 'keys'];
const STARTS = PROGRAMS.filter(p => p.starts).map(p => p.id);

function programOf({ provider = 'claude', endpointId }: Made): ProgramId | undefined {
  if (endpointId || KEY_PROVIDERS.some(k => k.id === provider)) return 'keys';
  return STARTS.find(id => id === provider);
}

/**
 * The program of the user's last agent if it can run, else of the one before it, and so on; else the first ready one,
 * else the first installed one, in the assistant's order. `wait` false: what is not known by now cannot run.
 */
export function startingOn(states: Readonly<Record<ProgramId, ProgramState>>, runs: Runs, agents: readonly Made[] | null, wait = true): Starting {
  const PENDING: Starting = { pending: true, run: null };
  if (!agents && wait) return PENDING;
  const runsOf = (id: ProgramId): readonly StartingRun[] => HOSTED.includes(id) ? runs[id] ?? [] : [{ provider: id as AgentProvider }];
  const looked = (id: ProgramId) => wait && states[id].kind === 'checking';

  const made = (agents ?? []).filter(a => a.kind !== 'chat').sort((a, b) => (b.createdAt ?? '').localeCompare(a.createdAt ?? ''));
  for (const agent of made) {
    const id = programOf(agent);
    if (!id) continue;
    if (looked(id)) return PENDING;
    const run = usable(states[id])
      && runsOf(id).find(r => r.provider === (agent.provider ?? 'claude') && r.endpointId === (agent.endpointId || undefined));
    if (run) return { pending: false, run };
  }
  if (STARTS.some(looked)) return PENDING;
  for (const kind of ['ready', 'installed'] as const) {
    const run = STARTS.filter(id => states[id].kind === kind).flatMap(runsOf)[0];
    if (run) return { pending: false, run };
  }
  return { pending: false, run: null };
}

interface Runnable { provider: AgentProvider; model?: string; endpointId?: string; permissionMode?: AgentPermissionMode }

/** A built-in, or one of its members, on what it starts on. Its model was the other program's: it is left behind. */
export function onStartingRun<T extends Runnable>(item: T, run: StartingRun | null): T {
  if (!run || (item.provider === run.provider && !run.endpointId)) return item;
  const { provider, model, endpointId } = run;
  return {
    ...item, provider, model, ...(endpointId ? { endpointId } : {}),
    // Claude Code's auto mode has no answer from a server of models (BAC-964): it asks there, never more rights than it had.
    ...(endpointId && provider === 'claude' && item.permissionMode === 'auto' ? { permissionMode: 'normal' as const } : {}),
  };
}

export function onStartingTeam(team: TeamTemplate, run: StartingRun | null): TeamTemplate {
  return team.builtin && run ? { ...team, members: team.members.map(m => onStartingRun(m, run)) } : team;
}

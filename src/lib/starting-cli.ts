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

/** `pending`: a program that could change the answer is still looked for. `lack`: what to install, when nothing can run. */
export interface Starting { pending: boolean; run: StartingRun | null; lack?: string | null }

type Made = Pick<AgentStatus, 'provider' | 'createdAt' | 'kind' | 'endpointId' | 'obsidianVaultPaths' | 'cliByAgent' | 'cliChosenAt'>;

const HOSTED: readonly ProgramId[] = ['ollama', 'keys'];
const STARTS = PROGRAMS.filter(p => p.starts).map(p => p.id);

function programOf({ provider = 'claude', endpointId }: Made): ProgramId | undefined {
  if (endpointId || KEY_PROVIDERS.some(k => k.id === provider)) return 'keys';
  return STARTS.find(id => id === provider);
}

/**
 * When the user chose this agent's program, or '' when they did not: they moved it there in the window, or made it there,
 * which always writes `obsidianVaultPaths` (the local API never did, and marks its own since 3.0.0). Main says the same
 * for an agent made with no CLI named (electron/services/pick-cli.ts).
 */
const chosenAt = (a: Made): string =>
  a.kind === 'chat' || a.cliByAgent ? '' : a.cliChosenAt ?? (Array.isArray(a.obsidianVaultPaths) ? a.createdAt : undefined) ?? '';

/**
 * The program the user last chose for an agent if it can run, else the one chosen before it, and so on; else the first ready
 * one, else the first installed one, in the assistant's order. A server of models follows the same rule for the program that
 * uses it. `wait` false: what is not known by now cannot run.
 */
export function startingOn(states: Readonly<Record<ProgramId, ProgramState>>, runs: Runs, agents: readonly Made[] | null, wait = true): Starting {
  const PENDING: Starting = { pending: true, run: null };
  if (!agents && wait) return PENDING;
  const runsOf = (id: ProgramId): readonly StartingRun[] => HOSTED.includes(id) ? runs[id] ?? [] : [{ provider: id as AgentProvider }];
  const looked = (id: ProgramId) => wait && states[id].kind === 'checking';

  const made = (agents ?? []).filter(chosenAt).sort((a, b) => chosenAt(b).localeCompare(chosenAt(a)));
  for (const agent of made) {
    const id = programOf(agent);
    if (!id) continue;
    if (looked(id)) return PENDING;
    const run = usable(states[id])
      && runsOf(id).find(r => r.provider === (agent.provider ?? 'claude') && r.endpointId === (agent.endpointId || undefined));
    if (run) return { pending: false, run };
  }
  if (STARTS.some(looked)) return PENDING;
  // On a server, a program needs no account of its own: one signed out still runs there, after the others.
  const madeOn = (r: StartingRun) => { const at = made.findIndex(a => (a.provider ?? 'claude') === r.provider); return at < 0 ? made.length : at; };
  const kindOf = (r: StartingRun) => ({ ready: 0, installed: 1 } as Partial<Record<string, number>>)[states[r.provider as ProgramId]?.kind] ?? 2;
  const ranked = (all: readonly StartingRun[]) => [
    ...all.filter(r => !r.endpointId),
    ...all.filter(r => r.endpointId).sort((a, b) => madeOn(a) - madeOn(b) || kindOf(a) - kindOf(b)),
  ];
  for (const kind of ['ready', 'installed'] as const) {
    const run = STARTS.filter(id => states[id].kind === kind).flatMap(id => ranked(runsOf(id)))[0];
    if (run) return { pending: false, run };
  }
  return { pending: false, run: null };
}

/** "Qwen Code, OpenCode or Kilo". */
export const oneOf = (names: readonly string[]) => names.length > 1 ? `${names.slice(0, -1).join(', ')} or ${names.at(-1)}` : names[0] ?? '';

/**
 * What to install, said where an agent would be made, when nothing here can run one; null otherwise. A Claude Code that is
 * there and signed out is not that: the dialog offers to sign it in. `forServer`: the programs one of the user's servers
 * waits for, none when there is no such server.
 */
export function nothingToRun(states: Readonly<Record<ProgramId, ProgramState>>, { pending, run }: Starting, forServer: readonly string[]): string | null {
  if (pending || run || states.claude.kind !== 'to-install') return null;
  if (!forServer.length) return 'No agent program is installed: Settings, Agents lists them';
  return `Your model server needs ${oneOf(forServer)}: install ${forServer.length > 1 ? 'one' : 'it'} first`;
}

/** Claude Code's auto mode has no answer from a server of models (BAC-964): it asks there, never more rights than it had. */
export function modeOnServer<M extends AgentPermissionMode>(mode: M, provider: string | null | undefined, endpointId: string | null | undefined): M | 'normal' {
  return mode === 'auto' && provider === 'claude' && endpointId ? 'normal' : mode;
}

interface Runnable { provider: AgentProvider; model?: string; endpointId?: string; permissionMode?: AgentPermissionMode }

/** A built-in, or one of its members, on what it starts on. Its model was the other program's: it is left behind. */
export function onStartingRun<T extends Runnable>(item: T, run: StartingRun | null): T {
  if (!run || (item.provider === run.provider && !run.endpointId)) return item;
  const { provider, model, endpointId } = run;
  return {
    ...item, provider, model, ...(endpointId ? { endpointId } : {}),
    ...(item.permissionMode ? { permissionMode: modeOnServer(item.permissionMode, provider, endpointId) } : {}),
  };
}

export function onStartingTeam(team: TeamTemplate, run: StartingRun | null): TeamTemplate {
  return team.builtin && run ? { ...team, members: team.members.map(m => onStartingRun(m, run)) } : team;
}

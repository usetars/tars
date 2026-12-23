import * as path from 'path';
import type { AgentStatus, AppSettings, CLIPaths } from '../types';
import { detectCLIPathsCached } from '../handlers/cli-paths-handlers';
import { getProvider } from '../providers';
import { notOfferedRefusal, offeredProviderIds } from '../providers/not-offered';

/**
 * The CLI of an agent made over the API with none named (3.0.0: no CLI is the main one). Never Claude Code for want of
 * a better answer, and never without saying which one and why:
 *
 * 1. the CLI of the agent that asks, when a new agent may have it;
 *    (one that runs on another computer: when that CLI is on this one too);
 * 2. else the user's last choice: the CLI of the last agent they made, or moved to another CLI, in the window, when it
 *    can run here;
 * 3. else the first CLI that can run here;
 * 4. else a refusal that names the CLIs an agent may have.
 *
 * "Can run here" is the program found on this computer, and the key set for a provider that needs one. Whether a program
 * is signed in is not asked: most cannot be asked without starting them.
 */

/** The order the first CLI that can run here is taken in: the window's own (src/lib/setup-programs.ts), then the rest. */
const ORDER: readonly string[] = ['claude', 'codex', 'antigravity', 'qwen-code', 'opencode', 'kilo', 'pi', 'grok', 'amp'];

type Provider = NonNullable<AgentStatus['provider']>;
export type PickedCli = { provider: Provider; why: string };

export interface PickFrom {
  /** The agent that asks; none when Tars itself does. */
  asker?: Pick<AgentStatus, 'provider' | 'endpointId' | 'remote'>;
  fleet: Iterable<AgentStatus>;
  settings: AppSettings;
  /** Why a new agent could not start on this provider for want of a key, or null. */
  keyMissing(provider: Provider): string | null;
  detect?: (saved: Partial<CLIPaths> | undefined, refresh?: boolean) => Promise<Partial<CLIPaths>>;
}

/**
 * When the user chose this agent's CLI, or undefined when they did not: they moved it to that CLI in the window, or made
 * it there, which always writes `obsidianVaultPaths` (the local API never did, and marks its own since 3.0.0). Only on
 * this computer. One on a server of models runs there, and says nothing of its CLI alone.
 */
const chosenAt = (a: AgentStatus): string | undefined => {
  if (a.kind === 'chat' || a.cliByAgent || a.endpointId || a.remote) return undefined;
  return a.cliChosenAt ?? (Array.isArray(a.obsidianVaultPaths) ? a.createdAt : undefined);
};

export async function pickCli({ asker, fleet, settings, keyMissing, detect = detectCLIPathsCached }: PickFrom): Promise<PickedCli | { refusal: string }> {
  const offered = offeredProviderIds();
  // An agent saved with no CLI ran on Claude Code (core/agent-manager.ts writes it down at launch).
  const own = asker ? asker.provider ?? 'claude' : undefined;
  const taken = !!own && offered.includes(own);
  const mine = { provider: own!, why: 'none was named, and it is the CLI of the agent that asked' };
  // On another computer, its CLI may not be here: looked at below, as any other.
  if (taken && !asker!.remote) return asker!.endpointId ? { ...mine, why: `${mine.why}, without its server of models` } : mine;

  const look = async (refresh?: boolean) => {
    // A detection that failed finds nothing: the paths of Settings alone are known.
    const found = await detect(settings.cliPaths, refresh).catch(() => ({}));
    const known = { ...settings, cliPaths: { ...(settings.cliPaths ?? {}), ...found } as CLIPaths };
    return (id: Provider) => path.isAbsolute(getProvider(id).resolveBinaryPath(known)) && !keyMissing(id);
  };
  let runsHere = await look();
  // What was found is kept for the whole run: looked at again before a refusal, for a program installed since.
  if (!(offered as Provider[]).some(runsHere)) runsHere = await look(true);
  if (taken && runsHere(own!)) return mine;
  const notOwn = !own ? 'no agent asked' : taken ? 'the CLI of the agent that asked, which runs on another computer, was not found on this one'
    : `the CLI of the agent that asked takes no new agent (${notOfferedRefusal(own) ?? own})`;

  const chosen = [...fleet]
    .flatMap((a) => { const at = chosenAt(a); return at ? [{ at, id: a.provider ?? 'claude' as const }] : []; })
    .sort((a, b) => b.at.localeCompare(a.at))
    .map(({ id }) => id)
    .find((id) => offered.includes(id) && runsHere(id));
  if (chosen) return { provider: chosen, why: `none was named, ${notOwn}, and it is the last one the user chose that can run here` };

  const place = (id: string) => (ORDER.includes(id) ? ORDER.indexOf(id) : ORDER.length);
  const ready = [...offered as Provider[]].sort((a, b) => place(a) - place(b)).find(runsHere);
  if (ready) return { provider: ready, why: `none was named, ${notOwn}, and it is the first one found on this computer` };
  return { refusal: `no CLI was named, ${notOwn}, and none that Tars can start was found on this computer. Install one, or set its path or its key in Settings. An agent may have: ${offered.join(', ')}` };
}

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
 * 2. else the user's last choice: the CLI of the last agent they made in the window, when it can run here;
 * 3. else the first CLI that can run here;
 * 4. else a refusal that names the CLIs an agent may have.
 *
 * "Can run here" is the program found on this computer, and the key set for a provider that needs one. Whether a program
 * is signed in is not asked: most cannot be asked without starting them.
 */

type Provider = NonNullable<AgentStatus['provider']>;
export type PickedCli = { provider: Provider; why: string };

export interface PickFrom {
  /** The agent that asks; none when Tars itself does. */
  asker?: Pick<AgentStatus, 'provider'>;
  fleet: Iterable<AgentStatus>;
  settings: AppSettings;
  /** Why a new agent could not start on this provider for want of a key, or null. */
  keyMissing(provider: Provider): string | null;
  detect?: (saved: Partial<CLIPaths> | undefined) => Promise<Partial<CLIPaths>>;
}

export async function pickCli({ asker, fleet, settings, keyMissing, detect = detectCLIPathsCached }: PickFrom): Promise<PickedCli | { refusal: string }> {
  const offered = offeredProviderIds();
  // An agent saved with no CLI ran on Claude Code (core/agent-manager.ts writes it down at launch).
  const own = asker ? asker.provider ?? 'claude' : undefined;
  if (own && offered.includes(own)) return { provider: own, why: 'none was named, and it is the CLI of the agent that asked' };
  const notOwn = own ? `the CLI of the agent that asked takes no new agent (${notOfferedRefusal(own) ?? own})` : 'no agent asked';

  // A detection that failed finds nothing: the paths of Settings alone are known.
  const found = await detect(settings.cliPaths).catch(() => ({}));
  const known = { ...settings, cliPaths: { ...(settings.cliPaths ?? {}), ...found } as CLIPaths };
  const runsHere = (id: Provider) => path.isAbsolute(getProvider(id).resolveBinaryPath(known)) && !keyMissing(id);

  // An agent another agent made is not the user's choice; one on a server of models runs there, and so says nothing of its CLI alone.
  const chosen = [...fleet]
    .filter((a) => a.kind !== 'chat' && !a.madeByAgent && !a.endpointId && !a.remote && a.createdAt)
    .sort((a, b) => b.createdAt!.localeCompare(a.createdAt!))
    .map((a) => a.provider ?? 'claude')
    .find((id) => offered.includes(id) && runsHere(id));
  if (chosen) return { provider: chosen, why: `none was named, ${notOwn}, and it is the last one the user chose that can run here` };

  const ready = (offered as Provider[]).find(runsHere);
  if (ready) return { provider: ready, why: `none was named, ${notOwn}, and it is the first one found on this computer` };
  return { refusal: `no CLI was named, ${notOwn}, and none that Tars can start was found on this computer. Install one, or set its path or its key in Settings. An agent may have: ${offered.join(', ')}` };
}

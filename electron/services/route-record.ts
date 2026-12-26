import type { AgentStatus, AppSettings } from '../types';
import { serviceKnownAgain } from '../core/no-terminal';
import { describeSecretFileError } from '../utils/secret-file';
import { routeUnknown } from './own-key-route';
import type { SettingsOnDisk } from './settings-on-disk';
import { keepRouteAtStart } from './settings-secrets';

/** When the record of the agents that stay on OpenRouter (own-key-route.ts) is made, and what follows. */
export interface RouteRecordDeps {
  disk: Pick<SettingsOnDisk, 'unreadSettings' | 'keysRead'>;
  /** What Tars holds in memory. */
  get(): AppSettings;
  set(settings: AppSettings): void;
  agents(): Iterable<AgentStatus>;
  /** Whether the agents were read: before it, the record would name nobody, for good. */
  agentsKnown(): boolean;
  saveAgents(): void;
}

/**
 * Once, at 2.1.3's first start and before any agent is launched: the agents that ran through OpenRouter go on there.
 * Held in memory only once written, since an agent's command line reads the file. A file that could not be read, the
 * settings' or the keys', is left as it is, and it is done once it reads (main.ts, settingsBack), or at the next start.
 * Until then the agents it concerns are not started (routeUnknown); after, those refused are at rest again.
 */
export function keepAgentsRoute(deps: RouteRecordDeps): void {
  if (deps.disk.unreadSettings()) return;
  try {
    const next = keepRouteAtStart(deps.get(), deps.agents(), deps.disk.keysRead());
    if (next) deps.set(next);
  } catch (err) {
    console.error(`Failed to save which agents stay on OpenRouter: ${describeSecretFileError(err)}`);
  }
  serviceKnownAgain(deps.agents(), (agent) => routeUnknown(agent.provider, deps.get()), () => deps.saveAgents());
}

/** The record again after a save over a damaged app-settings.json, which held it: nothing "comes back" then. */
export function keepRouteOnceWritten(deps: RouteRecordDeps): void {
  if (!deps.get().keptOnOpenRouter && deps.agentsKnown()) keepAgentsRoute(deps);
}

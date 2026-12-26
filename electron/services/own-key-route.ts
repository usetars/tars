import type { AppSettings } from '../types';

/** The services whose own key Tars reads since 2.1.3 only: until then their agents all went through OpenRouter. */
const READ_SINCE_213 = { mimo: 'mimoApiKey', qwen: 'qwenApiKey', nvidia: 'nvidiaApiKey', 'nous-portal': 'nousPortalApiKey' } as const;
type Service = keyof typeof READ_SINCE_213;

/**
 * Whether an agent of this service runs on the service's own key. One that ran through OpenRouter before 2.1.3 goes on
 * there (keepOnOpenRouter): a running agent does not change service unless the person decides it. Without an OpenRouter
 * key there is nothing to go on with, and its own is used.
 */
export function usesOwnKey(service: Service, agentId: string | undefined, settings: Partial<AppSettings> | undefined): boolean {
  if (!settings?.[READ_SINCE_213[service]]) return false;
  return !(settings.openRouterApiKey && agentId && settings.keptOnOpenRouter?.[agentId] === service);
}

/**
 * Whether these settings cannot say which way an agent of this service goes: both keys are held, and the record of the
 * agents that stay on OpenRouter is missing. It is made before any agent is launched, so it is missing only while
 * app-settings.json could not be read, or the record not written. Such an agent is not started (traces-runtime.ts,
 * serviceRefusal): either way could be another service than its own.
 */
export function routeUnknown(provider: string | undefined, settings: Partial<AppSettings> | undefined): boolean {
  if (!settings || !provider || !Object.hasOwn(READ_SINCE_213, provider)) return false;
  return !!settings[READ_SINCE_213[provider as Service]] && !!settings.openRouterApiKey && !settings.keptOnOpenRouter;
}

/**
 * The settings with the agents that ran through OpenRouter while their service's own key was stored, named once, at
 * 2.1.3's first start (main.ts, before any agent is launched). Null when they were named already.
 */
export function keepOnOpenRouter(settings: AppSettings, agents: Iterable<{ id: string; provider?: string }>): AppSettings | null {
  if (settings.keptOnOpenRouter) return null;
  const kept: Record<string, string> = {};
  for (const { id, provider } of agents) {
    if (provider && Object.hasOwn(READ_SINCE_213, provider) && settings.openRouterApiKey && settings[READ_SINCE_213[provider as Service]]) kept[id] = provider;
  }
  return withPastedKeys({ ...settings, keptOnOpenRouter: kept });
}

/** The record once a service's key is pasted: the person's decision that its agents use it. */
function releasedBy(field: string, kept: Record<string, string>): Record<string, string> {
  return Object.fromEntries(Object.entries(kept).filter(([, service]) => READ_SINCE_213[service as Service] !== field));
}

/**
 * The settings once a key is pasted. While the record is missing (routeUnknown) the decision is kept beside it, in the
 * settings themselves, so that it follows them however they come back: read again, written anew, or as Tars quits.
 */
export function withKeyPasted(settings: AppSettings, field: string): AppSettings {
  if (!(Object.values(READ_SINCE_213) as string[]).includes(field)) return settings;
  return withPastedKeys({ ...settings, ownKeysPasted: [...new Set([...pastedIn(settings), field])] });
}

/** The keys pasted while the record was missing, applied to it once it is there. */
export function withPastedKeys(settings: AppSettings): AppSettings {
  if (!settings.keptOnOpenRouter || !settings.ownKeysPasted) return settings;
  const { ownKeysPasted: _applied, ...rest } = settings;
  void _applied;
  return { ...rest, keptOnOpenRouter: pastedIn(settings).reduce((kept, field) => releasedBy(field, kept), settings.keptOnOpenRouter) };
}

/** app-settings.json is in ~/.tars, which every agent can write: anything but a list is none. */
function pastedIn(settings: AppSettings): string[] {
  return Array.isArray(settings.ownKeysPasted) ? settings.ownKeysPasted : [];
}

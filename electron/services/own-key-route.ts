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
 * The settings with the agents that ran through OpenRouter while their service's own key was stored, named once, at
 * 2.1.3's first start (main.ts, before any agent is launched). Null when they were named already.
 */
export function keepOnOpenRouter(settings: AppSettings, agents: Iterable<{ id: string; provider?: string }>): AppSettings | null {
  if (settings.keptOnOpenRouter) return null;
  const kept: Record<string, string> = {};
  for (const { id, provider } of agents) {
    if (provider && Object.hasOwn(READ_SINCE_213, provider) && settings.openRouterApiKey && settings[READ_SINCE_213[provider as Service]]) kept[id] = provider;
  }
  return { ...settings, keptOnOpenRouter: kept };
}

/** The record once a service's key is pasted: the person's decision that its agents use it. */
export function releasedBy(field: string, kept: Record<string, string>): Record<string, string> {
  return Object.fromEntries(Object.entries(kept).filter(([, service]) => READ_SINCE_213[service as Service] !== field));
}

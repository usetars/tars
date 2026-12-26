import type { AgentStatus, AppSettings } from '../types';
import { getProvider } from '../providers';
import { readAppSettingsFromDisk } from '../providers/cli-provider';
import { readAccountUsage } from './claude-accounts/counters';
import { usageLimitFrom } from './claude-accounts/switching';
import { envelopeValue } from '../utils/envelope-value';
import { checkHealth, endpointTarget } from './inference-endpoints';

const ADDRESS: Record<string, string> = { claude: 'https://api.anthropic.com', codex: 'https://chatgpt.com' };

/** What Tars reads to know whether a model answers: `name` as the owner knows it, the model server's or the vendor's host. */
export interface ModelAddress { key: string; name: string }

const settingsNow = () => readAppSettingsFromDisk() as AppSettings;

function vendorUrl(agent: AgentStatus, settings: AppSettings): URL | undefined {
  const provider = agent.provider ?? 'claude';
  const address = ADDRESS[provider] ?? getProvider(provider).getPtyEnvVars(agent.id, agent.projectPath, [], settings).ANTHROPIC_BASE_URL;
  return address?.startsWith('https:') ? new URL(address) : undefined;
}

/** The address Tars reads for this agent's model, asking it nothing; undefined where it knows none: the CLI's own, or a bridge's. */
export function modelAddressOf(agent: AgentStatus): ModelAddress | undefined {
  const settings = settingsNow();
  if (agent.endpointId) {
    const endpoint = settings.inferenceEndpoints?.find((e) => e.id === agent.endpointId);
    return endpoint && { key: endpoint.id, name: endpoint.name };
  }
  const host = vendorUrl(agent, settings)?.host;
  return host ? { key: host, name: host } : undefined;
}

/**
 * Whether the model may answer again, read for free: its list of models for one of the owner's model servers, else any
 * answer of its vendor to a bare HEAD, with no key. Undefined where nothing says so: no address Tars knows (the CLI's
 * own, or a bridge's), or a model server that refuses to list its models. Words, what the owner must do first, for a model
 * server the proxy would not send to: it is not called.
 */
export async function modelReachable(agent: AgentStatus): Promise<boolean | string | undefined> {
  const settings = settingsNow();
  if (agent.endpointId) {
    if ('refused' in endpointTarget(settings, agent.endpointId)) {
      const name = settings.inferenceEndpoints?.find((e) => e.id === agent.endpointId)?.name;
      return name === undefined ? 'choose another model for it: its model server, no longer in Tars, could not be reached'
        : `approve its model server ${envelopeValue(name)} in Settings, AI providers: it could not be reached`;
    }
    const { ok, status } = (await checkHealth(settings, agent.endpointId)).health;
    return ok || (status === undefined || status >= 500 ? false : undefined);
  }
  const url = vendorUrl(agent, settings);
  if (!url) return undefined;
  return fetch(url.origin, { method: 'HEAD', redirect: 'manual', signal: AbortSignal.timeout(10_000) }).then(() => true, () => false);
}

/** The reset of the plan window a Claude account hit, when Tars read one that is ahead: never a guess. */
export function limitResetOf(agent: AgentStatus, message: string | undefined, now: number): number | undefined {
  if ((agent.provider ?? 'claude') !== 'claude' || agent.endpointId) return undefined;
  const usage = readAccountUsage()[agent.claudeAccountId ?? 'default'];
  const limit = usageLimitFrom(message, usage, now);
  return limit && usage?.[limit.window]?.resetsAt === limit.resetsAt ? limit.resetsAt * 1000 : undefined;
}

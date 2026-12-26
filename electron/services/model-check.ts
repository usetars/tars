import type { AgentStatus, AppSettings } from '../types';
import { getProvider } from '../providers';
import { readAppSettingsFromDisk } from '../providers/cli-provider';
import { readAccountUsage } from './claude-accounts/counters';
import { usageLimitFrom } from './claude-accounts/switching';
import { checkHealth } from './inference-endpoints';

const ADDRESS: Record<string, string> = { claude: 'https://api.anthropic.com', codex: 'https://chatgpt.com' };

/**
 * Whether the model may answer again, read for free: its list of models for one of the owner's model servers, else any
 * answer of its vendor to a bare HEAD, with no key. False where Tars knows no address: the CLI's own, or a bridge's.
 */
export async function modelReachable(agent: AgentStatus): Promise<boolean> {
  const settings = readAppSettingsFromDisk() as AppSettings;
  if (agent.endpointId) return (await checkHealth(settings, agent.endpointId)).health.ok;
  const provider = agent.provider ?? 'claude';
  const address = ADDRESS[provider] ?? getProvider(provider).getPtyEnvVars(agent.id, agent.projectPath, [], settings).ANTHROPIC_BASE_URL;
  if (!address?.startsWith('https:')) return false;
  return fetch(new URL(address).origin, { method: 'HEAD', redirect: 'manual', signal: AbortSignal.timeout(10_000) }).then(() => true, () => false);
}

/** The reset of the plan window a Claude account hit, when Tars read one that is ahead: never a guess. */
export function limitResetOf(agent: AgentStatus, message: string | undefined, now: number): number | undefined {
  if ((agent.provider ?? 'claude') !== 'claude' || agent.endpointId) return undefined;
  const usage = readAccountUsage()[agent.claudeAccountId ?? 'default'];
  const limit = usageLimitFrom(message, usage, now);
  return limit && usage?.[limit.window]?.resetsAt === limit.resetsAt ? limit.resetsAt * 1000 : undefined;
}

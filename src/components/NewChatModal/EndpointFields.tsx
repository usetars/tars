'use client';

import { useEffect } from 'react';
import type { AgentProvider, EndpointView, HarnessId, HarnessSupport } from '@/types/electron';
import type { StatusTone } from '@/components/ui';
import { PROVIDER_REGISTRY } from '@/lib/providers';

/**
 * The programs that run on a model server, for New agent, Edit agent and the Traces filter. The app's own list decides
 * (electron/services/inference-endpoints.ts ENDPOINT_HARNESSES): one missing or added here does not compile.
 */
const ON_A_SERVER: Record<HarnessId, true> = { claude: true, codex: true, pi: true, 'qwen-code': true, opencode: true, kilo: true };
export const ENDPOINT_HARNESSES = Object.keys(ON_A_SERVER) as HarnessId[];
export const runsOnEndpoints = (p: AgentProvider): p is HarnessId => (ENDPOINT_HARNESSES as string[]).includes(p);

type RunsOn = 'own' | 'endpoint';

const labelOf = (p: AgentProvider) => PROVIDER_REGISTRY.find(r => r.id === p)?.label ?? p;

/** The harness's measured support, as one line under the endpoint and model. */
function harnessLine(provider: AgentProvider, support?: HarnessSupport): { text: string; tone: StatusTone | 'muted'; refused: boolean } {
  const label = labelOf(provider);
  if (!support || support.toolCalls === 'unmeasured') {
    return { text: `${label} not measured on this computer`, tone: 'waiting', refused: false };
  }
  if (support.toolCalls === 'failed') {
    return { text: `${label}'s tool calls failed on a model server here${support.note ? ` (${support.note})` : ''}`, tone: 'error', refused: true };
  }
  const path = support.api === 'responses' ? '/v1/responses' : '/v1/chat/completions';
  return { text: `${label}${support.measuredOn ? ` ${support.measuredOn}` : ''} · ${path} · tool calls work`, tone: 'muted', refused: false };
}

export interface EndpointChoice {
  endpointId: string | null;
  traces: boolean;
}

/**
 * A program on a model server, in New agent and Edit agent: the model list picks the server's model (frame
 * 2.10); this says, in one line and only then, why a create or a save would be refused: a server not approved, a
 * model it does not serve, a harness whose tool calls failed. `blocked` tells the dialog so.
 */
export function EndpointFields({ provider, model, choice, onBlocked, endpoints, harnesses }: {
  provider: AgentProvider;
  model: string;
  choice: EndpointChoice;
  onBlocked: (why: string | null) => void;
  endpoints: EndpointView[] | null;
  harnesses: HarnessSupport[];
}) {
  const open = runsOnEndpoints(provider);
  const runsOn: RunsOn = open && choice.endpointId ? 'endpoint' : 'own';
  const endpoint = endpoints?.find(e => e.id === choice.endpointId);
  const support = harnesses.find(h => h.harness === provider);
  const line = harnessLine(provider, support);
  const served = !!endpoint && endpoint.models.includes(model);
  const blocked = runsOn !== 'endpoint' ? null
    : !endpoint ? 'pick a model server'
      : !endpoint.approved ? `${endpoint.name} waits for your approval`
        : !served ? endpoint.modelsUnread ?? `${model} is not among ${endpoint.name}'s models`
          : line.refused ? line.text : null;
  useEffect(() => { onBlocked(blocked); }, [blocked, onBlocked]);

  // The model list (ProviderAndModel) picks the server and its model; here is only why a save would be refused.
  if (!blocked) return null;
  return <p data-endpoint-blocked className="font-mono text-[10.5px] leading-snug text-status-error">{blocked}</p>;
}

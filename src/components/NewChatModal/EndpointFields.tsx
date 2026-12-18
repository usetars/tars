'use client';

import { useEffect } from 'react';
import { useRouter } from 'next/navigation';
import type { AgentProvider, EndpointView, HarnessId, HarnessSupport } from '@/types/electron';
import { Dropdown, PanelCaption, SegmentedControl } from '@/components/ui';
import type { SegmentedOption, StatusTone } from '@/components/ui';
import { PROVIDER_REGISTRY } from '@/lib/providers';
import { clockOf, healthOf } from '@/lib/traces-format';

/** The four open harnesses Tars runs on an inference endpoint (PLAN.md § 4). */
export const ENDPOINT_HARNESSES: HarnessId[] = ['codex', 'pi', 'qwen-code', 'opencode'];
export const runsOnEndpoints = (p: AgentProvider): p is HarnessId => (ENDPOINT_HARNESSES as string[]).includes(p);

type RunsOn = 'own' | 'endpoint';
const RUNS_ON: readonly SegmentedOption<RunsOn>[] = [
  { value: 'own', label: 'its own account' },
  { value: 'endpoint', label: 'a model server' },
];

const labelOf = (p: AgentProvider) => PROVIDER_REGISTRY.find(r => r.id === p)?.label ?? p;

/** The harness's measured support, as one line under the endpoint and model. */
function harnessLine(provider: AgentProvider, support?: HarnessSupport): { text: string; tone: StatusTone | 'muted'; refused: boolean } {
  const label = labelOf(provider);
  if (!support || support.toolCalls === 'unmeasured') {
    return { text: `${label} was not measured on this computer: it may work, Tars does not say it does.`, tone: 'waiting', refused: false };
  }
  if (support.toolCalls === 'failed') {
    return { text: `${label}'s tool calls failed against a model server here${support.note ? ` (${support.note})` : ''}. Pick another coding agent for a model server's model.`, tone: 'error', refused: true };
  }
  const path = support.api === 'responses' ? '/v1/responses' : '/v1/chat/completions';
  return { text: `${label}${support.measuredOn ? ` ${support.measuredOn}` : ''} reaches it through Tars, on ${path}; its tool calls were measured working. The key stays in Tars.`, tone: 'muted', refused: false };
}

export interface EndpointChoice {
  endpointId: string | null;
  traces: boolean;
}

/**
 * RUNS ON, in New agent and Edit agent (frames `Overlay · New agent · on an endpoint`,
 * `Overlay · Edit agent · on an endpoint`, and their states). An open harness runs on its own account or on an
 * approved model server's model. Whether its sessions are recorded is Settings, Session recording: never a switch
 * of its own here (the owner, 18 December). `blocked` tells the dialog a create or a save would be
 * refused: an endpoint not approved, a model it does not serve, a harness whose tool calls failed.
 */
export function EndpointFields({ provider, model, onModelChange, projectPath, choice, onChoiceChange, onBlocked, endpoints, harnesses }: {
  provider: AgentProvider;
  model: string;
  onModelChange: (m: string) => void;
  projectPath: string;
  choice: EndpointChoice;
  onChoiceChange: (c: EndpointChoice) => void;
  onBlocked: (why: string | null) => void;
  endpoints: EndpointView[] | null;
  harnesses: HarnessSupport[];
}) {
  const router = useRouter();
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

  const endpointOptions = (endpoints ?? []).map(e => ({
    value: e.id,
    label: e.name,
    hint: e.approved ? healthOf(e.health).word.split(' · ')[0] : 'not approved',
  }));
  const modelOptions = (endpoint?.models ?? []).map(m => ({ value: m, label: m }));
  if (endpoint && model && !served) modelOptions.unshift({ value: model, label: model });

  return (
    <div className="space-y-4">
      {open && (
        <div className="space-y-2" data-runs-on={runsOn}>
          <div className="flex items-center gap-2.5">
            <PanelCaption>Runs on</PanelCaption>
            <span className="flex-1" />
            <SegmentedControl
              ariaLabel="Runs on"
              options={RUNS_ON}
              value={runsOn}
              onChange={v => {
                if (v === 'own') { onChoiceChange({ endpointId: null, traces: false }); return; }
                const first = (endpoints ?? []).find(e => e.approved) ?? endpoints?.[0];
                if (!first) { router.push('/settings?section=inference-endpoints'); return; }
                onChoiceChange({ ...choice, endpointId: first.id });
                if (!first.models.includes(model) && first.models[0]) onModelChange(first.models[0]);
              }}
            />
          </div>
          {runsOn === 'endpoint' && (
            <>
              <div className="grid grid-cols-2 gap-3">
                <div className="min-w-0">
                  <PanelCaption className="mb-1.5">Model server</PanelCaption>
                  <Dropdown ariaLabel="Model server" value={choice.endpointId ?? ''} options={endpointOptions}
                    onChange={id => {
                      onChoiceChange({ ...choice, endpointId: id });
                      const next = endpoints?.find(e => e.id === id);
                      if (next && !next.models.includes(model) && next.models[0]) onModelChange(next.models[0]);
                    }} />
                </div>
                <div className="min-w-0">
                  <PanelCaption className="mb-1.5">Model</PanelCaption>
                  <Dropdown mono ariaLabel="Endpoint model" value={model}
                    searchable={modelOptions.length > 12} searchPlaceholder={`filter the ${modelOptions.length} models`}
                    options={modelOptions.map(o => ({ ...o, hint: o.value === model && !served ? 'not served' : undefined }))}
                    onChange={onModelChange} />
                </div>
              </div>
              <p className={`font-mono text-[10.5px] leading-snug ${
                blocked && blocked !== line.text ? 'text-status-error' : line.tone === 'error' ? 'text-status-error' : line.tone === 'waiting' ? 'text-status-waiting' : 'text-muted-foreground'}`}>
                {!endpoint ? 'Pick one of your model servers, in Settings, AI providers.'
                  : !endpoint.approved ? `${endpoint.name} waits for your approval, in Settings, AI providers: no agent can use it until then.`
                    : !served ? endpoint.modelsUnread ?? `${model} is no longer among the model server's models: pick another before it starts.`
                      : endpoint.modelsError ? `${endpoint.name}'s models were not read${endpoint.modelsReadAt ? `; the list of ${clockOf(endpoint.modelsReadAt)} is kept` : ''}. ${line.text}`
                        : line.text}
              </p>
            </>
          )}
        </div>
      )}

    </div>
  );
}

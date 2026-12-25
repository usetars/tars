'use client';

import { useEffect, useState } from 'react';
import type { AgentProvider, EndpointView } from '@/types/electron';
import { runsOnEndpoints } from './EndpointFields';
import type { EndpointChoice } from './EndpointFields';
import { PROVIDER_REGISTRY, offeredProviders } from '@/lib/providers';
import { ProviderIconRenderer } from '@/components/ui/ProviderBadge';
import { Button, Dropdown, PanelCaption, StatusSquare } from '@/components/ui';
import { ClaudeAccountLoginModal } from '@/components/Settings/ClaudeAccountLoginModal';
import { useClaudeAccounts } from '@/hooks/useClaudeAccounts';
import type { DropdownOption } from '@/components/ui';

interface ProviderModel {
  id: string;
  name: string;
  description: string;
}

/** The everyday CLIs, first among the ready ones. */
const CORE_PROVIDER_IDS = ['claude', 'codex', 'grok'];

const PROVIDER_MODELS: Record<string, ProviderModel[]> = Object.fromEntries(
  PROVIDER_REGISTRY.map((p) => [p.id, p.models]),
);
const PROVIDER_DEFAULT_MODEL: Record<string, string> = Object.fromEntries(
  PROVIDER_REGISTRY.map((p) => [p.id, p.defaultModel]),
);

/** The model row's right-aligned hint: context window, price, release date. */
function describe(m: {
  contextWindow?: number;
  cost?: { input?: number };
  releaseDate?: string;
  alias?: boolean;
}): string {
  return [
    // An undated id follows the newest build of its family. Saying so is the
    // point: models.dev calls those "(latest)", which read in the picker as a
    // claim that 4.5 was the newest model when Opus 5 was two rows above it.
    m.alias ? 'tracks the newest of its family' : '',
    m.contextWindow ? `${Math.round(m.contextWindow / 1000)}K context` : '',
    m.cost?.input != null ? `$${m.cost.input}/M in` : '',
    m.releaseDate || '',
  ].filter(Boolean).join(' · ');
}

async function fetchProviderModels(providerId: string): Promise<ProviderModel[] | null> {
  try {
    // Qwen Code's models are the user's own, read from the CLI's settings
    // (models.ofCli), never the catalogue's: none there, none offered.
    if (providerId === 'qwen-code') {
      const own = await window.electronAPI?.models?.ofCli(providerId);
      return (own?.models ?? []).map(m => ({ id: m.id, name: m.name || m.id, description: m.description }));
    }
    const res = await window.electronAPI?.models?.list(providerId);
    if (!res?.models?.length) return null;
    return res.models.map(m => ({ id: m.id, name: m.name || m.id, description: describe(m) }));
  } catch {
    return null;
  }
}

/** A model server's model in the model list: its server's id, then the model, encoded (a model id may hold a slash). */
const SERVER_MARK = '@server/';
const serverValue = (id: string, m: string) => `${SERVER_MARK}${id}/${encodeURIComponent(m)}`;

function modelOption(m: ProviderModel): DropdownOption {
  return { value: m.id, label: m.name, hint: m.description || undefined };
}

/**
 * "WHAT IT RUNS" and "MODEL", one list each (frames 2.10 and 2.11): the providers, then the models, the provider's
 * own and those of your model servers under their names.
 */
export function ProviderAndModel({
  provider,
  ownProvider,
  onProviderChange,
  model,
  onModelChange,
  installedProviders,
  endpoints,
  endpointChoice,
  onEndpointChoiceChange,
}: {
  provider: AgentProvider;
  /** The provider the agent being edited is on: its tile stays when it takes no new agent, so the agent can keep it. */
  ownProvider?: AgentProvider;
  onProviderChange: (provider: AgentProvider) => void;
  model: string;
  onModelChange: (model: string) => void;
  installedProviders?: Record<string, boolean>;
  /** Your model servers, whose models the model list offers to the providers that run on one. */
  endpoints?: EndpointView[] | null;
  endpointChoice?: EndpointChoice;
  onEndpointChoiceChange?: (c: EndpointChoice) => void;
}) {
  const [dynamicModels, setDynamicModels] = useState<ProviderModel[] | null>(null);
  // Account 1's `claude auth status`: an installed Claude Code that is signed out is not ready (QA's B3).
  const { view } = useClaudeAccounts();
  const onServer = runsOnEndpoints(provider) && endpointChoice?.endpointId;
  // On a model server Claude Code runs without a Claude account: signed out is then nothing to say.
  const claudeSignedOut = view?.accounts.find(a => a.id === 'default')?.signedIn === false && !(provider === 'claude' && onServer);
  const [signingIn, setSigningIn] = useState(false);

  // Switching provider twice quickly could land the first catalogue after the
  // second, leaving the model list describing a provider the user had already
  // moved off. The flag drops any answer that arrives after its effect is torn
  // down, and it is also what keeps the state update out of the effect body.
  useEffect(() => {
    let cancelled = false;
    setDynamicModels(null);
    fetchProviderModels(provider).then(models => {
      if (!cancelled) setDynamicModels(models);
    });
    return () => { cancelled = true; };
  }, [provider]);

  const resolvedModels = dynamicModels || PROVIDER_MODELS[provider] || PROVIDER_MODELS.claude;

  // One list of what an agent can run on (frame 2.11): the providers offered, the one it is on even when retired,
  // ready ones first. A provider that cannot run says why in its hint and cannot be picked.
  const providers = PROVIDER_REGISTRY
    .filter((p) => offeredProviders().some((o) => o.id === p.id) || p.id === provider || (p.retired && p.id === ownProvider))
    .map((p) => {
      const installed = installedProviders?.[p.id] === true;
      const signedOut = installed && p.id === 'claude' && claudeSignedOut;
      return {
        value: p.id,
        label: p.label,
        hint: signedOut ? 'signed out' : installed ? 'ready' : (p.requiresCli ? 'not installed' : 'no api key'),
        hintClassName: signedOut ? 'text-status-waiting' : installed ? 'text-status-running' : undefined,
        disabled: !installed && p.id !== provider,
        installed,
      };
    })
    .sort((a, b) => Number(b.installed) - Number(a.installed) || Number(CORE_PROVIDER_IDS.indexOf(b.value) >= 0) - Number(CORE_PROVIDER_IDS.indexOf(a.value) >= 0) || a.label.localeCompare(b.label));

  // One list of models (frame 2.10, the owner's Q3): the provider's own, then each model server's under its name, for
  // the providers that run on one. A server that waits for approval shows its models, not to be picked.
  const servers = runsOnEndpoints(provider) ? (endpoints ?? []) : [];
  const own = resolvedModels.map(modelOption);
  const serverOptions: DropdownOption[] = servers.flatMap((e) => e.models.map((m, i) => ({
    value: serverValue(e.id, m),
    label: m,
    hint: i === 0 ? (e.approved ? e.name : `${e.name} · waits for your approval`) : undefined,
    hintClassName: i === 0 && !e.approved ? 'text-status-waiting' : undefined,
    disabled: !e.approved,
    dividerBefore: i === 0 && own.length > 0,
  })));
  const modelValue = onServer ? serverValue(endpointChoice!.endpointId!, model) : model;
  const modelOptions = [...own, ...serverOptions];
  const pickModel = (value: string) => {
    if (value.startsWith(SERVER_MARK)) {
      const rest = value.slice(SERVER_MARK.length);
      const id = rest.slice(0, rest.indexOf('/'));
      const m = decodeURIComponent(rest.slice(rest.indexOf('/') + 1));
      onEndpointChoiceChange?.({ endpointId: id, traces: endpointChoice?.traces ?? false });
      onModelChange(m);
      return;
    }
    if (endpointChoice?.endpointId) onEndpointChoiceChange?.({ endpointId: null, traces: false });
    onModelChange(value);
  };

  const current = PROVIDER_REGISTRY.find((p) => p.id === provider);

  return (
    <div className="space-y-2.5">
      <PanelCaption>What it runs</PanelCaption>
      <Dropdown
        ariaLabel="What it runs"
        searchable={providers.length > 12}
        searchPlaceholder={`filter ${providers.length} providers`}
        value={provider}
        triggerLabel={current ? <span className="inline-flex items-center gap-1.5"><ProviderIconRenderer icon={current.icon} className="w-3.5 h-3.5 text-muted-foreground" />{current.label}</span> : provider}
        options={providers.map(({ value, label, hint, hintClassName, disabled }) => ({ value, label, hint, hintClassName, disabled }))}
        onChange={(id) => {
          // The program it is on, picked again, changes nothing: its model and its server stay.
          if (id === provider) return;
          onProviderChange(id as typeof provider);
          onModelChange(PROVIDER_DEFAULT_MODEL[id]);
          if (endpointChoice?.endpointId) onEndpointChoiceChange?.({ endpointId: null, traces: false });
        }}
      />

      {/* Claude Code signed out, as `claude auth status` says it (frame `First run (2.0.7) · states`, its New agent row). */}
      {claudeSignedOut && installedProviders?.claude === true && provider === 'claude' && (
        <div data-claude-signed-out className="flex items-center gap-2">
          <StatusSquare tone="waiting" />
          <span className="flex-1 min-w-0 text-[11px] text-text-secondary">Claude Code is signed out</span>
          <Button size="sm" className="font-mono lowercase" onClick={() => setSigningIn(true)}>sign in</Button>
        </div>
      )}
      {signingIn && <ClaudeAccountLoginModal accountId="default" onClose={() => setSigningIn(false)} />}

      <PanelCaption>Model</PanelCaption>
      <Dropdown
        mono
        ariaLabel="Model"
        searchable={modelOptions.length > 12}
        searchPlaceholder={`filter ${modelOptions.length} models`}
        value={modelValue}
        options={modelOptions}
        onChange={pickModel}
      />
    </div>
  );
}

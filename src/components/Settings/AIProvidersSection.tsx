'use client';

import { useState, useEffect, useCallback } from 'react';
import type { ReactNode } from 'react';
import { ChevronDown, ChevronRight, Search } from 'lucide-react';
import { Button, Input, MetaChip, StatusBadge, StatusSquare, Dropdown } from '@/components/ui';
import { isValidOpenAIBaseUrl } from '@/lib/validateUrl';
import type { AnyTone } from '@/components/ui';
import { Toggle } from '@/components/ui/Toggle';
import { SettingsRow } from './SettingsRow';
import { PageSection } from './SettingsBlock';
import { SettingsCrumb } from './SettingsCrumb';
import { AGENT_PAGE_OF } from './constants';
import { useSettingsTarget } from './settings-target';
import { SecretRow } from './SecretRow';
import CliDetail from './CliPanels';
import { ClaudeAccountsSection } from './ClaudeAccountsSection';
import { TasmaniaSection } from './TasmaniaSection';
import { KEY_PROVIDERS, keyProviderName } from '@/lib/key-providers';
import type { HermesSessionState } from '@/types/electron';
import { tildePath } from '@/lib/display-path';
import { secretIsSet } from '@/lib/secret-settings';
import { useCliVersions } from '@/hooks/useCliVersions';
import { settingsSectionOffered } from '@/lib/claude-accounts-offered';
import { useEndpoints } from '@/hooks/useEndpoints';
import { InferenceEndpointsSection } from './InferenceEndpointsSection';
import type { AppSettings, CLIPaths } from './types';

interface AIProvidersSectionProps {
  appSettings: AppSettings;
  onSaveAppSettings: (updates: Partial<AppSettings>) => void;
  onUpdateLocalSettings: (updates: Partial<AppSettings>) => void;
  /** What secrets.set answered (useSettings' setSecretState). */
  onSecretChanged: (field: string, set: boolean) => void;
  /** Hermes's page: where it runs. */
  hermes: ReactNode;
  /** The page it opens: the Hermes connections. */
  hermesConnections: ReactNode;
  /** What Claude Code's page ends with: what is always and never allowed, Git. */
  claude: ReactNode;
  /** What the Agents tab draws under its list: when an agent asks. */
  after: ReactNode;
}


/** A section of the list, or of a program's page (15.184, 15.194, 15.197 of design/b/settings.pen). */
const ListSection = ({ title, action, children }: { title?: string; action?: ReactNode; children: ReactNode }) => (
  <section data-provider-group={title}><PageSection title={title} action={action}>{children}</PageSection></section>
);

/** A row of the list (15.184): its name, a value, its state in a column of its own, and the way into its page. */
const ListRow = ({ name, value, state, onOpen, open, chevron = 'right', id, version = false, quiet = false }: {
  name: string;
  value?: string;
  /** The value is a CLI's version, which the surfaces' screenshots mask (data-cli-version). */
  version?: boolean;
  state?: { word: string; tone: AnyTone };
  /** A fold's row, its name in the second ink. */
  quiet?: boolean;
  onOpen: () => void;
  open?: boolean;
  chevron?: 'right' | 'down';
  id?: string;
}) => (
  <button
    type="button"
    data-provider-row={id}
    aria-expanded={chevron === 'down' ? !!open : undefined}
    onClick={onOpen}
    className="w-full h-[52px] flex items-center gap-3.5 text-left border-t border-border hover:bg-secondary transition-colors"
  >
    {/* The name keeps its width: only the value is cut (a long list of names, 10 without a key). */}
    <span className={`shrink-0 text-[15px] font-medium leading-[1.45] ${quiet ? 'text-text-secondary' : 'text-foreground'}`}>{name}</span>
    <span className="flex-1" />
    {value && <span data-cli-version={version ? '' : undefined} className="min-w-0 truncate font-mono text-[12px] text-text-muted">{value}</span>}
    {state && (
      <span className="shrink-0 min-w-[120px] max-[692px]:min-w-[100px] flex justify-end">
        <StatusBadge tone={state.tone} className="whitespace-nowrap"><StatusSquare tone={state.tone} />{state.word}</StatusBadge>
      </span>
    )}
    {chevron === 'right'
      ? <ChevronRight className="w-[15px] h-[15px] shrink-0 text-text-muted" aria-hidden />
      : <ChevronDown className={`w-[15px] h-[15px] shrink-0 text-text-muted transition-transform ${open ? 'rotate-180' : ''}`} aria-hidden />}
  </button>
);

/** Hermes's state in the list, in its own page's words (gatewayStatus): main's watch of its session, asked for nothing. */
function useHermesState(): { word: string; tone: AnyTone } | undefined {
  const [session, setSession] = useState<HermesSessionState | null>(null);
  useEffect(() => {
    const api = window.electronAPI?.hermes;
    if (!api?.sessionState) return;
    let live = true;
    api.sessionState().then((s) => { if (live) setSession(s); }).catch(() => { /* Not read: the row says nothing. */ });
    const off = api.onSessionState?.((s) => setSession(s));
    return () => { live = false; off?.(); };
  }, []);
  // Not looked at yet: the row says nothing.
  if (!session?.checkedAt) return undefined;
  switch (session.session) {
    case 'signed-in': return { word: 'connected', tone: 'running' };
    case 'signed-out': return { word: 'not signed in', tone: 'waiting' };
    case 'unreachable': return { word: 'unreachable', tone: 'error' };
    // `none`: no Hermes, or one that asks for no sign-in, which gives its version.
    default: return session.version ? { word: 'connected', tone: 'running' } : { word: 'not connected', tone: 'idle' };
  }
}

/** The tools the agents reach for whose path a previous Settings page set: shown only when set (frame 2.24). */
const TOOL_PATHS: { key: 'gws' | 'gcloud' | 'gh' | 'node' | 'minimax'; label: string }[] = [
  { key: 'gws', label: 'Google Workspace (gws)' },
  { key: 'gcloud', label: 'Google Cloud SDK (gcloud)' },
  { key: 'gh', label: 'GitHub CLI (gh)' },
  { key: 'node', label: 'Node.js' },
  { key: 'minimax', label: 'MiniMax' },
];

const OLLAMA_DEFAULT_BASE_URL = 'http://localhost:11434';

/** The last row of Hermes's page (15.165): how many Hermes connections there are, and the way to them. */
function HermesConnectionsRow({ onOpen }: { onOpen: () => void }) {
  const [count, setCount] = useState<number | null>(null);
  useEffect(() => {
    window.electronAPI?.hermes?.gateways?.list().then(r => setCount(r.gateways.length)).catch(() => setCount(null));
  }, []);
  return <ListRow id="hermes-gateways" name="Hermes connections" value={count === null ? undefined : String(count)} onOpen={onOpen} />;
}

export const AIProvidersSection = ({ appSettings, onSaveAppSettings, onUpdateLocalSettings, onSecretChanged, hermes, hermesConnections, claude, after }: AIProvidersSectionProps) => {
  // Not on a Windows build, which has no Claude accounts yet (lib/claude-accounts-offered.ts): read after hydration, as the bridge is.
  const [accountsOffered, setAccountsOffered] = useState(true);
  useEffect(() => setAccountsOffered(settingsSectionOffered('claude-accounts')), []);
  // The list, or one provider's page (frames 2.18 and 2.19): null is the list.
  // A link or a search result opens the page that draws its block (AGENT_PAGE_OF); any other one, and the tab itself,
  // the list, under which the tab's other blocks are.
  const { block, seq } = useSettingsTarget();
  const [page, setPage] = useState<string | null>((block && AGENT_PAGE_OF[block]) ?? null);
  useEffect(() => { setPage((block && AGENT_PAGE_OF[block]) ?? null); }, [block, seq]);
  // The rows folded in the list: the coding agents not installed, the providers with no key.
  const [unfolded, setUnfolded] = useState<{ notInstalled: boolean; noKey: boolean }>({ notInstalled: false, noKey: false });
  // Custom (OpenAI-compatible) is where your own model servers are (the owner, 18 December): its line counts them.
  const { endpoints } = useEndpoints();
  const servers = endpoints ?? [];
  const waiting = servers.filter(e => !e.approved).length;
  // The retired custom-openai provider is shown only to whoever had filled it in.
  const previousSetting = !!appSettings.customOpenAIEnabled || !!appSettings.customOpenAIBaseUrl?.trim();
  const hermesState = useHermesState();
  // Ready is where the one detection found the CLI, and its version is asked of that very binary.
  const { clis: driven, versions: cliVersions, detecting, detectAgain } = useCliVersions();

  // Find installed apps: looks again, and keeps what it found where nothing was set.
  const findInstalled = async () => {
    const found = await detectAgain();
    const current: CLIPaths = appSettings.cliPaths ?? ({ additionalPaths: [] } as unknown as CLIPaths);
    const next = { ...current } as CLIPaths;
    for (const [key, value] of Object.entries(found ?? {})) {
      const k = key as keyof CLIPaths;
      if (k !== 'additionalPaths' && value && !next[k]) (next as unknown as Record<string, string>)[k] = value as string;
    }
    onSaveAppSettings({ cliPaths: next });
  };
  const choosePath = (pathKey: string | null, path: string) => {
    if (!pathKey) return;
    onSaveAppSettings({ cliPaths: { ...(appSettings.cliPaths ?? ({ additionalPaths: [] } as unknown as CLIPaths)), [pathKey]: path } });
  };

  // The one field here that isn't a key: reject and explain rather than
  // silently persisting something that will 404 the moment an agent starts.
  const [customUrlInvalid, setCustomUrlInvalid] = useState(false);
  const handleCustomUrlBlur = () => {
    const value = appSettings.customOpenAIBaseUrl || '';
    const invalid = value.trim().length > 0 && !isValidOpenAIBaseUrl(value);
    setCustomUrlInvalid(invalid);
    if (!invalid) onSaveAppSettings({ customOpenAIBaseUrl: value });
  };

  // Ollama has no key to gate on: whether it's usable is whether the local
  // server answers, so this is a live check, not a settings read.
  const [ollamaStatus, setOllamaStatus] = useState<{ checking: boolean; reachable: boolean }>({ checking: true, reachable: false });
  const checkOllama = useCallback(async () => {
    setOllamaStatus({ checking: true, reachable: false });
    const result = await window.electronAPI?.ollama?.test().catch(() => undefined);
    setOllamaStatus({ checking: false, reachable: !!result?.reachable });
  }, []);
  useEffect(() => { checkOllama(); }, [checkOllama]);

  // Same fields the provider cards carried, one entry per provider. The key
  // handlers are unchanged: type into local settings, persist on blur.
  const apiProviders = [
    {
      id: 'openrouter',
      docsUrl: 'https://openrouter.ai/keys',
      placeholder: 'sk-or-v1-...',
      enabled: !!appSettings.openRouterEnabled,
      onToggle: () => onSaveAppSettings({ openRouterEnabled: !appSettings.openRouterEnabled }),
      keyField: 'openRouterApiKey' as const,
      models: ['deepseek/deepseek-r1', 'moonshotai/kimi-k2', 'xiaomi/mimo-v2-pro', 'qwen/qwq-32b', 'openai/gpt-4.1', 'google/gemini-2.5-pro', '300+ more…'],
    },
    {
      id: 'deepseek',
      docsUrl: 'https://platform.deepseek.com/api_keys',
      placeholder: 'sk-...',
      enabled: !!appSettings.deepSeekEnabled,
      onToggle: () => onSaveAppSettings({ deepSeekEnabled: !appSettings.deepSeekEnabled }),
      keyField: 'deepSeekApiKey' as const,
      models: ['deepseek/deepseek-r1', 'deepseek/deepseek-chat', 'deepseek/deepseek-r1-distill-llama-70b'],
    },
    {
      id: 'moonshot',
      docsUrl: 'https://platform.moonshot.cn/console/api-keys',
      placeholder: 'sk-...',
      enabled: !!appSettings.moonshotEnabled,
      onToggle: () => onSaveAppSettings({ moonshotEnabled: !appSettings.moonshotEnabled }),
      keyField: 'moonshotApiKey' as const,
      models: ['moonshotai/kimi-k2', 'moonshotai/moonlight-16k', 'moonshotai/kimi-vl-a3b-thinking'],
    },
    {
      id: 'mimo',
      docsUrl: 'https://platform.xiaomimimo.com',
      placeholder: 'sk-...',
      enabled: !!appSettings.mimoEnabled,
      onToggle: () => onSaveAppSettings({ mimoEnabled: !appSettings.mimoEnabled }),
      keyField: 'mimoApiKey' as const,
      models: ['xiaomi/mimo-v2-pro', 'xiaomi/mimo-v2-flash', 'xiaomi/mimo-v2-omni'],
    },
    {
      id: 'qwen',
      docsUrl: 'https://dashscope.console.aliyun.com/apiKey',
      placeholder: 'sk-...',
      enabled: !!appSettings.qwenEnabled,
      onToggle: () => onSaveAppSettings({ qwenEnabled: !appSettings.qwenEnabled }),
      keyField: 'qwenApiKey' as const,
      models: ['qwen/qwq-32b', 'qwen/qwen-2.5-72b-instruct', 'qwen/qwen-2.5-coder-32b-instruct', 'qwen/qwen3-235b-a22b'],
    },
    {
      id: 'zhipu',
      docsUrl: 'https://open.bigmodel.cn/usercenter/apikeys',
      placeholder: '...',
      enabled: !!appSettings.zhipuEnabled,
      onToggle: () => onSaveAppSettings({ zhipuEnabled: !appSettings.zhipuEnabled }),
      keyField: 'zhipuApiKey' as const,
      models: ['zhipuai/glm-4.6', 'zhipuai/glm-4.5', 'zhipuai/glm-4-plus', 'zhipuai/glm-4-air', 'zhipuai/glm-4-flash'],
    },
    {
      id: 'minimax',
      docsUrl: 'https://www.minimax.chat/platform',
      placeholder: '...',
      enabled: !!appSettings.minimaxEnabled,
      onToggle: () => onSaveAppSettings({ minimaxEnabled: !appSettings.minimaxEnabled }),
      keyField: 'minimaxApiKey' as const,
      models: ['minimax/minimax-m2', 'minimax/minimax-m1', 'minimax/minimax-01'],
    },
    {
      id: 'venice',
      docsUrl: 'https://venice.ai/api',
      placeholder: 'vn_...',
      enabled: !!appSettings.veniceEnabled,
      onToggle: () => onSaveAppSettings({ veniceEnabled: !appSettings.veniceEnabled }),
      keyField: 'veniceApiKey' as const,
      models: ['llama-3.3-70b', 'venice-uncensored-1-2', 'deepseek-v3.2', 'qwen3-235b-a22b-instruct-2507'],
    },
    {
      id: 'ollama-cloud',
      docsUrl: 'https://ollama.com/settings/keys',
      placeholder: '...',
      enabled: !!appSettings.ollamaCloudEnabled,
      onToggle: () => onSaveAppSettings({ ollamaCloudEnabled: !appSettings.ollamaCloudEnabled }),
      keyField: 'ollamaCloudApiKey' as const,
      models: ['gpt-oss:120b', 'glm-5.2', 'kimi-k2.7-code', 'deepseek-v4-pro'],
    },
  ].map((p) => ({ ...p, name: keyProviderName(p.id) }));
  // Those with no page of their own: OpenRouter's key is theirs, so its page is where they lead.
  const throughOpenRouter = KEY_PROVIDERS.filter((k) => k.throughOpenRouter && !apiProviders.some((p) => p.id === k.id));
  const openRouterKey = secretIsSet(appSettings, 'openRouterApiKey');

  const installed = driven.filter((c) => cliVersions[c.id]?.loading || cliVersions[c.id]?.path || appSettings.cliPaths?.[c.pathKey as keyof CLIPaths]);
  const notInstalled = driven.filter((c) => !installed.includes(c));
  const withKey = apiProviders.filter((p) => secretIsSet(appSettings, p.keyField));
  const noKey = apiProviders.filter((p) => !secretIsSet(appSettings, p.keyField));
  const tasmaniaOn = !!appSettings.tasmaniaEnabled;
  const savedPaths: CLIPaths = appSettings.cliPaths ?? ({ additionalPaths: [] } as unknown as CLIPaths);
  const previousPaths = [
    ...TOOL_PATHS.filter((t) => !!savedPaths[t.key]).map((t) => ({
      key: t.key,
      label: t.label,
      value: savedPaths[t.key] as string,
      clear: () => onSaveAppSettings({ cliPaths: { ...savedPaths, [t.key]: '' } }),
    })),
    ...(savedPaths.additionalPaths ?? []).map((dir, i) => ({
      key: `folder-${i}`,
      label: 'More folders to look in',
      value: dir,
      clear: () => onSaveAppSettings({ cliPaths: { ...savedPaths, additionalPaths: (savedPaths.additionalPaths ?? []).filter((_, j) => j !== i) } }),
    })),
  ];

  const cliRow = (c: (typeof driven)[number]) => {
    const v = cliVersions[c.id];
    const ready = !!(v?.path || appSettings.cliPaths?.[c.pathKey as keyof CLIPaths]);
    return (
      <ListRow
        key={c.id}
        id={c.id}
        onOpen={() => setPage(c.id)}
        name={c.name}
        value={v?.version ?? undefined}
        version
        state={{ word: v?.loading ? 'checking' : ready ? 'ready' : 'not installed', tone: ready && !v?.loading ? 'running' : 'idle' }}
      />
    );
  };
  const keyRow = (p: (typeof apiProviders)[number]) => {
    const hasKey = secretIsSet(appSettings, p.keyField);
    return (
      <ListRow
        key={p.id}
        id={p.id}
        onOpen={() => setPage(p.id)}
        name={p.name}
        state={{ word: !hasKey ? 'no key' : p.enabled ? 'on' : 'off', tone: hasKey && p.enabled ? 'running' : 'idle' }}
      />
    );
  };

  const throughRow = (k: (typeof throughOpenRouter)[number]) => (
    <ListRow
      key={k.id}
      id={k.id}
      onOpen={() => setPage('openrouter')}
      name={k.name}
      value="through OpenRouter"
      state={{ word: !openRouterKey ? 'no key' : appSettings.openRouterEnabled ? 'on' : 'off', tone: openRouterKey && appSettings.openRouterEnabled ? 'running' : 'idle' }}
    />
  );

  // One provider's page: the way back, its name, its rows.
  if (page) {
    const cli = driven.find((c) => c.id === page);
    const api = apiProviders.find((p) => p.id === page);
    const title = cli?.name ?? api?.name ?? ({ hermes: 'Hermes', 'hermes-gateways': 'Hermes connections', ollama: 'Ollama', tasmania: 'Tasmania', 'custom-openai': 'Custom (OpenAI-compatible)', 'previous-custom': 'Claude Code on one address' } as Record<string, string>)[page] ?? page;
    return (
      <div data-provider-page={page} className="flex flex-col gap-[26px] max-[692px]:gap-5">
        <SettingsCrumb tab="Agents" from={page === 'hermes-gateways' ? 'Hermes' : undefined} title={title} onBack={() => setPage(page === 'hermes-gateways' ? 'hermes' : null)} />

        {page === 'hermes' && <div>{hermes}<HermesConnectionsRow onOpen={() => setPage('hermes-gateways')} /></div>}
        {page === 'hermes-gateways' && hermesConnections}

        {cli && (
          <>
            <ListSection title={cli.id === 'claude' ? 'Defaults' : undefined}>
              <CliDetail
                cli={cli}
                version={cliVersions[cli.id]}
                configuredPath={appSettings.cliPaths?.[cli.pathKey as keyof CLIPaths] as string | undefined}
                onChoosePath={(path) => choosePath(cli.pathKey, path)}
                claudeRows={cli.id === 'claude' ? (
                  <>
                    <SettingsRow
                      label="Default model"
                      control={
                        <Dropdown
                          className="w-[220px]"
                          ariaLabel="Default Claude model"
                          value={appSettings.defaultClaudeModel || 'sonnet'}
                          onChange={(v) => onSaveAppSettings({ defaultClaudeModel: v })}
                          options={[
                            { value: 'sonnet', label: 'Sonnet' },
                            { value: 'opus', label: 'Opus' },
                            { value: 'haiku', label: 'Haiku' },
                          ]}
                        />
                      }
                    />
                    <SettingsRow
                      label="Detailed output"
                      control={<Toggle label="Detailed output" enabled={!!appSettings.verboseModeEnabled} onChange={() => onSaveAppSettings({ verboseModeEnabled: !appSettings.verboseModeEnabled })} />}
                    />
                    <SettingsRow
                      label="Status line"
                      control={<Toggle label="Status line" enabled={appSettings.statusLineEnabled === true} onChange={() => onSaveAppSettings({ statusLineEnabled: !appSettings.statusLineEnabled })} />}
                    />
                    <SettingsRow
                      label="Share your Chrome with its agents"
                      control={<Toggle label="Share your Chrome with its agents" enabled={!!appSettings.chromeEnabled} onChange={() => onSaveAppSettings({ chromeEnabled: !appSettings.chromeEnabled })} />}
                    />
                  </>
                ) : undefined}
              />
            </ListSection>
            {cli.id === 'claude' && accountsOffered && (
              <section id="settings-block-claude-accounts" data-settings-block="claude-accounts" className="scroll-mt-4"><ClaudeAccountsSection /></section>
            )}
            {cli.id === 'claude' && claude}
          </>
        )}

        {page === 'ollama' && (
          <ListSection>
            <SettingsRow
              label="Address"
              control={
                <Input
                  width="control"
                  value={appSettings.ollamaBaseUrl ?? ''}
                  onChange={(e) => onUpdateLocalSettings({ ollamaBaseUrl: e.target.value })}
                  onBlur={() => onSaveAppSettings({ ollamaBaseUrl: appSettings.ollamaBaseUrl })}
                  placeholder={OLLAMA_DEFAULT_BASE_URL}
                />
              }
            />
            <SettingsRow
              label="Connection"
              control={
                <div className="flex items-center gap-2">
                  <StatusBadge tone={ollamaStatus.checking ? 'idle' : ollamaStatus.reachable ? 'running' : 'idle'} className="font-mono">
                    {ollamaStatus.checking ? 'checking' : ollamaStatus.reachable ? 'ready' : 'not running'}
                  </StatusBadge>
                  <Button variant="secondary" size="sm" onClick={checkOllama} disabled={ollamaStatus.checking}>Check</Button>
                </div>
              }
            />
          </ListSection>
        )}

        {page === 'tasmania' && (
          <ListSection>
            <div id="settings-block-tasmania" className="scroll-mt-4">
              <TasmaniaSection appSettings={appSettings} onSaveAppSettings={onSaveAppSettings} onUpdateLocalSettings={onUpdateLocalSettings} />
            </div>
          </ListSection>
        )}

        {page === 'custom-openai' && (
          <div id="settings-block-inference-endpoints" data-model-servers className="scroll-mt-4">
            <InferenceEndpointsSection />
          </div>
        )}

        {page === 'previous-custom' && previousSetting && (
          <ListSection>
            <div data-previous-setting="custom-openai">
              <SettingsRow
                label="Claude Code on one address"
                control={<Toggle label="Claude Code on one address" enabled={!!appSettings.customOpenAIEnabled} onChange={() => onSaveAppSettings({ customOpenAIEnabled: !appSettings.customOpenAIEnabled })} />}
              />
              <SettingsRow
                label="Address"
                description={customUrlInvalid ? <span className="text-danger">Not a full http:// or https:// address</span> : undefined}
                control={
                  <Input
                    width="control"
                    value={appSettings.customOpenAIBaseUrl ?? ''}
                    onChange={(e) => { onUpdateLocalSettings({ customOpenAIBaseUrl: e.target.value }); setCustomUrlInvalid(false); }}
                    onBlur={handleCustomUrlBlur}
                    placeholder="https://api.example.com/v1"
                  />
                }
              />
              <SettingsRow
                label="Model"
                control={
                  <Input
                    width="control"
                    value={appSettings.customOpenAIModel || ''}
                    onChange={(e) => onUpdateLocalSettings({ customOpenAIModel: e.target.value })}
                    onBlur={() => onSaveAppSettings({ customOpenAIModel: appSettings.customOpenAIModel })}
                    placeholder="llama-3.1-70b-instruct"
                  />
                }
              />
              <SecretRow
                field="customOpenAIApiKey"
                label="Key"
                set={secretIsSet(appSettings, 'customOpenAIApiKey')}
                placeholder="sk-... (optional)"
                clearWarning="Remove this key? Claude Code on this address goes without it from its next start."
                onChanged={onSecretChanged}
              />
            </div>
          </ListSection>
        )}

        {api && (
          <ListSection>
            <SettingsRow
              label={`Use ${api.name}`}
              control={<Toggle label={`Use ${api.name}`} enabled={api.enabled} onChange={api.onToggle} />}
            />
            <SecretRow
              field={api.keyField}
              label="API key"
              set={secretIsSet(appSettings, api.keyField)}
              placeholder={api.placeholder}
              clearWarning={`Remove ${api.name}'s key? Its agents go without it from their next start.`}
              onChanged={onSecretChanged}
            />
            <div data-settings-row className="min-h-[68px] flex items-center gap-1.5 overflow-hidden border-t border-border">
              {api.models.map((m) => <MetaChip key={m}>{m}</MetaChip>)}
              <span className="flex-1" />
              <a href={api.docsUrl} target="_blank" rel="noopener noreferrer" className="shrink-0 font-mono text-[10.5px] text-muted-foreground hover:text-foreground underline">get a key</a>
            </div>
          </ListSection>
        )}
      </div>
    );
  }

  // The list (15.184): coding agents, then on this computer, then with an API key.
  const withoutKey = [...noKey.map((p) => p.name), ...(openRouterKey ? [] : throughOpenRouter.map((k) => k.name))];
  return (
    <div data-provider-page="list" className="flex flex-col gap-[26px] max-[692px]:gap-5">
      <ListSection
        title="Coding agents"
        action={
          <Button variant="secondary" onClick={() => { void findInstalled(); }} busy={detecting} busyLabel="Looking">
            <Search className="w-3.5 h-3.5" aria-hidden />
            Find installed apps
          </Button>
        }
      >
        {installed.map(cliRow)}
        {/* Hermes sits with the CLIs (the owner, 23 December). */}
        <ListRow id="hermes" onOpen={() => setPage('hermes')} name="Hermes" state={hermesState} />
        {notInstalled.length > 0 && (
          <>
            <ListRow
              id="not-installed"
              chevron="down"
              quiet
              open={unfolded.notInstalled}
              onOpen={() => setUnfolded((u) => ({ ...u, notInstalled: !u.notInstalled }))}
              name={`${notInstalled.length} not installed`}
              value={unfolded.notInstalled ? undefined : notInstalled.map((c) => c.name).join(' · ')}
            />
            {unfolded.notInstalled && notInstalled.map(cliRow)}
          </>
        )}
      </ListSection>

      <ListSection title="On this computer">
        <ListRow
          id="ollama"
          onOpen={() => setPage('ollama')}
          name="Ollama"
          state={{ word: ollamaStatus.checking ? 'checking' : ollamaStatus.reachable ? 'ready' : 'not running', tone: ollamaStatus.reachable ? 'running' : 'idle' }}
        />
        <ListRow id="tasmania" onOpen={() => setPage('tasmania')} name="Tasmania" state={{ word: tasmaniaOn ? 'on' : 'off', tone: tasmaniaOn ? 'running' : 'idle' }} />
      </ListSection>

      <ListSection title="With an API key">
        {/* Custom (OpenAI-compatible): your own model servers, and nothing else (the owner, 18 December). */}
        <ListRow
          id="custom-openai"
          onOpen={() => setPage('custom-openai')}
          name="Custom (OpenAI-compatible)"
          value={servers.length ? `${servers.length} model server${servers.length === 1 ? '' : 's'}` : 'no model server yet'}
          state={waiting ? { word: `${waiting} waits for your approval`, tone: 'waiting' } : undefined}
        />
        {/* The retired custom-openai provider, only for whoever had filled it in: to turn it off or change it. */}
        {previousSetting && (
          <ListRow
            id="previous-custom"
            onOpen={() => setPage('previous-custom')}
            name="Claude Code on one address"
            value="previous setting"
            state={{ word: appSettings.customOpenAIEnabled ? 'on' : 'off', tone: appSettings.customOpenAIEnabled ? 'running' : 'idle' }}
          />
        )}
        {withKey.map(keyRow)}
        {openRouterKey && throughOpenRouter.map(throughRow)}
        {withoutKey.length > 0 && (
          <>
            <ListRow
              id="no-key"
              chevron="down"
              quiet
              open={unfolded.noKey}
              onOpen={() => setUnfolded((u) => ({ ...u, noKey: !u.noKey }))}
              name={`${withoutKey.length} without a key`}
              value={unfolded.noKey ? undefined : withoutKey.join(' · ')}
            />
            {unfolded.noKey && noKey.map(keyRow)}
            {unfolded.noKey && !openRouterKey && throughOpenRouter.map(throughRow)}
          </>
        )}
      </ListSection>

      {/* What was set before and still goes first in every agent's PATH (the Audit's B1, frame 2.24): one row
          per value, to clear; nothing when nothing is set. */}
      {previousPaths.length > 0 && (
        <ListSection title="Previous settings">
          {previousPaths.map((row) => (
            <SettingsRow
              key={row.key}
              label={row.label}
              control={
                <div data-previous-path={row.key} className="flex min-w-0 max-w-[420px] items-center justify-end gap-2">
                  <span className="min-w-0 truncate font-mono text-[12px] text-muted-foreground">{tildePath(row.value)}</span>
                  <Button variant="secondary" size="sm" onClick={row.clear}>Clear</Button>
                </div>
              }
            />
          ))}
        </ListSection>
      )}

      {after}
    </div>
  );
};

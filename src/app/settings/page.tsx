'use client';

import { Suspense, useState, useEffect, useMemo } from 'react';
import { useSearchParams } from 'next/navigation';
import { motion, AnimatePresence } from 'framer-motion';
import { useSettings } from '@/hooks/useSettings';
import { Button, ErrorState, LoadingState, PageHeader } from '@/components/ui';
import {
  SettingsSidebar,
  SettingsBlock,
  InstallTerminalModal,
  GeneralUpdates,
  GeneralStartup,
  GeneralAppearance,
  GeneralPrivacy,
  GeneralComputer,
  SessionRecordingSection,
  GitSection,
  NotificationsSection,
  NotificationEvents,
  TelegramSection,
  SlackSection,
  DiscordSection,
  SocialDataSection,
  TasmaniaSection,
  GoogleWorkspaceSection,
  AIProvidersSection,
  ClaudeAccountsSection,
  InferenceEndpointsSection,
  PermissionsSection,
  PermissionRules,
  SupervisorSwitches,
  SkillsSection,
  McpSection,
  MemorySection,
  HermesSection,
  HermesGatewaysSection,
  CLIPathsSection,
  SETTINGS_NAV,
  SETTINGS_PAGES,
  settingsTarget,
} from '@/components/Settings';
import { SettingsSearchResults, searchSettings, searchTitle } from '@/components/Settings/SettingsSearch';
import type { SettingsHit } from '@/components/Settings/SettingsSearch';
import type { SettingsPageId, SettingsSection } from '@/components/Settings';
import { settingsSectionOffered } from '@/lib/claude-accounts-offered';
import { SettingsTargetContext } from '@/components/Settings/settings-target';
import type { SettingsTarget } from '@/components/Settings/settings-target';
import 'xterm/css/xterm.css';

export default function SettingsPage() {
  return (
    <Suspense>
      <SettingsPageInner />
    </Suspense>
  );
}

function SettingsPageInner() {
  const searchParams = useSearchParams();
  const sectionParam = searchParams.get('section');
  const [activePage, setActivePage] = useState<SettingsPageId>('general');
  // The block a link or a search result named: scrolled to once its page is drawn, then forgotten.
  const [scrollTo, setScrollTo] = useState<SettingsSection | null>(null);
  // The same block, kept (scrollTo is forgotten once scrolled), for the folds that hold it to open.
  const [target, setTarget] = useState<SettingsTarget>({ block: null, seq: 0 });

  // Deep-link: `?section=` names a page or one of its blocks (every sub-page id of 2.1.0 still lands).
  useEffect(() => {
    const named = settingsTarget(sectionParam);
    if (!named || (named.block && !settingsSectionOffered(named.block))) return;
    setActivePage(named.page);
    setScrollTo(named.block);
    setTarget(t => ({ block: named.block, seq: t.seq + 1 }));
  }, [sectionParam]);
  // "Search settings": its results take the page's place while something is typed (Q9 of the owner's answers).
  const [query, setQuery] = useState('');
  const hits = useMemo(() => searchSettings(SETTINGS_NAV.map(g => ({
    ...g,
    pages: g.pages.map(p => ({ ...p, blocks: p.blocks.filter(b => settingsSectionOffered(b.id)) })),
  })), query), [query]);
  const searching = query.trim() !== '';
  const navigate = (page: SettingsPageId, block?: SettingsSection) => {
    setQuery('');
    setAddingGateway(false);
    setActivePage(page);
    setScrollTo(block ?? null);
    setTarget(t => ({ block: block ?? null, seq: t.seq + 1 }));
  };
  const pick = (hit: SettingsHit) => navigate(hit.page, hit.block);
  const [showInstallTerminal, setShowInstallTerminal] = useState(false);
  // The name row Gateways' header action opens; closed whenever the sidebar leaves the sub-page.
  const [addingGateway, setAddingGateway] = useState(false);
  const [installCommand, setInstallCommand] = useState('');

  const {
    settings,
    appSettings,
    skills,
    loading,
    error,
    hasChanges,
    fetchSettings,
    handleSave,
    handleSaveAppSettings,
    updateSettings,
    updateLocalAppSettings,
    setSecretState,
  } = useSettings();

  // No Save for a page (the page type of 18 December): a change to Claude Code's own settings (Git's co-author
  // line) is written as soon as it is made, as every other setting already is. Once per change: a save that fails
  // says so in the page's error line and is not tried again on its own.
  const [savePending, setSavePending] = useState(false);
  const updateAndSave = (updates: Parameters<typeof updateSettings>[0]) => { updateSettings(updates); setSavePending(true); };
  useEffect(() => {
    if (!savePending || !hasChanges) return;
    setSavePending(false);
    void handleSave();
  }, [savePending, hasChanges, handleSave]);

  // A block a link or a search named: scrolled to once its page has drawn it (the page's entrance is 150 ms), on
  // another page or on the one already open, then forgotten.
  useEffect(() => {
    if (!scrollTo) return;
    const timer = setTimeout(() => {
      document.getElementById(`settings-block-${scrollTo}`)?.scrollIntoView({ block: 'start' });
      setScrollTo(null);
    }, 200);
    return () => clearTimeout(timer);
  }, [scrollTo, activePage]);

  const renderBlock = (block: SettingsSection) => {
    switch (block) {
      case 'general':
        return <GeneralUpdates appSettings={appSettings} onSaveAppSettings={handleSaveAppSettings} />;
      case 'startup':
        return <GeneralStartup appSettings={appSettings} onSaveAppSettings={handleSaveAppSettings} />;
      case 'terminal':
        return <GeneralAppearance appSettings={appSettings} onSaveAppSettings={handleSaveAppSettings} />;
      case 'session-recording':
        return <SessionRecordingSection />;
      case 'privacy':
        return <GeneralPrivacy appSettings={appSettings} onSaveAppSettings={handleSaveAppSettings} />;
      case 'system':
        return <GeneralComputer />;
      case 'notification-events':
        return <NotificationEvents appSettings={appSettings} onSaveAppSettings={handleSaveAppSettings} />;
      case 'git':
        return <GitSection settings={settings} onUpdateSettings={updateAndSave} />;
      case 'notifications':
        return (
          <NotificationsSection
            appSettings={appSettings}
            onSaveAppSettings={handleSaveAppSettings}
          />
        );
      case 'telegram':
        return (
          <TelegramSection appSettings={appSettings} onOpenHermes={() => navigate('connected-apps', 'hermes')} />
        );
      case 'slack':
        return (
          <SlackSection
            appSettings={appSettings}
            onSaveAppSettings={handleSaveAppSettings}
            onUpdateLocalSettings={updateLocalAppSettings}
            onSecretChanged={setSecretState}
          />
        );
      case 'discord':
        return (
          <DiscordSection
            appSettings={appSettings}
            onSaveAppSettings={handleSaveAppSettings}
            onUpdateLocalSettings={updateLocalAppSettings}
            onSecretChanged={setSecretState}
          />
        );
      case 'socialdata':
        return (
          <SocialDataSection
            appSettings={appSettings}
            onSaveAppSettings={handleSaveAppSettings}
            onUpdateLocalSettings={updateLocalAppSettings}
            onSecretChanged={setSecretState}
          />
        );
      case 'tasmania':
        return (
          <TasmaniaSection
            appSettings={appSettings}
            onSaveAppSettings={handleSaveAppSettings}
            onUpdateLocalSettings={updateLocalAppSettings}
          />
        );
      case 'google-workspace':
        return (
          <GoogleWorkspaceSection
            appSettings={appSettings}
            onSaveAppSettings={handleSaveAppSettings}
            onUpdateLocalSettings={updateLocalAppSettings}
          />
        );
      case 'ai-providers':
        return (
          <AIProvidersSection
            appSettings={appSettings}
            onSaveAppSettings={handleSaveAppSettings}
            onUpdateLocalSettings={updateLocalAppSettings}
            onSecretChanged={setSecretState}
            onOpenClaudeAccounts={() => navigate('ai-providers', 'claude-accounts')}
          />
        );
      case 'claude-accounts':
        return <ClaudeAccountsSection />;
      case 'inference-endpoints':
        return <InferenceEndpointsSection />;
      case 'permissions':
        return <PermissionsSection />;
      case 'permissions-allow':
        return <PermissionRules kind="allow" settings={settings} />;
      case 'permissions-deny':
        return <PermissionRules kind="deny" settings={settings} />;
      case 'permissions-supervisor':
        return <SupervisorSwitches />;
      case 'skills':
        return <SkillsSection skills={skills} />;
      case 'hermes':
        return (
          <HermesSection
            appSettings={appSettings}
            onSaveAppSettings={handleSaveAppSettings}
            onUpdateLocalSettings={updateLocalAppSettings}
            onOpenGateways={() => navigate('connected-apps', 'hermes-gateways')}
          />
        );
      case 'hermes-gateways':
        return <HermesGatewaysSection adding={addingGateway} onAddingChange={setAddingGateway} />;
      case 'memory':
        return (
          <MemorySection
            appSettings={appSettings}
            onSaveAppSettings={handleSaveAppSettings}
            onUpdateLocalSettings={updateLocalAppSettings}
            onSecretChanged={setSecretState}
          />
        );
      case 'mcp':
        return <McpSection />;
      case 'cli':
        return (
          <CLIPathsSection
            appSettings={appSettings}
            onSaveAppSettings={handleSaveAppSettings}
            onUpdateLocalSettings={updateLocalAppSettings}
          />
        );
      default:
        return null;
    }
  };

  if (loading) {
    return (
      <div className="flex items-center justify-center h-[60vh]">
        <LoadingState loading what="Loading your settings" detail="reading ~/.tars/app-settings.json" />
      </div>
    );
  }

  if (error && !settings) {
    return (
      <div className="flex h-[60vh] items-center justify-center">
        <ErrorState
          title="Could not read your settings."
          detail={error}
          onRetry={fetchSettings}
        />
      </div>
    );
  }

  const page = SETTINGS_PAGES.find(p => p.id === activePage) ?? SETTINGS_PAGES[0];
  const blocks = page.blocks.filter(b => settingsSectionOffered(b.id));

  return (
    <div className="flex flex-col h-[calc(100vh-7rem)] lg:h-[calc(100vh-3rem)] overflow-hidden">
      {/* The page type of 18 December: the title alone, no sentence under it, no Save for the page. */}
      <PageHeader title={searching ? searchTitle(query, hits.length) : page.label} />

      {error && settings && (
        <div className="p-4 bg-danger/10 border border-danger/30 text-danger text-sm mb-4 shrink-0">
          {error}
        </div>
      )}

      <div className="flex-1 flex gap-2.5 overflow-hidden min-h-0">
        <SettingsSidebar
          activePage={activePage}
          onNavigate={navigate}
          query={query}
          onQueryChange={setQuery}
          onSubmit={() => { if (hits[0]) pick(hits[0]); }}
        />

        {/* The page: its titled blocks, one card each, scrolling together */}
        <motion.div
          key={activePage}
          initial={{ opacity: 0, x: 10 }}
          animate={{ opacity: 1, x: 0 }}
          transition={{ duration: 0.15 }}
          className="flex-1 min-w-0 min-h-0 overflow-y-auto"
          data-settings-page-body={activePage}
        >
          <SettingsTargetContext.Provider value={target}>
          {searching ? (
            <SettingsSearchResults hits={hits} onPick={pick} onClear={() => setQuery('')} />
          ) : (
          <div className="flex flex-col gap-5 pb-4">
            {blocks.map(block => (
              <SettingsBlock
                key={block.id}
                id={block.id}
                // A page of one block, or a first block named as its page, does not say its name twice.
                title={block.title === page.label ? undefined : block.title}
                action={block.id === 'hermes-gateways' ? (
                  <Button variant="secondary" size="sm" onClick={() => setAddingGateway(true)} disabled={addingGateway}>
                    Add a Hermes connection
                  </Button>
                ) : undefined}
              >
                {renderBlock(block.id)}
              </SettingsBlock>
            ))}
          </div>
          )}
          </SettingsTargetContext.Provider>
        </motion.div>
      </div>

      {/* Installation Terminal Modal */}
      <AnimatePresence>
        {showInstallTerminal && (
          <InstallTerminalModal
            show={showInstallTerminal}
            command={installCommand}
            onClose={() => setShowInstallTerminal(false)}
            onComplete={fetchSettings}
          />
        )}
      </AnimatePresence>
    </div>
  );
}

'use client';

import { Suspense, useState, useEffect } from 'react';
import { useSearchParams } from 'next/navigation';
import { motion, AnimatePresence } from 'framer-motion';
import { useSettings } from '@/hooks/useSettings';
import { CircleX, RotateCcw } from 'lucide-react';
import { Button, LoadingState, PageHeader } from '@/components/ui';
import {
  SettingsTabs,
  SettingsBlock,
  InstallTerminalModal,
  GeneralUpdates,
  GeneralStartup,
  GeneralAppearance,
  ChatTextSize,
  GeneralPrivacy,
  GeneralComputer,
  SessionRecordingSection,
  GitSection,
  NotificationsSection,
  NotificationEvents,
  SlackSection,
  DiscordSection,
  SocialDataSection,
  TasmaniaSection,
  GoogleWorkspaceSection,
  AIProvidersSection,
  ClaudeAccountsSection,
  PermissionsSection,
  PermissionRules,
  SupervisorSwitches,
  YourAnswersRow,
  ExtensionsSection,
  RemoteAccessSection,
  MemorySection,
  HermesSection,
  HermesGatewaysSection,
  CLIPathsSection,
  AGENT_PAGE_OF,
  SETTINGS_PAGES,
  settingsTarget,
} from '@/components/Settings';
import { SettingsSearchResults, searchSettings } from '@/components/Settings/SettingsSearch';
import type { SettingsHit } from '@/components/Settings/SettingsSearch';
import type { ExtensionsTab, SettingsBlockDef, SettingsPageId, SettingsSection, ToolServerEditing } from '@/components/Settings';
import { settingsSectionOffered } from '@/lib/claude-accounts-offered';
import { SettingsTargetContext } from '@/components/Settings/settings-target';
import type { SettingsTarget } from '@/components/Settings/settings-target';
import 'xterm/css/xterm.css';

/** What each block of the Extensions tab opens it on. */
const extensionsTabOf = (block?: SettingsSection | null): ExtensionsTab =>
  block === 'mcp' ? 'tools' : block === 'memory' ? 'memory' : 'skills';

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
  // Extensions is three tabs of its own, not a stack of blocks: a link to its `mcp` block opens Tool servers.
  // `toolEditing` is the tool server form open, if any.
  const [extensionsTab, setExtensionsTab] = useState<ExtensionsTab>('skills');
  const [toolEditing, setToolEditing] = useState<ToolServerEditing | null>(null);

  // Deep-link: `?section=` names a tab or one of its blocks (every page and sub-page id of 2.1.0 still lands).
  useEffect(() => {
    const named = settingsTarget(sectionParam);
    if (!named || (named.block && !settingsSectionOffered(named.block))) {
      // Going elsewhere (no section, or one this window does not know or offer) forgets a link still waiting for the
      // settings to be read: once they are drawn, the page never pulls back to where that link pointed (BAC-1058).
      setScrollTo(null);
      setTarget(t => (t.block === null ? t : { block: null, seq: t.seq + 1 }));
      return;
    }
    setActivePage(named.page);
    setScrollTo(named.block);
    setTarget(t => ({ block: named.block, seq: t.seq + 1 }));
    setToolEditing(null);
    if (named.page === 'extensions') setExtensionsTab(extensionsTabOf(named.block));
  }, [sectionParam]);
  const navigate = (page: SettingsPageId, block?: SettingsSection) => {
    setQuery('');
    setAddingGateway(false);
    setToolEditing(null);
    setActivePage(page);
    setScrollTo(block ?? null);
    setTarget(t => ({ block: block ?? null, seq: t.seq + 1 }));
    if (page === 'extensions') setExtensionsTab(extensionsTabOf(block));
  };
  // The search: its results take the tab's place while something is typed.
  const [query, setQuery] = useState('');
  const pick = (hit: SettingsHit) => navigate(hit.page, hit.block);
  const [showInstallTerminal, setShowInstallTerminal] = useState(false);
  // The name row that Hermes connections' action opens, closed by going elsewhere.
  const [addingGateway, setAddingGateway] = useState(false);
  const [installCommand, setInstallCommand] = useState('');

  const {
    settings,
    info,
    appSettings,
    loading,
    error,
    fetchSettings,
    handleSaveAppSettings,
    updateLocalAppSettings,
    setSecretState,
  } = useSettings();

  // Error reports have no row until their new service is in, but for whoever turned them on, who can turn them off.
  const [reportsOn, setReportsOn] = useState(false);
  if (appSettings.errorReportsEnabled === true && !reportsOn) setReportsOn(true);
  const offered = (block: SettingsSection) => settingsSectionOffered(block) && (block !== 'privacy' || reportsOn);
  const searching = query.trim() !== '';
  const hits = searching
    ? searchSettings(SETTINGS_PAGES.map(p => ({ ...p, blocks: p.blocks.filter(b => offered(b.id)) })), query)
    : [];

  // A block a link or a search named: scrolled to once its page has drawn it (the page's entrance is 150 ms), on
  // another page or on the one already open, then forgotten. Never before the settings are read: until then no page is
  // drawn, and a block forgotten there left its link on the top of its page, or on AI providers' list (BAC-1058).
  const drawn = !loading && !(error && !settings);
  useEffect(() => {
    if (!scrollTo || !drawn) return;
    const timer = setTimeout(() => {
      document.getElementById(`settings-block-${scrollTo}`)?.scrollIntoView({ block: 'start' });
      setScrollTo(null);
    }, 200);
    return () => clearTimeout(timer);
  }, [scrollTo, activePage, drawn]);

  const page = SETTINGS_PAGES.find(p => p.id === activePage) ?? SETTINGS_PAGES[0];
  const blocks = page.blocks.filter(b => !b.inline && offered(b.id));

  const drawBlock = (block: SettingsBlockDef) => (
    <SettingsBlock
      key={block.id}
      id={block.id}
      // A first block named as its tab does not say its name twice.
      title={block.title === page.label ? undefined : block.title}
      action={block.id === 'hermes-gateways' ? (
        <Button variant="secondary" onClick={() => setAddingGateway(true)} disabled={addingGateway}>
          Add a Hermes connection
        </Button>
      ) : undefined}
    >
      {renderBlock(block.id)}
    </SettingsBlock>
  );

  const renderBlock = (block: SettingsSection) => {
    switch (block) {
      case 'general':
        return <GeneralUpdates appSettings={appSettings} onSaveAppSettings={handleSaveAppSettings} />;
      case 'startup':
        return <GeneralStartup appSettings={appSettings} onSaveAppSettings={handleSaveAppSettings} />;
      case 'terminal':
        return <GeneralAppearance appSettings={appSettings} onSaveAppSettings={handleSaveAppSettings} />;
      case 'text-size':
        return <ChatTextSize appSettings={appSettings} onSaveAppSettings={handleSaveAppSettings} />;
      case 'session-recording':
        return <SessionRecordingSection />;
      case 'privacy':
        return <GeneralPrivacy appSettings={appSettings} onSaveAppSettings={handleSaveAppSettings} />;
      case 'system':
        return <GeneralComputer />;
      case 'notification-events':
        return <NotificationEvents appSettings={appSettings} onSaveAppSettings={handleSaveAppSettings} />;
      case 'git':
        // Git writes its one switch itself, the moment it is flipped, and says in its row when that failed (frames 7.01 to 7.04).
        return <GitSection settings={settings} info={info} />;
      case 'notifications':
        return (
          <NotificationsSection
            appSettings={appSettings}
            onSaveAppSettings={handleSaveAppSettings}
          />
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
            hermes={page.blocks.filter(b => AGENT_PAGE_OF[b.id] === 'hermes').map(drawBlock)}
            claude={page.blocks.filter(b => ['permissions-allow', 'permissions-deny', 'git'].includes(b.id)).map(drawBlock)}
            after={blocks.filter(b => b.id !== 'ai-providers' && b.id !== 'permissions-supervisor').map(drawBlock)}
          />
        );
      case 'claude-accounts':
        return <ClaudeAccountsSection />;
      case 'permissions':
        // One section of five rows (15.185); the supervisor's keep their own anchor, for the links to them.
        return (
          <>
            <PermissionsSection />
            <div id="settings-block-permissions-supervisor" data-settings-block="permissions-supervisor">
              <SupervisorSwitches />
              <YourAnswersRow />
            </div>
          </>
        );
      case 'permissions-allow':
        return <PermissionRules kind="allow" settings={settings} />;
      case 'permissions-deny':
        return <PermissionRules kind="deny" settings={settings} />;
      case 'hermes':
        return <HermesSection />;
      case 'hermes-gateways':
        return <HermesGatewaysSection adding={addingGateway} onAddingChange={setAddingGateway} />;
      case 'memory':
        return (
          <MemorySection
            appSettings={appSettings}
            onSaveAppSettings={handleSaveAppSettings}
            onSecretChanged={setSecretState}
          />
        );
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

  return (
    <div className="flex flex-col h-[calc(100vh-7rem-var(--band,0px))] lg:h-[calc(100vh-3rem-var(--band,0px))] overflow-hidden">
      {/* The title and the tabs are laid out by the room they have. Under 640, a window at 200 %, the title is 28, after
          the sidebar's button, and the search is at its right (15.192, 15.193). */}
      <div className="@container relative shrink-0">
        <PageHeader
          title="Settings"
          className="!pb-[22px] @max-[640px]:!pb-3 @max-[640px]:min-h-11 @max-[640px]:items-center @max-[640px]:[&_h1]:text-[28px] max-[692px]:pl-[42px]"
        />
        <SettingsTabs
          activePage={activePage}
          onNavigate={navigate}
          query={query}
          onQueryChange={setQuery}
          onSubmit={() => { if (hits[0]) pick(hits[0]); }}
        />
      </div>

      {error && settings && (
        <div className="p-4 bg-danger/10 border border-danger/30 text-danger text-sm mt-6 shrink-0">
          {error}
        </div>
      )}

      <motion.div
        key={activePage}
        initial={{ opacity: 0, x: 10 }}
        animate={{ opacity: 1, x: 0 }}
        transition={{ duration: 0.15 }}
        className="mt-6 max-[692px]:mt-3 flex-1 min-h-0 overflow-y-auto pb-4"
        data-settings-page-body={activePage}
      >
        <SettingsTargetContext.Provider value={target}>
          {loading ? (
            // 15.177: the tabs stay while the settings are read.
            <div className="py-8 flex">
              <LoadingState loading what="Loading your settings" />
            </div>
          ) : error && !settings ? (
            // 15.178.
            <div role="alert" title={error} className="py-3.5 flex items-center gap-3 border-b border-border">
              <CircleX className="w-4 h-4 shrink-0 text-danger" aria-hidden />
              <p className="min-w-0 flex-1 text-[16px] leading-[1.45] text-foreground">Could not read your settings</p>
              <Button variant="primary" onClick={() => { void fetchSettings(); }}>
                <RotateCcw className="w-3.5 h-3.5" aria-hidden />
                Try again
              </Button>
            </div>
          ) : searching ? (
            <SettingsSearchResults hits={hits} onPick={pick} />
          ) : page.id === 'extensions' ? (
            <ExtensionsSection
              tab={extensionsTab}
              onTabChange={(tab) => { setToolEditing(null); setExtensionsTab(tab); }}
              editing={toolEditing}
              onEditingChange={setToolEditing}
              memory={page.blocks.filter(b => b.id === 'memory').map(drawBlock)}
            />
          ) : page.id === 'agents' ? renderBlock('ai-providers') : page.id === 'remote-access' ? <RemoteAccessSection /> : (
            <div className="flex flex-col gap-[26px] max-[692px]:gap-5">{blocks.map(drawBlock)}</div>
          )}
        </SettingsTargetContext.Provider>
      </motion.div>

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

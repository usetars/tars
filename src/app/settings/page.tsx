'use client';

import { Suspense, useState, useEffect } from 'react';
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
  GeneralAdvanced,
  AdvancedFold,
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
  PermissionsSection,
  ExtensionsSection,
  ExtensionsHeaderAction,
  extensionsHeading,
  MemorySection,
  HermesSection,
  HermesGatewaysSection,
  CLIPathsSection,
  SETTINGS_PAGES,
  settingsTarget,
} from '@/components/Settings';
import type { ExtensionsTab, SettingsPageId, SettingsSection, ToolServerEditing } from '@/components/Settings';
import { settingsSectionOffered } from '@/lib/claude-accounts-offered';
import { SettingsTargetContext } from '@/components/Settings/settings-target';
import type { SettingsTarget } from '@/components/Settings/settings-target';
import 'xterm/css/xterm.css';

/** A search result or a link inside AI providers opens the provider's page that holds it. */
const PROVIDER_PAGE_OF: Record<string, string | undefined> = {
  'inference-endpoints': 'custom-openai',
  'claude-accounts': 'claude',
  cli: 'claude',
  tasmania: 'tasmania',
};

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
  // Extensions is one page of two tabs (design/settings-1812/c6-extensions.pen), not a stack of blocks: a link to
  // its `mcp` block opens the Tool servers tab. `toolEditing` is the tool server form open, if any.
  const [extensionsTab, setExtensionsTab] = useState<ExtensionsTab>('skills');
  const [toolEditing, setToolEditing] = useState<ToolServerEditing | null>(null);

  // Deep-link: `?section=` names a page or one of its blocks (every sub-page id of 2.1.0 still lands).
  useEffect(() => {
    const named = settingsTarget(sectionParam);
    if (!named || (named.block && !settingsSectionOffered(named.block))) return;
    setActivePage(named.page);
    setScrollTo(named.block);
    setTarget(t => ({ block: named.block, seq: t.seq + 1 }));
    setToolEditing(null);
    if (named.page === 'extensions') setExtensionsTab(named.block === 'mcp' ? 'tools' : 'skills');
  }, [sectionParam]);
  const navigate = (page: SettingsPageId, block?: SettingsSection) => {
    setAddingGateway(false);
    setToolEditing(null);
    setActivePage(page);
    setScrollTo(block ?? null);
    setTarget(t => ({ block: block ?? null, seq: t.seq + 1 }));
    if (page === 'extensions') setExtensionsTab(block === 'mcp' ? 'tools' : 'skills');
  };
  const [showInstallTerminal, setShowInstallTerminal] = useState(false);
  // The name row Gateways' header action opens; closed whenever the sidebar leaves the sub-page.
  const [addingGateway, setAddingGateway] = useState(false);
  const [installCommand, setInstallCommand] = useState('');

  const {
    settings,
    appSettings,
    info,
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
      case 'privacy':
        return <GeneralPrivacy appSettings={appSettings} onSaveAppSettings={handleSaveAppSettings} />;
      case 'system':
        return <GeneralComputer />;
      case 'general-advanced':
        return <GeneralAdvanced info={info} appSettings={appSettings} onSaveAppSettings={handleSaveAppSettings} />;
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
            openRow={scrollTo ? PROVIDER_PAGE_OF[scrollTo] : undefined}
          />
        );
      case 'claude-accounts':
        return <ClaudeAccountsSection />;
      case 'permissions':
        return <PermissionsSection settings={settings} />;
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
  const blocks = page.blocks.filter(b => !b.inline && settingsSectionOffered(b.id));
  const extensionsHead = page.id === 'extensions' ? extensionsHeading(extensionsTab, toolEditing) : null;

  return (
    <div className="flex flex-col h-[calc(100vh-7rem)] lg:h-[calc(100vh-3rem)] overflow-hidden">
      {/* The page type of 18 December: the title alone, no sentence under it, no Save for the page. AI providers
          draws its own head: the list's, or a provider's with the way back (frames 2.18, 2.19). */}
      {extensionsHead ? (
        <PageHeader
          title={extensionsHead.title}
          subtitle={extensionsHead.crumb && (
            <button type="button" onClick={() => setToolEditing(null)} className="hover:text-foreground transition-colors">
              {extensionsHead.crumb}
            </button>
          )}
          actions={<ExtensionsHeaderAction tab={extensionsTab} editing={toolEditing} onAdd={() => setToolEditing({ mode: 'add' })} />}
        />
      ) : page.id !== 'ai-providers' && (
        <PageHeader title={page.label} />
      )}

      {error && settings && (
        <div className="p-4 bg-danger/10 border border-danger/30 text-danger text-sm mb-4 shrink-0">
          {error}
        </div>
      )}

      <div className="flex-1 flex gap-2.5 overflow-hidden min-h-0">
        <SettingsSidebar activePage={activePage} onNavigate={navigate} />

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
          {page.id === 'extensions' ? (
            <div className="pb-4">
              <ExtensionsSection
                skills={skills}
                tab={extensionsTab}
                onTabChange={(tab) => { setToolEditing(null); setExtensionsTab(tab); }}
                editing={toolEditing}
                onEditingChange={setToolEditing}
              />
            </div>
          ) : (
          <div className="flex flex-col gap-5 pb-4">
            {page.id === 'ai-providers' ? renderBlock('ai-providers') : blocks.map(block => block.id === 'general-advanced' ? (
              // General's rare settings, closed until asked for (frame 5.03): a fold, not a titled card.
              <AdvancedFold key={block.id} id={block.id}>{renderBlock(block.id)}</AdvancedFold>
            ) : (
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

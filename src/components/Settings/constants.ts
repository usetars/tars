import type { SettingsPageId, SettingsSection } from './types';

/** A block of a page: one section of 2.1.0, under its title in the words of the map's lexicon. */
export interface SettingsBlockDef {
  id: SettingsSection;
  title: string;
  /** More words a search finds it by, in the lexicon's words. */
  keywords?: string[];
  /** Drawn in a page of its own inside Agents (AGENT_PAGE_OF): an agent's or a provider's, never under the list. */
  inline?: true;
}

export interface SettingsPageDef {
  id: SettingsPageId;
  label: string;
  blocks: SettingsBlockDef[];
}

/** The seven tabs, in their order on screen (the owner, 23 December: seven tabs on top, a search at their right). */
export const SETTINGS_PAGES: SettingsPageDef[] = [
  { id: 'general', label: 'General', blocks: [
    { id: 'general', title: 'Updates', keywords: ['update', 'version', 'restart', 'check for updates automatically', 'claude', 'amp'] },
    { id: 'startup', title: 'Startup', keywords: ['resume my agents when Tars opens', 'keep this computer awake', 'sleep', 'launch'] },
    { id: 'terminal', title: 'Appearance', keywords: ['window colors', 'session colors', 'theme', 'dark', 'light'] },
    { id: 'session-recording', title: 'Session recording', keywords: ['record sessions', 'share recordings', 'traces'] },
    { id: 'privacy', title: 'Privacy', keywords: ['send error reports', 'crash', 'sentry', 'privacy policy'] },
    { id: 'system', title: 'This computer', keywords: ['free disk space', 'disk', 'leftover project copies'] },
  ] },
  { id: 'chats', label: 'Chats', blocks: [
    { id: 'text-size', title: 'Text size in sessions', keywords: ['font'] },
  ] },
  { id: 'notifications', label: 'Notifications', blocks: [
    { id: 'notifications', title: 'Notifications', keywords: ['show notifications', 'alerts'] },
    { id: 'notification-events', title: 'Tell me when', keywords: ['sound', 'an agent asks me something', 'an agent finishes a reply', 'a task is done', 'an agent stops on an error'] },
  ] },
  { id: 'agents', label: 'Agents', blocks: [
    { id: 'ai-providers', title: 'Agents', keywords: ['AI providers', 'coding agents', 'Claude Code', 'Codex', 'key', 'model', 'Ollama', 'with an API key', 'on this computer'] },
    { id: 'claude-accounts', title: 'Claude accounts', inline: true, keywords: ['accounts', 'subscriptions', 'limits'] },
    { id: 'inference-endpoints', title: 'Model servers', inline: true, keywords: ['Custom (OpenAI-compatible)', 'model server', 'address', 'vLLM', 'LM Studio'] },
    { id: 'cli', title: 'Program location', inline: true, keywords: ['find installed apps', 'path'] },
    { id: 'tasmania', title: 'Tasmania', inline: true, keywords: ['on this computer'] },
    { id: 'hermes', title: 'Hermes', inline: true, keywords: ['connection'] },
    { id: 'hermes-gateways', title: 'Hermes connections', inline: true, keywords: ['secret key', 'projects'] },
    { id: 'permissions', title: 'When an agent asks', keywords: ['permissions', 'never ask', 'orchestrator', 'Claude in Chrome', 'your answers'] },
    // Drawn inside When an agent asks (15.185): the supervisor's two switches, and Your answers.
    { id: 'permissions-supervisor', title: '', keywords: ['supervisor', 'nudge', 'restart', 'errored'] },
    { id: 'git', title: 'Git', inline: true, keywords: ['Claude Code', 'commits', 'co-authored'] },
    { id: 'permissions-allow', title: 'Always allowed', inline: true, keywords: ['Claude Code', 'allow', 'rules', 'permissions'] },
    { id: 'permissions-deny', title: 'Never allowed', inline: true, keywords: ['Claude Code', 'deny', 'rules', 'permissions'] },
  ] },
  { id: 'integrations', label: 'Integrations', blocks: [
    { id: 'socialdata', title: 'X', keywords: ['twitter'] },
    { id: 'google-workspace', title: 'Google', keywords: ['gmail', 'calendar', 'drive'] },
    { id: 'slack', title: 'Slack' },
    { id: 'discord', title: 'Discord' },
    { id: 'dictation', title: 'Dictation', keywords: ['voice', 'speech', 'transcribe', 'Parakeet', 'Whisper'] },
  ] },
  { id: 'extensions', label: 'Extensions', blocks: [
    { id: 'skills', title: 'Skills & plugins', keywords: ['plugins'] },
    { id: 'mcp', title: 'Tool servers', keywords: ['MCP'] },
    { id: 'memory', title: 'Memory', keywords: ['Honcho', 'gbrain'] },
  ] },
  { id: 'remote-access', label: 'Remote access', blocks: [] },
];

/** The pages of 2.1.0 whose id is neither a tab nor a block any more, and the block their link opens. */
const FORMER_PAGES: Record<string, SettingsSection | undefined> = { 'connected-apps': 'hermes' };

/** The page of Agents that draws a block, when a page of its own does: an agent's, or a provider's. */
export const AGENT_PAGE_OF: Partial<Record<SettingsSection, string>> = {
  'inference-endpoints': 'custom-openai',
  'claude-accounts': 'claude',
  cli: 'claude',
  'permissions-allow': 'claude',
  'permissions-deny': 'claude',
  git: 'claude',
  tasmania: 'tasmania',
  hermes: 'hermes',
  'hermes-gateways': 'hermes-gateways',
};

/** A page as a group of its blocks, each block a leaf with its title: the shape the Windows filter and the tests read. */
export interface SettingsLeaf { id: SettingsSection; label: string }
export interface SettingsGroup { id: SettingsPageId; label: string; children: SettingsLeaf[] }
export const SECTION_GROUPS: SettingsGroup[] = SETTINGS_PAGES.map(p => ({ id: p.id, label: p.label, children: p.blocks.map(b => ({ id: b.id, label: b.title })) }));

/** Every block of every page, flat, for links and searches. */
export const SECTIONS: SettingsLeaf[] = SECTION_GROUPS.flatMap(g => g.children);

/**
 * The tab and block a link names. `?section=` takes a tab's id or a block's (every page and sub-page id of 2.1.0, so an
 * old link, a deep link from elsewhere in the app, and the e2e manifest still land on the right block). Unknown: null.
 */
export function settingsTarget(id: string | null | undefined): { page: SettingsPageId; block: SettingsSection | null } | null {
  if (!id) return null;
  const page = SETTINGS_PAGES.find(p => p.id === id);
  if (page) return { page: page.id, block: null };
  const block = FORMER_PAGES[id] ?? id;
  const owner = SETTINGS_PAGES.find(p => p.blocks.some(b => b.id === block));
  return owner ? { page: owner.id, block: block as SettingsSection } : null;
}

/** The privacy policy Cooper Labs publishes, as the repository holds it. */
/** A release's page on GitHub, its tag v<version> appended: where What's new opens. */
export const RELEASE_TAG_URL = 'https://github.com/usetars/tars/releases/tag/v';

export const PRIVACY_POLICY_URL = 'https://github.com/usetars/tars/blob/main/landing/src/content/privacy.md';

export const DEFAULT_APP_SETTINGS = {
  notificationsEnabled: true,
  notifyOnWaiting: true,
  notifyOnComplete: true,
  notifyOnStop: true,
  notifyOnError: true,
  slackEnabled: false,
  slackBotToken: '',
  slackAppToken: '',
  slackSigningSecret: '',
  slackChannelId: '',
  slackAllowedUserIds: [],
  // Main's own defaults (#193): off, no token, and a mention required.
  discordEnabled: false,
  discordBotToken: '',
  discordChannelId: '',
  discordAllowedUserIds: [] as string[],
  discordRequireMention: true,
  socialDataEnabled: false,
  socialDataApiKey: '',
  xPostingEnabled: false,
  xApiKey: '',
  xApiSecret: '',
  xAccessToken: '',
  xAccessTokenSecret: '',
  tasmaniaEnabled: false,
  tasmaniaServerPath: '',
  gwsEnabled: false,
  gwsSkillsInstalled: false,
  verboseModeEnabled: false,
  chromeEnabled: false,
  autoCheckUpdates: true,
  errorReportsEnabled: false,
  autoStartAgentsOnLaunch: true,
  opencodeEnabled: false,
  opencodeDefaultModel: '',
  openRouterEnabled: false,
  openRouterApiKey: '',
  deepSeekEnabled: false,
  deepSeekApiKey: '',
  mimoEnabled: false,
  mimoApiKey: '',
  moonshotEnabled: false,
  moonshotApiKey: '',
  qwenEnabled: false,
  qwenApiKey: '',
  zhipuEnabled: false,
  zhipuApiKey: '',
  minimaxEnabled: false,
  minimaxApiKey: '',
  nvidiaEnabled: false,
  nvidiaApiKey: '',
  nousPortalEnabled: false,
  nousPortalApiKey: '',
  veniceEnabled: false,
  veniceApiKey: '',
  ollamaBaseUrl: '',
  ollamaCloudEnabled: false,
  ollamaCloudApiKey: '',
  customOpenAIEnabled: false,
  customOpenAIBaseUrl: '',
  customOpenAIApiKey: '',
  customOpenAIModel: '',
  obsidianVaultPaths: [] as string[],
  terminalFontSize: 11,
  terminalTheme: 'dark' as const,
  // statusLineEnabled is absent on purpose, as in the main process defaults:
  // unset means the switch was never touched. A false here reads as a choice
  // the moment anything sends these settings back whole.
  hermesGatewayUrl: '',
  hermesGatewayToken: '',
  memoryGbrainEnabled: false,
  memoryGbrainMcpUrl: '',
  memoryGbrainAuthToken: '',
  memoryHonchoEnabled: false,
  memoryHonchoMcpUrl: 'https://mcp.honcho.dev',
  memoryHonchoApiKey: '',
  memoryHonchoWorkspaceId: '',
  favoriteProjects: [] as string[],
  hiddenProjects: [] as string[],
  cliPaths: {
    claude: '',
    antigravity: '',
    codex: '',
    gemini: '',
    grok: '',
    qwencode: '',
    opencode: '',
    kilo: '',
    amp: '',
    pi: '',
    gws: '',
    gcloud: '',
    gh: '',
    node: '',
    minimax: '',
    additionalPaths: [],
  },
};

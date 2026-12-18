import type { SettingsPageId, SettingsSection } from './types';

/** A block of a page: one section of 2.1.0, under its title in the words of the map's lexicon. */
export interface SettingsBlockDef {
  id: SettingsSection;
  title: string;
  /** More words a search finds it by, in the lexicon's words. */
  keywords?: string[];
  /** Drawn without a card of its own: a fold (Advanced) that holds its own titled blocks once open. */
  bare?: boolean;
}

export interface SettingsPageDef {
  id: SettingsPageId;
  label: string;
  blocks: SettingsBlockDef[];
}

export interface SettingsNavGroup {
  /** The grey caption over the group; none for the first one. Never clickable. */
  label: string | null;
  pages: SettingsPageDef[];
}

/**
 * Nine pages, all in sight, in four groups (the map of 18 December): nothing folds, and a page's blocks are what
 * were its sub-pages. Each chapter rewrites its page's blocks; the order here is the order on screen.
 */
export const SETTINGS_NAV: SettingsNavGroup[] = [
  {
    label: null,
    pages: [
      { id: 'general', label: 'General', blocks: [
        { id: 'general', title: 'Preferences', keywords: ['updates', 'startup', 'crash reports', 'language', 'new interface'] },
        { id: 'terminal', title: 'Appearance', keywords: ['text size', 'theme', 'sessions'] },
        { id: 'system', title: 'About', keywords: ['version', 'updates', 'this computer'] },
      ] },
      { id: 'notifications', label: 'Notifications', blocks: [
        { id: 'notifications', title: 'Notifications', keywords: ['sounds', 'alerts'] },
      ] },
    ],
  },
  {
    label: 'Agents',
    pages: [
      { id: 'ai-providers', label: 'AI providers', blocks: [
        { id: 'ai-providers', title: 'AI providers', keywords: ['coding agents', 'Claude Code', 'Codex', 'key', 'model', 'Ollama', 'with an API key', 'on this computer'] },
        { id: 'claude-accounts', title: 'Claude accounts', keywords: ['accounts', 'subscriptions', 'limits'] },
        { id: 'inference-endpoints', title: 'Model servers', keywords: ['Custom (OpenAI-compatible)', 'model server', 'address', 'vLLM', 'LM Studio'] },
        { id: 'cli', title: 'Program location', keywords: ['find installed apps', 'path'] },
        { id: 'tasmania', title: 'Tasmania', keywords: ['on this computer'] },
      ] },
      { id: 'permissions', label: 'Permissions', blocks: [
        { id: 'permissions', title: 'When an agent asks', keywords: ['never ask', 'team lead', 'team member', 'Claude in Chrome'] },
        { id: 'permissions-allow', title: 'Always allowed in Claude Code', keywords: ['allow', 'rules'] },
        { id: 'permissions-deny', title: 'Never allowed in Claude Code', keywords: ['deny', 'rules'] },
      ] },
      { id: 'session-recording', label: 'Session recording', blocks: [
        { id: 'session-recording', title: 'Recording', keywords: ['record sessions', 'share recordings', 'traces'] },
        // Advanced is a fold under the page's card, not a card of its own; open, it holds its own titled blocks.
        { id: 'session-recording-advanced', title: 'Advanced', bare: true, keywords: ['skip commercial models', 'allowed models', 'keep at most', 'reader key', 'delete everything sent'] },
      ] },
    ],
  },
  {
    label: 'Connections',
    pages: [
      { id: 'connected-apps', label: 'Connected apps', blocks: [
        { id: 'hermes', title: 'Hermes', keywords: ['connection'] },
        { id: 'hermes-gateways', title: 'Hermes connections', keywords: ['secret key', 'projects'] },
        { id: 'telegram', title: 'Telegram' },
        { id: 'slack', title: 'Slack' },
        { id: 'discord', title: 'Discord' },
        { id: 'socialdata', title: 'X', keywords: ['twitter'] },
        { id: 'google-workspace', title: 'Google', keywords: ['gmail', 'calendar', 'drive'] },
      ] },
      { id: 'extensions', label: 'Extensions', blocks: [
        { id: 'skills', title: 'Skills & plugins', keywords: ['plugins'] },
        { id: 'mcp', title: 'Tool servers', keywords: ['MCP'] },
      ] },
    ],
  },
  {
    label: 'Workspace',
    pages: [
      { id: 'git', label: 'Git', blocks: [
        { id: 'git', title: 'Git', keywords: ['commits', 'co-authored'] },
      ] },
      { id: 'memory', label: 'Memory', blocks: [
        { id: 'memory', title: 'Memory', keywords: ['Honcho', 'gbrain'] },
      ] },
    ],
  },
];

/** The nine pages, in their order on screen. */
export const SETTINGS_PAGES: SettingsPageDef[] = SETTINGS_NAV.flatMap(g => g.pages);

/** A page as a group of its blocks, each block a leaf with its title: the shape the Windows filter and the tests read. */
export interface SettingsLeaf { id: SettingsSection; label: string }
export interface SettingsGroup { id: SettingsPageId; label: string; children: SettingsLeaf[] }
export const SECTION_GROUPS: SettingsGroup[] = SETTINGS_PAGES.map(p => ({ id: p.id, label: p.label, children: p.blocks.map(b => ({ id: b.id, label: b.title })) }));

/** Every block of every page, flat, for links and searches. */
export const SECTIONS: SettingsLeaf[] = SECTION_GROUPS.flatMap(g => g.children);

/**
 * The page and block a link names. `?section=` takes a page's id or a block's (every sub-page id of 2.1.0, so an old
 * link, a deep link from elsewhere in the app, and the e2e manifest still land on the right block). Unknown: null.
 */
export function settingsTarget(id: string | null | undefined): { page: SettingsPageId; block: SettingsSection | null } | null {
  if (!id) return null;
  const page = SETTINGS_PAGES.find(p => p.id === id);
  if (page) return { page: page.id, block: null };
  const owner = SETTINGS_PAGES.find(p => p.blocks.some(b => b.id === id));
  return owner ? { page: owner.id, block: id as SettingsSection } : null;
}

/** The privacy policy Cooper Labs publishes, as the repository holds it. */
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
  newInterface: false,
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

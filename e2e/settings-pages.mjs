// How a spec reaches a block of Settings since the redesign of 18 December (src/components/Settings/constants.ts,
// SETTINGS_NAV): nine pages in four groups, all in sight in the settings column (`settings-nav`), each page stacking
// the blocks that were the sub-pages of 2.1.0. A block is reached by its page's name, then scrolled into sight; there
// is no group to open first any more. __tests__/e2e-settings-pages.test.ts holds this map to SETTINGS_NAV.
//
// A block is found by its anchor, `#settings-block-<id>`: a block of its own carries it (SettingsBlock), and so does a
// block drawn inside another one (chapter c2: the model servers, inside AI providers' Custom row). Such a block is
// drawn only once its row is open, which its link does, `/settings?section=<id>`: reach it that way, not from here.

/** The page each block is on, by the block's id (a `SettingsSection`) and the page's id (a `SettingsPageId`). */
export const SETTINGS_BLOCK_PAGE = {
  general: 'general',
  startup: 'general',
  terminal: 'general',
  'session-recording': 'general',
  privacy: 'general',
  system: 'general',
  notifications: 'notifications',
  'notification-events': 'notifications',
  'ai-providers': 'ai-providers',
  'claude-accounts': 'ai-providers',
  'inference-endpoints': 'ai-providers',
  cli: 'ai-providers',
  tasmania: 'ai-providers',
  permissions: 'permissions',
  'permissions-supervisor': 'permissions',
  'permissions-allow': 'permissions',
  'permissions-deny': 'permissions',
  hermes: 'connected-apps',
  'hermes-gateways': 'connected-apps',
  slack: 'connected-apps',
  discord: 'connected-apps',
  socialdata: 'connected-apps',
  'google-workspace': 'connected-apps',
  skills: 'extensions',
  mcp: 'extensions',
  git: 'git',
  memory: 'memory',
};

/**
 * The blocks AI providers draws inside a provider's own page (the redesign's series 2: one list, then a page per
 * provider): Claude Code's accounts and Program location, Custom (OpenAI-compatible)'s model servers, Tasmania. The list
 * does not draw them: their link opens the page they are on (PROVIDER_PAGE_OF in src/app/settings/page.tsx).
 */
export const SETTINGS_INLINE_BLOCKS = new Set(['claude-accounts', 'inference-endpoints', 'cli', 'tasmania']);

/**
 * The blocks a page draws alone, with no block of its own around them (src/app/settings/page.tsx renders AI providers'
 * list, or one provider's page, by itself): what shows once the page is open.
 */
const DRAWN_ALONE = { 'ai-providers': '[data-provider-page]' };

/**
 * Opens one block of Settings in a window already on /settings: a click on its page in the settings column, then
 * the block scrolled into sight; a block drawn inside a provider's page, by its link, `/settings?section=<id>`.
 * Returns the block, so that what a spec reads or types next is the block's and not a row of the same words in
 * another block of the page (a page draws all its blocks at once).
 */
export async function openSettingsBlock(page, block, { timeout = 30_000 } = {}) {
  const owner = SETTINGS_BLOCK_PAGE[block];
  if (!owner) throw new Error(`openSettingsBlock: no settings block "${block}" (e2e/settings-pages.mjs)`);
  if (SETTINGS_INLINE_BLOCKS.has(block)) {
    const link = new URL(page.url());
    link.pathname = '/settings';
    link.search = `?section=${block}`;
    await page.goto(link.toString(), { waitUntil: 'domcontentloaded', timeout });
  } else {
    await page.getByTestId('settings-nav').locator(`[data-settings-page="${owner}"]`).click({ timeout });
  }
  const section = page.locator(DRAWN_ALONE[block] ?? `#settings-block-${block}`);
  await section.waitFor({ state: 'visible', timeout });
  await section.scrollIntoViewIfNeeded();
  return section;
}

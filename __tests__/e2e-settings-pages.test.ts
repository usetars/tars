import { describe, it, expect } from 'vitest';
import { AGENT_PAGE_OF, SETTINGS_PAGES, settingsTarget } from '../src/components/Settings/constants';
import { SETTINGS_BLOCK_PAGE, SETTINGS_INLINE_BLOCKS } from '../e2e/settings-pages.mjs';

/**
 * e2e/settings-pages.mjs tells the specs which page of Settings holds each block, a copy of SETTINGS_PAGES that a
 * plain .mjs can read. Each chapter of the redesign moves blocks between pages, and the copy has to follow.
 *
 * How it fails, written before the map:
 * 1. A block moves to another page in SETTINGS_PAGES and the map still names the old one: the spec clicks a page that
 *    does not draw the block and waits until its timeout, far from the cause.
 * 2. A block is added to a page and not to the map: openSettingsBlock throws "no settings block" for it.
 * 3. A block leaves Settings and stays in the map: a spec keeps passing on a page that no longer has it.
 * 5. A link of 2.1.0 to a page that is no tab any more (Connected apps, Permissions, Git, Memory) opens General instead of what it held.
 * 4. The map and `?section=` disagree: the manifest's block surfaces (by link) and the specs (by click) photograph
 *    and drive two different pages.
 */

const navBlocks = () => SETTINGS_PAGES.flatMap(page => page.blocks.map(block => [block.id, page.id] as const));

describe('the settings map of the e2e specs', () => {
  it('1. names, for every block of SETTINGS_PAGES, the page that draws it', () => {
    for (const [block, page] of navBlocks()) expect([block, SETTINGS_BLOCK_PAGE[block as keyof typeof SETTINGS_BLOCK_PAGE]]).toEqual([block, page]);
  });

  it('2 and 3. holds exactly the blocks of SETTINGS_PAGES, no more, no fewer', () => {
    expect(Object.keys(SETTINGS_BLOCK_PAGE).sort()).toEqual(navBlocks().map(([block]) => block).sort());
  });

  it('4. agrees with the link: ?section=<block> opens the page the map names', () => {
    for (const [block, page] of Object.entries(SETTINGS_BLOCK_PAGE)) expect(settingsTarget(block)?.page, block).toBe(page);
  });
  it('2. says which blocks are in a page of their own', () => {
    expect([...SETTINGS_INLINE_BLOCKS].sort()).toEqual([...Object.keys(AGENT_PAGE_OF), 'memory'].sort());
  });

  it('5. every page of 2.1.0 still opens on what it held', () => {
    expect(['general', 'notifications', 'ai-providers', 'permissions', 'connected-apps', 'extensions', 'git', 'memory'].map(id => settingsTarget(id))).toEqual([
      { page: 'general', block: null }, { page: 'notifications', block: null }, { page: 'agents', block: 'ai-providers' }, { page: 'agents', block: 'permissions' },
      { page: 'agents', block: 'hermes' }, { page: 'extensions', block: null }, { page: 'agents', block: 'git' }, { page: 'extensions', block: 'memory' },
    ]);
  });
});

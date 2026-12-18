import { describe, it, expect } from 'vitest';
import { SETTINGS_NAV, settingsTarget } from '../src/components/Settings/constants';
import { SETTINGS_BLOCK_PAGE } from '../e2e/settings-pages.mjs';

/**
 * e2e/settings-pages.mjs tells the specs which page of Settings holds each block, a copy of SETTINGS_NAV that a
 * plain .mjs can read. Each chapter of the redesign moves blocks between pages, and the copy has to follow.
 *
 * How it fails, written before the map:
 * 1. A block moves to another page in SETTINGS_NAV and the map still names the old one: the spec clicks a page that
 *    does not draw the block and waits until its timeout, far from the cause.
 * 2. A block is added to a page and not to the map: openSettingsBlock throws "no settings block" for it.
 * 3. A block leaves Settings and stays in the map: a spec keeps passing on a page that no longer has it.
 * 4. The map and `?section=` disagree: the manifest's block surfaces (by link) and the specs (by click) photograph
 *    and drive two different pages.
 */

const navBlocks = () => SETTINGS_NAV.flatMap(group => group.pages.flatMap(page => page.blocks.map(block => [block.id, page.id] as const)));

describe('the settings map of the e2e specs', () => {
  it('1. names, for every block of SETTINGS_NAV, the page that draws it', () => {
    for (const [block, page] of navBlocks()) expect([block, SETTINGS_BLOCK_PAGE[block as keyof typeof SETTINGS_BLOCK_PAGE]]).toEqual([block, page]);
  });

  it('2 and 3. holds exactly the blocks of SETTINGS_NAV, no more, no fewer', () => {
    expect(Object.keys(SETTINGS_BLOCK_PAGE).sort()).toEqual(navBlocks().map(([block]) => block).sort());
  });

  it('4. agrees with the link: ?section=<block> opens the page the map names', () => {
    for (const [block, page] of Object.entries(SETTINGS_BLOCK_PAGE)) expect(settingsTarget(block)?.page, block).toBe(page);
  });
});

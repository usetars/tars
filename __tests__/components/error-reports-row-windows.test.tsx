import { describe, it, expect, vi, afterEach } from 'vitest';
import { mount, ofType, settle, type Mount } from './hook-runtime';
import { GeneralPrivacy } from '../../src/components/Settings/GeneralSection';
import { SettingsRow } from '../../src/components/Settings/SettingsRow';
import { DEFAULT_APP_SETTINGS, SETTINGS_PAGES } from '../../src/components/Settings/constants';
import { settingsSectionOffered } from '../../src/lib/claude-accounts-offered';
import type { AppSettings } from '../../src/components/Settings/types';

vi.mock('react', async (importOriginal) => ({
  ...(await importOriginal<typeof import('react')>()),
  ...(await import('./hook-runtime')).hooks,
}));
// GeneralSection reads the theme from the zustand store since 3.0.0 (its Appearance row, #653). zustand, from
// node_modules, calls the real React, which the hook runtime does not stand in for: the store is, at its default.
vi.mock('../../src/store', () => ({
  useStore: <T,>(select: (s: { darkMode: boolean; setDarkMode: (dark: boolean) => void }) => T) => select({ darkMode: true, setDarkMode: () => {} }),
}));

/**
 * Settings > Preferences on a Windows build offers no "Send error reports"
 * row: the reports would go to a Sentry project that has not agreed to
 * receive a Windows build's, and main never starts them there
 * (error-report-windows-off.test.ts). A row hidden, nothing drawn in its place.
 *
 * Since the settings redesign of 18 December (chapter c5, #955) the row is General's Privacy block, and the page
 * draws a block only where settingsSectionOffered offers it: the rows counted are those of the blocks the General
 * page draws on that platform, as src/app/settings/page.tsx filters them.
 *
 * How it fails:
 * 1. The row is shown on win32, with the setting on or off.
 * 2. Over-correction: a Mac or Linux window no longer shows it
 *    (error-reports-switch.test.tsx holds the row itself).
 */

type El = { props: Record<string, unknown> };
const g = globalThis as unknown as { window?: unknown };
let page: Mount<unknown> | null = null;
afterEach(() => {
  page?.unmount();
  page = null;
  delete g.window;
});

async function reportRows(platform: string, errorReportsEnabled: boolean): Promise<number> {
  g.window = { electronAPI: { platform } };
  const appSettings = { ...DEFAULT_APP_SETTINGS, errorReportsEnabled } as AppSettings;
  const general = SETTINGS_PAGES.find(p => p.id === 'general')!;
  const drawn = general.blocks.filter(b => settingsSectionOffered(b.id, platform)).map(b => b.id);
  if (!drawn.includes('privacy')) return 0;
  page = mount(() => GeneralPrivacy({ appSettings, onSaveAppSettings: () => {} }));
  await settle();
  return (ofType(page.result, SettingsRow) as unknown as El[]).filter(el => el.props.label === 'Send error reports').length;
}

describe('the Send error reports row', () => {
  it.each([true, false])('1. is not offered on win32 (setting %s)', async (on) => {
    expect(await reportRows('win32', on)).toBe(0);
  });

  it.each(['darwin', 'linux'])('2. is still offered on %s', async (platform) => {
    expect(await reportRows(platform, false)).toBe(1);
  });
});

import { useState, useEffect } from 'react';
import { useRouter } from 'next/navigation';
import { Button, Dropdown, SegmentedControl } from '@/components/ui';
import { Toggle } from '@/components/ui/Toggle';
import { SettingsRow } from './SettingsRow';
import { UpdateRow } from './UpdateRow';
import { OrphanFolders } from './OrphanFolders';
import type { AppSettings } from './types';
import type { DiskSpace } from '@/types/electron';
import { PRIVACY_POLICY_URL } from './constants';
import { diskLine } from '@/lib/orphan-folders';
import { useStore } from '@/store';

/*
 * Settings › General, the tab Settings opens on (15.159 of design/b/settings.pen):
 * what were Preferences, Terminal and System, and the two recording switches, as the blocks the page stacks
 * (constants.ts, SETTINGS_PAGES): Updates, Startup, Appearance, Session recording, Privacy, This computer. No Advanced
 * (the owner's answers, series 2): every control applies at once, one label per row and nothing under it, but for a
 * consent, word for word.
 */

interface BlockProps {
  appSettings: AppSettings;
  onSaveAppSettings: (updates: Partial<AppSettings>) => void;
}

/** Updates: the Tars version and its update in one row, then whether Tars looks for one by itself. */
export const GeneralUpdates = ({ appSettings, onSaveAppSettings }: BlockProps) => (
  <>
    <UpdateRow />
    <SettingsRow
      label="Check for updates automatically"
      control={
        <Toggle
          label="Check for updates automatically"
          enabled={appSettings.autoCheckUpdates !== false}
          onChange={() => onSaveAppSettings({ autoCheckUpdates: appSettings.autoCheckUpdates === false })}
        />
      }
    />
  </>
);

/** The list the setup assistant is once it was gone through: each line opens its step again. */
const SetupAssistantRow = () => {
  const router = useRouter();
  return <SettingsRow label="Setup assistant" control={<Button onClick={() => router.push('/setup')}>Open</Button>} />;
};

/** Startup: agents resumed at launch, whether the computer may sleep while they work, and the setup assistant again. */
export const GeneralStartup = ({ appSettings, onSaveAppSettings }: BlockProps) => {
  // Whether the system refused to stay awake (#511's keepAwake:state), read as the block opens, after each change, and
  // every five seconds while it is open.
  const keepAwakeMode = appSettings.keepAwake ?? 'while-working';
  const [awake, setAwake] = useState<{ refused?: true } | null>(null);
  useEffect(() => {
    let live = true;
    const read = () => window.electronAPI?.keepAwake?.state()
      .then((s) => { if (live) setAwake({ refused: s.refused }); })
      .catch(() => { /* an older main without the channel: no line */ });
    read();
    const every = setInterval(read, 5_000);
    return () => { live = false; clearInterval(every); };
  }, [keepAwakeMode]);

  return (
    <>
      <SettingsRow
        label="Resume my agents when Tars opens"
        control={
          <Toggle
            label="Resume my agents when Tars opens"
            enabled={appSettings.autoStartAgentsOnLaunch !== false}
            onChange={() => onSaveAppSettings({ autoStartAgentsOnLaunch: appSettings.autoStartAgentsOnLaunch === false })}
          />
        }
      />
      <SettingsRow
        // Nothing under the label: only a refusal by the system is said, in the row, since the setting then does nothing.
        label={awake?.refused ? (
          <>Keep this computer awake <span data-keep-awake-line className="text-status-waiting">· refused by the system</span></>
        ) : 'Keep this computer awake'}
        control={
          <SegmentedControl
            size="md"
            className="flex-wrap justify-end"
            ariaLabel="Keep this computer awake"
            value={keepAwakeMode}
            onChange={(keepAwake) => onSaveAppSettings({ keepAwake })}
            options={[
              { value: 'while-working', label: 'While agents work' },
              { value: 'always', label: 'Always' },
              { value: 'never', label: 'Never' },
            ]}
          />
        }
      />
      <SetupAssistantRow />
    </>
  );
};

const FONT_SIZES = Array.from({ length: 24 - 8 + 1 }, (_, i) => String(8 + i));

/**
 * The window's theme, its one place since the new interface is the only one (3.0.0): the classic sidebar's Light/Dark
 * button went with that shell. ClientLayout boots it from `tars-theme` and keeps that in step.
 */
const WindowColors = () => {
  const darkMode = useStore((s) => s.darkMode);
  const setDarkMode = useStore((s) => s.setDarkMode);
  return (
    <SettingsRow
      label="Window colors"
      control={
        <SegmentedControl
          size="md"
          ariaLabel="Window colors"
          value={darkMode ? 'dark' : 'light'}
          onChange={(theme) => setDarkMode(theme === 'dark')}
          options={[
            { value: 'dark', label: 'Dark' },
            { value: 'light', label: 'Light' },
          ]}
        />
      }
    />
  );
};

/** Appearance: the window's colors, then the theme of the agents' sessions. */
export const GeneralAppearance = ({ appSettings, onSaveAppSettings }: BlockProps) => (
  <>
    <WindowColors />
    <SettingsRow
      label="Session colors"
      control={
        <SegmentedControl
          size="md"
          ariaLabel="Session colors"
          value={appSettings.terminalTheme || 'dark'}
          onChange={(terminalTheme) => onSaveAppSettings({ terminalTheme })}
          options={[
            { value: 'dark', label: 'Dark' },
            { value: 'light', label: 'Light' },
          ]}
        />
      }
    />
  </>
);

/** Chats: the size of the text in the agents' sessions, from General since 3.0.0. */
export const ChatTextSize = ({ appSettings, onSaveAppSettings }: BlockProps) => (
  <SettingsRow
    label="Text size in sessions"
    control={
      <Dropdown
        className="w-[90px]"
        ariaLabel="Text size in sessions"
        value={String(appSettings.terminalFontSize || 11)}
        onChange={(v) => onSaveAppSettings({ terminalFontSize: Number(v) })}
        options={FONT_SIZES.map((size) => ({ value: size, label: size }))}
      />
    }
  />
);

/**
 * Privacy: the error reports, off unless turned on, including in a settings file older than the key (main sends
 * nothing while it reads anything but true). Not on a Windows build: settingsSectionOffered drops the block there.
 */
export const GeneralPrivacy = ({ appSettings, onSaveAppSettings }: BlockProps) => (
  <SettingsRow
    wrap
    label="Send error reports"
    description={
      // The consent of 2.1.0, word for word: everything that leaves is said here, in sight before the switch.
      <>
        <span className="block">{"Sends Sentry the errors Tars meets, where they happened in Tars's code, the version, the system and a random install id, and your agents' tool errors, as a code. An error Tars caught goes without its message."}</span>
        {/* True of what the main process sends (PR 221): a path under home as ~/..., one outside it whole. */}
        <span className="block">File paths keep their names, with your home folder shown as ~.</span>
        <span className="block">
          Never your code, prompts, conversations or keys.{' '}
          <a href={PRIVACY_POLICY_URL} target="_blank" rel="noopener noreferrer" className="text-primary hover:underline">Privacy policy</a>
        </span>
      </>
    }
    control={
      <Toggle
        label="Send error reports"
        enabled={appSettings.errorReportsEnabled === true}
        onChange={() => onSaveAppSettings({ errorReportsEnabled: appSettings.errorReportsEnabled !== true })}
      />
    }
  />
);

/** This computer: the free disk space, as System read it, and the project copies no agent uses any more. */
export const GeneralComputer = () => {
  const [disk, setDisk] = useState<DiskSpace | null>(null);
  useEffect(() => { window.electronAPI?.system?.disk().then(setDisk).catch(() => {}); }, []);
  const row = disk ? diskLine(disk) : null;
  return (
    <>
      <SettingsRow
        label="Free disk space"
        control={
          <span className={`min-w-[120px] text-right font-mono text-[12px] ${row?.low ? 'text-status-waiting' : 'text-text-muted'}`}>
            {row ? row.value : 'reading'}
          </span>
        }
      />
      <OrphanFolders />
    </>
  );
};

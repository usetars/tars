import { useState, useEffect } from 'react';
import { Copy } from 'lucide-react';
import { Button, Dropdown, SegmentedControl } from '@/components/ui';
import { Toggle } from './Toggle';
import { SettingsRow } from './SettingsRow';
import { UpdateRow } from './UpdateRow';
import { TerminalShellRows } from './TerminalShellRows';
import { OrphanFolders } from './OrphanFolders';
import type { ClaudeInfo, AppSettings } from './types';
import type { DiskSpace } from '@/types/electron';
import { PRIVACY_POLICY_URL } from './constants';
import { lastReportLine } from '@/lib/error-report-line';
import { diskLine, diskSize } from '@/lib/orphan-folders';

/*
 * Settings › General, the page Settings opens on (frames 5.02 and 5.03 of design/settings-1812/c5-general.pen): what
 * were Preferences, Terminal and System, as the blocks the page stacks (constants.ts, SETTINGS_NAV): Updates, Startup,
 * Appearance, Privacy, This computer, then a closed Advanced. Every control applies at once, and under a label there
 * is a state, never a sentence.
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

/** Startup: agents resumed at launch, and whether the computer may sleep while they work. */
export const GeneralStartup = ({ appSettings, onSaveAppSettings }: BlockProps) => {
  // Whether Tars keeps the computer awake right now (#511's keepAwake:state), read as the block opens, after each
  // change, and every five seconds while it is open, since a turn starting or ending changes it.
  const keepAwakeMode = appSettings.keepAwake ?? 'while-working';
  const [awake, setAwake] = useState<{ active: boolean; working: number; refused?: true } | null>(null);
  useEffect(() => {
    let live = true;
    const read = () => window.electronAPI?.keepAwake?.state()
      .then((s) => { if (live) setAwake({ active: s.active, working: s.working, refused: s.refused }); })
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
        label="Keep this computer awake"
        wide
        description={awake && (
          <span data-keep-awake-line className={`font-mono text-[10.5px] ${awake.refused ? 'text-status-waiting' : awake.active ? 'text-status-running' : 'text-text-muted'}`}>
            {keepAwakeLine(keepAwakeMode, awake)}
          </span>
        )}
        control={
          <SegmentedControl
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
    </>
  );
};

const FONT_SIZES = Array.from({ length: 24 - 8 + 1 }, (_, i) => String(8 + i));

/** Appearance: what were Terminal's font size and theme, said of the agents' sessions. */
export const GeneralAppearance = ({ appSettings, onSaveAppSettings }: BlockProps) => (
  <>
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
    <SettingsRow
      label="Session colors"
      control={
        <SegmentedControl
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

/**
 * Privacy: the error reports, off unless turned on, including in a settings file older than the key (main sends
 * nothing while it reads anything but true). Not on a Windows build: settingsSectionOffered drops the block there.
 */
export const GeneralPrivacy = ({ appSettings, onSaveAppSettings }: BlockProps) => {
  // When the last report left (#474's errorReports:last), read as the block opens.
  const [lastReport, setLastReport] = useState<string | null>(null);
  useEffect(() => {
    let live = true;
    window.electronAPI?.errorReports?.last()
      .then((last) => { if (live) setLastReport(lastReportLine(last)); })
      .catch(() => { /* an older main without the channel: no line */ });
    return () => { live = false; };
  }, []);

  return (
    <SettingsRow
      label="Send error reports"
      wrap
      description={
        // A consent: everything that leaves is said here, in sight before the switch is turned on, never in a
        // tooltip (the Audit's B1 on #955). The same list as the privacy policy's "Error reports, to Sentry".
        <>
          <span className="block">{"Sends Sentry the errors Tars meets, where they happened in Tars's code, the version, the system and a random install id, and your agents' tool errors, as a code. An error Tars caught goes without its message."}</span>
          <span className="block">File paths keep their names, with your home folder shown as ~. Never your code, prompts, chats or keys.</span>
          <span className="block mt-0.5 font-mono text-[10.5px] text-text-muted">
            {lastReport ?? 'none sent yet'}
            {' · '}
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
};

/** This computer: the free disk space, as System read it. */
export const GeneralComputer = () => {
  const [disk, setDisk] = useState<DiskSpace | null>(null);
  useEffect(() => { window.electronAPI?.system?.disk().then(setDisk).catch(() => {}); }, []);
  const row = disk ? diskLine(disk) : null;
  return (
    <SettingsRow
      label="Free disk space"
      description={disk && <span className="font-mono text-[10.5px] text-text-muted">Tars warns below {diskSize(disk.floorBytes)}</span>}
      control={
        <span className={`font-mono text-[11.5px] ${row?.low ? 'text-status-waiting' : 'text-text-secondary'}`}>
          {row ? row.value : 'reading'}
        </span>
      }
    />
  );
};

/** Advanced, closed until asked for: the preview interface, Windows' shell, the leftover copies, the versions. */
export const GeneralAdvanced = ({ info, appSettings, onSaveAppSettings }: BlockProps & { info: ClaudeInfo | null }) => {
  const versions = info ? `Electron ${info.electronVersion} · Node ${info.nodeVersion} · ${info.platform} · ${info.arch}` : null;
  const [copied, setCopied] = useState(false);
  useEffect(() => {
    if (!copied) return;
    const back = setTimeout(() => setCopied(false), 2_000);
    return () => clearTimeout(back);
  }, [copied]);
  const copyVersions = () => {
    if (!versions) return;
    navigator.clipboard?.writeText(versions).then(() => setCopied(true)).catch(() => {});
  };
  return (
    <>
      <SettingsRow
        label="New interface"
        description={<span className="font-mono text-[10.5px] text-text-muted">preview</span>}
        control={
          <Toggle
            label="New interface"
            enabled={appSettings.newInterface === true}
            onChange={() => onSaveAppSettings({ newInterface: appSettings.newInterface !== true })}
          />
        }
      />
      <TerminalShellRows appSettings={appSettings} onSaveAppSettings={onSaveAppSettings} />
      <OrphanFolders />
      {versions && (
        <SettingsRow
          label="Version details"
          description={<span className="font-mono text-[10.5px] text-text-muted">{versions}</span>}
          control={
            <Button size="sm" onClick={copyVersions}>
              <Copy className="w-3 h-3" />
              {copied ? 'Copied' : 'Copy'}
            </Button>
          }
        />
      )}
    </>
  );
};

/** What the keep awake row says it does now, under its label. */
function keepAwakeLine(mode: 'while-working' | 'always' | 'never', state: { active: boolean; working: number; refused?: true }): string {
  // Wanted, but the system would not hold its sleep off (#511's `refused`): the setting stays as chosen.
  if (state.refused) return 'the system would not stay awake';
  if (state.active) {
    if (mode === 'always') return 'awake while Tars is open';
    return `awake now · ${state.working} ${state.working === 1 ? 'agent' : 'agents'} working`;
  }
  return mode === 'never' ? 'sleeps as usual' : 'sleeps as usual · no agent working';
}

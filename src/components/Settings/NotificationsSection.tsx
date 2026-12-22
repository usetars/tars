import { Dropdown } from '@/components/ui';
import { lastPathPart } from '@/lib/display-path';
import { SettingsRow } from './SettingsRow';
import { Toggle } from '@/components/ui/Toggle';
import type { AppSettings } from './types';

interface NotificationsSectionProps {
  appSettings: AppSettings;
  onSaveAppSettings: (updates: Partial<AppSettings>) => void;
}

type SoundKey = 'waiting' | 'complete' | 'stop' | 'error';
type Flag = 'notifyOnWaiting' | 'notifyOnStop' | 'notifyOnComplete' | 'notifyOnError';

/** When Tars tells you, in the words a person uses (frame 5.10 of design/settings-1812/c5-general.pen). */
const EVENTS: { label: string; sound: SoundKey; flag: Flag }[] = [
  { label: 'An agent asks me something', sound: 'waiting', flag: 'notifyOnWaiting' },
  { label: 'An agent finishes a reply', sound: 'stop', flag: 'notifyOnStop' },
  { label: 'A task is done', sound: 'complete', flag: 'notifyOnComplete' },
  { label: 'An agent stops on an error', sound: 'error', flag: 'notifyOnError' },
];

const NO_SOUND = 'none';
const CURRENT = 'current';
const CHOOSE = 'choose';

/** One event's sound, a menu in its row: no sound, the file chosen, or another file. */
function SoundMenu({ soundKey, label, appSettings, onSaveAppSettings }: {
  soundKey: SoundKey;
  label: string;
  appSettings: AppSettings;
  onSaveAppSettings: (updates: Partial<AppSettings>) => void;
}) {
  const path = appSettings.notificationSounds?.[soundKey];
  const fileName = path ? lastPathPart(path) : null;

  const choose = async (v: string) => {
    if (v === NO_SOUND) {
      const sounds = { ...appSettings.notificationSounds };
      delete sounds[soundKey];
      onSaveAppSettings({ notificationSounds: sounds });
      return;
    }
    if (v !== CHOOSE || !window.electronAPI?.dialog?.openAudio) return;
    const picked = await window.electronAPI.dialog.openAudio();
    if (picked) onSaveAppSettings({ notificationSounds: { ...appSettings.notificationSounds, [soundKey]: picked } });
  };

  return (
    <Dropdown
      className="w-[150px]"
      ariaLabel={`Sound for ${label}`}
      value={fileName ? CURRENT : NO_SOUND}
      onChange={choose}
      options={[
        { value: NO_SOUND, label: 'No sound' },
        ...(fileName ? [{ value: CURRENT, label: fileName }] : []),
        { value: CHOOSE, label: 'Choose a file…', dividerBefore: true },
      ]}
    />
  );
}

/** Settings › Notifications, its first block (frame 5.10): the switch for every notification. */
export const NotificationsSection = ({ appSettings, onSaveAppSettings }: NotificationsSectionProps) => (
  <SettingsRow
    label="Show notifications"
    control={
      <Toggle
        label="Show notifications"
        enabled={appSettings.notificationsEnabled}
        onChange={() => onSaveAppSettings({ notificationsEnabled: !appSettings.notificationsEnabled })}
      />
    }
  />
);

/**
 * Settings › Notifications › Tell me when (frames 5.10 and 5.11): the four moments Tars tells you about, each with
 * its sound and its own switch, faded while every notification is off.
 */
export const NotificationEvents = ({ appSettings, onSaveAppSettings }: NotificationsSectionProps) => {
  // Per row rather than on a wrapper so the card's own hairlines still fall between the rows.
  const dimmed = appSettings.notificationsEnabled ? '' : 'opacity-50 pointer-events-none';
  return (
    <>
      {EVENTS.map(({ label, sound, flag }) => (
        <SettingsRow
          key={flag}
          className={dimmed}
          label={label}
          control={<SoundMenu soundKey={sound} label={label} appSettings={appSettings} onSaveAppSettings={onSaveAppSettings} />}
          secondaryControl={
            <Toggle
              label={label}
              enabled={appSettings[flag]}
              onChange={() => onSaveAppSettings({ [flag]: !appSettings[flag] } as Partial<AppSettings>)}
            />
          }
        />
      ))}
    </>
  );
};

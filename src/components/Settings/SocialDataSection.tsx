'use client';

import { useState } from 'react';
import { Button } from '@/components/ui';
import type { StatusTone } from '@/components/ui';
import { secretIsSet } from '@/lib/secret-settings';
import { Toggle } from './Toggle';
import { SettingsRow } from './SettingsRow';
import { SecretRow } from './SecretRow';
import { Advanced, GroupCaption, SectionState } from './IntegrationParts';
import type { AppSettings } from './types';

interface SocialDataSectionProps {
  appSettings: AppSettings;
  onSaveAppSettings: (updates: Partial<AppSettings>) => void;
  onUpdateLocalSettings: (updates: Partial<AppSettings>) => void;
  /** What secrets.set answered (useSettings' setSecretState). */
  onSecretChanged: (field: string, set: boolean) => void;
}

export const SocialDataSection = ({ appSettings, onSaveAppSettings, onSecretChanged }: SocialDataSectionProps) => {
  const [testing, setTesting] = useState(false);
  const [testResult, setTestResult] = useState<{ success: boolean; message: string } | null>(null);
  const [testingX, setTestingX] = useState(false);
  const [testXResult, setTestXResult] = useState<{ success: boolean; message: string } | null>(null);

  // Each test asks main, which reads the keys it keeps: they are set through
  // their own rows (secrets.set), never handed to the page (2.0.4, #466).
  const handleTestConnection = async () => {
    if (!window.electronAPI?.socialData?.test) return;
    setTesting(true);
    setTestResult(null);
    try {
      const result = await window.electronAPI.socialData.test();
      if (result.success) {
        setTestResult({ success: true, message: 'SocialData accepted the key.' });
      } else {
        setTestResult({ success: false, message: result.error || 'Connection failed' });
      }
    } catch (err) {
      setTestResult({ success: false, message: `Connection failed: ${err instanceof Error ? err.message : String(err)}` });
    } finally {
      setTesting(false);
    }
  };

  const handleTestXConnection = async () => {
    setTestingX(true);
    setTestXResult(null);
    try {
      if (!window.electronAPI?.xApi?.test) {
        setTestXResult({ success: false, message: 'Restart Tars to check X.' });
        return;
      }

      const result = await window.electronAPI.xApi.test();
      if (result.success) {
        setTestXResult({ success: true, message: result.username ? `X answers as @${result.username}` : 'X accepted the keys.' });
      } else {
        setTestXResult({ success: false, message: result.error || 'Connection failed' });
      }
    } catch (err) {
      setTestXResult({ success: false, message: `Connection failed: ${err instanceof Error ? err.message : String(err)}` });
    } finally {
      setTestingX(false);
    }
  };

  const canEnable = secretIsSet(appSettings, 'socialDataApiKey');
  const canEnableXPosting = (['xApiKey', 'xApiSecret', 'xAccessToken', 'xAccessTokenSecret'] as const)
    .every((field) => secretIsSet(appSettings, field));
  const xKey = (field: 'xApiKey' | 'xApiSecret' | 'xAccessToken' | 'xAccessTokenSecret', label: string, noun: 'key' | 'secret' | 'token', description: string) => (
    <SecretRow
      field={field}
      label={label}
      noun={noun}
      set={secretIsSet(appSettings, field)}
      description={description}
      clearWarning={`Clear the ${label.toLowerCase()}? Posting stops until it is set again.`}
      onChanged={onSecretChanged}
    />
  );

  // No cards of our own: the bordered surface comes from the `<SettingsCard>`
  // in `settings/page.tsx`, and the page name is in the header. Where a
  // credential comes from is one line on the row that asks for it, and each
  // key has its row (frame `Secrets · states`): a set key says so, and a pair
  // of them no longer fits the 300px column.
  const reading = appSettings.socialDataEnabled;
  const posting = appSettings.xPostingEnabled;
  const result = (r: { success: boolean; message: string } | null) => r && (
    <span className={r.success ? 'text-status-running' : 'text-status-error'}>{r.message}</span>
  );
  const tone: StatusTone = reading || posting ? 'running' : 'idle';
  const line = !reading && !posting && !canEnable && !canEnableXPosting
    ? 'not connected'
    : `reading ${reading ? 'on' : 'off'} · posting ${posting ? 'on' : 'off'}`;

  // Frame c4 4.08: two parts that read on their own, search with its one key, post with its four keys in Advanced.
  return (
    <>
      <SectionState tone={tone} allows="Search sends what your agents look for to SocialData. Posting lets your agents post, reply and delete on X in your name.">{line}</SectionState>

      <GroupCaption>Search X</GroupCaption>
      <SettingsRow
        label="Search and read"
        description={result(testResult) ?? (canEnable ? 'through SocialData · key saved' : 'needs a SocialData key, from socialdata.tools')}
        control={<Button size="sm" onClick={handleTestConnection} disabled={!canEnable || testing}>Check</Button>}
        secondaryControl={
          <Toggle
            enabled={reading}
            label="Search and read X"
            onChange={() => onSaveAppSettings({ socialDataEnabled: !reading })}
            disabled={!canEnable}
          />
        }
      />
      <SecretRow
        field="socialDataApiKey"
        label="SocialData key"
        set={canEnable}
        description="From socialdata.tools."
        placeholder="sd_..."
        clearWarning="Clear SocialData's key? Your agents can no longer search X until a key is set."
        onChanged={onSecretChanged}
      />

      <GroupCaption>Post on X</GroupCaption>
      <SettingsRow
        label="Post, reply and delete for you"
        description={result(testXResult) ?? (canEnableXPosting ? 'your X developer keys are saved' : 'needs your four X developer keys, in Advanced')}
        control={<Button size="sm" onClick={handleTestXConnection} disabled={!canEnableXPosting || testingX}>Check</Button>}
        secondaryControl={
          <Toggle
            enabled={posting}
            label="Post on X"
            onChange={() => onSaveAppSettings({ xPostingEnabled: !posting })}
            disabled={!canEnableXPosting}
          />
        }
      />

      <Advanced defaultOpen={!canEnableXPosting && posting}>
        {xKey('xApiKey', 'Consumer key', 'key', "Your X app's API key.")}
        {xKey('xApiSecret', 'Consumer secret', 'secret', "Your X app's API secret.")}
        {xKey('xAccessToken', 'Access token', 'token', 'With Read and Write permissions, or posting fails.')}
        {xKey('xAccessTokenSecret', 'Access token secret', 'secret', 'Comes with the access token.')}
      </Advanced>
    </>
  );
};

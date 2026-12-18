'use client';

import { useState } from 'react';
import { RotateCw, Send } from 'lucide-react';
import { Button, Input } from '@/components/ui';
import type { StatusTone } from '@/components/ui';
import { secretIsSet } from '@/lib/secret-settings';
import { Advanced, GroupCaption, SectionState, StateBlock } from './IntegrationParts';
import { SettingsRow } from './SettingsRow';
import { SecretRow } from './SecretRow';
import type { AppSettings } from './types';

/**
 * A Slack member ID as the bot compares it: U, or W on Enterprise Grid, then
 * capitals and digits. `isAllowedSlackUser` (electron/services/slack-bot.ts)
 * matches it exactly, so a pasted lowercase ID is uppercased before it is
 * kept, and anything else is refused here rather than saved to match nobody.
 */
const MEMBER_ID = /^[UW][A-Z0-9]{2,}$/;

interface SlackSectionProps {
  appSettings: AppSettings;
  onSaveAppSettings: (updates: Partial<AppSettings>) => void;
  onUpdateLocalSettings: (updates: Partial<AppSettings>) => void;
  /** What secrets.set answered (useSettings' setSecretState). */
  onSecretChanged: (field: string, set: boolean) => void;
}

export const SlackSection = ({ appSettings, onSaveAppSettings, onSecretChanged }: SlackSectionProps) => {
  const [testingSlack, setTestingSlack] = useState(false);
  const [slackTestResult, setSlackTestResult] = useState<{ success: boolean; message: string; send?: boolean } | null>(null);
  const [botName, setBotName] = useState<string | null>(null);
  const [newMember, setNewMember] = useState('');
  const [memberError, setMemberError] = useState<string | null>(null);

  // Who the bot answers (#137). Nobody while the list is empty, and the bot
  // tells anyone it refuses their own ID, which is how an ID reaches this list.
  const allowed = appSettings.slackAllowedUserIds ?? [];

  const addMember = () => {
    const id = newMember.trim().toUpperCase();
    if (!MEMBER_ID.test(id)) {
      setMemberError(`${newMember.trim()} is not a member ID: they start with U or W, then capitals and digits.`);
      return;
    }
    if (allowed.includes(id)) {
      setMemberError(`${id} is on the list already.`);
      return;
    }
    onSaveAppSettings({ slackAllowedUserIds: [...allowed, id] });
    setNewMember('');
    setMemberError(null);
  };

  const handleTestTokens = async () => {
    if (!window.electronAPI?.slack?.test) return;
    setTestingSlack(true);
    setSlackTestResult(null);
    try {
      const result = await window.electronAPI.slack.test();
      if (result.success) {
        setBotName(result.botName ?? null);
        setSlackTestResult(null);
      } else {
        setSlackTestResult({ success: false, message: result.error || 'Slack did not accept them' });
      }
    } catch {
      setSlackTestResult({ success: false, message: 'The check could not reach Slack' });
    } finally {
      setTestingSlack(false);
    }
  };

  const handleSendTest = async () => {
    if (!window.electronAPI?.slack?.sendTest) return;
    setTestingSlack(true);
    setSlackTestResult(null);
    try {
      const result = await window.electronAPI.slack.sendTest();
      if (result.success) {
        setSlackTestResult({ success: true, message: 'Test message sent.' });
      } else {
        setSlackTestResult({ success: false, message: result.error || 'The test message was not sent', send: true });
      }
    } catch {
      setSlackTestResult({ success: false, message: 'The test message was not sent', send: true });
    } finally {
      setTestingSlack(false);
    }
  };

  const tokens = secretIsSet(appSettings, 'slackBotToken') && secretIsSet(appSettings, 'slackAppToken');
  const on = appSettings.slackEnabled;
  const channel = appSettings.slackChannelId;
  const failed = slackTestResult && !slackTestResult.success ? slackTestResult.message : null;

  let tone: StatusTone = 'idle';
  let line = tokens ? 'off' : 'not connected';
  if (failed) { tone = 'error'; line = 'not working'; }
  else if (on && !tokens) { tone = 'waiting'; line = 'on · a token is missing'; }
  else if (on) { tone = 'running'; line = ['on', botName && `as @${botName}`, channel ? `channel ${channel}` : 'no channel yet'].filter(Boolean).join(' · '); }

  const connect = async () => {
    onSaveAppSettings({ slackEnabled: true });
    await handleTestTokens();
  };

  // Frames c4 4.04 to 4.06: the state on top, who may talk to the agents, the app's tokens, the channel in Advanced.
  return (
    <>
      <SectionState
        tone={tone}
        allows="The people listed below can give your agents work from Slack, and your agents post their answers there."
        actions={on ? (
          <>
            <Button size="sm" onClick={handleSendTest} disabled={!channel || testingSlack} title={channel ? undefined : 'Write to the bot in Slack first: its channel is found then.'}>
              <Send className="w-3.5 h-3.5" />Send a test message
            </Button>
            <Button size="sm" onClick={() => onSaveAppSettings({ slackEnabled: false })}>Disconnect</Button>
          </>
        ) : (
          <Button variant="primary" onClick={() => void connect()} disabled={!tokens || testingSlack} title={tokens ? undefined : 'Set both tokens of your Slack app first.'}>
            Connect
          </Button>
        )}
      >
        {line}
      </SectionState>

      {failed && (
        <StateBlock
          tone="error"
          title={slackTestResult?.send ? 'The test message was not sent' : 'Slack refused the tokens'}
          actions={<Button size="sm" onClick={slackTestResult?.send ? handleSendTest : handleTestTokens} disabled={testingSlack}><RotateCw className="w-3.5 h-3.5" />Try again</Button>}
        >
          {slackTestResult?.send ? failed : `${failed}. Paste the current ones from your Slack app below.`}
        </StateBlock>
      )}
      {slackTestResult?.success && <SettingsRow label="Test" description={<span className="text-status-running">{slackTestResult.message}</span>} />}

      <GroupCaption>{`Who may talk to your agents · ${allowed.length}`}</GroupCaption>
      <SettingsRow
        label="Add someone"
        description={memberError ? <span className="text-status-error">{memberError}</span> : 'Their Slack member ID, U… or W…. Someone refused is told theirs.'}
        control={
          <div className="flex items-center gap-2">
            <Input
              compact
              mono
              aria-label="Slack member ID"
              value={newMember}
              onChange={(e) => { setNewMember(e.target.value); setMemberError(null); }}
              onKeyDown={(e) => { if (e.key === 'Enter') addMember(); }}
              placeholder="U0123ABCDE"
            />
            <Button size="sm" onClick={addMember} disabled={!newMember.trim()}>Add</Button>
          </div>
        }
      />
      {allowed.length === 0 && <SettingsRow label="Nobody yet" description="The bot answers nobody until someone is added." />}
      {allowed.map(id => (
        <SettingsRow
          key={id}
          label={<span className="font-mono">{id}</span>}
          description="answered"
          control={<Button size="sm" onClick={() => onSaveAppSettings({ slackAllowedUserIds: allowed.filter(member => member !== id) })}>Remove</Button>}
        />
      ))}

      <GroupCaption>Your Slack app</GroupCaption>
      <SecretRow
        field="slackBotToken"
        label="Bot token"
        noun="token"
        set={secretIsSet(appSettings, 'slackBotToken')}
        description="xoxb-… on your Slack app's OAuth & Permissions page."
        placeholder="xoxb-..."
        clearWarning="Clear the bot token? Slack stops now, and starts again once both tokens are set."
        onChanged={onSecretChanged}
      />
      <SecretRow
        field="slackAppToken"
        label="App token"
        noun="token"
        set={secretIsSet(appSettings, 'slackAppToken')}
        description="xapp-… with connections:write, under Socket Mode."
        placeholder="xapp-..."
        clearWarning="Clear the app token? Slack stops now, and starts again once both tokens are set."
        onChanged={onSecretChanged}
      />

      <Advanced>
        <SettingsRow
          label="Channel"
          description={<span className="font-mono">{channel ? `${channel} · found when you wrote to the bot` : 'found when you first write to the bot'}</span>}
        />
        <SettingsRow
          label="Check the tokens"
          control={<Button size="sm" onClick={handleTestTokens} disabled={!tokens || testingSlack}>Check</Button>}
        />
      </Advanced>
    </>
  );
};

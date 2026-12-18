'use client';

import { useEffect, useState } from 'react';
import { Copy, RotateCw, Send } from 'lucide-react';
import { Button, Input } from '@/components/ui';
import type { StatusTone } from '@/components/ui';
import { SECRET_MASK, secretIsSet } from '@/lib/secret-settings';
import { Toggle } from './Toggle';
import { Advanced, GroupCaption, SectionState, StateBlock } from './IntegrationParts';
import { SettingsRow } from './SettingsRow';
import { SecretRow } from './SecretRow';
import type { AppSettings } from './types';

/**
 * A Discord user ID as the bot compares it: 17 to 20 digits. Anything else
 * would be saved to match nobody, so it is refused here, in the frame's words.
 */
const USER_ID = /^\d{17,20}$/;

interface DiscordSectionProps {
  appSettings: AppSettings;
  onSaveAppSettings: (updates: Partial<AppSettings>) => void;
  onUpdateLocalSettings: (updates: Partial<AppSettings>) => void;
  /** What secrets.set answered (useSettings' setSecretState). */
  onSecretChanged: (field: string, set: boolean) => void;
}

/**
 * Settings > Discord: the Slack section's card with Discord's rows. Frames:
 * `Settings · Discord` and `Settings · Discord · states` in
 * design/tars-redesign.pen (#182), against the bot's contract (#193).
 */
export const DiscordSection = ({ appSettings, onSaveAppSettings, onSecretChanged }: DiscordSectionProps) => {
  const [testing, setTesting] = useState(false);
  const [result, setResult] = useState<{ success: boolean; message: string } | null>(null);
  const [newMember, setNewMember] = useState('');
  const [memberError, setMemberError] = useState<string | null>(null);
  const [copied, setCopied] = useState(false);
  const [botName, setBotName] = useState<string | null>(null);
  // Which test the result answers: the token's check, or a test message (sent).
  const [sent, setSent] = useState(false);
  const sentFailed = sent && !!result && !result.success;

  // Whether the token is set is all the page knows of it (2.0.4, #466): it is
  // set and cleared through secrets.set, which restarts the bot (#193).
  const tokenSet = secretIsSet(appSettings, 'discordBotToken');
  const channel = appSettings.discordChannelId ?? '';
  const allowed = appSettings.discordAllowedUserIds ?? [];
  const requireMention = appSettings.discordRequireMention ?? true;

  // The invite link is main's, made from the token it keeps (#200): the page
  // sends the mask, which main takes for that token, and the permissions the
  // link asks for are decided there. An answer for a token since set or
  // cleared is dropped, and there is no link until main answers. A call that
  // fails is no answer: nothing is known about the token then.
  const [inviteAnswer, setInviteAnswer] = useState<{ tokenSet: boolean; url: string | null } | null>(null);
  useEffect(() => {
    const inviteUrl = window.electronAPI?.discord?.inviteUrl;
    if (!inviteUrl) return;
    let current = true;
    inviteUrl(tokenSet ? SECRET_MASK : '')
      .then(url => { if (current) setInviteAnswer({ tokenSet, url }); })
      .catch(() => {});
    return () => { current = false; };
  }, [tokenSet]);
  const answered = inviteAnswer?.tokenSet === tokenSet ? inviteAnswer : null;
  const invite = answered?.url ?? null;
  // Main looked at the token it keeps and found no bot in it.
  const noBotId = !!answered && answered.url === null && tokenSet;

  const addMember = () => {
    const id = newMember.trim();
    if (!USER_ID.test(id)) {
      setMemberError(`${id} is not a Discord user ID: those are 17 to 20 digits.`);
      return;
    }
    if (allowed.includes(id)) {
      setMemberError(`${id} is on the list already.`);
      return;
    }
    onSaveAppSettings({ discordAllowedUserIds: [...allowed, id] });
    setNewMember('');
    setMemberError(null);
  };

  const copyInvite = async () => {
    if (!invite) return;
    try {
      await navigator.clipboard.writeText(invite);
      setCopied(true);
      setTimeout(() => setCopied(false), 2000);
    } catch (err) {
      console.error('Failed to copy the invite link:', err);
    }
  };

  // Each test asks the main process, which answers in its own words: Discord's
  // refusal of a token, or where a channel is still missing.
  const testToken = async () => {
    if (!window.electronAPI?.discord?.test) return;
    setTesting(true);
    setResult(null);
    setSent(false);
    try {
      const r = await window.electronAPI.discord.test();
      if (r.success) { setBotName(r.botName ?? null); setResult(null); }
      else setResult({ success: false, message: r.error || 'Discord did not accept the token.' });
    } catch {
      setResult({ success: false, message: 'The test could not reach the app.' });
    } finally {
      setTesting(false);
    }
  };

  const sendTest = async () => {
    if (!window.electronAPI?.discord?.sendTest) return;
    setTesting(true);
    setResult(null);
    setSent(true);
    try {
      const r = await window.electronAPI.discord.sendTest();
      setResult(r.success
        ? { success: true, message: 'Sent a test message to the channel.' }
        : { success: false, message: r.error || 'The test message was not sent.' });
    } catch {
      setResult({ success: false, message: 'The test could not reach the app.' });
    } finally {
      setTesting(false);
    }
  };

  const on = appSettings.discordEnabled;
  const failed = result && !result.success ? result.message : null;
  let tone: StatusTone = 'idle';
  let line = tokenSet ? 'off' : 'not connected';
  if (failed) { tone = 'error'; line = 'not working'; }
  else if (on && !tokenSet) { tone = 'waiting'; line = 'on · the bot token is missing'; }
  else if (on) { tone = 'running'; line = ['on', botName && `as ${botName}`, channel ? `channel ${channel}` : 'no channel yet'].filter(Boolean).join(' · '); }

  const connect = async () => {
    onSaveAppSettings({ discordEnabled: true });
    await testToken();
  };

  // Frame c4 4.07: the state on top, the invite and the mention switch, who may talk to the agents, the token, the
  // channel in Advanced.
  return (
    <>
      <SectionState
        tone={tone}
        allows="The people listed below can give your agents work from Discord, and your agents post their answers there."
        actions={on ? (
          <>
            <Button size="sm" onClick={sendTest} disabled={!channel || testing} title={channel ? undefined : 'Write to the bot in Discord first: its channel is found then.'}>
              <Send className="w-3.5 h-3.5" />Send a test message
            </Button>
            <Button size="sm" onClick={() => onSaveAppSettings({ discordEnabled: false })}>Disconnect</Button>
          </>
        ) : (
          <Button variant="primary" onClick={() => void connect()} disabled={!tokenSet || testing} title={tokenSet ? undefined : 'Set the bot token first.'}>
            Connect
          </Button>
        )}
      >
        {line}
      </SectionState>

      {failed && (
        <StateBlock tone="error" title={sentFailed ? 'The test message was not sent' : 'Discord refused the bot token'} actions={<Button size="sm" onClick={sentFailed ? sendTest : testToken} disabled={testing}><RotateCw className="w-3.5 h-3.5" />Try again</Button>}>
          {failed}
        </StateBlock>
      )}
      {result?.success && sent && <SettingsRow label="Test" description={<span className="text-status-running">{result.message}</span>} />}

      <SettingsRow
        label="Add the bot to a server"
        description={invite ? 'a link to open in your browser' : noBotId ? 'this token holds no bot id' : 'set the bot token first'}
        control={<Button size="sm" onClick={copyInvite} disabled={!invite}><Copy className="w-3.5 h-3.5" />{copied ? 'Copied' : 'Copy invite link'}</Button>}
      />
      <SettingsRow
        label="Answer only when mentioned"
        description="in server channels · private messages always"
        control={<Toggle enabled={requireMention} label="Answer only when mentioned" onChange={() => onSaveAppSettings({ discordRequireMention: !requireMention })} />}
      />

      <GroupCaption>{`Who may talk to your agents · ${allowed.length}`}</GroupCaption>
      <SettingsRow
        label="Add someone"
        description={memberError ? <span className="text-status-error">{memberError}</span> : 'Their Discord user ID, 17 to 20 digits. Someone refused is told theirs.'}
        control={
          <div className="flex items-center gap-2">
            <Input
              compact
              mono
              aria-label="Discord user ID"
              value={newMember}
              onChange={(e) => { setNewMember(e.target.value); setMemberError(null); }}
              onKeyDown={(e) => { if (e.key === 'Enter') addMember(); }}
              placeholder="123456789012345678"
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
          control={<Button size="sm" onClick={() => onSaveAppSettings({ discordAllowedUserIds: allowed.filter(member => member !== id) })}>Remove</Button>}
        />
      ))}

      <GroupCaption>Your Discord bot</GroupCaption>
      <SecretRow
        field="discordBotToken"
        label="Bot token"
        noun="token"
        set={tokenSet}
        description="In the Developer Portal: your application, Bot, Reset Token. Turn on Message Content there too."
        clearWarning="Clear the bot token? Discord stops now, and starts again once a token is set."
        onChanged={onSecretChanged}
      />

      <Advanced>
        <SettingsRow
          label="Channel"
          description={<span className="font-mono">{channel ? `${channel} · found when you wrote to the bot` : 'found when you first write to the bot'}</span>}
        />
        <SettingsRow
          label="Check the token"
          control={<Button size="sm" onClick={testToken} disabled={!tokenSet || testing}>Check</Button>}
        />
      </Advanced>
    </>
  );
};

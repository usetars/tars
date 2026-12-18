'use client';

import { useEffect, useState } from 'react';
import { ArrowUpRight, RotateCw } from 'lucide-react';
import { Button } from '@/components/ui';
import type { StatusTone } from '@/components/ui';
import type { HermesRelayStatus } from '@/types/electron';
import { SettingsRow } from './SettingsRow';
import { Toggle } from './Toggle';
import { GroupCaption, SectionState, StateBlock } from './IntegrationParts';
import type { AppSettings } from './types';

interface TelegramSectionProps {
  appSettings: AppSettings;
  /** Saves the relay's switch, `hermesRelayEnabled`. */
  onSaveAppSettings: (updates: Partial<AppSettings>) => void;
  /** Opens Settings, Hermes. */
  onOpenHermes: () => void;
  /** Moves on each save of the Hermes connection on the same page: the block reads the connection again. */
  hermesSaves?: number;
}

const SWITCH = 'Your agents write to you on Telegram';
const CONFIRM = 'Hermes becomes the only voice on your Telegram. It needs the tars-relay plugin.';

/** What does not work, the line that says it and whether its step is Hermes settings rather than a new look. */
const TROUBLE: Partial<Record<HermesRelayStatus['state'], { title: string; line: string; toHermes?: boolean }>> = {
  'plugin-missing': { title: 'Hermes needs the Tars plugin', line: 'Install tars-relay on your Hermes. Tars looks again every few seconds.' },
  'not-configured': { title: 'Hermes does not know your Telegram', line: "Set your Telegram user in the tars-relay plugin's settings on your Hermes." },
  unreachable: { title: 'Hermes does not answer', line: 'Is Hermes running?' },
  unauthorized: { title: 'Hermes refused Tars', line: 'Its sign-in has expired. Sign in again in Hermes settings.', toHermes: true },
};

const pad = (n: number) => String(n).padStart(2, '0');
function hhmm(iso?: string): string | null {
  const at = iso ? new Date(iso) : null;
  return at && !Number.isNaN(at.getTime()) ? `${pad(at.getHours())}:${pad(at.getMinutes())}` : null;
}

/**
 * Settings, Telegram (frames c4 4.01 to 4.03): Telegram goes through Hermes since 2.0.5, and this page says so, shows
 * whether Hermes is there, and carries the relay's switch itself (`hermesRelayEnabled`). Turning it on asks once;
 * turning it off saves at once. A Hermes that is not set up yet is the first thing to do, and each way the relay can
 * fail says what to do about it.
 */
export function TelegramSection({ appSettings, onSaveAppSettings, onOpenHermes, hermesSaves = 0 }: TelegramSectionProps) {
  const enabled = appSettings.hermesRelayEnabled === true;
  const [status, setStatus] = useState<HermesRelayStatus | null>(null);
  const [hermesUrl, setHermesUrl] = useState<string | null | undefined>(undefined);
  const [asking, setAsking] = useState(false);

  const look = () => window.electronAPI?.hermes?.relayStatus?.().then(setStatus).catch(() => undefined);

  // The connection is read at first, again each time Hermes is saved on this page (hermesSaves), and again each time
  // the relay's state changes: Telegram never says « Connect Hermes first » about a Hermes that is connected.
  useEffect(() => {
    let live = true;
    const readConnection = () => window.electronAPI?.hermes?.getConnection?.()
      .then(r => { if (live) setHermesUrl(r?.baseUrl || null); })
      .catch(() => { if (live) setHermesUrl(null); });
    void readConnection();
    window.electronAPI?.hermes?.relayStatus?.().then(s => { if (live) setStatus(s); }).catch(() => undefined);
    const off = window.electronAPI?.hermes?.onRelayStatus?.(s => { if (!live) return; setStatus(s); void readConnection(); });
    return () => { live = false; off?.(); };
  }, [hermesSaves]);

  // What Tars reads of the saved connection decides; until it is read, the relay's own word for it.
  const noHermes = hermesUrl === undefined ? (enabled && status?.state === 'no-connection') : hermesUrl === null;
  const trouble = enabled && status ? TROUBLE[status.state] : undefined;
  const reply = hhmm(status?.lastReplyAt);
  const waiting = status?.waiting ?? 0;

  let tone: StatusTone = 'idle';
  let line = 'off';
  if (noHermes) { tone = enabled ? 'waiting' : 'idle'; line = `${enabled ? 'on' : 'off'} · Hermes not connected`; }
  else if (trouble) { tone = 'error'; line = 'on · not working'; }
  else if (enabled) { tone = 'running'; line = reply ? `on · last reply ${reply}` : 'on'; }

  const toHermes = (
    <Button size="sm" onClick={onOpenHermes}><ArrowUpRight className="w-3.5 h-3.5" />Hermes settings</Button>
  );

  return (
    <>
      <SectionState tone={tone} allows="Your agents write to you on Telegram through your Hermes, and what you answer there reaches them and can give them work.">{line}</SectionState>

      {noHermes && (
        <StateBlock
          tone="idle"
          title="Connect Hermes first"
          actions={<Button variant="primary" onClick={onOpenHermes}>Connect Hermes</Button>}
        >
          Tars reaches Telegram through your Hermes.
        </StateBlock>
      )}
      {/* Without Hermes the switch still shows while it is on (the Audit's BAS 5 on #957): it can be turned off. */}
      {(!noHermes || enabled) && (
        <>
          <SettingsRow
            label={SWITCH}
            description={enabled ? 'on · your replies go back to them' : 'off'}
            control={<Toggle enabled={enabled} label={SWITCH} onChange={() => (enabled ? onSaveAppSettings({ hermesRelayEnabled: false }) : setAsking(true))} />}
          />
          {asking && !enabled && (
            <div role="alertdialog" aria-label="Turn Telegram on" className="px-4 py-3 flex items-center gap-2.5">
              <p className="flex-1 text-xs text-foreground">{CONFIRM}</p>
              <Button size="sm" onClick={() => setAsking(false)}>Cancel</Button>
              <Button size="sm" variant="primary" onClick={() => { setAsking(false); onSaveAppSettings({ hermesRelayEnabled: true }); }}>Turn on</Button>
            </div>
          )}
          {!noHermes && trouble && status && (
            <StateBlock
              tone="error"
              title={trouble.title}
              actions={trouble.toHermes ? toHermes : <Button size="sm" onClick={look}><RotateCw className="w-3.5 h-3.5" />Check again</Button>}
            >
              {[status.state === 'unreachable' && status.lastError ? status.lastError + '.' : null, trouble.line,
                waiting > 0 ? (waiting === 1 ? '1 message waits and goes out once it works.' : `${waiting} messages wait and go out once it works.`) : null]
                .filter(Boolean).join(' ')}
            </StateBlock>
          )}
        </>
      )}

      <GroupCaption>Through</GroupCaption>
      <SettingsRow
        label="Hermes"
        description={<span className="font-mono">{hermesUrl === undefined ? 'reading…' : hermesUrl ? hermesUrl : 'not connected'}</span>}
        control={noHermes ? undefined : toHermes}
      />
      {!noHermes && enabled && (
        <SettingsRow label="Messages waiting" description={<span className="font-mono">{waiting > 0 ? String(waiting) : 'none'}</span>} />
      )}
      {appSettings.telegramBotRetired?.hadToken && (
        <SettingsRow
          label="The old Tars bot"
          description="Erased from Tars. Revoke it with BotFather too: send /revoke to @BotFather and choose the bot."
          wrap
        />
      )}
    </>
  );
}

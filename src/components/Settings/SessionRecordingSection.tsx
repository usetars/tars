'use client';

import { useCallback, useEffect, useState } from 'react';
import { useRouter } from 'next/navigation';
import { ArrowUpRight, ChevronDown, ChevronRight } from 'lucide-react';
import { Button, DialogShell } from '@/components/ui';
import type { TraceSettingsView, UploadState } from '@/types/electron';
import { reasonOf, sizeOf } from '@/lib/traces-format';
import { shareOnLine } from '@/lib/share-traces-line';
import { useEndpoints } from '@/hooks/useEndpoints';
import { useElectronAgents } from '@/hooks/useElectron';
import { tracesApi, useTraceStats } from '@/components/Traces/hooks';
import { PairsView } from '@/components/Traces/PairsView';
import { StorageView } from '@/components/Traces/StorageView';
import { UploadView, stateWord } from '@/components/Traces/UploadView';
import { SettingsBlock } from './SettingsBlock';
import { SettingsRow } from './SettingsRow';
import { Toggle } from './Toggle';
import { useSettingsTarget } from './settings-target';

type Tone = 'idle' | 'running' | 'waiting' | 'error';
const INK: Record<Tone, string> = { idle: 'text-muted-foreground', running: 'text-status-running', waiting: 'text-status-waiting', error: 'text-status-error' };
const GB = 1024 ** 3;
/** Share's lines while it is off, word for word as 2.1.0 said them (Traces, Upload): consents stay as they were. */
const SHARE_OFF = 'Off. Nothing about your sessions leaves this computer.';
const SHARE_NO_ADDRESS = 'Off. Set the back-office address first.';
const SHARE_OWED = 'Off until the back-office confirms the deletion, or you give it up.';
/** The address as the user reads it: no scheme, no trailing slash. */
const host = (url: string) => url.replace(/^https?:\/\//, '').replace(/\/+$/, '');

function Value({ text, tone = 'idle', ...data }: { text: string; tone?: Tone } & Record<`data-${string}`, string>) {
  return <span {...data} className={`font-mono text-[10.5px] ${INK[tone]}`}>{text}</span>;
}

/** The recording settings and the uploader's state, read again on every 'traces:changed'; `poll`: the uploader's state
 *  read again every 10 s too, for the one block that shows it. */
function useRecording(poll = true) {
  const [settings, setSettings] = useState<TraceSettingsView | null>(null);
  const [upload, setUpload] = useState<UploadState | null>(null);
  const [error, setError] = useState<string | null>(null);
  const read = useCallback(async () => {
    const api = tracesApi();
    if (!api) { setError('this window cannot ask Tars for it'); return; }
    try {
      setSettings(await api.settings());
      setUpload(await api.uploadState());
      setError(null);
    } catch (e) { setError(reasonOf(e)); }
  }, []);
  useEffect(() => {
    void read();
    const off = tracesApi()?.onChanged(() => { void read(); });
    // The uploader works on its own: its state is read again every 10 s while the page is open.
    const tick = poll ? setInterval(() => { void tracesApi()?.uploadState().then(setUpload).catch(() => undefined); }, 10_000) : undefined;
    return () => { off?.(); if (tick) clearInterval(tick); };
  }, [read, poll]);
  return { settings, setSettings, upload, setUpload, error, read };
}

/**
 * Settings, Session recording, block « Recording » (frames c3 3.04 and 3.06 to 3.10,
 * design/settings-1812/c3-permissions-traces.pen): the two switches that replace the five conditions of 2.1.0 (an
 * approved endpoint, the project's switch, the agent's, the pairs list, the closed models). « Record sessions » is
 * traces.record; « Share recordings » is the upload consent, turned on only after its confirmation. Under them, the
 * recorded sessions and the way to the Traces page, or, when no agent uses a model server of the user's own, the way to
 * AI providers.
 */
export const SessionRecordingSection = ({ onOpenProviders }: { onOpenProviders: () => void }) => {
  const router = useRouter();
  const { settings, setSettings, upload, setUpload, error, read } = useRecording();
  const { stats } = useTraceStats();
  const { agents } = useElectronAgents();
  const { endpoints } = useEndpoints();
  const [recordError, setRecordError] = useState<string | null>(null);
  const [recordBusy, setRecordBusy] = useState(false);
  const [shareError, setShareError] = useState<string | null>(null);
  const [shareBusy, setShareBusy] = useState(false);
  const [asking, setAsking] = useState(false);
  /** Training's note in main's answer to the consent: sharing is on, but training's yes could not be saved. */
  const [answerTrainingNote, setAnswerTrainingNote] = useState<string | null>(null);

  if (error && !settings) {
    return (
      <SettingsRow
        label="Record sessions"
        description={<Value tone="error" text={`could not read it · ${error}`} />}
        control={<Button size="sm" onClick={() => { void read(); }}>Try again</Button>}
      />
    );
  }

  const recording = settings?.record === true;
  const onServers = agents.filter(a => !!a.endpointId).length;
  const sessions = stats?.sessions ?? 0;

  const setRecord = async () => {
    const api = tracesApi();
    if (!api || !settings) return;
    setRecordBusy(true);
    setRecordError(null);
    try {
      const r = await api.setSettings({ record: !recording });
      if (r.ok) setSettings(r.settings); else setRecordError(r.error);
    } catch (e) { setRecordError(reasonOf(e)); }
    finally { setRecordBusy(false); }
  };

  const shared = !!upload?.consentAt;
  const address = settings?.uploadUrl ?? '';
  const owed = !!(settings?.uploadDeletionOwed || upload?.deletionOwed);
  const whyNot = !address ? 'No address set' : owed ? 'A deletion waits for its confirmation' : undefined;

  const share = async (on: boolean) => {
    const api = tracesApi();
    if (!api) return;
    setAsking(false);
    setShareBusy(true);
    setShareError(null);
    try {
      if (on) {
        const r = await api.giveUploadConsent();
        if (r.ok) setAnswerTrainingNote(r.trainingNote ?? null); else setShareError(r.error);
      } else {
        const r = await api.stopSharing();
        setUpload(r.state);
        setAnswerTrainingNote(null);
      }
    } catch (e) { setShareError(reasonOf(e)); }
    finally { setShareBusy(false); void read(); }
  };

  const recordValue: { text: string; tone: Tone } = recordError ? { text: `not changed · ${recordError}`, tone: 'error' }
    : !settings ? { text: 'reading', tone: 'idle' }
      : !recording ? { text: 'off', tone: 'idle' }
        : onServers === 0 ? { text: `on · 0 of ${agents.length} agents use your own model servers`, tone: 'waiting' }
          : { text: `on · on this computer · ${sessions} session${sessions === 1 ? '' : 's'}, ${sizeOf(stats?.bytes ?? 0)}`, tone: 'idle' };

  const status = upload && shared ? stateWord(upload, settings?.uploadDeletedAt) : null;
  const shareValue: { text: string; tone: Tone; sentence?: true } = shareError ? { text: `not changed · ${shareError}`, tone: 'error' }
    : !upload ? { text: 'reading', tone: 'idle' }
      : status ? { text: `on · ${status.word}`, tone: status.tone }
        : !address ? { text: SHARE_NO_ADDRESS, tone: 'idle', sentence: true }
        : owed ? { text: SHARE_OWED, tone: 'waiting', sentence: true }
          : { text: SHARE_OFF, tone: 'idle', sentence: true };

  const servers = endpoints?.length ?? 0;
  return (
    <>
      <SettingsRow
        label="Record sessions"
        description={<Value data-record-value="" text={recordValue.text} tone={recordValue.tone} />}
        control={<Toggle label="Record sessions" enabled={recording} disabled={!settings || recordBusy} onChange={() => { void setRecord(); }} />}
      />
      <SettingsRow
        wrap
        label="Share recordings"
        // What leaves this computer: the owner's sentence alone, as he approved it, readable without hovering.
        description={<>
          {shareValue.sentence
            ? <span data-share-value="" className={`block text-[11.5px] leading-tight ${shareValue.tone === 'waiting' ? 'text-status-waiting' : 'text-text-secondary'}`}>{shareValue.text}</span>
            : <Value data-share-value="" text={shareValue.text} tone={shareValue.tone} />}
          {address && <span data-share-what className="block mt-1 text-[11px] leading-snug text-text-secondary">{shareOnLine(address)}</span>}
          {(upload?.trainingNote ?? answerTrainingNote) && (
            <span data-training-note className="block mt-1 font-mono text-[10.5px] text-status-waiting">{upload?.trainingNote ?? answerTrainingNote}</span>
          )}
        </>}
        control={(
          <span title={!shared ? whyNot : undefined} className="inline-flex">
            <Toggle
              label="Share recordings"
              enabled={shared}
              disabled={!upload || shareBusy || (!shared && !!whyNot)}
              onChange={() => { if (shared) void share(false); else setAsking(true); }}
            />
          </span>
        )}
      />
      {recording && onServers === 0 ? (
        <SettingsRow
          label="Your own model servers"
          description={<Value text={servers === 0 ? 'none yet' : `${servers} in Custom (OpenAI-compatible) · used by no agent`} />}
          control={<Button size="sm" onClick={onOpenProviders}><ArrowUpRight className="w-3.5 h-3.5" />Open AI providers</Button>}
        />
      ) : (
        <SettingsRow
          label="Recorded sessions"
          description={<Value text={sessions > 0 ? `${sessions} · ${sizeOf(stats?.bytes ?? 0)}` : 'none'} />}
          control={<Button size="sm" disabled={sessions === 0} onClick={() => router.push('/traces')}><ArrowUpRight className="w-3.5 h-3.5" />Open Traces</Button>}
        />
      )}

      {asking && (
        <DialogShell
          onClose={() => setAsking(false)}
          width={560}
          // No receiver in the title: the sentence under it names the address set (the Audit's I1 on #956).
          title="Share your recordings?"
          subtitle={shareOnLine(address)}
          footerRight={<>
            <Button onClick={() => setAsking(false)}>Cancel</Button>
            <Button variant="primary" onClick={() => { void share(true); }}>Share</Button>
          </>}
        />
      )}
    </>
  );
};

/**
 * Settings, Session recording, « Advanced » (frame c3 3.05): folded under the Recording block with its summary; open,
 * the commercial models switch, then the allowed models, the storage with the reader key, and where shared recordings
 * go with « Delete everything sent », each as Traces kept them until 2.1.0.
 */
export const SessionRecordingAdvanced = () => {
  // Open when you open it, and when a search or a link names it (the shell's target): naming it again opens it again
  // after you closed it (the Audit's I2 on #956).
  const target = useSettingsTarget();
  const [userOpen, setUserOpen] = useState(false);
  const [dismissedSeq, setDismissedSeq] = useState(-1);
  const named = target.block === 'session-recording-advanced' && target.seq !== dismissedSeq;
  const open = userOpen || named;
  const toggle = () => {
    if (open) { setUserOpen(false); setDismissedSeq(target.seq); } else setUserOpen(true);
  };
  const { settings, setSettings } = useRecording(false);
  const [error, setError] = useState<string | null>(null);

  const skip = settings?.excludeClosedModels !== false;
  const allowed = settings?.pairs.length ?? 0;
  const summary = settings
    ? [skip ? 'commercial models skipped' : 'commercial models recorded', allowed ? `${allowed} allowed model${allowed === 1 ? '' : 's'}` : 'all models', `${Math.round(settings.capBytes / GB)} GB, ${settings.retentionDays} days`].join(' · ')
    : '';

  const setSkip = async () => {
    const api = tracesApi();
    if (!api || !settings) return;
    setError(null);
    try {
      const r = await api.setSettings({ excludeClosedModels: !skip });
      if (r.ok) setSettings(r.settings); else setError(r.error);
    } catch (e) { setError(reasonOf(e)); }
  };

  return (
    <div data-session-recording-advanced={open ? 'open' : 'closed'} className="flex flex-col gap-5">
      <button
        type="button"
        aria-expanded={open}
        onClick={toggle}
        className="w-full flex items-center gap-2 py-2.5 border-b border-border text-left cursor-pointer"
      >
        {open ? <ChevronDown className="w-3 h-3 text-muted-foreground" /> : <ChevronRight className="w-3 h-3 text-muted-foreground" />}
        <span className="text-[12.5px] text-foreground">Advanced</span>
        <span className="flex-1" />
        {!open && <span className="font-mono text-[10.5px] text-muted-foreground truncate">{summary}</span>}
      </button>
      {open && (
        <>
          <SettingsBlock id="session-recording-which" title="Which sessions">
            <SettingsRow
              label="Skip commercial models"
              description={<Value text={error ? `not changed · ${error}` : 'Claude · GPT · o-series · Gemini · Grok'} tone={error ? 'error' : 'idle'} />}
              control={<Toggle label="Skip commercial models" enabled={skip} disabled={!settings} onChange={() => { void setSkip(); }} />}
            />
          </SettingsBlock>
          <section data-settings-block="session-recording-allowed"><PairsView /></section>
          <section data-settings-block="session-recording-storage"><StorageView /></section>
          <section data-settings-block="session-recording-sharing"><UploadView /></section>
        </>
      )}
    </div>
  );
};

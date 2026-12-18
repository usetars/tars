'use client';

import { useCallback, useEffect, useState } from 'react';
import { useRouter } from 'next/navigation';
import { ArrowUpRight, ChevronDown, ChevronRight, Info } from 'lucide-react';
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
/** The address as the user reads it: no scheme, no trailing slash. */
const host = (url: string) => url.replace(/^https?:\/\//, '').replace(/\/+$/, '');

function Value({ text, tone = 'idle', ...data }: { text: string; tone?: Tone } & Record<`data-${string}`, string>) {
  return <span {...data} className={`font-mono text-[10.5px] ${INK[tone]}`}>{text}</span>;
}

function Label({ text, tip }: { text: string; tip: string }) {
  return (
    <span className="inline-flex items-center gap-1.5">
      {text}
      <span title={tip} aria-label={tip} className="inline-flex text-muted-foreground"><Info className="w-3 h-3" /></span>
    </span>
  );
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
  const whyNot = !address ? 'Set where shared recordings go, under Advanced.' : owed ? 'A deletion waits for its confirmation, under Advanced.' : undefined;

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
  const shareValue: { text: string; tone: Tone } = shareError ? { text: `not changed · ${shareError}`, tone: 'error' }
    : !upload ? { text: 'reading', tone: 'idle' }
      : status ? { text: `on · ${status.word}`, tone: status.tone }
        // Why the switch does not answer, said on the line, not in an infobulle alone (the Audit's M2 on #956).
        : owed ? { text: 'off · a deletion waits for its confirmation, under Advanced', tone: 'waiting' }
        : upload.sentSessions > 0 ? { text: `off · ${upload.sentSessions} sent before`, tone: 'idle' }
          : { text: 'off · nothing sent', tone: 'idle' };

  const servers = endpoints?.length ?? 0;
  return (
    <>
      <SettingsRow
        label={<Label text="Record sessions" tip="Tars keeps, on this computer, the sessions of your agents that run on your own model servers." />}
        description={<Value data-record-value="" text={recordValue.text} tone={recordValue.tone} />}
        control={<Toggle label="Record sessions" enabled={recording} disabled={!settings || recordBusy} onChange={() => { void setRecord(); }} />}
      />
      <SettingsRow
        wrap
        label="Share recordings"
        // What leaves this computer is said in full, under the switch and before it is turned on, never in an
        // infobulle alone (the Audit's blocking finding on #955, the orchestrator's rule of 18/12).
        description={<>
          <Value data-share-value="" text={shareValue.text} tone={shareValue.tone} />
          <span data-share-what className="block mt-1 text-[11px] leading-snug text-text-secondary">
            {address
              // The owner's own sentence (lib/share-traces-line, his words of 17/12 and his yes of 18/12), said before it is turned on too.
              ? (shared ? shareOnLine(address) : `Off: nothing leaves this computer. ${shareOnLine(address)}`)
              : 'Off: nothing leaves this computer. Set where shared recordings go, under Advanced, to turn it on.'}
          </span>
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
          // No receiver in the title: the sentence under it and the To row name the address set (the Audit's I1 on #956).
          title="Share your recordings?"
          subtitle={shareOnLine(address)}
          footerRight={<>
            <Button onClick={() => setAsking(false)}>Cancel</Button>
            <Button variant="primary" onClick={() => { void share(true); }}>Share</Button>
          </>}
        >
          <dl data-share-confirm className="divide-y divide-border border-y border-border">
            {[
              ['Sent', sessions > 0 ? `the ${sessions} session${sessions === 1 ? '' : 's'} recorded, then each new one` : 'each session recorded from now'],
              ['In a session', 'requests · answers · code and files read'],
              ['Secrets', 'masked first'],
              ['To', host(address)],
            ].map(([k, v]) => (
              <div key={k} className="h-10 flex items-center gap-3">
                <dt className="w-[130px] shrink-0 text-[12.5px] text-foreground">{k}</dt>
                <dd className="min-w-0 font-mono text-[11px] text-text-secondary truncate">{v}</dd>
              </div>
            ))}
          </dl>
        </DialogShell>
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
    ? [skip ? 'commercial models skipped' : 'commercial models recorded', allowed ? `${allowed} allowed model${allowed === 1 ? '' : 's'}` : 'every model', `${Math.round(settings.capBytes / GB)} GB, ${settings.retentionDays} days`].join(' · ')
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
              label={<Label text="Skip commercial models" tip="Claude, GPT, o-series, Gemini and Grok: their providers' terms may forbid training on their replies." />}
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

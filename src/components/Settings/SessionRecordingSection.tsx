'use client';

import { useEffect, useState } from 'react';
import { Button, DialogShell } from '@/components/ui';
import type { TraceSettingsView, UploadState } from '@/types/electron';
import { oneReadAtATime } from '@/lib/one-read-at-a-time';
import { reasonOf } from '@/lib/traces-format';
import { shareOnLine } from '@/lib/share-traces-line';
import { runningWord } from '@/lib/upload-words';
import { RECORDING_STOPPED, tracesApi, useRecordingStopped } from '@/components/Traces/hooks';
import { stateWord } from '@/components/Traces/UploadView';
import { SettingsRow } from './SettingsRow';
import { Toggle } from './Toggle';

type Tone = 'idle' | 'running' | 'waiting' | 'error';
const INK: Record<Tone, string> = { idle: 'text-muted-foreground', running: 'text-status-running', waiting: 'text-status-waiting', error: 'text-status-error' };
/** Share's lines while it is off, word for word as 2.1.0 said them (Traces, Upload): consents stay as they were. */
const SHARE_OFF = 'Off. Nothing about your sessions leaves this computer.';
/** Main holds no address at all (its reset to Tars's own, traces-runtime.ts resetHiddenSettings, could not be written):
 *  no window field sets one any more, so the row says so in its control column and sends nowhere (frame c5 5.19). */
const SHARE_NO_ADDRESS = 'Not available';
/** 2.1.0's words for a deletion Tars stopped waiting for once it forgot this install (UploadState.deletionCleared). */
const CLEARED = 'Tars forgot this install; the back-office never confirmed the deletion it waited for';
const SHARE_OWED = 'Off until the back-office confirms the deletion, or you give it up.';
function Value({ text, tone = 'idle', ...data }: { text: string; tone?: Tone } & Record<`data-${string}`, string>) {
  return <span {...data} className={`font-mono text-[10.5px] ${INK[tone]}`}>{text}</span>;
}

/** The recording settings and the uploader's state, read again on every 'traces:changed' and every 10 s, one reading at
 *  a time. */
function useRecording() {
  const [settings, setSettings] = useState<TraceSettingsView | null>(null);
  const [upload, setUpload] = useState<UploadState | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [read] = useState(() => oneReadAtATime(async () => {
    const api = tracesApi();
    if (!api) { setError('this window cannot ask Tars for it'); return; }
    try {
      setSettings(await api.settings());
      setUpload(await api.uploadState());
      setError(null);
    } catch (e) { setError(reasonOf(e)); }
  }));
  useEffect(() => {
    void read();
    const off = tracesApi()?.onChanged(() => { void read(); });
    // The uploader works on its own: its state is read again every 10 s while the page is open.
    const tick = setInterval(() => { void read(); }, 10_000);
    return () => { off?.(); clearInterval(tick); };
  }, [read]);
  return { settings, setSettings, upload, setUpload, error, read };
}

/**
 * Session recording, all or nothing (the owner's Q5 and Q6 of 18 December: no page of its own, no Advanced), for
 * Settings, General (frames c5 5.16 and 5.17): « Record sessions » is traces.record; « Share recordings » is the upload
 * consent, turned on only after its confirmation; « Delete everything sent », the one line the share sentence names
 * (« Delete everything sent, below, erases what the server holds »), asks the back-office to delete what this install
 * sent, after the confirmation 2.1.0 asked. Everything else keeps Tars's defaults: the allowed models, the storage, the
 * address sessions are shared with.
 */
export const SessionRecordingSection = () => {
  const { settings, setSettings, upload, setUpload, error, read } = useRecording();
  const stopped = useRecordingStopped();
  const [recordError, setRecordError] = useState<string | null>(null);
  const [recordBusy, setRecordBusy] = useState(false);
  const [shareError, setShareError] = useState<string | null>(null);
  const [shareBusy, setShareBusy] = useState(false);
  const [asking, setAsking] = useState(false);
  /** Training's note in main's answer to the consent: sharing is on, but training's yes could not be saved. */
  const [answerTrainingNote, setAnswerTrainingNote] = useState<string | null>(null);
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [deleteBusy, setDeleteBusy] = useState(false);
  /** Under « Delete everything sent », only when it did not end: refused, or still running at the back-office. */
  const [deleteValue, setDeleteValue] = useState<{ text: string; tone: Tone; running?: true } | null>(null);
  const [confirmGiveUp, setConfirmGiveUp] = useState(false);
  /** The acknowledgment of a cleared deletion main could not write: its reason, said on hovering; OK tries again. */
  const [ackError, setAckError] = useState<string | null>(null);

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

  const setRecord = async () => {
    const api = tracesApi();
    if (!api || !settings) return;
    setRecordBusy(true);
    setRecordError(null);
    try {
      const r = await api.setSettings({ record: !recording });
      if (r.ok) setSettings(r.settings); else setRecordError(r.error);
    } catch (e) { setRecordError(reasonOf(e)); }
    // Main says nothing of this change: a reading already out may still hold the switch as it was.
    finally { setRecordBusy(false); void read(); }
  };

  const shared = !!upload?.consentAt;
  const address = settings?.uploadUrl ?? '';
  const owed = !!(settings?.uploadDeletionOwed || upload?.deletionOwed);
  /** Why the switch cannot be turned on: no address (said in the row, frame 5.19), or a deletion owed (on hovering). */
  const whyNot = owed ? 'A deletion waits for its confirmation' : undefined;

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

  // One label a row, and a line under it only when something is wrong: a change refused, or recording stopped for the
  // disk (the owner's rule, a label a row and nothing under it). The sessions themselves are counted on the Traces page.
  const deleteAll = async () => {
    const api = tracesApi();
    if (!api) return;
    setConfirmDelete(false);
    setDeleteBusy(true);
    setDeleteValue(null);
    try {
      const r = await api.deleteEverywhere();
      // Still being deleted (PR 937): running, not a failure.
      if (!r.ok && 'running' in r && r.running) setDeleteValue({ text: runningWord(r.nextTryAt, Date.now()), tone: 'waiting', running: true });
      else if (!r.ok) setDeleteValue({ text: `not deleted · ${reasonOf(r.error)}`, tone: 'error' });
    } catch (e) { setDeleteValue({ text: `not deleted · ${reasonOf(e)}`, tone: 'error' }); }
    // Busy until main's state is read again: Delete follows main's deletion, never a stale state in between.
    finally { await read(); setDeleteBusy(false); }
  };

  // 2.1.0's OK under its Deletion cleared notice: main stops reporting it.
  const ackCleared = async () => {
    try {
      await tracesApi()?.ackDeletionCleared();
      setAckError(null);
    } catch (e) { setAckError(reasonOf(e)); }
    void read();
  };

  // What SHARE_OWED promises (« or you give it up »), as 2.1.0 did it: Tars stops trying to delete.
  const giveUp = async () => {
    const api = tracesApi();
    if (!api) return;
    setConfirmGiveUp(false);
    try {
      const r = await api.abandonDeletion();
      if (r.ok) { setUpload(r.state); setDeleteValue(null); }
      else setDeleteValue({ text: `not given up · ${reasonOf(r.error)}`, tone: 'error' });
    } catch (e) {
      // Main forgets the install first, then resets what was sent: a failure after the first step leaves the deletion
      // given up. What is true is read from main, never assumed, and said in 2.1.0's words (QA's 5d on #599).
      const after = await api.uploadState().catch(() => null);
      if (after && !after.deletionOwed) {
        setUpload(after);
        setDeleteValue({ text: `given up, though Tars could not finish: ${reasonOf(e)}`, tone: 'waiting' });
      } else setDeleteValue({ text: `not given up · ${reasonOf(e)}`, tone: 'error' });
    }
    finally { void read(); }
  };
  /** The back-office still deleting, as main has it: Tars asks it again by itself, so Delete is not offered, as in 2.1.0
   *  (deletionLine). Main's state alone, so Delete comes back once Tars has finished. */
  const deletionRunning = upload?.deletion?.state === 'running';
  const cleared = upload?.deletionCleared === true;
  /** A deletion owed or still running at the back-office: the one state « Give up this deletion » shows in. */
  const deletionPending = owed || !!deleteValue?.running;

  const recordValue: { text: string; tone: Tone } | null = recordError ? { text: `not changed · ${recordError}`, tone: 'error' }
    : recording && stopped ? { text: RECORDING_STOPPED, tone: 'waiting' } : null;

  const status = upload && shared ? stateWord(upload, settings?.uploadDeletedAt) : null;
  // No address and nothing else to say: one label, and Not available in the control column (frame 5.19).
  const shareValue: { text: string; tone: Tone; sentence?: true } | null = shareError ? { text: `not changed · ${shareError}`, tone: 'error' }
    : !upload ? { text: 'reading', tone: 'idle' }
      : status ? { text: `on · ${status.word}`, tone: status.tone }
        : !address ? null
        : owed ? { text: SHARE_OWED, tone: 'waiting', sentence: true }
        // Not turned off: main cannot read the consent or the settings, and says so in its own words.
        : upload.unsavedKind === 'unread' && upload.unsaved ? { text: upload.unsaved, tone: 'waiting', sentence: true }
          : { text: SHARE_OFF, tone: 'idle', sentence: true };
  const shareToggle = (
    <span title={!shared ? whyNot : undefined} className="inline-flex">
      <Toggle
        label="Share recordings"
        enabled={shared}
        disabled={!upload || shareBusy || (!shared && (!address || !!whyNot))}
        onChange={() => { if (shared) void share(false); else setAsking(true); }}
      />
    </span>
  );

  return (
    <>
      <SettingsRow
        wrap={recording && stopped}
        label="Record sessions"
        description={recordValue ? <Value data-record-value="" text={recordValue.text} tone={recordValue.tone} /> : undefined}
        control={<Toggle label="Record sessions" enabled={recording} disabled={!settings || recordBusy} onChange={() => { void setRecord(); }} />}
      />
      {shareValue ? (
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
          control={shareToggle}
        />
      ) : (
        <SettingsRow
          label="Share recordings"
          control={<span className="flex items-center gap-3"><Value data-share-value="" text={SHARE_NO_ADDRESS} />{shareToggle}</span>}
        />
      )}
      <SettingsRow
        wrap={deletionPending}
        label="Delete everything sent"
        description={deleteValue || deletionPending ? (
          <span className="flex items-center gap-2">
            {deleteValue && <Value data-delete-value="" text={deleteValue.text} tone={deleteValue.tone} />}
            {deletionPending && !deleteBusy && <Button size="sm" variant="ghost" onClick={() => setConfirmGiveUp(true)}>Give up this deletion</Button>}
          </span>
        ) : undefined}
        control={(
          <span className="flex items-center gap-3">
            {/* A deletion Tars stopped waiting for (frame 5.20): a short state, 2.1.0's sentence on hovering, OK clears it. */}
            {cleared && (
              <span data-deletion-cleared className="flex items-center gap-3" title={ackError ? `not acknowledged: ${ackError}. OK tries again.` : CLEARED}>
                <Value text="Not confirmed" tone={ackError ? 'error' : 'waiting'} />
                <Button size="sm" onClick={() => { void ackCleared(); }}>OK</Button>
              </span>
            )}
            <Button size="sm" variant="danger" disabled={!address || deleteBusy || deletionRunning} onClick={() => setConfirmDelete(true)}>Delete</Button>
          </span>
        )}
      />

      {confirmDelete && (
        <DialogShell
          onClose={() => setConfirmDelete(false)}
          width={560}
          // 2.1.0's confirmation, word for word (Traces, Upload).
          title="Delete everything this Tars sent?"
          subtitle={`The back-office at ${address} deletes the ${upload?.sentSessions ?? 0} sessions this install sent, and sharing turns off. Traces on this computer stay.`}
          footerRight={<>
            <Button onClick={() => setConfirmDelete(false)}>Cancel</Button>
            <Button variant="danger" onClick={() => { void deleteAll(); }}>Delete everything</Button>
          </>}
        />
      )}

      {confirmGiveUp && (
        <DialogShell
          onClose={() => setConfirmGiveUp(false)}
          width={560}
          // 2.1.0's confirmation, word for word (Traces, Upload).
          title="Give up this deletion?"
          subtitle="What you shared may still be there. Tars stops trying to delete it, and still never sends what was recorded before the deletion."
          footerRight={<>
            <Button onClick={() => setConfirmGiveUp(false)}>Keep trying</Button>
            <Button variant="danger" onClick={() => { void giveUp(); }}>Give up the deletion</Button>
          </>}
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

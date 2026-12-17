'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import { Button, DialogShell, Input } from '@/components/ui';
import type { TraceSettingsView, UploadState } from '@/types/electron';
import { Box, Row, Unread } from '@/components/Resources/bits';
import { Toggle } from '@/components/Settings/Toggle';
import { clockOf, dayClockOf, reasonOf } from '@/lib/traces-format';
import { StateLine } from './bits';
import { tracesApi, useUnsavedNote } from './hooks';

/**
 * A failure thrown on the way to main, said on its line in main's own words (reasonOf), and logged whole for whoever
 * diagnoses it: the line drops a system error's path and Electron's channel, the console keeps them (the Audit's I-1
 * on #599).
 */
function said(what: string, e: unknown): string {
  console.warn(`[traces upload] ${what} failed:`, e);
  return reasonOf(e);
}

/**
 * A deletion Tars took at a start (deletionBy 'start'), said with what Tars knows of it and no more: under the upload
 * line after it, and under an owed deletion's line in the delete card.
 */
/** The two switches' words, the owner's of 17/12 (t-7360d4ed), word for word. */
const SHARE_OFF = 'Off. Nothing about your sessions leaves this computer.';
const SHARE_ON = 'On. The full sessions of the agents and projects you opt in go to Tars\'s traces server (traces.tars.cloud): every request and answer, and the code and files the agents read, with secrets masked first. Sessions recorded before you turned this on go too. People at Tars may read and replay them to measure and improve agents. Each endpoint is told the agent, session and install of every request. Turning this off stops sending; Delete everything sent, below, erases what the server holds.';
const TRAINING_NEEDS = 'Needs Share traces.';
const TRAINING_OFF = 'Off. What you share is never used to train models.';
const TRAINING_ON = 'On. Sessions you share may be used to train models. Text written by a closed model is never used. Turning this off withdraws it, for the sessions already sent too. A model already trained on them keeps what it learned.';

const TAKEN_AT_START = 'Taken by Tars when it started: it found your consent still in its settings but not in the file that confirms it, and took that for a withdrawal it could not finish saving, so for a deletion, to be safe.';

/**
 * Nothing uploaded since the last deletion (its moment, the settings' uploadDeletedAt): the sent count then still holds
 * the sessions of before it, which a full disk can keep marked sent (the Audit's I-2b on #599), so it is not said.
 */
function nothingSentSince(s: UploadState, deletedAt?: number): deletedAt is number {
  return deletedAt !== undefined && !(s.lastUploadAt !== undefined && s.lastUploadAt > deletedAt);
}

/** The upload's state in words: queued, sent, failed with the back-office's reason, offline, after a deletion. */
function stateWord(s: UploadState, deletedAt?: number): { word: string; tone: 'running' | 'waiting' | 'error' | 'idle' } {
  const next = s.nextTryAt ? ` · next try ${clockOf(s.nextTryAt)}` : '';
  // Said plainly, not as an error: the back-office's own choice. Main looks again in 6 hours.
  if (s.notice === 'registration_closed') return { word: 'this back-office does not take new installs · looked at again in 6 hours', tone: 'idle' };
  if (s.notice === 'install_blocked') return { word: 'this back-office blocked this install · looked at again in 6 hours', tone: 'waiting' };
  // Forgotten by your deletion or by its operator: uploads stopped and the consent withdrawn; sharing again is your act.
  if (s.notice === 'forgotten') return { word: 'this back-office no longer knows this Tars · sharing stopped', tone: 'idle' };
  // A deletion the back-office has not confirmed: nothing goes until it does, or until it is given up.
  if (s.deletionOwed) return { word: 'deletion not confirmed yet · nothing is sent meanwhile', tone: 'waiting' };
  if (s.lastError && /^\d{3} /.test(s.lastError)) return { word: `failed: ${s.lastError}${next}`, tone: 'error' };
  if (s.lastError) return { word: `offline: the back-office was not reached (${s.lastError})${next}`, tone: 'waiting' };
  // After a deletion, what was sent before it is never "all sent": nothing has gone since.
  if (nothingSentSince(s, deletedAt)) return { word: `nothing sent since the deletion of ${dayClockOf(deletedAt)}`, tone: 'idle' };
  if (s.pendingSessions > 0) return { word: `sending · ${s.pendingSessions} session${s.pendingSessions === 1 ? '' : 's'} queued`, tone: 'waiting' };
  if (s.sentSessions > 0) return { word: `${s.sentSessions} session${s.sentSessions === 1 ? '' : 's'} shared`, tone: 'running' };
  return { word: 'nothing shared yet', tone: 'idle' };
}

/**
 * Traces · upload: two switches (the owner's words of 17/12). Share traces, on with giveUploadConsent and off with
 * stopSharing, read from the consent the uploader acts on (uploadState.consentAt); and under it Allow training on
 * shared traces, its own yes and no (setTrainingConsent, uploadState.trainingConsentAt), greyed while sharing is off.
 * Sharing on leaves training off; sharing off turns it off in main, and it stays off when sharing comes back. Under
 * them, the back-office's address, which sharing needs, and deleting everything this Tars sent. Frames:
 * `Traces · upload`, `Traces · upload · share and training: each state`, and their light copies.
 */
export function UploadView() {
  const [settings, setSettings] = useState<TraceSettingsView | null>(null);
  const [state, setState] = useState<UploadState | null>(null);
  const [url, setUrl] = useState('');
  /**
   * The address the owner is typing, not yet saved: a read of the settings (at mount, on every traces event) never
   * overwrites it, until it is saved or Escape takes it back (QA's M7: a typed address was wiped without a word).
   */
  const edited = useRef(false);
  const [plainHttp, setPlainHttp] = useState(false);
  const isHttp = /^http:\/\//i.test(url.trim());
  const [error, setError] = useState<string | null>(null);
  const [saveError, setSaveError] = useState<string | null>(null);
  /** The switch while main answers, main's refusal of it, and the training note its answer carried. */
  const [switchBusy, setSwitchBusy] = useState(false);
  const [switchError, setSwitchError] = useState<string | null>(null);
  const [answerTrainingNote, setAnswerTrainingNote] = useState<string | null>(null);
  /** The training switch while main answers, and main's refusal of it. */
  const [trainingBusy, setTrainingBusy] = useState(false);
  const [trainingError, setTrainingError] = useState<string | null>(null);
  const [deleting, setDeleting] = useState(false);
  /** The deletion under way: main stops the running upload pass first, then asks the back-office to delete. */
  const [inProgress, setInProgress] = useState(false);
  const [deleted, setDeleted] = useState<{ word: string; tone: 'running' | 'error' } | null>(null);
  /** Giving up an owed deletion: asked first in its plain words, then main's refusal if none is owed. */
  const [givingUp, setGivingUp] = useState(false);
  const [giveUpError, setGiveUpError] = useState<string | null>(null);
  /** A give-up main could not finish after it forgot the install: given up, with the reason it could not finish. */
  const [giveUpUnfinished, setGiveUpUnfinished] = useState<string | null>(null);
  /** The acknowledgment of a cleared deletion that main could not write: said in its box, OK tries again. */
  const [ackError, setAckError] = useState<string | null>(null);
  /** An answer's `unsaved` (a setting that took from sharing, held and not written yet), until main has written it. */
  const [answerUnsaved, setAnswerUnsaved] = useUnsavedNote();

  const read = useCallback(async () => {
    const api = tracesApi();
    if (!api) return;
    try {
      const s = await api.settings();
      setSettings(s);
      if (!edited.current) {
        setUrl(s.uploadUrl);
        setPlainHttp(s.uploadAllowPlainHttp === true);
      }
      setState(await api.uploadState());
      setError(null);
    } catch (e) { setError(said('reading the settings', e)); }
  }, []);

  useEffect(() => {
    void read();
    const off = tracesApi()?.onChanged(() => { void read(); });
    // The uploader works on its own: its state is read again every 10 s while the view is open.
    const tick = setInterval(() => { void tracesApi()?.uploadState().then(setState).catch(() => undefined); }, 10_000);
    return () => { off?.(); clearInterval(tick); };
  }, [read]);

  /** Saves the address and the plain http leave; `allow` is the switch's new value when the switch itself saves. */
  const saveUrl = async (allow: boolean = plainHttp) => {
    const api = tracesApi();
    // The field takes no typing before the settings are read, so there is nothing to lose here.
    if (!api || !settings) return;
    const leave = isHttp && allow;
    if (url.trim() === settings.uploadUrl && leave === (settings.uploadAllowPlainHttp === true)) { edited.current = false; return; }
    let r: Awaited<ReturnType<typeof api.setSettings>>;
    try {
      r = await api.setSettings({ uploadUrl: url.trim(), uploadAllowPlainHttp: leave });
    } catch (e) {
      setSaveError(`not saved: ${said('saving the address', e)}. Enter tries again, Escape goes back.`);
      return;
    }
    // Main's refusal says why in its own words (a public address over plain http; on an address emptied or changed
    // under a standing consent, "sharing stopped at once, and the address was not saved"); the address stays as typed,
    // and the settings are read again, so the switch shows sharing stopped.
    if (!r.ok) { setSaveError(r.error); void read(); return; }
    edited.current = false;
    setSaveError(null);
    setSettings(r.settings);
    setUrl(r.settings.uploadUrl);
    // A change that takes from sharing applies at once and may answer ok with `unsaved` (the Audit's I-5 on PR 599).
    setAnswerUnsaved(r.unsaved ?? null);
    void read();
  };

  /** The share switch: on gives the consent (training stays off), off takes it back at once, training with it. */
  const toggleShare = async () => {
    const api = tracesApi();
    if (!api) return;
    const wasOn = !!state?.consentAt;
    setSwitchBusy(true);
    setSwitchError(null);
    try {
      if (wasOn) {
        const r = await api.stopSharing();
        setState(r.state);
        setAnswerTrainingNote(null);
        setTrainingError(null);
      } else {
        const r = await api.giveUploadConsent();
        if (r.ok) setAnswerTrainingNote(r.trainingNote ?? null); else setSwitchError(r.error);
      }
    } catch (e) {
      // Main can throw before the consent is saved (a full disk): said under the switch, never an unhandled rejection
      // (the Audit's L1 on #599). Nothing is sent without a saved consent.
      setSwitchError(said(wasOn ? 'stopping the sharing' : 'turning sharing on', e));
    } finally {
      setSwitchBusy(false);
      void read();
    }
  };

  /** The training switch: its own yes, or its no, which main sends to the back-office for every session shared. */
  const toggleTraining = async () => {
    const api = tracesApi();
    if (!api) return;
    const wasOn = !!state?.trainingConsentAt;
    setTrainingBusy(true);
    setTrainingError(null);
    try {
      const r = await api.setTrainingConsent(!wasOn);
      if (r.ok) setState(r.state); else setTrainingError(r.error);
    } catch (e) {
      setTrainingError(said(wasOn ? 'withdrawing training' : 'allowing training', e));
    } finally {
      setTrainingBusy(false);
      void read();
    }
  };

  const deleteAll = async () => {
    const api = tracesApi();
    if (!api) return;
    setDeleting(false);
    setDeleted(null);
    setInProgress(true);
    let r: Awaited<ReturnType<typeof api.deleteEverywhere>>;
    try {
      r = await api.deleteEverywhere();
    } catch (e) {
      // Main can throw before the back-office is asked (a full disk): said, never an unhandled rejection.
      r = { ok: false, error: said('deleting', e) };
    } finally {
      setInProgress(false);
    }
    // The back-office's reason may end with its own period: the sentence ends once.
    setDeleted(r.ok
      ? { word: `the back-office deleted ${r.deleted ?? 'every'} session${r.deleted === 1 ? '' : 's'} · sharing is off`, tone: 'running' }
      : { word: `not deleted: ${reasonOf(r.error)}. Nothing was forgotten; try again.`, tone: 'error' });
    void read();
  };

  const giveUp = async () => {
    const api = tracesApi();
    if (!api) return;
    setGivingUp(false);
    setGiveUpError(null);
    setGiveUpUnfinished(null);
    try {
      const r = await api.abandonDeletion();
      if (r.ok) setState(r.state); else setGiveUpError(reasonOf(r.error));
    } catch (e) {
      // Main forgets the install first, then resets what was sent: a failure after the first step leaves the deletion
      // given up. What is true is read from main, never assumed (QA's re-check of #599).
      const reason = said('giving up the deletion', e);
      const after = await api.uploadState().catch(() => null);
      if (after && !after.deletionOwed) { setState(after); setGiveUpUnfinished(reason); } else setGiveUpError(reason);
    }
    void read();
  };

  /** A deletion cleared by itself stays said until the window acknowledges it. */
  const ackCleared = async () => {
    try {
      await tracesApi()?.ackDeletionCleared();
      setAckError(null);
    } catch (e) {
      setAckError(said('acknowledging the cleared deletion', e));
    }
    void read();
  };

  if (error) return <Unread text="could not read the upload's settings:" detail={error} onRetry={() => { void read(); }} />;

  const address = settings?.uploadUrl ?? '';
  /** A deletion asked for and not confirmed: sharing stays off; delete again, or give it up. */
  const owed = !!(settings?.uploadDeletionOwed || state?.deletionOwed);
  /** The consent the uploader acts on (uploadState.consentAt: the settings' and its file's), never the settings' alone. */
  const on = !!state?.consentAt;
  /** Main's note while a change it holds is not written yet (its answer's, or the upload state's). */
  const unsavedWord = state?.unsaved ?? answerUnsaved;
  /** Training's own note: its yes, or its no, could not be saved (main's words). */
  const trainingNote = state?.trainingNote ?? answerTrainingNote;
  /** Training allowed, as main holds it: never while sharing is off. */
  const trainingOn = on && !!state?.trainingConsentAt;
  /** The switch can be turned on only where main would take it: an address, and no deletion owed. */
  const canTurnOn = !!address && !owed;
  // Each switch says all it does, in the owner's words of 17/12, word for word.
  const line = on ? SHARE_ON
    : !address ? 'Off. Set the back-office address first.'
      : owed ? 'Off until the back-office confirms the deletion, or you give it up.'
        : SHARE_OFF;
  const trainingLine = !on ? TRAINING_NEEDS : trainingOn ? TRAINING_ON : TRAINING_OFF;
  const status = state && address && (on || state.sentSessions > 0 || state.deletionOwed) ? stateWord(state, settings?.uploadDeletedAt) : null;
  /** Nothing uploaded since the last deletion. */
  const sentSince = state ? nothingSentSince(state, settings?.uploadDeletedAt) : false;
  /** The latest deletion was taken by Tars at a start, not asked by the user. */
  const byStart = (state?.deletionBy ?? settings?.uploadDeletionBy) === 'start';
  const unsaved = unsavedWord
    ? <div data-upload-unsaved><StateLine wrap word={unsavedWord} tone="waiting" /></div>
    : null;

  return (
    <div className="flex flex-col gap-2.5 flex-1 min-h-0 overflow-y-auto">
      <div className="grid grid-cols-2 gap-2.5 items-start">
        <div className="flex flex-col gap-2.5 min-w-0">
          <Box name="Share traces" caption="SHARE TRACES">
            <Row className="space-y-1.5 py-2.5" data-share>
              <div className="flex items-center gap-4">
                <div className="min-w-0 flex-1">
                  <p className="text-[12.5px] text-foreground">Share traces</p>
                  <p data-share-words className="mt-0.5 text-[11.5px] leading-tight text-text-secondary">{line}</p>
                </div>
                <Toggle label="Share traces" enabled={on} disabled={!settings || !state || switchBusy || (!on && !canTurnOn)} onChange={() => { void toggleShare(); }} />
              </div>
              {switchError && <div data-share-error><StateLine wrap word={switchError} tone="error" /></div>}
              {unsaved}
              {status && <div data-upload-status><StateLine word={status.word} tone={status.tone} /></div>}
              {status && byStart && sentSince && !state?.deletionOwed && (
                <p data-deletion-by-start className="text-[11px] leading-snug text-muted-foreground">{TAKEN_AT_START}</p>
              )}
            </Row>
            <Row className="space-y-1.5 py-2.5" data-training>
              <div className="flex items-center gap-4">
                <div className="min-w-0 flex-1">
                  <p className="text-[12.5px] text-foreground">Allow training on shared traces</p>
                  <p data-training-words className="mt-0.5 text-[11.5px] leading-tight text-text-secondary">{trainingLine}</p>
                </div>
                <Toggle label="Allow training on shared traces" enabled={trainingOn} disabled={!on || !state || switchBusy || trainingBusy} onChange={() => { void toggleTraining(); }} />
              </div>
              {trainingError && <div data-training-error><StateLine wrap word={trainingError} tone="error" /></div>}
              {trainingNote && <div data-training-note><StateLine wrap word={trainingNote} tone="waiting" /></div>}
            </Row>
            <Row className="flex items-center gap-4 py-2.5">
              <p className="flex-1 min-w-0 text-[12.5px] text-foreground">Back-office address</p>
              <Input aria-label="Back-office address" mono width="control" value={url} error={!!saveError}
                disabled={!settings} placeholder={settings ? 'https://traces.example.com' : 'reading the settings'}
                onChange={e => { edited.current = true; setUrl(e.target.value); setSaveError(null); }}
                onBlur={() => { void saveUrl(); }}
                onKeyDown={e => {
                  if (e.key === 'Enter') void saveUrl();
                  if (e.key === 'Escape' && settings) {
                    edited.current = false;
                    setUrl(settings.uploadUrl);
                    setPlainHttp(settings.uploadAllowPlainHttp === true);
                    setSaveError(null);
                  }
                }} />
            </Row>
            {isHttp && (
              <Row className="space-y-1.5 py-2.5" data-plain-http>
                <div className="flex items-center gap-3">
                  <div className="min-w-0 flex-1">
                    <p className="text-[12.5px] text-foreground">Allow plain http to the back-office</p>
                    <p className="mt-0.5 text-[11px] leading-tight text-muted-foreground">Unencrypted: only on a network you trust. A private address needs no leave.</p>
                  </div>
                  <Toggle label="Allow plain http to the back-office" enabled={plainHttp} onChange={() => { const next = !plainHttp; edited.current = true; setPlainHttp(next); void saveUrl(next); }} />
                </div>
                {plainHttp && settings?.uploadAllowPlainHttp && <StateLine word="allowed by you: unencrypted" tone="waiting" />}
              </Row>
            )}
            {saveError && <Row><div data-backoffice-error><StateLine word={saveError} tone="error" /></div></Row>}
          </Box>
        </div>

        <div className="flex flex-col gap-2.5 min-w-0">
          {state?.deletionCleared && (
            <Box name="Deletion cleared" caption="DELETION CLEARED">
              <div className="px-4 pb-3 space-y-2" data-deletion-cleared>
                {/* Said when Tars no longer holds the install a deletion waited on: the back-office never confirmed it. */}
                <StateLine word="Tars forgot this install; the back-office never confirmed the deletion it waited for" tone="waiting" />
                <p className="text-[11.5px] leading-relaxed text-text-secondary">What this install sent may still be on the back-office: ask whoever runs it to delete it.</p>
                {ackError && <StateLine word={`not acknowledged: ${ackError}. OK tries again.`} tone="error" />}
                <Button size="sm" onClick={() => { void ackCleared(); }}>OK</Button>
              </div>
            </Box>
          )}
          <Box name="Delete everything this Tars sent" caption="DELETE EVERYTHING THIS TARS SENT">
            <div className="px-4 pb-3 space-y-2.5">
              <p className="text-[11.5px] leading-relaxed text-text-secondary">
                The back-office deletes every session this install sent, and sharing turns off. Traces on this computer stay.
              </p>
              {inProgress && <StateLine word="stopping the upload under way, then asking the back-office to delete" tone="waiting" />}
              {deleted && !inProgress && <StateLine word={deleted.word} tone={deleted.tone} />}
              {owed && !inProgress && <StateLine word={`not confirmed yet${state?.lastError ? `: ${state.lastError}` : ''}. Nothing new is sent meanwhile.`} tone="waiting" />}
              {/* An owed deletion Tars took at a start (deletionBy 'start', the Audit's I-3 on PR 599), said as such; one
                  the user asked needs no word more. */}
              {owed && !inProgress && byStart && (
                <p data-deletion-owed-why className="text-[11px] leading-snug text-muted-foreground">{TAKEN_AT_START}</p>
              )}
              {giveUpError && <StateLine word={`not given up: ${giveUpError}`} tone="error" />}
              {giveUpUnfinished && <StateLine word={`given up, though Tars could not finish: ${giveUpUnfinished}`} tone="waiting" />}
              <div className="flex items-center gap-2">
                <Button size="sm" variant="danger" disabled={!address || inProgress} onClick={() => setDeleting(true)}>{inProgress ? 'deleting' : owed ? 'Delete again' : 'Delete everything this Tars sent'}</Button>
                {owed && !inProgress && <Button size="sm" variant="ghost" onClick={() => { setGiveUpError(null); setGiveUpUnfinished(null); setGivingUp(true); }}>Give up this deletion</Button>}
              </div>
            </div>
          </Box>
        </div>
      </div>

      {deleting && (
        <DialogShell
          onClose={() => setDeleting(false)}
          width={560}
          title="Delete everything this Tars sent?"
          subtitle={`The back-office at ${address} deletes the ${state?.sentSessions ?? 0} sessions this install sent, and sharing turns off. Traces on this computer stay.`}
          footerRight={<>
            <Button onClick={() => setDeleting(false)}>Cancel</Button>
            <Button variant="danger" onClick={() => { void deleteAll(); }}>Delete everything</Button>
          </>}
        />
      )}

      {givingUp && (
        <DialogShell
          onClose={() => setGivingUp(false)}
          width={560}
          title="Give up this deletion?"
          subtitle="What you shared may still be there. Tars stops trying to delete it, and still never sends what was recorded before the deletion."
          footerRight={<>
            <Button onClick={() => setGivingUp(false)}>Keep trying</Button>
            <Button variant="danger" onClick={() => { void giveUp(); }}>Give up the deletion</Button>
          </>}
        />
      )}
    </div>
  );
}

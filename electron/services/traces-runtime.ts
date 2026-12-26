import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { randomBytes, timingSafeEqual } from 'crypto';
import { API_TOKEN_FILE, APP_SETTINGS_FILE, BRIDGE_TOKEN_FILE, DATA_DIR, ENDPOINT_PROXY_PORT, TRACES_UPLOAD_URL, privatePath } from '../constants';
import type { AgentStatus, AppSettings, InferenceEndpoint, TraceSettings } from '../types';
import { jsonObject, readKeptFile } from '../utils/kept-file';
import { describeSecretFileError, writeSecretFileSync } from '../utils/secret-file';
import { hasOrchestratorPowers } from '../core/agent-role';
import { ModelServersNotReady, notApprovedWords, notReadyWords, settingsUnreadWords } from '../core/model-servers';
import { isQuitting } from '../core/quit-state';
import { enableTestFreeSpace, freeSpace } from '../core/disk-space';
import { safeGit } from '../utils/safe-git';
import { updateSharedJsonSync } from '../utils/shared-file';
import { readRegularText } from '../utils/regular-file';
import { endpointProxySettled, isEndpointProxyListening, startEndpointProxy, stopEndpointProxy, type HoldEvent, type ProxySession } from './endpoint-proxy';
import { endpointLaunchFor, piModelsWithEndpoint, type EndpointLaunch } from './endpoint-harness';
import { ENDPOINT_HARNESSES, endpointTarget, ensureDropFolder, transportOf } from './inference-endpoints';
import {
  CORRECTION_WINDOW_MS, boundOutcomeTasks, type InterventionDuring, type InterventionEvent, type RequestCancel, type TraceEvent,
  type TraceStart, type TraceTask, type TurnAuthor, type WireRecord,
} from './trace-store';
import { openTraceDb, removeLeftOut as removeLeftOutOf, whenAnswered, type LeftOutRemoval, type TraceDb } from './trace-db';
import type { LeftOutKept, WouldDelete } from './trace-db-local';
import { keepingAll, limitsOf, ownLimits, savedLimits, widest, type OwnLimits, type TraceLimits } from './trace-limits';
import { RecordingPause, TRACES_MIN_FREE_BYTES, TRACES_RESUME_FREE_BYTES, recordingNotice, type RecordingMoment, type RecordingState } from './recording-pause';
import { InterruptKeys, interruptKeyOf, type InterruptKey } from '../core/interrupt-keys';
import { setTerminalResumesSink, takeSessionStart, takeTerminalResumes } from '../core/session-start';
import { hashedFiles, injectedEntry, instructionFilesOf, setOpenSessionSink, startContextOf, takePromptInjections, withInjected, type Injected, type StartContextFile, type StartPlaces } from './start-context';
import type { OneTaskQueue, QueueEvent } from '../core/one-task';
import { liveTaskLedger } from './task-ledger';
import { chooseGh, prStatesOfProjects, type PrState } from './github-watch';
import { closedModel, requestDecision, sessionRequestsTraced, traceDecision, type ListRules, type TraceCode, type TraceGateInput } from './trace-gate';
import { carriesHistory, parseRequest, parseResponse, type Surface } from './trace-wire';
import { RecordingSwitch } from './recording-switch';
import { clearRequestInFlight, noteRequestInFlight, requestInFlightCount } from './endpoint-activity';
import { machineFacts, nodeEnvironmentIo, sessionEnvironment, type MachineFacts } from './session-environment';
import { harnessVersions } from './harness-version';
import { readHarnessCompactions } from './harness-compactions';
import { codexHome } from '../providers/codex-cli';
import { probeVersion } from '../core/version-probe';
import { buildFullPath } from '../utils/path-builder';
import { cliPathDirs } from '../utils/cli-path-dirs';
import { projectEnvValues, type ScrubContext } from './trace-scrub';
import { cachedPersonNames, preparePersonNames } from './trace-person-names';
import { ShareStateLog, TraceUploader, type UploadPayload } from './trace-upload';
import type { ToolCallPart } from './tool-calls';
import { ENDED_GRACE_MS, HarnessToolLogs, type FollowedSession } from './harness-tool-logs';
import { WorkspaceRecorder } from './turn-workspace';
import { retentionLog } from './agent-tmp';
import { ciVerdicts, recordVerdict, relinkSession, type VerdictCaller, type VerdictInput } from './gate-verdicts';
import { SECRET_FIELDS, keysKeptAfter, loadSettingsWithSecrets, withKeptKeys } from './settings-secrets';
import { routeUnknown } from './own-key-route';
import { approvalsNotHeldAtBoot } from './endpoint-approvals';

/**
 * The running side of inference endpoints and native traces: wires the proxy, the per-terminal
 * sessions, the trace store, the holds the window shows, authorship and the reader token to the rest of Tars.
 *
 * - **A session per terminal.** When an agent on an endpoint gets a terminal (core/agent-pty.ts), a token and a
 *   trace id are minted for it, in memory only, and the token goes into the variables its harness reads it from
 *   (endpoint-harness.ts). The token dies with the terminal. Whether the session is traced is decided then
 *   (trace-gate.ts), from the settings as they are at that spawn, and read again at each write: recording turned off
 *   holds at once, for a session already open too (recordingSettingsChanged). A conversation that lived meanwhile is
 *   not recorded, until a new one begins (recording-switch.ts).
 * - **Authorship.** What Tars types into an agent's terminal (core/pty-manager.ts writeProgrammaticInput), and from
 *   whom, is noted in the store for a traced agent: an agent's words, a channel's, the user's, Tars's own. An agent
 *   that is not an open harness on an endpoint is a closed model: its words make the session `mixed`.
 * - **A session's environment.** A traced session keeps the harness's exact version (read from the binary Tars
 *   launched, harness-version.ts), the machine and the system it ran on with Tars's version, the locale and the time
 *   zone (session-environment.ts), the sleeps, wakes and changes of power during it, and on each request the traced
 *   sessions live on this computer when it was sent.
 * - **The store's thread.** The store lives on a thread of its own (trace-db.ts): what is asked of it here goes as one
 *   message (`ask`), in order, and its answer comes later. Nothing on this thread waits for it, or opens its file.
 * - **The reader token** (`~/.tars-private/traces-reader-token`, 0600) opens `GET /api/traces/*` and nothing else,
 *   like a Hermes gateway's secret opens its own route (services/hermes-gateways.ts).
 */

export const TRACES_DB_FILE = path.join(DATA_DIR, 'traces', 'traces.db');
export const TRACES_READER_TOKEN_FILE = privatePath('traces-reader-token');
export const PROXY_BASE = `http://127.0.0.1:${ENDPOINT_PROXY_PORT}/v1`;

export interface TracesDeps {
  getSettings(): AppSettings;
  /** Holds the settings in memory, where the uploader, the proxy and the window read them. */
  setSettings(settings: AppSettings): void;
  /** Writes the settings to disk, or throws saying why (settings-on-disk.ts write). */
  writeSettings(settings: AppSettings): void;
  /** Why the settings held are not the file's (settings-on-disk.ts): nobody may read it now, or it holds no settings. */
  unreadSettings?(): 'refused' | 'damaged' | undefined;
  getAgent(id: string): AgentStatus | undefined;
  /** Tells the window: 'traces:changed', 'endpoints:waiting', 'endpoints:changed'. */
  emit(channel: string, payload?: unknown): void;
  /** Recording stopped for the disk's free space, or is back: told by recording-pause.ts tellRecording. */
  onRecording?(state: RecordingState, moment?: RecordingMoment): void;
  /** Tars's version, sent when the install registers with a back-office, and kept with each traced session. */
  clientVersion?: string;
  /**
   * The binary an agent's terminal starts (its own CLI path, else its provider's): the harness whose exact version a
   * traced session keeps (harness-version.ts). From main.ts, since the providers import this module.
   */
  launchedBinary?(agent: AgentStatus): string;
  /** Electron's powerMonitor: sleep, wake, battery and mains power, stamped on every traced session open then. */
  power?: PowerSource;
  /** The system's own version (Electron's process.getSystemVersion: macOS 15.7.2, not Darwin's 24.6.0). */
  systemVersion?(): string;
  /** The system's language and region (Electron's app.getSystemLocale). */
  locale?(): string;
  /** A packaged build (app.isPackaged): an E2E's stand-in gh is never taken there (github-watch.ts testGhOf). */
  packaged?: boolean;
  /**
   * The agents' queue (core/one-task.ts oneTaskQueue): a task's queue times, and what the queue tells a traced
   * session. Handed in rather than imported, so this module stays clear of the provider registry the queue's module
   * loads: a require cycle (a provider loads this module) that types cannot see and that fails at runtime.
   */
  queue?: Pick<OneTaskQueue, 'lookup' | 'busyRun' | 'onEvent'>;
  /**
   * The sweep's place in the safe-start record (run-state.ts): whether this launch skips it, said once by `skipped`,
   * and each sweep's begin and end, the hourly ones too.
   */
  startupSweep?: { skip: boolean; begin: () => void; end: () => void; skipped: () => void };
}

export interface PowerSource {
  on(event: string, listener: () => void): unknown;
  removeListener(event: string, listener: () => void): unknown;
  isOnBatteryPower(): boolean;
}

let deps: TracesDeps | null = null;
let store: TraceDb | null = null;
let sweepTimer: NodeJS.Timeout | null = null;
let changedTimer: NodeJS.Timeout | null = null;
let readerLastUsedAt: string | undefined;
let uploader: TraceUploader | null = null;
/** Why Settings had no share state, in ~/.tars/logs/traces.log (moved to .1 past 256 KB). What a quit cuts is no failure. */
const shareLog = new ShareStateLog((line) => { if (!isQuitting()) retentionLog(line, path.join(DATA_DIR, 'logs', 'traces.log')); });
let uploadTimer: NodeJS.Timeout | null = null;
let uploadSoon: NodeJS.Timeout | null = null;
export const TRACES_INSTALL_FILE = privatePath('traces-install.json');

/** When recording stopped for the disk's free space, while it is stopped (recording-pause.ts). */
export const RECORDING_STOPPED_FILE = path.join(DATA_DIR, 'traces', 'recording-stopped.json');
let pause: RecordingPause | null = null;
let pauseTimer: NodeJS.Timeout | null = null;

/** Whether a session may be written now, as the disk is: read at each write, and every 30 seconds with none. */
export function traceRecordingAllowed(): boolean {
  return pause?.allowed() ?? true;
}

export function traceRecordingState(): RecordingState {
  traceRecordingAllowed();
  return pause?.state() ?? { paused: false, freeBytes: null, floorBytes: TRACES_MIN_FREE_BYTES, resumeBytes: TRACES_RESUME_FREE_BYTES };
}

/** The gap, marked in each session open at its start and at its end, then told. */
function recordingChanged(state: RecordingState, moment?: RecordingMoment): void {
  if (moment) {
    const { title, body } = recordingNotice(state, moment);
    console.warn(`[traces] ${title}: ${body}`);
    for (const s of sessions.values()) if (recorded(s)) markGap(s.traceId, moment.kind === 'paused' ? 'recording-stopped' : 'recording-resumed', moment.at);
  }
  deps?.onRecording?.(state, moment);
}

/** A few bytes, written under the floor too. */
function markGap(traceId: string, kind: 'recording-stopped' | 'recording-resumed', at: number): void {
  ask(`the gap in ${traceId} was not marked`, () => traceStore().addEvent(traceId, { at, kind }), () => changed());
}

/**
 * The consent to upload, in a file of its own beside the install, in the private folder no agent is handed: it holds
 * the time the consent was given, and the consent stands only while this file and the settings say the same time.
 * A withdrawal must hold on a disk main cannot write, and measured on macOS 26 (APFS) a full volume refuses a write, a
 * rename and even a truncate (ENOSPC) but takes an unlink, while a folder that may not be written refuses an unlink
 * and a rename (EACCES) but takes a truncate. So a withdrawal unlinks this file, or else truncates it, and a start
 * whose settings still say consent with no such file, a partial one or another time has none: it fails closed.
 *
 * A file that is there and that nobody can read now says neither yes nor no (utils/kept-file.ts): nothing is sent
 * while it lasts, and nothing is taken back, written or deleted. It is read again, and sending goes on once it reads.
 */
export const TRACES_CONSENT_FILE = privatePath('traces-upload-consent');

/**
 * The window's words for settings main could not write: the reason, and what that left (`then`, else that nothing
 * changed). A save whose keys could not be put back as they were says so, since they load at the next start (the
 * Audit's I-2 at 965cfced0).
 */
export function settingsNotWritten(err: unknown, then?: string): string {
  const left = keysKeptAfter(err)
    ? `the keys you set were kept and load at the next start, and the rest was not saved${then ? `; ${then}` : ''}`
    : then ?? 'nothing was changed';
  return `Tars could not save the settings (${describeSecretFileError(err)}): ${left}.`;
}

/** Writes the consent's file, before the settings say it. Throws when it cannot. */
export function recordConsent(at: string): void {
  fs.mkdirSync(path.dirname(TRACES_CONSENT_FILE), { recursive: true, mode: 0o700 });
  fs.writeFileSync(TRACES_CONSENT_FILE, at, { mode: 0o600 });
}

/** Said in place of the share line, and to whoever turns sharing on meanwhile. */
const SETTINGS_NOT_READ = 'Tars cannot read your settings: nothing is shared for now.';

/**
 * The consent given at `at`: its own file first, then the settings (`save`, which says why it could not write them).
 * Refused before either is written while the settings or the consent cannot be read: the settings may name the time the
 * file holds, and a file with another time is taken for a deletion once they are back (reconcileConsent). When the
 * settings cannot be written, the file holds again what it held. One that stands is given already.
 */
export function giveConsent(at: string, save: () => string | null): { ok: true; at: string } | { ok: false; error: string } {
  if (deps?.unreadSettings?.()) return { ok: false, error: SETTINGS_NOT_READ };
  const stands = uploadConsentAt();
  if (stands) return { ok: true, at: stands };
  const held = readKeptFile(TRACES_CONSENT_FILE, (text) => text);
  if (held.is === 'unreadable') return { ok: false, error: `Tars cannot read your consent to share (${held.why}): nothing was changed.` };
  let error: string | null;
  try {
    recordConsent(at);
    error = save();
  } catch (err) {
    console.error('[traces] consent not written:', err);
    error = settingsNotWritten(err);
  }
  if (error === null) return { ok: true, at };
  try {
    if (held.is === 'read') recordConsent(held.value);
    else dropConsentFile();
  } catch (err) {
    console.error(`[traces] the consent's file could not be put back as it was: ${describeSecretFileError(err)}`);
  }
  return { ok: false, error };
}

/**
 * A file of the private folder gone, or emptied, which reads as nothing: a full volume takes the unlink, and a folder
 * that may not be written takes the truncate. Null once one holds, else the reason, which the log says too.
 */
function dropPrivateFile(file: string, what: string): string | null {
  try {
    fs.unlinkSync(file);
    return null;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return null;
  }
  try {
    fs.truncateSync(file, 0);
    return null;
  } catch (err) {
    const reason = describeSecretFileError(err);
    console.error(`[traces] ${what} could be neither removed nor emptied: ${reason}`);
    return reason;
  }
}

/** The consent's file gone or emptied: true when it no longer says any consent. */
export function dropConsentFile(): boolean {
  return dropPrivateFile(TRACES_CONSENT_FILE, "the consent's file") === null;
}

/** What the consent's file says of the settings' consent: it holds the very same time, it does not, or it cannot be read. */
function consentOf(settings: AppSettings | undefined): { is: 'stands' | 'none' } | { is: 'unread'; why: string } {
  const at = traceSettingsOf(settings).uploadConsentAt;
  if (!at) return { is: 'none' };
  const found = readKeptFile(TRACES_CONSENT_FILE, (text) => text);
  if (found.is === 'unreadable') return { is: 'unread', why: found.why };
  return { is: found.is === 'read' && found.value === at ? 'stands' : 'none' };
}

/** Whether the settings' consent stands: its file holds the very same time. */
export function consentStands(settings: AppSettings | undefined): boolean {
  return consentOf(settings).is === 'stands';
}

/** The start could not read the consent: what it settles first (settleTraceSettings) is still to do, and nothing goes. */
let unsettled = false;
let settleAgain: NodeJS.Timeout | null = null;
const SETTLE_AGAIN_MS = 5_000;

/** The consent the uploader acts on: the settings' in memory, and only while it stands. */
export function uploadConsentAt(): string | undefined {
  const settings = deps?.getSettings();
  return !unsettled && consentStands(settings) ? traceSettingsOf(settings).uploadConsentAt : undefined;
}

/**
 * Training ("May be used to train models") follows the one share switch (the owner's decision of 01/12): on with it
 * by default (his ruling of 11/11), off with it. This is its value before the switch was ever turned (trace feature
 * A5).
 */
export const TRAINING_DEFAULT = true;

/**
 * Training as the share switch last set it, in a file of its own in the private folder (0600), beside the consent's:
 * no agent is handed it, and no save of the settings (the window's generic one, or an agent writing
 * app-settings.json) reaches it. Only the switch writes it: on when sharing is given (`traces:giveUploadConsent`),
 * off when it is taken back (withdrawUploadConsent). `owed`: a change the back-office has not taken yet, which a
 * restart finds and sends. No file: never turned, the default. A file that cannot be read as one: off (fails closed).
 */
export const TRACES_TRAINING_FILE = privatePath('traces-training.json');

/**
 * The sessions that may be used to train models, in the private folder (`{ ids }`, 0600): those Tars opened while
 * training was on, each taken off when the switch goes off while it runs. Trainable is a positive, private fact (the
 * Audit's M1 on #690, the orchestrator's ruling): a session is trainable only when it is on this list and its stamp
 * says yes (trace-store.ts summaryOf), so an agent, which is handed the store under ~/.tars, can neither turn a "no"
 * back into a yes nor copy a session under a new id. Read once per run, then held in memory, which is the truth for
 * the run; a change is written at once, and again every minute until a write holds. A list that cannot be read is set
 * aside and a new one started: none of the sessions before it is trainable, and the window is told. Pruned on the
 * sweep, with the sessions it names.
 */
export const TRACES_TRAINING_ALLOWED_FILE = privatePath('traces-training-allowed.json');

let allowed: Set<string> | undefined;
let allowedDirty = false;
let allowedRetry: NodeJS.Timeout | null = null;
let allowedNote: string | undefined;
let unreadableNote: string | undefined;
/** Sessions running at an off that the store could not mark: said to the window (they left the list all the same). */
let markNote: string | undefined;

function loadAllowed(): Set<string> {
  if (allowed) return allowed;
  let raw: string;
  try {
    raw = fs.readFileSync(TRACES_TRAINING_ALLOWED_FILE, 'utf8');
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return (allowed = new Set());
    return restartAllowed(describeSecretFileError(err));
  }
  try {
    const j = JSON.parse(raw) as { ids?: unknown };
    if (Array.isArray(j.ids) && j.ids.every(x => typeof x === 'string')) return (allowed = new Set(j.ids as string[]));
  } catch { /* below */ }
  return restartAllowed('it is not a list of ids');
}

/** An unreadable list set aside, and a new one started: no session from before counts as trainable. */
function restartAllowed(reason: string): Set<string> {
  const aside = `${TRACES_TRAINING_ALLOWED_FILE}.unreadable-${Date.now()}`;
  let where = `set aside as ${path.basename(aside)}`;
  try {
    fs.renameSync(TRACES_TRAINING_ALLOWED_FILE, aside);
  } catch (err) {
    where = `left where it is (it could not be moved: ${describeSecretFileError(err)})`;
  }
  unreadableNote = `The list of sessions that may be used to train models could not be read (${reason}): it was ${where}, a new one was started, and no session recorded before now counts as trainable.`;
  console.error(`[traces] ${unreadableNote}`);
  allowed = new Set();
  allowedDirty = true;
  persistAllowed();
  return allowed;
}

/** Whether a session is on the private list of trainable sessions: the store's rule beside its stamp. */
export function sessionTrainable(traceId: string): boolean {
  return loadAllowed().has(traceId);
}

function persistAllowed(): boolean {
  if (!allowedDirty || !allowed) return true;
  // The store's thread reads by this list: it has the change before anything asked of it from now on.
  if (store) ask('the list of trainable sessions did not reach the store', () => store!.setTrainable([...allowed!]));
  try {
    fs.mkdirSync(path.dirname(TRACES_TRAINING_ALLOWED_FILE), { recursive: true, mode: 0o700 });
    writeSecretFileSync(TRACES_TRAINING_ALLOWED_FILE, `${JSON.stringify({ ids: [...allowed] })}\n`);
    allowedDirty = false;
    allowedNote = undefined;
    if (allowedRetry) { clearTimeout(allowedRetry); allowedRetry = null; }
    return true;
  } catch (err) {
    allowedNote = `The list of sessions that may be used to train models holds for this run, but Tars could not save it (${describeSecretFileError(err)}): it tries again every minute.`;
    console.error(`[traces] ${allowedNote}`);
    if (!allowedRetry) {
      allowedRetry = setTimeout(() => { allowedRetry = null; persistAllowed(); }, 60_000);
      allowedRetry.unref?.();
    }
    return false;
  }
}

function allowSession(traceId: string): void {
  const a = loadAllowed();
  if (a.has(traceId)) return;
  a.add(traceId);
  allowedDirty = true;
  persistAllowed();
}

function disallowSessions(ids: string[]): void {
  const a = loadAllowed();
  let changed = false;
  for (const id of ids) if (a.delete(id)) changed = true;
  if (!changed) return;
  allowedDirty = true;
  persistAllowed();
}

/** The list keeps only the sessions the store still holds. */
function pruneAllowed(): void {
  const a = loadAllowed();
  if (a.size === 0) return;
  ask('the list of trainable sessions was not pruned', () => traceStore().missing([...a]), (gone) => { if (gone.length) disallowSessions(gone); });
}

/** An off the disk did not take yet: it holds in memory (a revoke applies at once), and is written again every minute. */
let heldTraining: { value: boolean; owed: boolean } | undefined;
let trainingRetry: NodeJS.Timeout | null = null;
let trainingUnsaved: string | undefined;
let trainingSoon: NodeJS.Timeout | null = null;

/** The switch as it stands, and whether its value is owed to the back-office. */
export function readTraining(): { value: boolean; owed: boolean } {
  if (heldTraining) return { ...heldTraining };
  let raw: string;
  try {
    raw = fs.readFileSync(TRACES_TRAINING_FILE, 'utf8');
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === 'ENOENT' ? { value: TRAINING_DEFAULT, owed: false } : { value: false, owed: false };
  }
  try {
    const t = JSON.parse(raw) as { training?: unknown; owed?: unknown };
    if (typeof t.training === 'boolean') return { value: t.training, owed: t.owed === true };
  } catch { /* below */ }
  return { value: false, owed: false };
}

function writeTraining(t: { value: boolean; owed: boolean }): void {
  fs.mkdirSync(path.dirname(TRACES_TRAINING_FILE), { recursive: true, mode: 0o700 });
  writeSecretFileSync(TRACES_TRAINING_FILE, `${JSON.stringify({ training: t.value, owed: t.owed, at: new Date().toISOString() })}\n`);
}

/** A held off written, or tried again in a minute; the window told while it does not hold. True once written. */
function persistHeldTraining(): boolean {
  if (!heldTraining) return true;
  try {
    writeTraining(heldTraining);
    heldTraining = undefined;
    trainingUnsaved = undefined;
    if (trainingRetry) { clearTimeout(trainingRetry); trainingRetry = null; }
    deps?.emit('traces:changed');
    return true;
  } catch (err) {
    trainingUnsaved = `Training is off for this run, but Tars could not save it (${describeSecretFileError(err)}): it tries again every minute, and a restart before it holds would read the switch as it was.`;
    console.error(`[traces] ${trainingUnsaved}`);
    if (!trainingRetry) {
      trainingRetry = setTimeout(() => { trainingRetry = null; persistHeldTraining(); }, 60_000);
      trainingRetry.unref?.();
    }
    return false;
  }
}

/** A pass soon after a change, sharing on or off: the back-office learns it in seconds, not at the 5-minute pass. */
function trainingPassSoon(): void {
  if (trainingSoon) clearTimeout(trainingSoon);
  trainingSoon = setTimeout(() => { trainingSoon = null; trainingPass(); }, 2_000);
  trainingSoon.unref?.();
}

/** That pass: one running already (busy) is waited out, and this one runs 2 s after, not at the 5-minute pass. */
function trainingPass(): void {
  const t = traceSettingsOf(deps?.getSettings());
  if (!t.uploadUrl || (!uploadConsentAt() && !readTraining().owed)) return;
  traceUploader().runOnce()
    .then((r) => {
      if (r.skipped === 'busy') trainingPassSoon();
      else if (r.sent || r.failed) deps?.emit('traces:changed');
    })
    .catch((err) => { console.error(`[traces] an upload pass failed: ${describeSecretFileError(err)}`); });
}

/**
 * Training set by the share switch, and by it alone. Off is a revoke: it applies at once (every session running now
 * is false for good, and so is any opened from now), then is written, held in memory until a write holds. On is a
 * grant: written first, and nothing changes when it cannot be. Either way the new value is owed to the back-office,
 * where the install's value covers the sessions already sent.
 */
export function setTraining(value: boolean): { ok: true; unsaved?: string } | { ok: false; error: string } {
  const now = readTraining();
  if (now.value === value) return { ok: true, ...trainingNotes() };
  const next = { value, owed: true };
  if (!value) {
    heldTraining = next;
    const running = [...sessions.values()].filter(s => s.traced).map(s => s.traceId);
    // Off the private list of trainable sessions first, which no agent reaches, then stamped no in the store.
    disallowSessions(running);
    markNote = undefined;
    if (running.length) {
      ask('', () => traceStore().denyTraining(running), undefined, (err) => {
        markNote = `The sessions running now could not be marked off in the trace store (${describeSecretFileError(err)}): their "no" is kept in the private folder, so none leaves as trainable.`;
        console.error(`[traces] ${markNote}`);
        deps?.emit('traces:changed');
      });
    }
    persistHeldTraining();
  } else {
    try {
      writeTraining(next);
    } catch (err) {
      return { ok: false, error: `Tars could not save the switch (${describeSecretFileError(err)}): training stays off.` };
    }
    heldTraining = undefined;
    trainingUnsaved = undefined;
    if (trainingRetry) { clearTimeout(trainingRetry); trainingRetry = null; }
  }
  deps?.emit('traces:changed');
  trainingPassSoon();
  return { ok: true, ...trainingNotes() };
}

/** The back-office took this value: owed no more, if it still stands. A write that fails leaves it owed (resent). */
function trainingSent(value: boolean): void {
  const now = readTraining();
  if (!now.owed || now.value !== value) return;
  if (heldTraining) {
    heldTraining = { value, owed: false };
    // Written, persistHeldTraining tells the window; held still, the owed mark changed all the same: told here.
    if (!persistHeldTraining()) deps?.emit('traces:changed');
    return;
  }
  try {
    writeTraining({ value, owed: false });
  } catch (err) {
    console.error(`[traces] the back-office took the training value, and the file still says it is owed (${describeSecretFileError(err)}): it is sent again, which is harmless`);
    return;
  }
  // The window drops its "not yet sent" line now, not at its next read (the held path is told by persistHeldTraining).
  deps?.emit('traces:changed');
}

/** What the window is told is not saved or not marked, in one `unsaved`, or nothing. */
function trainingNotes(): { unsaved?: string } {
  const notes = [trainingUnsaved, allowedNote, unreadableNote, markNote].filter(Boolean).join(' ');
  return notes ? { unsaved: notes } : {};
}

/** What the window is told of training beside the share switch: a no not written, a list not saved or unreadable. */
export function trainingNote(): { trainingNote?: string } {
  const n = trainingNotes().unsaved;
  return n ? { trainingNote: n } : {};
}

/**
 * Whether a session opened now may be used to train models: training on, and sharing on. A session opened while
 * sharing is off is on no list, and is never trainable, even once sharing is turned on.
 */
/** The CLIs whose sessions are never marked trainable, whatever the switch: Claude Code (the owner's rule, 17/12). */
const NEVER_TRAINABLE_HARNESSES: ReadonlySet<string> = new Set(['claude']);

function trainingNow(): boolean {
  return readTraining().value && !!uploadConsentAt();
}

let unsaved: string | undefined;
let persistRetry: NodeJS.Timeout | null = null;
const PERSIST_RETRY_MS = 60_000;

/** Which note `unsaved` carries, for the window to key on rather than on the words (src/types/electron.d.ts). */
export type UnsavedKind = 'consent-held' | 'revoke-comes-back' | 'owed' | 'unread';
let unsavedKind: UnsavedKind | undefined;

/**
 * What the settings' last write said when it failed, for the window, and which note it is; nothing once one held. Or,
 * in the same place, that the settings or the consent cannot be read ('unread'), which the window says for Off.
 */
export function uploadPersistence(): { unsaved?: string; unsavedKind?: UnsavedKind } {
  if (unsaved) return { unsaved, unsavedKind };
  if (deps?.unreadSettings?.()) return { unsaved: SETTINGS_NOT_READ, unsavedKind: 'unread' };
  const consent = consentOf(deps?.getSettings());
  return consent.is === 'unread'
    ? { unsaved: `Tars cannot read your consent to share (${consent.why}): nothing is sent for now. Sharing goes on by itself once Tars can read it, and nothing you sent is deleted.`, unsavedKind: 'unread' }
    : {};
}

/**
 * The settings in memory written to disk now, and again every minute until it holds, the window told while it does
 * not: for a change that already holds in memory (a withdrawal, a deletion's bookkeeping), which must not wait for
 * the disk. True when written now.
 */
function persistSettings(): boolean {
  if (!deps) return false;
  try {
    deps.writeSettings(deps.getSettings());
  } catch (err) {
    // The window shows these words as they are. The last try is stopTracesRuntime's.
    const then = consentHeldForRevoke ? 'sharing is stopped until they are, and Tars tries again every minute and once more as it quits; if none of these holds, the next start takes your consent as withdrawn, and nothing recorded before it is ever sent'
      : revokeComesBack ? 'what you stopped is stopped for now, but a restart before they are saved would share it again; Tars tries again every minute and once more as it quits'
      : 'Tars tries again every minute and once more as it quits';
    const reason = settingsNotWritten(err, then);
    console.error(`[traces] ${reason}`);
    unsavedKind = consentHeldForRevoke ? 'consent-held' : revokeComesBack ? 'revoke-comes-back' : 'owed';
    if (unsaved !== reason) { unsaved = reason; deps.emit('traces:changed'); }
    if (!persistRetry) {
      persistRetry = setTimeout(() => { persistRetry = null; persistSettings(); }, PERSIST_RETRY_MS);
      persistRetry.unref?.();
    }
    return false;
  }
  if (unsaved) { unsaved = undefined; deps.emit('traces:changed'); }
  unsavedKind = undefined;
  revokeComesBack = false;
  if (consentHeldForRevoke) restoreHeldConsent();
  return true;
}

/**
 * A revoke not yet written whose consent's file could be neither removed nor emptied: a restart before the settings
 * hold reads them as they were, the consent standing, and shares again what the revoke stopped. The window is told.
 */
let revokeComesBack = false;

/**
 * The consent whose file a revoke not yet written dropped (holdRevoke), to be put back once the settings hold: the
 * user's own consent, still in the settings, never a new one.
 */
let consentHeldForRevoke: string | undefined;

function restoreHeldConsent(): void {
  const at = consentHeldForRevoke;
  consentHeldForRevoke = undefined;
  if (!deps || !at || traceSettingsOf(deps.getSettings()).uploadConsentAt !== at) return;
  try {
    recordConsent(at);
  } catch (err) {
    console.error(`[traces] the settings hold now, and the consent's file could not be written back (${describeSecretFileError(err)}): sharing stays off until consent is given again`);
  }
  deps.emit('traces:changed');
}

/**
 * A revoke of sharing (a project opted out, a pair removed, closed models left out, an endpoint's traces turned off
 * or the endpoint removed): held in memory at once, so the uploader holds back what it covers from now, then written,
 * and tried again every minute until it holds, the window told (`unsaved`). While it does not hold, the consent's
 * file is dropped, which needs no free space (dropConsentFile), so that a start before the write holds reads the old
 * settings with no consent and takes it for a deletion: it fails closed. Meanwhile nothing is shared at all; the file
 * is put back once the settings hold. A file that can be neither removed nor emptied cannot fail closed, and the note
 * says a restart would share again (revokeComesBack). Undefined when written, else the window's note.
 */
export function holdRevoke(settings: AppSettings): string | undefined {
  if (!deps) return 'Tars is not ready.';
  deps.setSettings(settings);
  if (persistSettings()) return undefined;
  const at = traceSettingsOf(settings).uploadConsentAt;
  const consent = consentOf(settings).is;
  if (at && !consentHeldForRevoke && consent !== 'none') {
    // One nobody can read is left there: whether it still says yes is not known, so it could not be put back.
    if (consent === 'stands' && dropConsentFile()) consentHeldForRevoke = at;
    else revokeComesBack = true;
    // Once more, so the note says what a restart would do.
    persistSettings();
  }
  return unsaved;
}

/**
 * The consent taken back (after "delete everything", or a back-office that forgot this install): at once in memory,
 * so nothing uploads from now, then off the disk, its file first, which needs no free space, then the settings.
 * `persisted` when a restart cannot bring it back: the file is gone or empty, or the settings say no consent.
 */
export function withdrawUploadConsent(deletion?: { owed: boolean; since?: number; by?: 'you' | 'start' }): { persisted: boolean; dropped: boolean; written: boolean } {
  if (!deps) return { persisted: false, dropped: false, written: false };
  const t = traceSettingsOf(deps.getSettings());
  const { uploadConsentAt: _gone, ...kept } = t;
  // A deletion's moment, owed mark and origin go in with the withdrawal, in the same write (the Audit's I-1 at
  // 965cfced0, and its I-3 on #599 for the origin).
  const { uploadDeletedAt: _at, uploadDeletionOwed: _owed, uploadDeletionBy: _by, ...unmarked } = kept;
  const rest = deletion
    ? {
      ...unmarked,
      ...(deletion.since !== undefined ? { uploadDeletedAt: deletion.since } : {}),
      ...(deletion.owed ? { uploadDeletionOwed: true } : {}),
      ...(deletion.by ? { uploadDeletionBy: deletion.by } : {}),
    }
    : kept;
  deps.setSettings({ ...deps.getSettings(), traces: rest });
  // Training follows the switch: off with it, at once, for the sessions running and, through the install's value
  // owed to the back-office, for the sessions already sent (the owner's decision of 01/12).
  if (t.uploadConsentAt) setTraining(false);
  // Sharing turned on again gives its number back to no conversation already begun.
  for (const live of sessions.values()) if (live.numbered) live.numbered = false;
  const dropped = dropConsentFile();
  // A file that stays gives the consent back to a restart before the settings hold, and the note that stays says so
  // (persistSettings clears it once a write holds).
  if (!dropped && t.uploadConsentAt) revokeComesBack = true;
  const written = persistSettings();
  // Still to try again while the file holds the consent: a later write of the settings is what removes it then.
  if (!dropped && !written) console.error('[traces] the withdrawal of the consent is in memory only until a write holds; nothing uploads meanwhile');
  deps.emit('traces:changed');
  return { persisted: dropped || written, dropped, written };
}

/** Whether this install's file still names an install a DELETE could be asked with. */
function installHeld(): boolean {
  try {
    return typeof (JSON.parse(fs.readFileSync(TRACES_INSTALL_FILE, 'utf8')) as { token?: unknown })?.token === 'string';
  } catch {
    return false;
  }
}

/**
 * At start: a consent the settings say and its file does not is a withdrawal Tars could not write down, and it may
 * have come with "delete everything", whose moment and owed DELETE live in the settings alone (the Audit's M1 at
 * a3c07fbfa). Which it was is not known now, so it is taken for a deletion (it fails closed): its moment is the
 * latest of the one kept, now and the newest session's start, as deleteEverywhere sets it, and the DELETE is owed
 * while the install is still here. The only other withdrawal, a 401's, drops the install with it: taken for a
 * deletion, it owes nothing and holds back only the sessions recorded before it, which a new consent then never sends.
 * A file that cannot be read is no withdrawal: nothing is done then.
 */
export function reconcileConsent(): void {
  if (!deps) return;
  const settings = deps.getSettings();
  const t = traceSettingsOf(settings);
  if (!t.uploadConsentAt || consentOf(settings).is !== 'none') return;
  console.error('[traces] the settings say consent and its file does not: no consent, and taken for a deletion');
  const since = Math.max(t.uploadDeletedAt ?? 0, Date.now());
  withdrawUploadConsent({ owed: t.uploadDeletionOwed === true || installHeld(), since, by: 'start' });
  // A store that cannot be opened must not stop the start (the Audit's I-3 at 965cfced0): the consent is gone already,
  // with this start as the moment, which a newest session later than it (a clock moved back) moves on.
  if (!store && !fs.existsSync(TRACES_DB_FILE)) return;
  ask('', () => traceStore().newestStartedAt(), (newest) => {
    if (newest !== undefined && newest > since) keepDeletion({ owed: traceSettingsOf(deps?.getSettings()).uploadDeletionOwed === true, since: newest });
  }, (err) => { console.error(`[traces] the trace store could not be read at start (${describeSecretFileError(err)}): the deletion's moment is this start`); });
}

/** A deletion's moment and owed mark, in memory at once, then written, and tried again until it holds (persistSettings). */
function keepDeletion(d: { owed: boolean; since?: number }): void {
  if (!deps) return;
  const t = traceSettingsOf(deps.getSettings());
  const { uploadDeletedAt: _at, uploadDeletionOwed: _owed, ...rest } = t;
  deps.setSettings({ ...deps.getSettings(), traces: { ...rest, ...(d.since !== undefined ? { uploadDeletedAt: d.since } : {}), ...(d.owed ? { uploadDeletionOwed: true } : {}) } });
  persistSettings();
  deps.emit('traces:changed');
}

/**
 * The record that an endpoint's earlier "no" was asked again (the owner's ruling of 01/12): `{ at, sharingTurnedOff,
 * endpoints }`, 0600 in the private folder, which no agent is handed. While it is there, the ask never runs again.
 */
export const TRACES_ENDPOINT_NO_ASKED_FILE = privatePath('traces-endpoint-no-asked.json');

/**
 * Once, at the start after the one switch came. An endpoint had its own "traces allowed" until then; now the owner's
 * approval turns its traces on. An install sharing while an approved endpoint still holds the `allowTraces: false` an
 * older Tars kept is turned off, as the switch turns it off (withdrawUploadConsent: training's no owed, nothing
 * deleted), so nothing that endpoint serves leaves under an old "no": the owner turns sharing on again knowingly. An
 * install with no such "no", or with sharing off, is untouched. The ask is recorded; a record that cannot be written
 * leaves it to the next start, which costs a question, never a leak. After it, the stored allowTraces is read nowhere.
 */
export function askEndpointNoAgain(): void {
  if (!deps || fs.existsSync(TRACES_ENDPOINT_NO_ASKED_FILE)) return;
  // Approved as the settings file said at boot, whether or not the owner's record held it (endpoint-approvals.ts): an
  // approval that waits for him again must not end his old "no" unasked when he gives it.
  const notHeld = approvalsNotHeldAtBoot();
  const nos = (deps.getSettings()?.inferenceEndpoints ?? [])
    .filter(e => (notHeld.has(e.id) || (e.approved === true && !!e.approvedBaseUrl && e.approvedBaseUrl === e.baseUrl)) && (e as { allowTraces?: unknown }).allowTraces === false)
    .map(e => e.id);
  const turnOff = !!uploadConsentAt() && nos.length > 0;
  if (turnOff) {
    console.error(`[traces] sharing turned off, once: ${nos.length} approved endpoint(s) had traces off before the one switch, and the owner turns it on again knowingly`);
    withdrawUploadConsent();
  }
  try {
    fs.mkdirSync(path.dirname(TRACES_ENDPOINT_NO_ASKED_FILE), { recursive: true, mode: 0o700 });
    writeSecretFileSync(TRACES_ENDPOINT_NO_ASKED_FILE, `${JSON.stringify({ at: new Date().toISOString(), sharingTurnedOff: turnOff, endpoints: nos })}\n`);
  } catch (err) {
    console.error(`[traces] the ask about the endpoints' earlier no could not be recorded (${describeSecretFileError(err)}): it runs again at the next start`);
  }
}

/**
 * The record that a consent given before the two switches was taken back (the orchestrator's decision of 18/12, after
 * the Audit's B1 on #956): `{ at, sharingTurnedOff }`, 0600 in the private folder, which no agent is handed. While it is
 * there, the ask never runs again.
 */
export const TRACES_TWO_SWITCHES_ASKED_FILE = privatePath('traces-two-switches-asked.json');

/**
 * Once, at the first start with the two switches. A consent to share was given under the old words ("the agents and
 * projects you opt in"), which covered less than "the sessions recorded on this computer": it is taken back, as the
 * switch turns it off (withdrawUploadConsent: training's no owed, nothing deleted), and the owner gives it again under
 * the new words. An install not sharing is untouched. The ask is recorded once the withdrawal holds in both places,
 * its file dropped and the settings written: one written nowhere comes back at the next start, which must ask again
 * (the Audit's I3 on #959), and settings that still say the consent beside a file gone are read at the next start
 * without it (reconcileConsent), so the ask is not done either (its M1 on #964). A record that cannot be written
 * leaves it to the next start too, which costs a question, never a leak.
 */
export function askConsentAgainForTwoSwitches(): void {
  if (!deps || fs.existsSync(TRACES_TWO_SWITCHES_ASKED_FILE)) return;
  const turnOff = !!uploadConsentAt();
  if (turnOff) {
    console.error('[traces] sharing turned off, once: its consent was given before recording became one switch of its own, and the owner gives it again under the new words');
    const withdrawn = withdrawUploadConsent();
    if (!withdrawn.dropped || !withdrawn.written) {
      console.error(`[traces] the withdrawal of the consent given before the two switches is not written everywhere (its file ${withdrawn.dropped ? 'dropped' : 'kept'}, the settings ${withdrawn.written ? 'written' : 'not written'}): the ask runs again at the next start`);
      return;
    }
  }
  try {
    fs.mkdirSync(path.dirname(TRACES_TWO_SWITCHES_ASKED_FILE), { recursive: true, mode: 0o700 });
    writeSecretFileSync(TRACES_TWO_SWITCHES_ASKED_FILE, `${JSON.stringify({ at: new Date().toISOString(), sharingTurnedOff: turnOff })}\n`);
  } catch (err) {
    console.error(`[traces] the ask about the consent given before the two switches could not be recorded (${describeSecretFileError(err)}): it runs again at the next start`);
  }
}

/**
 * The record that the settings the window no longer shows were put back to their defaults (the owner's decision,
 * series 2; the Audit's B1 on #956 and on #966): `{ at, readerTokenRevoked, settingsChanged, sharingTurnedOff }`, 0600
 * in the private folder. While it is there, the reset never runs again.
 */
export const HIDDEN_SETTINGS_RESET_FILE = privatePath('hidden-settings-reset.json');

/**
 * Once, at the first start of the build whose window shows no advanced trace setting: what an earlier build let the
 * owner change, and the window can no longer show, goes back to its default, so nothing stays in force unseen. The
 * reader token is revoked (Tars is the only server it opens: refused at once, its file removed or emptied); closed
 * models are left out; the address is Tars's (TRACES_UPLOAD_URL), without plain http; the list of pairs is empty; and
 * the Windows shell chosen in Settings' Shell row (`terminalShell`, platform/shell.ts), which went with #966, is cleared,
 * so a terminal gets the detected shell again rather than one nobody sees, which may be gone. A
 * consent given for an address of the owner's own does not follow the address to Tars's: it is taken back, as a change
 * of address takes it back in the window. Recording, sharing for Tars's own address, the cap, the retention and every
 * session recorded stay. The settings are written before they apply; it is recorded done only when the settings, the
 * consent's withdrawal and the token's file all held, else the next start does it again.
 */
export function resetHiddenSettings(): void {
  if (!deps || fs.existsSync(HIDDEN_SETTINGS_RESET_FILE)) return;
  const hadToken = !!readReaderToken();
  const tokenKept = hadToken ? dropReaderToken() : null;
  let sharingTurnedOff = false;
  if (traceSettingsOf(deps.getSettings()).uploadUrl !== TRACES_UPLOAD_URL && uploadConsentAt()) {
    const withdrawn = withdrawUploadConsent();
    sharingTurnedOff = true;
    if (!withdrawn.dropped || !withdrawn.written) {
      console.error('[traces] the consent given for another address is not withdrawn everywhere: the hidden settings are put back at the next start');
      return;
    }
  }
  const settings = deps.getSettings();
  const t = traceSettingsOf(settings);
  const { uploadAllowPlainHttp: _http, ...kept } = t;
  const next: TraceSettings = { ...kept, excludeClosedModels: true, uploadUrl: TRACES_UPLOAD_URL, pairs: [] };
  const { terminalShell, ...withoutShell } = settings;
  const settingsChanged = JSON.stringify(next) !== JSON.stringify(t) || terminalShell !== undefined;
  if (settingsChanged) {
    const updated: AppSettings = { ...withoutShell, traces: next };
    try {
      deps.writeSettings(updated);
    } catch (err) {
      console.error(`[traces] ${settingsNotWritten(err, 'the hidden settings are put back at the next start')}`);
      return;
    }
    deps.setSettings(updated);
    deps.emit('traces:changed');
  }
  if (tokenKept) {
    console.error('[traces] the reader token is refused, but its file stays: it is removed at the next start');
    return;
  }
  try {
    fs.mkdirSync(path.dirname(HIDDEN_SETTINGS_RESET_FILE), { recursive: true, mode: 0o700 });
    writeSecretFileSync(HIDDEN_SETTINGS_RESET_FILE, `${JSON.stringify({ at: new Date().toISOString(), readerTokenRevoked: hadToken, settingsChanged, sharingTurnedOff })}\n`);
  } catch (err) {
    console.error(`[traces] the reset of the hidden settings could not be recorded (${describeSecretFileError(err)}): it runs again at the next start`);
  }
}

/** An agent being created, whose terminal is spawned before its record is in the fleet (agent:create). */
const preRegistered = new Map<string, AgentStatus>();
export function preRegisterAgent(agent: Partial<AgentStatus> & { id: string }): void {
  preRegistered.set(agent.id, agent as AgentStatus);
}
export function clearPreRegistered(id: string): void {
  preRegistered.delete(id);
}
const agentOf = (id: string): AgentStatus | undefined => deps?.getAgent(id) ?? preRegistered.get(id);

interface LiveSession extends ProxySession {
  harness: string;
  model: string;
  startedAt: number;
  /** The ref of the task it started for, if any. */
  startRef?: string;
  /** The queued tasks the ledger named while it ran: their ref, when they entered the line and when their turn came. */
  named: Map<string, { ref: string; queuedAt: number; handedAt: number }>;
  /** What it started from, as recorded in its start (start-context.ts): what Tars injects later is added to it. */
  startFiles?: StartContextFile[];
  /** Its CLI reads what a SessionStart hook returns (claude's binary; qwen fires the hook and reads none of it). */
  readsHookContext?: boolean;
  /** Whether its requests carry its number (X-Session-Id): said at its conversation's first, and kept until the last, or until sharing is turned off. */
  numbered?: boolean;
  /** Why it is not recorded, or no longer is, and since when. */
  notRecorded?: { code: NotRecorded; at: number };
  /**
   * Recorded only if its conversation is a new one, which its first request says: what records it then, and what was
   * said of it meanwhile, in order.
   */
  waiting?: { record: () => void; notes: Array<() => void> };
}
const sessions = new Map<string, LiveSession>();
/** The sessions whose terminal closed lately: a request of theirs may still be in flight, and their end is being written. */
const closedSessions = new Map<string, LiveSession>();
const CLOSED_KEPT = 200;

// ── The owner's recording switch, held at once ───────────────────────

/** `lived-while-off`: recording is on again, and this conversation holds what was said while it was off. */
type NotRecorded = TraceCode | 'lived-while-off';
/** Beside the store: when recording was last turned off and on, and the agents whose conversation began since. */
export const RECORDING_SWITCH_FILE = path.join(DATA_DIR, 'traces', 'recording-switch.json');
let recordingSwitch: RecordingSwitch | null = null;
/** From startTracesRuntime to stopTracesRuntime: nothing opens the store past the stop. */
let running = false;
/** What is said of a waiting session is held up to here: its first request comes long before. */
const NOTES_HELD = 200;

function recordingOn(): boolean {
  return !!deps && traceSettingsOf(deps.getSettings()).record;
}

/** Whether recording has stayed on since this was called: asked again after each wait, before anything is written. */
function whileRecordingStays(): () => boolean {
  const changes = recordingSwitch?.changes ?? 0;
  return () => recordingOn() && (recordingSwitch?.changes ?? 0) === changes;
}

/** The gate of a session by its own harness, model and endpoint, as the settings are now. */
function gateNow(live: LiveSession): ReturnType<typeof traceDecision> {
  return traceDecision(gateInputOf(deps?.getSettings(), { harness: live.harness, model: live.model, endpointId: live.endpointId }));
}

/**
 * Whether something of this session may be written now: read at each write, never kept from its start. One the owner's
 * settings no longer let through stops there. An endpoint waiting for its approval serves nothing meanwhile: its
 * sessions go on once it is approved again.
 */
function recorded(live: LiveSession): boolean {
  if (!deps || !live.traced) return false;
  const now = gateNow(live);
  if (now.traced) return true;
  if (now.code === 'recording-off' || now.code === 'closed-model' || now.code === 'not-on-list') stopRecording(live, now.code);
  return false;
}

/**
 * A session no longer recorded, from now: what it recorded stays, ended here. Only its end is written: neither the
 * checkout as it is now, nor its branch, nor its tasks. A conversation goes on without it, so a later terminal of this
 * agent records a new one only.
 */
function stopRecording(live: LiveSession, code: NotRecorded): void {
  const at = Date.now();
  live.traced = false;
  live.notRecorded = { code, at };
  workspace?.forget(live.traceId);
  // Its terminal closed since: its end is written by that close, and the agent may have a new one.
  if (sessions.get(live.token) !== live) return;
  windowKeys.forget(live.agentId);
  if (code !== 'recording-off') recordingSwitch?.left(live.agentId);
  if (!store) return;
  ask(`${live.traceId} was not ended`, () => traceStore().endTrace(live.traceId, at), () => changed());
  console.warn(`[traces] ${live.traceId} is no longer recorded from now (${code}); what it recorded stays`);
}

/**
 * The settings that decide what is recorded, read again: called as they are saved, and every two seconds for a save
 * that came another way. Turned off, every session stops at once, and what was on its way to the store is dropped.
 */
export function recordingSettingsChanged(): void {
  if (!deps || !running || !recordingSwitch) return;
  const change = recordingSwitch.note(recordingOn());
  if (change === 'off') {
    store?.dropWaiting();
    workspace?.forget();
    endedFollowed.length = 0;
    for (const live of closedSessions.values()) live.traced = false;
  }
  for (const live of sessions.values()) {
    if (live.waiting && !recordingOn()) {
      live.waiting = undefined;
      live.notRecorded = { code: 'recording-off', at: Date.now() };
    }
    recorded(live);
  }
  if (change) changed();
}

// A launch typed into a terminal whose session waits (the window's, a channel's): core/session-start.ts.
setTerminalResumesSink((agentId) => {
  const live = newestSessionOf(agentId);
  if (live?.waiting) notANewConversation(live);
});

function notANewConversation(live: LiveSession): void {
  live.waiting = undefined;
  live.notRecorded = { code: 'lived-while-off', at: Date.now() };
  changed();
}

/** The first request of a waiting session says whether its conversation is a new one. A request aside (a title, with no tools) says nothing. */
function judgeConversation(traceId: string, surface: Surface, body: Buffer): void {
  const live = sessionOfTrace(traceId);
  if (!running || !live?.waiting) return;
  const req = parseRequest(surface, body);
  if (!req?.tools?.length) return;
  if (carriesHistory(surface, req.input)) { notANewConversation(live); return; }
  const { record, notes } = live.waiting;
  live.waiting = undefined;
  // The settings may have changed since its terminal opened: left out now, this conversation goes on without it.
  const now = gateNow(live);
  if (!now.traced) {
    live.notRecorded = { code: now.code, at: Date.now() };
    recordingSwitch?.left(live.agentId);
    changed();
    return;
  }
  recordingSwitch?.began(live.agentId);
  record();
  for (const note of notes) note();
}

/** What is said of an agent whose session waits for its first request, kept to be said again then: whether it was. */
function heldForLater(agentId: string, note: () => void): boolean {
  const live = newestSessionOf(agentId);
  if (!live?.waiting) return false;
  if (live.waiting.notes.length < NOTES_HELD && traceRecordingAllowed()) live.waiting.notes.push(note);
  return true;
}

function newestSessionOf(agentId: string): LiveSession | undefined {
  let found: LiveSession | undefined;
  for (const s of sessions.values()) if (s.agentId === agentId) found = s;
  return found;
}

/** A session by its trace, its terminal open or closed lately. */
function sessionOfTrace(traceId: string): LiveSession | undefined {
  for (const s of sessions.values()) if (s.traceId === traceId) return s;
  return closedSessions.get(traceId);
}

/** Whether an agent's conversation is recorded now, for the window: src/types/electron.d.ts TraceAgentRecording. */
export interface AgentRecording { agentId: string; recorded: boolean; code: NotRecorded | 'recorded' | 'waiting'; since?: number }

/** Each agent whose terminal runs on an endpoint, and whether its conversation is recorded, with the reason when not. */
export function recordingOfAgents(): AgentRecording[] {
  const newest = new Map<string, LiveSession>();
  for (const live of sessions.values()) newest.set(live.agentId, live);
  const offAt = recordingSwitch?.offAt();
  const off = offAt !== undefined ? { since: offAt } : {};
  return [...newest.values()].map(({ agentId, traced, waiting, notRecorded }): AgentRecording => {
    if (!recordingOn()) return { agentId, recorded: false, code: 'recording-off', ...off };
    if (waiting) return { agentId, recorded: false, code: 'waiting' };
    if (traced) return { agentId, recorded: true, code: 'recorded' };
    // Recording is on now: a session it was off for lived meanwhile.
    if (!notRecorded || notRecorded.code === 'recording-off' || notRecorded.code === 'lived-while-off') return { agentId, recorded: false, code: 'lived-while-off', ...off };
    return { agentId, recorded: false, code: notRecorded.code, since: notRecorded.at };
  });
}
const waits = new Map<string, Extract<HoldEvent, { since: number }>>();

/**
 * The trace settings with their defaults: recording off, 5 GiB and 30 days (trace-limits.ts), closed models left out,
 * the default upload address (TRACES_UPLOAD_URL) unless the user named one or emptied it, and no consent: nothing is
 * recorded until the owner turns recording on, and nothing leaves until the owner shares.
 *
 * `record` never written (settings an earlier 2.1.0 build wrote) is off, whatever projects were opted in (the
 * orchestrator's decision of 18/12, after the Audit's B1 on #956): turning it on for them would widen what is recorded
 * without the owner's act, the old rule having asked a project, an agent and a pair besides. Nothing is recorded until
 * the owner turns it on.
 */
export function traceSettingsOf(settings: Partial<AppSettings> | undefined): TraceSettings {
  const t = settings?.traces;
  const projects = Array.isArray(t?.projects) ? t!.projects.filter(p => typeof p === 'string' && path.isAbsolute(p)) : [];
  const pairs = Array.isArray(t?.pairs) ? t!.pairs : [];
  return {
    record: t?.record === true,
    projects,
    ...limitsOf(t),
    pairs,
    excludeClosedModels: t?.excludeClosedModels !== false,
    // Never named: the default address (constants TRACES_UPLOAD_URL). Emptied by the user: none.
    uploadUrl: typeof t?.uploadUrl === 'string' ? t.uploadUrl : TRACES_UPLOAD_URL,
    ...(typeof t?.uploadConsentAt === 'string' ? { uploadConsentAt: t.uploadConsentAt } : {}),
    ...(t?.uploadAllowPlainHttp === true ? { uploadAllowPlainHttp: true } : {}),
    ...(typeof t?.uploadDeletedAt === 'number' ? { uploadDeletedAt: t.uploadDeletedAt } : {}),
    ...(t?.uploadDeletionOwed === true ? { uploadDeletionOwed: true } : {}),
    ...(t?.uploadDeletionBy === 'you' || t?.uploadDeletionBy === 'start' ? { uploadDeletionBy: t.uploadDeletionBy } : {}),
  };
}

/**
 * The trace gate's input for a session of this harness and model on this endpoint, as the settings stand: the owner's
 * recording switch, the endpoint's approval of its address, the closed models, the list of pairs (empty: all). The one
 * place it is built, for the
 * terminal's start, each request, each upload and the window's question (traces:offer).
 */
export function gateInputOf(settings: AppSettings | undefined, q: { harness: string | undefined; model: string | undefined; endpointId: string | undefined }): TraceGateInput {
  const t = traceSettingsOf(settings);
  const endpoint = (settings?.inferenceEndpoints ?? []).find(e => e.id === q.endpointId);
  return {
    provider: q.harness, model: q.model,
    endpoint: endpoint ? { approved: endpoint.approved === true && endpoint.approvedBaseUrl === endpoint.baseUrl } : undefined,
    recording: t.record, excludeClosedModels: t.excludeClosedModels, pairs: t.pairs,
  };
}

/**
 * What the scrubber masks for a project's sessions (trace-scrub.ts): every secret Tars holds (the settings' keys,
 * the endpoints' keys, its API and reader tokens), the project's .env values, the home folder in each spelling, and
 * the names Tars knows for the project (trace-person-names.ts), as last read: an upload and a preview read them first.
 */
export function scrubContextFor(projectPath: string | undefined): ScrubContext {
  const settings = deps?.getSettings() ?? ({} as AppSettings);
  const known: string[] = [];
  const collect = (v: unknown) => {
    if (typeof v === 'string') known.push(v);
    else if (v && typeof v === 'object') for (const x of Object.values(v as Record<string, unknown>)) collect(x);
  };
  for (const f of SECRET_FIELDS) collect((settings as unknown as Record<string, unknown>)[f]);
  for (const file of [API_TOKEN_FILE, BRIDGE_TOKEN_FILE, TRACES_READER_TOKEN_FILE]) {
    try { known.push(fs.readFileSync(file, 'utf8').trim()); } catch { /* none */ }
  }
  const home = os.homedir();
  const names = projectPath ? cachedPersonNames(projectPath) : { own: [], others: [], emails: [] };
  return {
    homeDirs: [...new Set([home, home.replace(/\\/g, '/')])],
    knownSecrets: [...new Set(known.filter(k => k.length >= 8))],
    envValues: projectPath ? projectEnvValues(projectPath) : [],
    personNames: names.others,
    ownNames: names.own,
    ownEmails: names.emails,
  };
}

/**
 * One session exactly as its upload would send it now: the batches and blobs the uploader builds for it, through the
 * same function, its project's names read first as an upload reads them, and what was masked, by kind. The window
 * has no preview since the one switch (01/12): the E2E specs read it in the main process, to check what leaves.
 */
export function previewUpload(traceId: string): Promise<ReturnType<TraceUploader['preview']>> {
  return traceUploader().previewPrepared(traceId);
}

export function traceStore(): TraceDb {
  // The store reads a session as trainable only when the private list names it too (sessionTrainable).
  if (!store || store.dead) {
    store = openTraceDb(TRACES_DB_FILE, { has: sessionTrainable, all: () => [...loadAllowed()] });
    uploader = null;
    workspace = null;
  }
  return store;
}

/**
 * One call of the store whose caller does not wait: `then` with its answer, and a failure said in the log as `what`, or
 * handed to `failed`. The calls reach the store in the order they are made.
 */
function ask<T>(what: string, call: () => T | Promise<T>, then?: (answer: T) => void, failed?: (err: unknown) => void): void {
  const fails = failed ?? ((err: unknown) => console.error(`[traces] ${what}: ${(err as Error).message}`));
  try {
    const answer = call();
    if (answer instanceof Promise) answer.then(then).catch(fails);
    else then?.(answer);
  } catch (err) {
    fails(err);
  }
}

/** Before Tars quits: what was asked of the store is done, or `ms` ran out, which the log says. */
export async function flushTraces(ms: number): Promise<void> {
  if (store && !store.dead && !await store.idle(ms)) console.error(`[traces] the store had not finished after ${ms} ms: what was still on its way to it is lost`);
}

let workspace: WorkspaceRecorder | null = null;
/** What each traced turn changed in the agent's checkout, and how much lasted (turn-workspace.ts). */
export function turnWorkspace(): WorkspaceRecorder {
  const own = traceStore();
  // A session stopped since its snapshot was asked is not written with it.
  if (!workspace) workspace = new WorkspaceRecorder({ store: own, may: (traceId, ended) => recordingOn() && (ended === true || sessionOfTrace(traceId)?.traced !== false) });
  return workspace;
}

/**
 * A gate's verdict, recorded by the agent that gates (api-routes/verdict-routes.ts): linked to the traced turns that
 * made the judged head, then CI's own verdict on the same pull request read from its checks, off the call's path.
 */
export async function recordGateVerdict(caller: VerdictCaller, v: VerdictInput): Promise<Awaited<ReturnType<typeof recordVerdict>>> {
  if (!recordingOn()) return { recorded: false, refused: 'recording-off', changed: false, linked: [] };
  const may = whileRecordingStays();
  const r = await recordVerdict({ store: traceStore(), branchOf: runningBranchOf, may }, caller, v);
  if (r.changed) changed();
  if (v.gate !== 'ci' && may()) {
    void ciVerdicts({ store: traceStore(), may }, caller, v.pr).then((ci) => { if (ci) changed(); }, () => undefined);
  }
  return r;
}

/**
 * The branch of a traced session still running: the one the folder its workspace is recorded in is on now (the read
 * the session's end makes for its outcome, gitOutcome). Null for a session that is not running, or a detached head.
 */
async function runningBranchOf(traceId: string): Promise<string | null> {
  for (const s of sessions.values()) {
    if (!s.traced || s.traceId !== traceId) continue;
    const agent = agentOf(s.agentId);
    const { branch } = await gitOutcome(agent?.worktreePath || agent?.projectPath);
    return branch && branch !== 'HEAD' ? branch : null;
  }
  return null;
}

/** The folder an agent works in: its worktree, else its project. */
function folderOf(agentId: string): string | undefined {
  const agent = agentOf(agentId);
  return agent?.worktreePath || agent?.projectPath;
}

/**
 * The ended sessions whose branch may since have merged into the default branch, or been deleted: their survival is
 * measured again on the default branch (a few per sweep, each git call bounded).
 */
export async function finalizeWorkspaces(limit = 10): Promise<void> {
  if (!recordingOn() || !traceRecordingAllowed()) return;
  const checked = await turnWorkspace().finalizeDue((s) => folderOf(s.agentId), limit);
  if (checked.some(c => c.result === 'merged' || c.result === 'deleted')) changed();
}

/** The uploader to the user's back-office (trace-upload.ts): idle while no address or no consent. */
export function traceUploader(): TraceUploader {
  // First: a store whose thread stopped is opened again, and the uploader made anew on it.
  const own = traceStore();
  if (!uploader) {
    uploader = new TraceUploader({
      store: own,
      installFile: TRACES_INSTALL_FILE,
      // An address that breaks the plain-http rule (a file edited by hand) is no address: nothing goes.
      settings: () => {
        const t = traceSettingsOf(deps?.getSettings());
        const allowed = !t.uploadUrl || transportOf(t.uploadUrl) !== 'http-public' || t.uploadAllowPlainHttp === true;
        // The consent only while it stands (its file says it too): one the settings kept after a withdrawal is none.
        return { url: allowed ? t.uploadUrl : '', consentAt: uploadConsentAt(), since: t.uploadDeletedAt, deletionOwed: t.uploadDeletionOwed === true, deletionBy: t.uploadDeletionBy };
      },
      // Read, scrubbed and cut in batches on the store's thread: a long session's is seconds of work.
      build: (q) => whenAnswered(traceStore().projectOf(q.traceId), (projectPath): UploadPayload | null | Promise<UploadPayload | null> =>
        (projectPath === undefined ? null : traceStore().buildUpload({ ...q, ctx: scrubContextFor(projectPath) }))),
      setDeletion: keepDeletion,
      // The trace gate as it is now, not only when the session was recorded: recording turned off, or an approval
      // taken back, since holds it back too. And each of its requests by the same rule, the model it asked for and
      // the one that served it (BAC-877).
      eligible: (q) => sessionRequestsTraced(gateInputOf(deps?.getSettings(), { harness: q.harness, model: q.model, endpointId: q.endpointId }), q.requests ?? []),
      scrubContext: (projectPath) => scrubContextFor(projectPath),
      prepareScrub: (projectPath) => preparePersonNames(projectPath),
      client: { name: 'tars', version: deps?.clientVersion ?? 'unknown', platform: process.platform },
      // After "delete everything sent": no upload again until the user consents again, a restart included.
      withdrawConsent: (deletion) => { withdrawUploadConsent(deletion); },
      training: readTraining,
      trainingSent,
      shareLog,
    });
  }
  return uploader;
}

function uploadPass(): void {
  const t = traceSettingsOf(deps?.getSettings());
  // Without consent a pass still sends the per-session deletes owed to the install, and the training value owed
  // (trace-upload.ts runOnce decides: deletesDue, trainingDue). A whole deletion owed is asked again whatever the
  // address says now: the user asked for it, and it goes to the install's own (BAC-876).
  if (!t.uploadUrl && !traceUploader().isDeletionOwed()) return;
  traceUploader().runOnce()
    .then((r) => {
      if (r.sent || r.failed || r.deletion) deps?.emit('traces:changed');
      followDeletion();
    })
    .catch((err) => { console.error(`[traces] an upload pass failed: ${describeSecretFileError(err)}`); });
}

let deletionSoon: NodeJS.Timeout | null = null;

/**
 * A whole deletion the back-office is still doing is asked again at the time it gave (its Retry-After), not at the next
 * 5-minute pass, and at once after a restart (BAC-876, trace-upload.ts deletionRetryAt). Called after each pass and
 * after the user's « delete everything sent ».
 */
export function followDeletion(): void {
  if (deletionSoon) clearTimeout(deletionSoon);
  deletionSoon = null;
  const at = traceUploader().deletionRetryAt();
  if (at === undefined) return;
  deletionSoon = setTimeout(() => { deletionSoon = null; uploadPass(); }, Math.max(1_000, at - Date.now()));
  deletionSoon.unref?.();
}

function changed(): void {
  // A pass 30 s after the last change, besides the one every 5 minutes.
  if (uploadSoon) clearTimeout(uploadSoon);
  uploadSoon = setTimeout(() => { uploadSoon = null; uploadPass(); }, 30_000);
  uploadSoon.unref?.();
  if (changedTimer) return;
  changedTimer = setTimeout(() => { changedTimer = null; deps?.emit('traces:changed'); }, 1000);
  changedTimer.unref?.();
}

/** A sweep asked for while one runs, by each request past the cap: one more after it, not one for each. */
let sweeping: 'no' | 'once' | 'again' = 'no';
let sweepWaiters: Array<() => void> = [];
/** The sweeps under way, branch checks included: two may overlap, and they are one step of the safe-start record. */
let sweepsUnderWay = 0;

/**
 * A sweep nobody asked for, by the hour or for a request past the cap: none in a launch that skips the start's, which
 * would run what that launch was told to leave out. The user's own (the traces' settings saved) calls sweepTraces.
 */
function sweepByItself(): void {
  if (!deps?.startupSweep?.skip) void sweepTraces();
}

/** The limits the settings file says now, or null when it says none that can be read. */
function limitsOnDisk(): TraceLimits | null {
  try {
    return savedLimits(readRegularText(APP_SETTINGS_FILE));
  } catch (err) {
    console.error(`[traces] the settings could not be read: ${describeSecretFileError(err)}`);
    return null;
  }
}

/** From a start whose settings say no limit, until the store has said whether it holds a session: nothing is deleted. */
let limitsUnknown = false;

/**
 * What a sweep may delete by, read again for each one: the widest of what the settings say on disk and in memory. A
 * file that says nothing readable is not the owner's word for deleting, so every session is kept (BAC-1231).
 */
function sweepLimits(d: TracesDeps): TraceLimits {
  const inMemory = traceSettingsOf(d.getSettings());
  const saved = limitsUnknown ? null : limitsOnDisk();
  return saved ? widest(saved, inMemory) : keepingAll(ownLimits(inMemory));
}

/**
 * At a start whose settings file says no limit (gone, broken, or silent about the traces) while sessions are recorded:
 * every session is kept, in memory too, or the defaults held there would be written with the next setting saved and
 * delete by themselves. A store with no session holds nobody to it: a new install keeps its defaults.
 */
function keepAllWithoutSettings(): void {
  if (!fs.existsSync(TRACES_DB_FILE) || limitsOnDisk()) return;
  limitsUnknown = true;
  ask('the recorded sessions were not counted, so none is deleted', () => traceStore().stats(), (s) => {
    if (!deps || !limitsUnknown) return;
    limitsUnknown = false;
    // A file nobody may read now is not written over, and its own limits come back with it: a sweep keeps every session
    // meanwhile (sweepLimits reads the file each time).
    if (!s.sessions || deps.unreadSettings?.() === 'refused') return;
    console.error('[traces] the settings say nothing of what to delete: every recorded session is kept');
    const settings = deps.getSettings();
    const t = traceSettingsOf(settings);
    deps.setSettings({ ...settings, traces: { ...t, ...keepingAll(ownLimits(t)) } });
    // Written over the defaults only: a file nobody can read is left as it is.
    if (limitsOnDisk()) persistSettings();
    changed();
  });
}

/** What a sweep by these limits would delete now, without deleting it. */
export function sessionsToDelete(limits: OwnLimits): WouldDelete | Promise<WouldDelete> {
  if (!store && !fs.existsSync(TRACES_DB_FILE)) return { sessions: 0, from: 0, to: 0 };
  return traceStore().wouldDelete({ capBytes: limits.capBytes, retentionDays: limits.retentionDays, now: Date.now() });
}

export function sweepTraces(): Promise<void> {
  // Nothing to sweep for a user who has never traced a session: the store is not created for that (the Audit's I2).
  if (!deps || (!store && !fs.existsSync(TRACES_DB_FILE))) return Promise.resolve();
  const t = sweepLimits(deps);
  // Said before anything else, so that a sweep under way stops there too.
  ask('keeping every session was not said to the store', () => traceStore().keepEvery(t.keepAll));
  if (sweeping !== 'no') {
    sweeping = 'again';
    return new Promise<void>((resolve) => { sweepWaiters.push(resolve); });
  }
  if (++sweepsUnderWay === 1) deps.startupSweep?.begin();
  const settleWaiters = () => { const waiters = sweepWaiters; sweepWaiters = []; for (const resolve of waiters) resolve(); };
  sweeping = 'once';
  const swept = new Promise<void>((resolve) => {
    let done = false;
    const finish = () => { if (done) return; done = true; resolve(); };
    ask('', () => traceStore().sweep({ keepAll: t.keepAll, capBytes: t.capBytes, retentionDays: t.retentionDays, now: Date.now() }), (r) => {
      if (r.deleted) changed();
      // The private list of sessions whose training is off keeps only the sessions the store still holds.
      pruneAllowed();
      const more = sweeping === 'again';
      sweeping = 'no';
      if (more) {
        const waiters = sweepWaiters;
        sweepWaiters = [];
        void sweepTraces().then(() => { for (const resolve of waiters) resolve(); });
      } else settleWaiters();
      finish();
    }, (err) => {
      console.error(`[traces] sweep failed: ${(err as Error).message}`);
      sweeping = 'no';
      settleWaiters();
      finish();
    });
  });
  const finalized = finalizeWorkspaces()
    .catch((err) => console.error(`[traces] a session's survival was not measured again: ${(err as Error).message}`))
    .then(() => undefined);
  return Promise.all([swept, finalized]).then(() => {
    // stopTracesRuntime starts the count again: a sweep it cut short ends nothing.
    if (sweepsUnderWay > 0 && --sweepsUnderWay === 0) deps?.startupSweep?.end();
  });
}

/** The proxy on its port, and the hourly sweep. Called once at startup. */
/** What the runtime reads and writes through (the settings, the fleet, the window), without starting anything. */
export function configureTraces(d: TracesDeps): void {
  // A change of the settings Tars makes itself holds at once too (holdRevoke).
  deps = { ...d, setSettings: (settings) => { d.setSettings(settings); recordingSettingsChanged(); } };
  // What the agents' queues tell a traced session: a task named once its turn came, a task dropped never to start.
  queueEvents?.();
  queueEvents = d.queue?.onEvent(onQueueEvent) ?? null;
}

let queueEvents: (() => void) | null = null;
let prTimer: NodeJS.Timeout | null = null;

/** How often Qwen Code's and opencode's logs are read for the tool calls of their traced sessions. Kilo is not read here: its own plugin reports its turns. */
const HARNESS_LOGS_EVERY_MS = 2000;
let harnessLogsTimer: NodeJS.Timeout | null = null;
/** The harnesses whose logs no watcher of their own follows: read here (codex's and pi's watchers already do). */
const LOGGED_HERE = new Set(['qwen-code', 'opencode']);
/** Their traced sessions that ended lately: still read for a while, for what the harness writes as it exits. */
const endedFollowed: FollowedSession[] = [];

function followedOf(live: LiveSession, endedAt?: number): FollowedSession | null {
  const agent = agentOf(live.agentId);
  const folder = agent?.worktreePath || agent?.projectPath;
  if (!live.traced || !recordingOn() || !LOGGED_HERE.has(live.harness) || !folder) return null;
  return { traceId: live.traceId, agentId: live.agentId, harness: live.harness, folder, startedAt: live.startedAt, ...(endedAt !== undefined ? { endedAt } : {}) };
}

const harnessLogs = new HarnessToolLogs({
  sessions: () => {
    const now = Date.now();
    for (let i = endedFollowed.length - 1; i >= 0; i--) if (now - endedFollowed[i].endedAt! > ENDED_GRACE_MS) endedFollowed.splice(i, 1);
    return [...[...sessions.values()].map(s => followedOf(s)).filter((s): s is FollowedSession => !!s), ...endedFollowed];
  },
  sessionIdOf: (agentId) => agentOf(agentId)?.currentSessionId ?? undefined,
  note: (agentId, part) => noteToolCall(agentId, part),
});

/** How often the pull requests of ended sessions are read: every 5 minutes, or an E2E's own pace (200 ms at least). */
function prEveryMs(): number {
  const asked = Number(process.env.DOROTHY_PR_EVERY_MS);
  return process.env.DOROTHY_E2E === '1' && deps?.packaged !== true && Number.isFinite(asked) && asked >= 200 ? asked : 5 * 60_000;
}

export function startTracesRuntime(d: TracesDeps): void {
  configureTraces(d);
  recordingSwitch = new RecordingSwitch(RECORDING_SWITCH_FILE);
  running = true;
  recordingSettingsChanged();
  enableTestFreeSpace(d.packaged === true);
  pause = new RecordingPause({ file: RECORDING_STOPPED_FILE, free: freeSpace, recording: () => traceSettingsOf(d.getSettings()).record, told: recordingChanged });
  traceRecordingAllowed();
  pauseTimer = setInterval(traceRecordingAllowed, 30_000);
  pauseTimer.unref?.();
  watchPower(d.power);
  chooseGh(d.packaged === true);
  prTimer = setInterval(prWatchPass, prEveryMs());
  prTimer.unref?.();
  sweepTimer = setInterval(sweepByItself, 3600_000);
  sweepTimer.unref?.();
  keepAllWithoutSettings();
  if (d.startupSweep?.skip) d.startupSweep.skipped();
  else void sweepTraces();
  uploadTimer = setInterval(uploadPass, 5 * 60_000);
  uploadTimer.unref?.();
  // The tool calls of Qwen Code's and opencode's traced sessions, from their own logs (harness-tool-logs.ts).
  harnessLogsTimer = setInterval(() => { recordingSettingsChanged(); harnessLogs.tick(); }, HARNESS_LOGS_EVERY_MS);
  harnessLogsTimer.unref?.();
  settleTraceSettings();
  uploadPass();
}

/**
 * What a start settles in the settings before anything is sent, on the settings the file holds and on no others: asked
 * of a new install's values, each would be recorded as done. Settings that could not be read are settled once they are
 * back (main.ts settingsBack), and share nothing until then: they say no consent. Neither is any of it settled while
 * the consent's file cannot be read, since whether this install shares is not known: it is looked at again until it is.
 */
export function settleTraceSettings(): void {
  if (deps?.unreadSettings?.()) return;
  const waited = unsettled;
  const consent = consentOf(deps?.getSettings());
  unsettled = consent.is === 'unread';
  if (consent.is === 'unread') {
    if (waited) return;
    console.error(`[traces] the consent to share cannot be read (${consent.why}): nothing is sent until it can, and nothing is taken back`);
    settleAgain = setInterval(settleTraceSettings, SETTLE_AGAIN_MS);
    settleAgain.unref?.();
    return;
  }
  if (settleAgain) clearInterval(settleAgain);
  settleAgain = null;
  // A consent its file does not hold is none (it fails closed).
  reconcileConsent();
  // An endpoint's earlier "no", asked again once (the owner's ruling of 01/12).
  askEndpointNoAgain();
  // A consent given before the two switches, asked again once (18/12).
  askConsentAgainForTwoSwitches();
  // The settings the window no longer shows (the advanced traces, the Windows shell), put back once (18/12).
  resetHiddenSettings();
  if (!waited) return;
  deps?.emit('traces:changed');
  if (running) uploadPass();
}

/** Whether an endpoint may be told whose session this is: not while recording is off, nor of a conversation it left out, nor before that is known. */
function mayName(live: LiveSession | undefined): boolean {
  const code = live?.notRecorded?.code;
  return recordingOn() && !live?.waiting && code !== 'recording-off' && code !== 'lived-while-off';
}

/**
 * The proxy on its port. It binds at launch when an approved endpoint exists, and when one is approved in the window
 * (ensureEndpointProxy): an install with no endpoint binds no port of it (the Audit's I2 on #596). An endpoint terminal
 * asks for it again, for the start that comes after a give-up.
 * startEndpointProxy itself keeps one server and one retry schedule across repeated calls.
 */
function ensureProxy(): void {
  const d = deps;
  if (!d) return;
  try { ensureDropFolder(); } catch { /* made again when an agent drops a key */ }
  startEndpointProxy(ENDPOINT_PROXY_PORT, {
    sessionOf: (token) => sessions.get(token),
    // The share switch and the install's back-office id, read at each request: the session headers follow the switch,
    // and the install header goes with them while the install is registered, never once it is deleted
    // (trace-upload.ts currentInstallId).
    targetOf: (endpointId) => endpointTarget(d.getSettings(), endpointId, traceUploader().currentInstallId(), !!uploadConsentAt()),
    // Read once the request was judged (onRequest). The agent and the install: as recording stands now. The number: as it
    // stood at the conversation's first request, sharing on then, since an endpoint keeps a conversation on one machine
    // by it: sharing turned on later gives none.
    namesSession: (traceId) => {
      const live = sessionOfTrace(traceId);
      const agent = mayName(live);
      return { session: live?.numbered ?? agent, agent };
    },
    liveSessions: liveTracedSessions,
    cutOf: (agentId, startedAt, at) => cutOf(agentId, startedAt, at),
    inFlight: (agentId, delta) => requestInFlight(agentId, delta),
    // A request that opens a turn: the agent's checkout is snapshot as the request is forwarded (its edits come with
    // the answer's tools, after), the turn's start and the previous turn's end. Off the request's path: next tick.
    onRequest: (r) => {
      judgeConversation(r.traceId, r.surface, r.body);
      const asking = sessionOfTrace(r.traceId);
      if (asking && !asking.waiting) asking.numbered = !!uploadConsentAt() && (asking.numbered ?? mayName(asking));
      setImmediate(() => {
        const live = sessionOfTrace(r.traceId);
        if (!store || !live || !recorded(live) || !traceRecordingAllowed()) return;
        ask('a turn was not looked for', () => traceStore().opensTurnAt(r.traceId, r.surface, r.body), (opens) => {
          if (opens && recorded(live) && sessions.get(live.token) === live) void turnWorkspace().turnStarted(r.traceId, r.startedAt, folderOf(r.agentId));
        });
      });
    },
    record: (rec) => {
      if (!store) return;
      if (!requestRecorded(rec)) return;
      if (!traceRecordingAllowed()) return;
      ask(`a request of ${rec.traceId} was not recorded`, () => traceStore().ingest(rec), (recorded) => {
        if (!recorded) return;
        changed();
        // Its size as it stands, kept by the store: undefined while an older store is counted, which its first sweep does.
        ask('the size of the store was not read', () => traceStore().bytes(), (bytes) => {
          if (bytes !== undefined && bytes > traceSettingsOf(d.getSettings()).capBytes) sweepByItself();
        });
      });
    },
    onHold: (e) => {
      if ('cleared' in e) waits.delete(e.agentId); else waits.set(e.agentId, e);
      d.emit('endpoints:waiting', endpointWaits());
    },
  });
}

/** The owner's list as it stands in memory: a pair taken off counts at once, written or not. */
function listRules(): ListRules {
  const { pairs, excludeClosedModels } = traceSettingsOf(deps?.getSettings());
  return { pairs, excludeClosedModels };
}

/** The count of what the list leaves out that is under way, and the list it goes by. */
let leftOutCount: { list: string; answer: Promise<LeftOutKept[]> } | undefined;

/**
 * The recorded sessions of what the owner's list leaves out now (trace-db-local.ts LeftOutKept): counted, never deleted
 * by itself. Asks by the same list share the count under way, which ends on the store as it is at its end.
 */
export async function keptLeftOut(): Promise<LeftOutKept[]> {
  if (!store && !fs.existsSync(TRACES_DB_FILE)) return [];
  const rules = listRules();
  const list = JSON.stringify(rules);
  if (leftOutCount?.list === list) return leftOutCount.answer;
  const own = { list, answer: Promise.resolve(traceStore().keptLeftOut(rules)) };
  leftOutCount = own;
  try { return await own.answer; } finally { if (leftOutCount === own) leftOutCount = undefined; }
}

/** Those of one harness and model deleted, on the owner's word: `shown` is the number they were shown. */
export async function removeLeftOut(what: { harness: string; model: string }, shown: number): Promise<LeftOutRemoval> {
  if (!store && !fs.existsSync(TRACES_DB_FILE)) return { deleted: 0, kept: [] };
  const removal = await removeLeftOutOf(traceStore(), listRules, what, shown);
  if ('failed' in removal) console.error(`[traces] the sessions the list leaves out: ${removal.deleted} deleted, then ${removal.failed.error}`);
  return removal;
}

/** The trace gate of a live session, as it stands now. */
function liveGate(live: LiveSession): TraceGateInput | undefined {
  const d = deps;
  const agent = agentOf(live.agentId);
  if (!d || !agent) return undefined;
  return gateInputOf(d.getSettings(), { harness: live.harness, model: live.model, endpointId: live.endpointId });
}

/**
 * Whether one exchange of a traced session is recorded (BAC-877): the model it asked for and the model that served it,
 * each by the session's own rules. One the gate refuses is never recorded. A side request (a title) is left out alone;
 * a main one stops the session's recording for good, and what was recorded of it is removed: its answer is in every
 * later request's history, and nothing of the session can then be told apart from it. The owner's own settings are not
 * such a refusal (the Audit's I2 on #959): the session stopped as they changed (stopRecording), and what it recorded
 * before stays; deleting it is Delete's, apart. A request of a terminal closed since is judged like any other.
 */
function requestRecorded(rec: WireRecord): boolean {
  const live = sessionOfTrace(rec.traceId);
  if (!live || !recorded(live)) return false;
  let models: { asked?: string; served?: string };
  try {
    models = { asked: parseRequest(rec.surface, rec.requestBody)?.model, served: parseResponse(rec.surface, rec.status, rec.contentType, rec.responseBody).modelServed };
  } catch {
    models = {};
  }
  // A terminal closed since may be of an agent removed since: its session is judged by its own.
  const gate = sessions.get(live.token) === live ? liveGate(live)
    : gateInputOf(deps?.getSettings(), { harness: live.harness, model: live.model, endpointId: live.endpointId });
  const decision = gate ? requestDecision(gate, models) : { traced: false, code: 'agent-off' as const, reason: 'the agent is gone' };
  if (decision.traced) return true;
  // A request of the session recorded while the store says whether this one is a side request goes with the rest: the
  // deletion is asked after it.
  ask(`${rec.traceId} was not looked at`, () => traceStore().isSideRequest(rec), (side) => {
    if (side) return;
    live.traced = false;
    live.notRecorded = { code: decision.code === 'agent-off' ? 'not-on-list' : decision.code, at: Date.now() };
    recordingSwitch?.left(live.agentId);
    ask(`${rec.traceId} was not removed`, () => traceStore().remove({ traceIds: [rec.traceId] }), () => changed());
    console.warn(`[traces] ${rec.traceId} is no longer recorded, and what was is removed: a request ${decision.reason}`);
  });
  return false;
}

export function stopTracesRuntime(): void {
  running = false;
  stopEndpointProxy();
  if (pauseTimer) clearInterval(pauseTimer);
  pauseTimer = null;
  pause = null;
  unwatchPower?.();
  unwatchPower = null;
  queueEvents?.();
  queueEvents = null;
  if (prTimer) clearInterval(prTimer);
  prTimer = null;
  if (harnessLogsTimer) clearInterval(harnessLogsTimer);
  harnessLogsTimer = null;
  endedFollowed.length = 0;
  if (sweepTimer) clearInterval(sweepTimer);
  sweepTimer = null;
  if (uploadTimer) clearInterval(uploadTimer);
  if (deletionSoon) clearTimeout(deletionSoon);
  deletionSoon = null;
  if (uploadSoon) clearTimeout(uploadSoon);
  uploadTimer = null;
  uploadSoon = null;
  if (trainingSoon) clearTimeout(trainingSoon);
  trainingSoon = null;
  // An off still held in memory is tried once more before Tars stops; what does not hold is said in the log.
  if (heldTraining && !persistHeldTraining()) console.error('[traces] training off was not saved before Tars stopped: the next start reads the switch as it was');
  if (trainingRetry) clearTimeout(trainingRetry);
  trainingRetry = null;
  heldTraining = undefined;
  trainingUnsaved = undefined;
  if (allowedDirty && !persistAllowed()) console.error('[traces] the list of trainable sessions was not saved before Tars stopped');
  if (allowedRetry) clearTimeout(allowedRetry);
  allowedRetry = null;
  allowed = undefined;
  allowedDirty = false;
  allowedNote = undefined;
  unreadableNote = undefined;
  markNote = undefined;
  // A write still owed is tried once more before Tars stops: another save may have written the settings since (the
  // window's own, an agent's), and only this one puts a consent dropped for a revoke back.
  if (persistRetry) {
    clearTimeout(persistRetry);
    persistRetry = null;
    persistSettings();
    // Failed again: no retry outlives the runtime.
    if (persistRetry) clearTimeout(persistRetry);
    persistRetry = null;
  }
  // The interventions' state is this run's.
  windowKeys.dispose();
  lastKeys.clear();
  tarsEndings.clear();
  clearRequestInFlight();
  if (settleAgain) clearInterval(settleAgain);
  settleAgain = null;
  unsettled = false;
  // A consent dropped for a revoke that is still not written stays dropped: the next start reads closed.
  consentHeldForRevoke = undefined;
  revokeComesBack = false;
  uploader = null;
  workspace = null;
  sweeping = 'no';
  sweepsUnderWay = 0;
  leftOutCount = undefined;
  limitsUnknown = false;
  // What was asked before is done first, then its thread closes the file (flushTraces waited for it at a quit).
  void store?.close();
  store = null;
}

export function endpointWaits(): Array<Extract<HoldEvent, { since: number }>> {
  return [...waits.values()];
}

export function endpointWaitOf(agentId: string): Extract<HoldEvent, { since: number }> | undefined {
  return waits.get(agentId);
}

/** Whether this agent runs its harness on an endpoint: one of the five, with an endpoint chosen. */
function onEndpoint(agent: AgentStatus | undefined): agent is AgentStatus & { endpointId: string } {
  return !!agent?.endpointId && ENDPOINT_HARNESSES.includes(agent.provider as typeof ENDPOINT_HARNESSES[number]);
}

/**
 * What the agent's harness is given to reach its endpoint (endpoint-harness.ts), or null when it runs on none.
 * For pi, Tars's provider in its models.json is brought up to date here, before the launch reads it.
 */
/** The model's real limits the owner set on the agent's endpoint, given to its harness at launch (trace feature C2). */
function endpointLimitsOf(endpointId: string | undefined): { contextWindow?: number; maxOutputTokens?: number } {
  const e = (deps?.getSettings().inferenceEndpoints ?? []).find(x => x.id === endpointId);
  return { contextWindow: e?.contextWindow, maxOutputTokens: e?.maxOutputTokens };
}

export function endpointLaunchForAgent(agentId: string | undefined, harness: string): EndpointLaunch | null {
  if (!agentId || !deps) return null;
  const agent = agentOf(agentId);
  if (!onEndpoint(agent) || agent.provider !== harness || !agent.model) return null;
  const launch = endpointLaunchFor(harness, { proxyBase: PROXY_BASE, model: agent.model, ...endpointLimitsOf(agent.endpointId) });
  if (launch && harness === 'pi') {
    const file = path.join(process.env.PI_CODING_AGENT_DIR || path.join(os.homedir(), '.pi', 'agent'), 'models.json');
    const models = (deps.getSettings().inferenceEndpoints ?? []).filter(e => e.approved).flatMap(e => e.models ?? []);
    try {
      fs.mkdirSync(path.dirname(file), { recursive: true });
      updateSharedJsonSync<Record<string, unknown>>(file, current => piModelsWithEndpoint(current, PROXY_BASE, models, { model: agent.model!, contextWindow: launch.given.contextWindow, outputCap: launch.given.outputCap }), { createMode: 0o600 });
    } catch (err) {
      console.error(`[endpoints] pi's models.json not updated: ${(err as Error).message}`);
    }
  }
  return launch;
}

const isApproved = (e: InferenceEndpoint): boolean => e.approved === true && !!e.approvedBaseUrl && e.approvedBaseUrl === e.baseUrl;

/**
 * Binds the endpoint proxy when an approved endpoint exists: at launch (main.ts, initApiServer) and as the window
 * approves one (handlers/traces-handlers.ts), so that it listens before the first agent on it starts and that start is
 * not refused. An install with no endpoint binds no port of it.
 */
export function ensureEndpointProxy(): void {
  const d = deps;
  if (!d) return;
  if (!(d.getSettings().inferenceEndpoints ?? []).some(isApproved)) return;
  ensureProxy();
}

/** The agent, when its harness is pointed at the endpoint proxy. */
function agentOnProxy(agentId: string | undefined): AgentStatus | null {
  if (!deps || !agentId) return null;
  const agent = agentOf(agentId);
  if (!onEndpoint(agent) || !agent.model) return null;
  return endpointLaunchFor(String(agent.provider), { proxyBase: PROXY_BASE, model: agent.model, ...endpointLimitsOf(agent.endpointId) }) ? agent : null;
}

/** The refusal of an agent on the proxy while it does not listen: the approval its endpoint lacks, else to try again. */
function refusalNow(agent: AgentStatus): ModelServersNotReady | null {
  if (isEndpointProxyListening()) return null;
  const name = agent.name || agent.id;
  console.warn(`[endpoint-proxy] ${name} was not started: nothing of Tars's listens on 127.0.0.1:${ENDPOINT_PROXY_PORT} yet, and its token would go to whatever holds that port.`);
  const e = (deps?.getSettings().inferenceEndpoints ?? []).find(x => x.id === agent.endpointId);
  return new ModelServersNotReady(e && !isApproved(e) ? notApprovedWords(e.name) : notReadyWords(name));
}

/**
 * Why an agent may not start while Tars cannot tell which service it runs on, or null (services/own-key-route.ts
 * routeUnknown). Both are asked, since a start reads both: the settings in memory, and the file, which a terminal's
 * environment and a command line are made from. Its failures: __tests__/electron/core/unread-settings-start.test.ts.
 */
export function serviceRefusal(agentId: string | undefined): ModelServersNotReady | null {
  const agent = agentId ? agentOf(agentId) : undefined;
  if (!agent) return null;
  const fileUnread = () => routeUnknown(agent.provider, { ...loadSettingsWithSecrets(), keptOnOpenRouter: undefined })
    && readKeptFile(APP_SETTINGS_FILE, jsonObject).is === 'unreadable';
  if (!routeUnknown(agent.provider, deps?.getSettings()) && !fileUnread()) return null;
  return new ModelServersNotReady(settingsUnreadWords(agent.name || agent.id));
}

/**
 * Before a start ends or opens a terminal: waits for the endpoint proxy as the start waits for the local API, for as
 * long as endpointProxySettled says, then answers the refusal, or null when the agent may start. The proxy is started
 * first, so a start after a give-up begins a fresh schedule and waits for it. No token is minted meanwhile. An agent on
 * no endpoint does not wait. One whose service is not known yet is refused here too (serviceRefusal).
 */
export async function waitForEndpointProxy(agentId: string | undefined): Promise<ModelServersNotReady | null> {
  const unknown = isQuitting() ? null : serviceRefusal(agentId);
  if (unknown) return unknown;
  const agent = agentOnProxy(agentId);
  // Quitting, the proxy is stopped for good, and the spawn refuses by itself (core/quit-state.ts).
  if (!agent || isQuitting()) return null;
  ensureProxy();
  await endpointProxySettled();
  return isQuitting() ? null : refusalNow(agent);
}

/**
 * Why an endpoint agent may not start yet, or null when it may (core/agent-pty.ts, beside refuseOnFullDisk, before
 * the terminal token is minted): an endpoint agent is pointed at the proxy on 127.0.0.1:<ENDPOINT_PROXY_PORT> with a
 * token of its terminal's, so it must not start while whatever holds that port could receive both. The last guard,
 * whoever spawns: the starts have waited before it (waitForEndpointProxy). The words are the ones drawn for the
 * Dashboard's line (frame S2sGq); the port and the attempts are in the log. And the last guard of serviceRefusal.
 */
export function endpointProxyRefusal(agentId: string | undefined): ModelServersNotReady | null {
  const unknown = serviceRefusal(agentId);
  if (unknown) return unknown;
  const agent = agentOnProxy(agentId);
  if (!agent) return null;
  ensureProxy();
  return refusalNow(agent);
}

/**
 * At an agent terminal's spawn: its endpoint session, minted, and the variables that carry its token. Empty for an
 * agent on no endpoint. The token is revoked by closeEndpointSession when the terminal exits.
 */
export function openEndpointSession(agentId: string, places?: Omit<StartPlaces, 'dataDir'>): { env: Record<string, string>; token?: string } {
  if (!deps) return { env: {} };
  // Why this terminal opens, said by its start: read once, whether or not the session is traced.
  const note = takeSessionStart(agentId);
  // What Tars put in the prompt this terminal starts on (start-context.ts): taken by this spawn alone, traced or not.
  const injected = takePromptInjections(agentId);
  const agent = agentOf(agentId);
  if (!onEndpoint(agent) || !agent.model) return { env: {} };
  const harness = String(agent.provider);
  const launch = endpointLaunchFor(harness, { proxyBase: PROXY_BASE, model: agent.model, ...endpointLimitsOf(agent.endpointId) });
  if (!launch) return { env: {} };
  ensureProxy();
  const settings = deps.getSettings();
  const endpoint = (settings.inferenceEndpoints ?? []).find(e => e.id === agent.endpointId);
  const decision = traceDecision(gateInputOf(settings, { harness, model: agent.model, endpointId: agent.endpointId }));
  recordingSettingsChanged();
  const token = `tep_${randomBytes(24).toString('hex')}`;
  const traceId = `tr_${Date.now().toString(36)}${randomBytes(8).toString('hex')}`;
  const live: LiveSession = {
    token, traceId, agentId, endpointId: agent.endpointId, traced: false, harness, model: agent.model, startedAt: Date.now(),
    ...(note?.taskRef ? { startRef: note.taskRef } : {}), named: new Map(),
  };
  sessions.set(token, live);
  /** The session in the store, and what it started from. */
  const record = () => {
    // Read before this session is one of those a change is marked in.
    const recordingStopped = !traceRecordingAllowed();
    live.traced = true;
    // Opened while training and sharing are on: on the private list of trainable sessions, which no agent reaches.
    // Opened while either is off, it is on no list, and never trainable. A Claude Code session never is, whatever the
    // switch (the owner's rule, 17/12): it is shared, and on no list.
    const trainable = trainingNow() && !NEVER_TRAINABLE_HARNESSES.has(harness);
    if (trainable) allowSession(traceId);
    try {
      const start = startOf(agent, note);
      // What it starts from: the instruction files its harness loads now, and what Tars injected into its prompt.
      live.startFiles = injected.reduce(withInjected, places ? hashedFiles(instructionFilesOf({
        ...places, dataDir: DATA_DIR,
      })) : []);
      start.startContext = startContextOf(harness, live.startFiles);
      live.readsHookContext = places?.binary === 'claude';
      const notOpened = (err: unknown) => {
        console.error(`[traces] session not opened: ${(err as Error).message}`);
        live.traced = false;
      };
      // With what the harness was given at this launch: the endpoint's window and cap, whether it compacts on its own.
      // The session that had this task before is linked there (trace-store.ts openSession).
      ask('', () => traceStore().openSession({
        traceId, projectPath: agent.projectPath, agentId, agentName: agent.name, harness,
        endpointId: agent.endpointId, endpointName: endpoint?.name, endpointBaseUrl: endpoint?.approvedBaseUrl, model: agent.model!, startedAt: live.startedAt,
        // Training as it stands now; turned off while the session runs, it is false for good (setTraining).
        training: trainable,
      }, start, launch.given), undefined, notOpened);
      if (live.traced) {
        changed();
        if (recordingStopped) markGap(traceId, 'recording-stopped', live.startedAt);
        describeSession(live, agent);
      }
    } catch (err) {
      console.error(`[traces] session not opened: ${(err as Error).message}`);
      live.traced = false;
    }
    // The commit and branch it starts from, in the folder it works in: git through safe-git (execFile, an argv array).
    if (live.traced) {
      void gitOutcome(agent.worktreePath || agent.projectPath).then(({ branch, head }) => {
        if (!store || !recorded(live)) return;
        ask('start commit not recorded', () => traceStore().setStart(traceId, { commit: head, branch }), (set) => { if (set) changed(); });
      });
    }
  };
  const resumed = takeTerminalResumes(agentId);
  if (!decision.traced) live.notRecorded = { code: decision.code, at: live.startedAt };
  // A conversation that may have lived while recording was off is not recorded: one Tars resumes is known now, any
  // other by its first request (judgeConversation).
  else if (!recordingSwitch?.needsNew(agentId)) record();
  else if (resumed) live.notRecorded = { code: 'lived-while-off', at: live.startedAt };
  else live.waiting = { record, notes: [] };
  const env: Record<string, string> = {};
  for (const name of launch.tokenVars) env[name] = token;
  return { env, token };
}

/** The machine's facts, read once per run (session-environment.ts). */
let machine: Promise<MachineFacts> | null = null;
let versionReader: ReturnType<typeof harnessVersions> | null = null;

function harnessVersionReader(): ReturnType<typeof harnessVersions> {
  versionReader ??= harnessVersions({
    probe: probeVersion,
    // The PATH the agents' terminals get, the configured CLI folders first.
    path: () => buildFullPath(cliPathDirs(deps?.getSettings().cliPaths as Record<string, unknown> | undefined)),
  });
  return versionReader;
}

/**
 * A traced session just opened: what is its own read now (Tars's version, the locale, the time zone, the power), the
 * machine's facts and the harness's exact version as soon as they are read, each kept with it as a change.
 */
function describeSession(live: LiveSession, agent: AgentStatus): void {
  const { traceId, startedAt } = live;
  const d = deps;
  if (!d) return;
  const intl = Intl.DateTimeFormat().resolvedOptions();
  const read = <T>(f: (() => T) | undefined): T | undefined => { try { return f?.(); } catch { return undefined; } };
  const own = {
    at: startedAt, tarsArch: process.arch, tarsVersion: d.clientVersion,
    locale: read(() => d.locale?.()) || intl.locale, timeZone: intl.timeZone, onBattery: read(() => d.power?.isOnBatteryPower()),
  };
  machine ??= machineFacts(nodeEnvironmentIo(d.systemVersion));
  void machine.then(async (m) => {
    if (!store || !recorded(live)) return;
    await traceStore().setEnvironment(traceId, sessionEnvironment(m, own));
    changed();
  }).catch(err => console.error(`[traces] the environment of ${traceId} was not kept: ${(err as Error).message}`));
  const binary = read(() => d.launchedBinary?.(agent));
  if (!binary) return;
  void harnessVersionReader().of(binary).then(async (version) => {
    if (!version || !store || !recorded(live)) return;
    await traceStore().setHarnessVersion(traceId, version);
    changed();
  }).catch(err => console.error(`[traces] the harness version of ${traceId} was not kept: ${(err as Error).message}`));
}

/** The traced sessions open now, on this computer: what each request records it was sent among. */
function liveTracedSessions(): number {
  let n = 0;
  for (const s of sessions.values()) if (s.traced) n++;
  return n;
}

/** Electron's power events, and the kind each is kept as. */
const POWER_EVENTS: Array<[event: string, kind: TraceEvent['kind']]> = [
  ['suspend', 'sleep'], ['resume', 'wake'], ['on-battery', 'battery'], ['on-ac', 'ac'],
];
let unwatchPower: (() => void) | null = null;

/** A power event, stamped on every traced session open now: a session cut by sleep is not a session abandoned. */
export function notePowerEvent(kind: TraceEvent['kind'], at = Date.now()): void {
  if (!traceRecordingAllowed()) return;
  for (const s of sessions.values()) {
    if (recorded(s)) ask(`the ${kind} event was not kept on ${s.traceId}`, () => traceStore().addEvent(s.traceId, { at, kind }), () => changed());
  }
}

function watchPower(power: PowerSource | undefined): void {
  if (!power || unwatchPower) return;
  const offs = POWER_EVENTS.map(([event, kind]) => {
    const listener = () => notePowerEvent(kind);
    power.on(event, listener);
    return () => { power.removeListener(event, listener); };
  });
  unwatchPower = () => { for (const off of offs) off(); };
}

/** At the terminal's exit: the token opens nothing any more, and its trace is ended. */
export function closeEndpointSession(token: string | undefined): void {
  if (!token) return;
  recordingSettingsChanged();
  const live = sessions.get(token);
  sessions.delete(token);
  if (!live) return;
  waits.delete(live.agentId);
  windowKeys.forget(live.agentId);
  live.waiting = undefined;
  closedSessions.set(live.traceId, live);
  for (const traceId of closedSessions.keys()) if (closedSessions.size > CLOSED_KEPT) closedSessions.delete(traceId);
  if (!live.traced) return;
  endTracedSession(live, Date.now());
}

/** A traced session ended in the store, at its terminal's close. */
function endTracedSession(live: LiveSession, endedAt: number): void {
  const stays = whileRecordingStays();
  // Its harness's log, if read here, is still read a while for what it writes as it exits.
  const followed = followedOf(live, endedAt);
  if (followed) endedFollowed.push(followed);
  const agent = agentOf(live.agentId);
  const folder = agent?.worktreePath || agent?.projectPath;
  // The last turn's end, then each turn's survival (turn-workspace.ts).
  const lastTurn = traceRecordingAllowed() ? turnWorkspace().sessionEnded(live.traceId, endedAt, folder).catch(() => undefined) : Promise.resolve(undefined);
  const ended = gitOutcome(folder).then(async (git) => {
    let ok = false;
    try {
      // Recording turned off meanwhile: its end alone is written, or it would read as open for good.
      if (!stays()) { await traceStore().endTrace(live.traceId, endedAt); changed(); return false; }
      const counts = await traceStore().requestCounts(live.traceId);
      const tasks = await tasksOf(live, endedAt, stays);
      const ownId = [...live.named].find(([, n]) => n.ref === live.startRef)?.[0];
      const task = tasks.find(t => t.id === ownId) ?? tasks[0];
      // endTrace puts the gates already linked back into the outcome it writes, within what the tasks leave of 12 KiB
      // (trace-store.ts refreshGates): the tasks first, then the gates.
      await traceStore().endTrace(live.traceId, endedAt, stays() ? boundOutcomeTasks({
        ...git, heldRequests: counts.held, requestErrors: counts.errors, abandonedWhileHeld: counts.abandoned,
        ...(task ? { task } : {}), ...(tasks.length ? { tasks } : {}),
      }) : undefined);
      changed();
      ok = true;
    } catch (err) {
      console.error(`[traces] session not ended: ${(err as Error).message}`);
    }
    // The harness's own log names its compactions, read once the end is written (trace feature C2).
    if (stays()) readCompactionsOf(live, folder, endedAt, stays);
    return ok;
  });
  // Once the last turn's head and the branch are known: the project's verdicts linked again for this session.
  void Promise.all([lastTurn, ended]).then(async ([, ok]) => {
    if (!ok || !folder || !stays()) return;
    if (await relinkSession({ store: traceStore(), may: stays }, live.traceId, folder)) changed();
  }).catch((err) => console.error(`[traces] verdicts not linked again at the session's end: ${(err as Error).message}`));
}

/**
 * What started a traced session, at its spawn: an agent asleep wakes, whatever started it; else what its start said
 * (core/session-start.ts), else `unknown`, never a guess. A task that came with a ref carries its queue times from the
 * agent's queue, and reads `redelegation` when another session had that ref before (trace-store.ts openSession).
 */
function startOf(agent: AgentStatus, note: ReturnType<typeof takeSessionStart>): TraceStart {
  const start: TraceStart = {
    trigger: agent.status === 'asleep' ? 'wake' : note?.trigger ?? 'unknown',
    ...(note?.via ? { via: note.via } : {}), ...(note?.requesterAgentId ? { requesterAgentId: note.requesterAgentId } : {}),
  };
  if (!note?.taskRef) return start;
  start.taskRef = note.taskRef;
  const queued = deps?.queue?.lookup(note.taskRef);
  if (queued) start.queuedAt = queued.task.queuedAt;
  const run = deps?.queue?.busyRun(agent.id);
  if (run?.taskRef === note.taskRef) start.handedAt = run.since;
  return start;
}

/**
 * What Tars injects into a session after its terminal started (start-context.ts): the bootstrap and the memory a
 * SessionStart hook is served, added to the start of the agent's newest traced session, hashed as served, when its CLI
 * reads them. The first of each is the start's: a later one (a hook after a /clear or a compaction) leaves it as it is.
 */
export function noteHookInjection(agentId: string, what: Injected, text: string): void {
  if (heldForLater(agentId, () => noteHookInjection(agentId, what, text))) return;
  const live = liveSessionOf(agentId);
  if (live?.readsHookContext) addToStart(live, injectedEntry(what, text));
}

/** An injection added to a session's start context, once per label: whether it was added. */
function addToStart(live: LiveSession | undefined, entry: StartContextFile): boolean {
  if (!live?.startFiles) return false;
  const files = withInjected(live.startFiles, entry);
  if (files === live.startFiles) return false;
  live.startFiles = files;
  ask('start context not recorded', () => traceStore().setStart(live.traceId, { startContext: startContextOf(live.harness, files) }), (set) => { if (set) changed(); });
  return true;
}

// What Tars composes into a first prompt goes to the agent's traced session already open when that session takes it
// (the window's Start spawns the terminal first), else to the next spawn (start-context.ts notePromptInjection).
setOpenSessionSink((agentId, entry) => heldForLater(agentId, () => { addToStart(liveSessionOf(agentId), entry); }) || addToStart(liveSessionOf(agentId), entry));

/** The newest traced session of an agent's terminal. */
function liveSessionOf(agentId: string): LiveSession | undefined {
  let found: LiveSession | undefined;
  for (const s of sessions.values()) if (s.agentId === agentId && s.traced) found = s;
  return found && recorded(found) ? found : undefined;
}

/**
 * The agents' queues, told to their traced session: a queued task's run named by the ledger (its queue times, and the
 * session's own task when it started for it), and a task that left the line never to start, the demand the endpoint
 * never saw. An agent with no traced session has nowhere to keep either.
 */
function onQueueEvent(e: QueueEvent): void {
  if (heldForLater(e.agentId, () => onQueueEvent(e))) return;
  if (!traceRecordingAllowed()) return;
  const live = liveSessionOf(e.agentId);
  if (!live) return;
  const told = (set: boolean) => { if (set) changed(); };
  if (e.kind === 'named') {
    live.named.set(e.taskId, { ref: e.ref, queuedAt: e.queuedAt, handedAt: e.handedAt });
    if (e.ref === live.startRef) ask('a queue event not recorded', () => traceStore().setStart(live.traceId, { taskId: e.taskId }), told);
  } else {
    ask('a queue event not recorded', () => traceStore().addLostDemand(live.traceId, { kind: 'queue_drop', ref: e.ref, queuedAt: e.queuedAt, at: e.at, reason: e.reason }), told);
  }
}

/**
 * Every task of the ledger this session ran: the agent's tasks whose time meets the session's, in order, each with
 * its queue times. A queued task's come from the queue; one handed over without it takes the hand-off's time; one the
 * owner typed, which nobody handed over, was queued and handed at its turn. Its first request is the session's first
 * after it was handed. The same task in another session is linked both ways (`alsoIn`), the other session's change
 * sequence moved with it.
 */
async function tasksOf(live: LiveSession, endedAt: number, stays: () => boolean): Promise<TraceTask[]> {
  const ledger = liveTaskLedger();
  if (!ledger) return [];
  const ran = ledger.tasks()
    .filter(t => t.agentId === live.agentId && t.startedAt <= endedAt && (t.endedAt ?? endedAt) >= live.startedAt)
    .sort((a, b) => a.startedAt - b.startedAt);
  const tasks: TraceTask[] = [];
  for (const t of ran) {
    const queued = live.named.get(t.id);
    const handedAt = queued?.handedAt ?? t.handedAt ?? (t.source === 'terminal' ? t.startedAt : undefined);
    const queuedAt = queued?.queuedAt ?? handedAt;
    const firstRequestAt = await traceStore().firstRequestAt(live.traceId, handedAt ?? t.startedAt);
    const task: TraceTask = {
      id: t.id, ...(queued ? { ref: queued.ref } : {}), source: t.source,
      ...(t.parentTaskId ? { parentTaskId: t.parentTaskId } : {}), ...(t.requesterAgentId ? { requesterAgentId: t.requesterAgentId } : {}),
      status: t.outcome, ...(queuedAt !== undefined ? { queuedAt } : {}), ...(handedAt !== undefined ? { handedAt } : {}),
      startedAt: t.startedAt, ...(firstRequestAt !== undefined ? { firstRequestAt } : {}), ...(t.endedAt !== null ? { endedAt: t.endedAt } : {}),
    };
    const others = await traceStore().sessionsWithTask(t.id, live.traceId);
    if (others.length) {
      task.alsoIn = others;
      for (const other of others) if (stays()) await traceStore().linkTask(other, t.id, live.traceId);
    }
    tasks.push(task);
  }
  return tasks;
}

/**
 * The end of a pull request, into the ended sessions whose branch it was: in a project of its repository, on its
 * branch, started before it was merged or closed. Once per session: one that has it is never asked again. Returns
 * how many sessions took it.
 */
export function applyPrStates(states: Array<PrState & { projects: string[] }>, now: number = Date.now()): number | Promise<number> {
  if (!recordingOn()) return 0;
  return whenAnswered(traceStore().applyPrStates(states, now - PR_WAIT_DAYS * 86_400_000), (written) => {
    if (written) changed();
    return written;
  });
}

/**
 * How long an ended session waits for its branch's pull request: past it, gh is no longer asked for it. A branch never
 * opened as one would keep gh asked every 5 minutes for the life of the install.
 */
export const PR_WAIT_DAYS = 14;

/** The repository's default branch, by origin's HEAD; main and master when origin names none. */
async function defaultBranchesOf(folder: string): Promise<string[]> {
  const head = await safeGit(folder, ['symbolic-ref', '--quiet', '--short', 'refs/remotes/origin/HEAD'], { timeout: 5000 })
    .then(r => r.stdout.trim(), () => '');
  return head.startsWith('origin/') ? [head.slice('origin/'.length)] : ['main', 'master'];
}

/**
 * The ended sessions gh is asked about: ended within PR_WAIT_DAYS, on a branch other than their repository's default,
 * which never gets a pull request of its own.
 *
 * A pull request is read among the 50 its repository closed last (prStatesOf). One that closed while 50 others closed
 * after it, before a read found it (Tars off for days in a busy repository), is not found: its sessions wait out
 * PR_WAIT_DAYS and keep no `pr`.
 */
export async function sessionsToAskForPr(now: number = Date.now()): Promise<Array<{ traceId: string; projectPath: string; branch: string; startedAt: number }>> {
  const awaiting = await traceStore().awaitingPullRequest(now - PR_WAIT_DAYS * 86_400_000);
  const defaults = new Map<string, string[]>();
  const asked: typeof awaiting = [];
  for (const s of awaiting) {
    if (!defaults.has(s.projectPath)) defaults.set(s.projectPath, await defaultBranchesOf(s.projectPath));
    if (!defaults.get(s.projectPath)!.includes(s.branch)) asked.push(s);
  }
  return asked;
}

/** One read of the pull requests of the projects whose ended sessions wait for one (none: no gh is run). */
function prWatchPass(): void {
  if (!deps || !recordingOn() || (!store && !fs.existsSync(TRACES_DB_FILE))) return;
  const stays = whileRecordingStays();
  sessionsToAskForPr()
    .then((sessions) => {
      const projects = [...new Set(sessions.map(s => s.projectPath))];
      return projects.length ? prStatesOfProjects(projects).then(async (states) => { if (stays()) await applyPrStates(states); }) : undefined;
    })
    .catch((err) => { console.error(`[traces] pull requests not read: ${(err as Error).message}`); });
}

/**
 * At a session's end, the compactions its harness logged (trace feature C2): codex's rollout of this session (by its
 * own session id), Qwen Code's transcript of the agent's folder that alone overlaps the session. Read only, from the
 * agent's own folders, bounded (harness-compactions.ts). What the wire saw meanwhile stays; the log names it.
 */
function readCompactionsOf(live: LiveSession, folder: string | undefined, endedAt: number, stays: () => boolean): void {
  if (live.harness !== 'codex' && live.harness !== 'qwen-code') return;
  const failed = (err: unknown) => console.error(`[traces] the compactions of ${live.traceId} were not read: ${(err as Error).message}`);
  ask('', () => traceStore().list({ traceId: live.traceId, limit: 1 }), (page) => {
    // Read asynchronously (fs.promises, bounded): a session's end never holds the main process on the files.
    void readHarnessCompactions({
      harness: live.harness, codexHome: codexHome(), qwenHome: path.join(os.homedir(), '.qwen'), cwd: folder,
      nativeSessionId: page.sessions[0]?.nativeSessionId, startedAt: live.startedAt, endedAt,
    }).then(async (events) => {
      // The runtime stopped meanwhile (Tars quitting): nothing is written, and the store the stop closed stays closed
      // (traceStore() would open it again). As noteToolCall checks.
      if (!deps || !store || !stays()) return;
      await store.applyHarnessCompactions(live.traceId, events);
      changed();
    }).catch(failed);
  }, failed);
}

/**
 * The branch and head of the folder the agent worked in, when it is a git checkout: through safe-git, like every git
 * call of the main process (its environment, its git command, its guards).
 */
function gitOutcome(folder: string | undefined): Promise<{ branch?: string; head?: string }> {
  if (!folder) return Promise.resolve({});
  const git = (args: string[]) => safeGit(folder, args, { timeout: 5000 })
    .then(r => r.stdout.trim() || undefined, () => undefined);
  return Promise.all([git(['rev-parse', '--abbrev-ref', 'HEAD']), git(['rev-parse', 'HEAD'])]).then(([branch, head]) => ({
    ...(branch ? { branch } : {}), ...(head ? { head } : {}),
  }));
}

/** The trace an agent's current terminal records, if any: its newest. */
export function liveTraceOf(agentId: string): string | undefined {
  return liveSessionOf(agentId)?.traceId;
}

type Sender =
  | { kind: 'agent'; id: string; name?: string }
  | { kind: 'tars' }
  | { kind: 'channel'; channel: string }
  | { kind: 'user'; via: string }
  | { kind: 'owner-relay'; by: { id: string; name?: string } };

/** What Tars typed into a traced agent's terminal, and from whom: the turn it opens is attributed to them. */
export function noteTypedForTraces(origin: { agentId: string; from?: string; sender?: Sender; taskRef?: string } | undefined, text: string, at: number = Date.now()): void {
  if (!origin || !deps || heldForLater(origin.agentId, () => noteTypedForTraces(origin, text, at))) return;
  const traceId = store ? liveTraceOf(origin.agentId) : undefined;
  if (!traceId || !traceRecordingAllowed()) return;
  const s = origin.sender;
  let author: Exclude<TurnAuthor, 'unknown'> = 'user';
  let detail: string | undefined;
  let closed = false;
  if (s?.kind === 'agent') {
    const sender = deps.getAgent(s.id);
    // Anyone with the orchestrator's powers, a chat's runner included, writes as an orchestrator (core/agent-role.ts).
    author = sender && hasOrchestratorPowers(sender) ? 'orchestrator' : 'agent';
    detail = `${s.name ?? sender?.name ?? s.id} (${sender?.provider ?? 'unknown'}${sender?.model ? ` ${sender.model}` : ''})`;
    // Closed, unless on an endpoint's open model: Claude Code's words are its own, whatever the endpoint serves it,
    // and an endpoint may serve a closed model by name (a gateway's claude-*, the Audit's M4 on #932).
    closed = !onEndpoint(sender) || sender.provider === 'claude' || closedModel(sender.model);
  } else if (s?.kind === 'tars') {
    author = 'tars';
  } else if (s?.kind === 'channel') {
    author = 'relay';
    detail = s.channel;
  } else if (s?.kind === 'user') {
    author = 'user';
    detail = s.via;
  } else if (s?.kind === 'owner-relay') {
    author = 'user';
    detail = `relayed by ${s.by.name ?? s.by.id}`;
  } else if (origin.from) {
    detail = origin.from;
  }
  // With the ref of the task these words hand over, if they do: the turn they open carries it (#675).
  ask('typed input not noted', () => traceStore().noteTypedInput({ agentId: origin.agentId, traceId, at, author, authorDetail: detail, text, closed, ...(origin.taskRef ? { taskRef: origin.taskRef } : {}) }));
}

// ── Interventions and the cause of a cut (trace feature B3, 27/11) ────────

export { CORRECTION_WINDOW_MS };

/** A key is the cause of a harness's hang-up that comes within this of it, during the request. */
const KEY_CUT_MS = 10_000;
/** Tars ending a terminal is the cause of a hang-up that comes within this of it, of a request begun before. */
const TARS_CUT_MS = 30_000;
/** A CLI's log of an interrupted turn ties to a cut its watcher read within this. */
const CLI_TIE_MS = 60_000;
/** A generic ending (a terminal replaced) keeps the cause a caller named this shortly before (a restart). */
const NAMED_ENDING_MS = 2000;

/** Where Tars ends an agent's terminal: what a cut by Tars and an interruption say. */
export type TarsEnding = 'stop' | 'restart' | 'sleep' | 'remove' | 'quit' | 'replace';
type During = InterventionDuring;

/** The last Esc or Ctrl-C from the window, per agent. */
const lastKeys = new Map<string, { key: InterruptKey; at: number }>();
/** The last time Tars ended an agent's terminal, and why. */
const tarsEndings = new Map<string, { cause: TarsEnding; at: number }>();

/** A request of the agent's in flight (+1) or over (-1): the proxy's count (endpoint-proxy.ts inFlight). */
export function requestInFlight(agentId: string, delta: number): void {
  noteRequestInFlight(agentId, delta);
}

/** What the agent was doing when a key came: answering (a request in flight), running tools (its turn open), or neither. */
function duringOf(live: LiveSession): During | undefined | Promise<During | undefined> {
  if (requestInFlightCount(live.agentId) > 0) return 'answer';
  const unread = (err: unknown) => { console.error(`[traces] the turn's state not read: ${(err as Error).message}`); return undefined; };
  try {
    // Asked now, after every request recorded before: the turn as the key met it.
    const open = whenAnswered(traceStore().lastTurnOpen(live.traceId), (is): During | undefined => (is ? 'tools' : undefined));
    return open instanceof Promise ? open.catch(unread) : open;
  } catch (err) {
    return unread(err);
  }
}

function addIntervention(live: LiveSession | undefined, e: InterventionEvent): void {
  if (live && recorded(live) && traceRecordingAllowed()) ask('an intervention not recorded', () => traceStore().addIntervention(live.traceId, e), (set) => { if (set) changed(); });
}

/** An interruption on the session as it was when it came, once it is known what it cut: nothing, at an idle prompt. */
function interrupted(live: LiveSession | undefined, during: During | undefined | Promise<During | undefined>, e: { at: number; by: Extract<InterventionEvent, { kind: 'interrupted' }>['by'] }): void {
  ask('an interruption not recorded', () => during, (what) => { if (what) addIntervention(live, { kind: 'interrupted', at: e.at, by: e.by, during: what }); });
}

const windowKeys = new InterruptKeys<{ live: LiveSession; during: During | undefined | Promise<During | undefined> } | undefined>((agentId, key, at, cut) => {
  lastKeys.set(agentId, { key, at });
  // Into a turn only: an Esc at an idle prompt cuts nothing.
  if (cut) interrupted(cut.live, cut.during, { at, by: key });
});

/**
 * Keys a person typed from the window into an agent's terminal (core/pty-manager.ts writeHumanInput), read for a lone
 * Esc or Ctrl-C (core/interrupt-keys.ts): what the agent was doing is read as the key comes. A traced session only.
 */
export function noteWindowKeys(agentId: string, chunk: string, at: number = Date.now()): void {
  const live = liveSessionOf(agentId);
  if (!live) return;
  windowKeys.feed(agentId, chunk, at, interruptKeyOf(chunk) ? { live, during: duringOf(live) } : undefined);
}

/**
 * Tars ends an agent's terminal, said just before it does: the cause of the cut of a request then in flight, and an
 * intervention on the session's turn (a restart, or an interruption when a turn was open). A generic ending (`ifNone`,
 * a terminal replaced, core/pty-kill.ts) keeps a cause a caller named just before.
 */
export function noteTarsEnding(agentId: string, cause: TarsEnding, at: number = Date.now(), opts: { ifNone?: boolean } = {}): void {
  const named = tarsEndings.get(agentId);
  if (opts.ifNone && named && at - named.at < NAMED_ENDING_MS) return;
  tarsEndings.set(agentId, { cause, at });
  windowKeys.forget(agentId);
  const live = liveSessionOf(agentId);
  if (!live) return;
  if (cause === 'restart' || cause === 'replace') { addIntervention(live, { kind: 'restarted', at, by: cause }); return; }
  interrupted(live, duringOf(live), { at, by: cause });
}

/**
 * Why an agent's harness hung up on a request begun at `startedAt`, cut at `at` (the proxy's cutOf): Tars ending its
 * terminal, else an Esc or a Ctrl-C from the window during the request, an Esc still in its wait included (the harness
 * hangs up before the wait is over). Undefined when Tars knows of none: never a guess.
 */
export function cutOf(agentId: string, startedAt: number, at: number): Pick<RequestCancel, 'by' | 'cause'> | undefined {
  const ending = tarsEndings.get(agentId);
  if (ending && startedAt <= ending.at && ending.at <= at && at - ending.at <= TARS_CUT_MS) return { by: 'tars', cause: ending.cause };
  const waiting = windowKeys.pending(agentId);
  const keys = [lastKeys.get(agentId), waiting ? { key: 'esc' as const, at: waiting.at } : undefined]
    .filter((k): k is { key: InterruptKey; at: number } => !!k && startedAt <= k.at && k.at <= at && at - k.at <= KEY_CUT_MS)
    .sort((a, b) => b.at - a.at);
  return keys.length ? { by: 'harness', cause: keys[0].key } : undefined;
}

/**
 * The CLI's own log says the agent's turn was interrupted (codex's turn_aborted, pi's; services/task-watch.ts): the
 * latest cut of its live session with no cause Tars knew, within the minute, takes it, and the turn reads interrupted,
 * unless a key or Tars's own ending already said so.
 */
export function noteCliInterrupt(agentId: string, at: number = Date.now()): void {
  const live = liveSessionOf(agentId);
  if (!live) return;
  const key = lastKeys.get(agentId);
  const ending = tarsEndings.get(agentId);
  const said = (key && at - key.at <= CLI_TIE_MS) || (ending && at - ending.at <= CLI_TIE_MS);
  ask("the CLI's interruption not recorded", () => traceStore().reviseUnknownCut(live.traceId, at - CLI_TIE_MS, 'cli_interrupt'), (cutAt) => {
    if (cutAt !== undefined) changed();
    if (!said) addIntervention(live, { kind: 'interrupted', at: cutAt ?? at, by: 'cli', during: cutAt !== undefined ? 'answer' : 'tools' });
  });
}

/**
 * A tool call the agent's harness wrote in its own log (trace feature C1, services/tool-calls.ts), onto the traced
 * session it happened in: read late, after its request or its session's end, it still lands there; a line of another
 * session finds none. Nothing for an agent never traced (no session opened the store in this run), nor for one whose
 * conversation is not recorded, whatever the call's time.
 */
export function noteToolCall(agentId: string, part: ToolCallPart): void {
  if (!deps || !store || !recordingOn() || !traceRecordingAllowed()) return;
  const live = newestSessionOf(agentId);
  if (live && !live.traced) return;
  ask('a tool call not recorded', () => traceStore().noteToolCall(agentId, part), (added) => { if (added) changed(); });
}

// ── The reader token ─────────────────────────────────────────────────

function readReaderToken(): string {
  try { return fs.readFileSync(TRACES_READER_TOKEN_FILE, 'utf8').trim(); } catch { return ''; }
}

export function readerTokenStatus(): { exists: boolean; createdAt?: string; lastUsedAt?: string; route: string; listen: 'loopback' } {
  let createdAt: string | undefined;
  try { createdAt = fs.statSync(TRACES_READER_TOKEN_FILE).mtime.toISOString(); } catch { /* none */ }
  const held = readReaderToken();
  return { exists: !!held && !revokedReaderTokens.has(held), createdAt, lastUsedAt: readerLastUsedAt, route: '/api/traces/', listen: 'loopback' };
}

/**
 * Reader tokens revoked in this run: refused at once, whatever their file still says (the Audit's L1 at 1e9571eab).
 * A revoke applies first, then the file goes, unlinked or else emptied, which reads as no token at the next start.
 */
const revokedReaderTokens = new Set<string>();

/** The reader token refused now and off the disk: null once the file says no token, else the reason. */
function dropReaderToken(): string | null {
  const held = readReaderToken();
  if (held) revokedReaderTokens.add(held);
  readerLastUsedAt = undefined;
  return dropPrivateFile(TRACES_READER_TOKEN_FILE, 'the reader token');
}

/**
 * A new reader token, shown once: the one before opens nothing from now on. The old one goes first, so a new write
 * that fails (a full disk) leaves no token rather than the old one. Throws the reason when either step fails.
 */
export function rotateReaderToken(): string {
  const kept = dropReaderToken();
  if (kept) throw new Error(`Tars could not remove the reader token (${kept}): it opens nothing until Tars quits, but would again after a restart, and no new one was made.`);
  const token = `trd_${randomBytes(32).toString('hex')}`;
  try {
    writeSecretFileSync(TRACES_READER_TOKEN_FILE, token);
  } catch (err) {
    throw new Error(`Tars could not save a new reader token (${describeSecretFileError(err)}): the old one opens nothing, and there is none now.`);
  }
  return token;
}

/** The reader token revoked: refused at once, and off the disk. Throws the reason when its file stays. */
export function revokeReaderToken(): void {
  const kept = dropReaderToken();
  if (kept) throw new Error(`Tars could not remove the reader token (${kept}): it opens nothing until Tars quits, but would again after a restart.`);
}

/** Whether this is the reader token, compared whole and in constant time. */
export function isReaderToken(presented: string): boolean {
  const held = readReaderToken();
  if (!presented || !held || revokedReaderTokens.has(held)) return false;
  const a = Buffer.from(presented);
  const b = Buffer.from(held);
  const same = a.length === b.length && timingSafeEqual(a, b);
  if (same) readerLastUsedAt = new Date().toISOString();
  return same;
}

/**
 * The settings changed by an API route (an agent's endpoint tools): written first, then held in memory, as the
 * window's saves are (traces-handlers.ts). Throws the reason when they cannot be written, and nothing changes.
 */
export function saveSettingsFromApi(settings: AppSettings): void {
  if (!deps) throw new Error('Tars is not ready.');
  try {
    deps.writeSettings(settings);
  } catch (err) {
    console.error('[traces] settings not written:', err);
    // A key the failed save left on disk is held in memory too, or the next save would write the old one back.
    const kept = withKeptKeys(deps.getSettings(), err);
    if (kept) deps.setSettings(kept);
    throw new Error(settingsNotWritten(err));
  }
  deps.setSettings(settings);
}

/** Tells the window an endpoint changed, and whether it now waits for the owner's approval. */
export function tellEndpointChanged(e: { id: string; by?: { agentId: string; agentName?: string }; needsApproval: boolean }): void {
  deps?.emit('endpoints:changed', e);
}

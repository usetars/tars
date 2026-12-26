// First: the home's guard, before anything loads electron/constants (throwaway-home.ts).
import '../../setup/throwaway-home';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as fs from 'node:fs';
import type { AppSettings } from '../../../electron/types';
import {
  HIDDEN_SETTINGS_RESET_FILE, TRACES_CONSENT_FILE, TRACES_ENDPOINT_NO_ASKED_FILE, TRACES_INSTALL_FILE, TRACES_TWO_SWITCHES_ASKED_FILE,
  configureTraces, holdRevoke, recordConsent, settleTraceSettings, stopTracesRuntime, traceUploader, uploadConsentAt, uploadPersistence,
  withdrawUploadConsent,
} from '../../../electron/services/traces-runtime';
import { DATA_DIR, PRIVATE_DIR } from '../../../electron/constants';
import { assertThrowaway } from '../../setup/throwaway-dirs';
import { WINDOWS_ONLY, cutInTheMiddle, empty, heldByAnotherProgram, interruptedWrite, onWindows, refuseToRead } from '../../setup/unread-files';

/**
 * The consent to share, when its file cannot be read (services/traces-runtime.ts). A file nobody can read says neither
 * yes nor no: sending stops while it lasts, and nothing else changes.
 *
 * Every way it can fail, written before the code (2026-12-26):
 *  D1. A start that cannot read it takes the consent back, off the settings too, or takes it for a deletion: the
 *      back-office is asked to delete what was sent.
 *  D2. Something is sent while it cannot be read.
 *  D3. Once it reads, sending does not go on, until the next start or for good.
 *  D4. What a start asks once (the endpoints' earlier no, the two switches, the hidden settings) is recorded as asked
 *      while nobody knew whether the install shares; or sending goes on, once it reads, before they were asked.
 *  D5. It becomes unreadable while Tars runs, and the consent is taken back, or stays suspended once it reads.
 *  D6. The person turns sharing off meanwhile, and it comes back with the file.
 *  D7. A revoke that could not be written meanwhile drops the consent, and the next start takes it for a deletion; or
 *      the window is not told that a restart would share again.
 *  D8. The window shows sharing off and says nothing of why.
 *  D9. A file cut in the middle, or emptied, passes for one that could not be read: it is how Tars itself takes a
 *      consent back on a folder it may not write, so it says no.
 * D10. The temporary file of a write that was stopped changes the consent.
 */

assertThrowaway({ DATA_DIR, PRIVATE_DIR });

const AT = '2026-12-26T05:00:00.000Z';
const LOOK_AGAIN_MS = 5_000;
/** Nothing listens there, and no request may leave at all: `sent` counts those tried. */
const NOWHERE = 'http://127.0.0.1:9';
let sent: string[];
type Traces = { uploadConsentAt?: string; uploadDeletedAt?: number; uploadDeletionOwed?: boolean };
let memory: AppSettings;
let writes: AppSettings[];
let failWrite: Error | null;
let emitted: string[];
let giveBack: (() => void) | undefined;
const tracesOf = (s: AppSettings) => (s as unknown as { traces: Traces }).traces;
const ASKED = [TRACES_ENDPOINT_NO_ASKED_FILE, TRACES_TWO_SWITCHES_ASKED_FILE];
const refuse = () => { giveBack = refuseToRead(TRACES_CONSENT_FILE); };
const handBack = () => { giveBack?.(); giveBack = undefined; };

beforeEach(() => {
  fs.rmSync(PRIVATE_DIR, { recursive: true, force: true });
  fs.mkdirSync(PRIVATE_DIR, { recursive: true, mode: 0o700 });
  memory = { traces: { record: true, projects: [], pairs: [], excludeClosedModels: true, uploadUrl: NOWHERE, uploadConsentAt: AT } } as unknown as AppSettings;
  writes = [];
  failWrite = null;
  emitted = [];
  // An install that shares: its consent, the install a deletion would be asked with, and what a start asks once, asked.
  recordConsent(AT);
  fs.writeFileSync(TRACES_INSTALL_FILE, JSON.stringify({ url: NOWHERE, installId: 'invented', token: 'invented', secret: 's'.repeat(64), registeredAt: 1 }), { mode: 0o600 });
  for (const file of [...ASKED, HIDDEN_SETTINGS_RESET_FILE]) fs.writeFileSync(file, '{}');
  sent = [];
  vi.stubGlobal('fetch', async (url: unknown) => { sent.push(String(url)); throw new TypeError('no network in this test'); });
  configureTraces({
    getSettings: () => memory,
    setSettings: (s) => { memory = s; },
    writeSettings: (s) => { if (failWrite) throw failWrite; writes.push(structuredClone(s)); },
    getAgent: () => undefined,
    emit: (channel) => { emitted.push(channel); },
  });
  // The intervals alone: the look again is played by hand.
  vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval', 'setTimeout', 'clearTimeout'] });
  vi.spyOn(console, 'error').mockImplementation(() => {});
});
afterEach(() => {
  try { giveBack?.(); } catch { /* the file went with a withdrawal */ }
  giveBack = undefined;
  stopTracesRuntime();
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('(a) the rights of the file refused for a moment', () => {
  it('D1, D2, D3, D8. at a start: sending waits, nothing is taken back or deleted, the window is told, and it goes on', async () => {
    refuse();
    settleTraceSettings();
    expect(tracesOf(memory).uploadConsentAt).toBe(AT);
    expect(tracesOf(memory).uploadDeletedAt).toBeUndefined();
    expect(tracesOf(memory).uploadDeletionOwed).toBeUndefined();
    expect(writes).toEqual([]);
    expect(traceUploader().isDeletionOwed()).toBe(false);
    expect(uploadConsentAt()).toBeUndefined();
    expect(await traceUploader().runOnce()).toEqual({ sent: 0, failed: 0, skipped: 'off' });
    expect(sent).toEqual([]);
    expect(uploadPersistence().unsaved).toMatch(/cannot read your consent/);
    handBack();
    vi.advanceTimersByTime(LOOK_AGAIN_MS);
    expect(uploadConsentAt()).toBe(AT);
    expect(uploadPersistence()).toEqual({});
    expect(emitted).toContain('traces:changed');
    expect(fs.readFileSync(TRACES_CONSENT_FILE, 'utf8')).toBe(AT);
    expect(writes).toEqual([]);
  });

  it('D4. what a start asks once waits for the consent to read, and is asked before anything is sent', () => {
    for (const file of ASKED) fs.rmSync(file);
    refuse();
    settleTraceSettings();
    for (const file of ASKED) expect(fs.existsSync(file), file).toBe(false);
    handBack();
    // It reads, and the asks did not run yet: nothing may go.
    expect(uploadConsentAt()).toBeUndefined();
    vi.advanceTimersByTime(LOOK_AGAIN_MS);
    for (const file of ASKED) expect(fs.existsSync(file), file).toBe(true);
    // The consent of before the two switches is asked again, as at any other start, and nothing is deleted.
    expect(JSON.parse(fs.readFileSync(TRACES_TWO_SWITCHES_ASKED_FILE, 'utf8'))).toMatchObject({ sharingTurnedOff: true });
    expect(tracesOf(memory).uploadConsentAt).toBeUndefined();
    expect(tracesOf(memory).uploadDeletedAt).toBeUndefined();
  });

  it('D5. while Tars runs: suspended, then on again by itself', () => {
    settleTraceSettings();
    expect(uploadConsentAt()).toBe(AT);
    refuse();
    expect(uploadConsentAt()).toBeUndefined();
    expect(tracesOf(memory).uploadConsentAt).toBe(AT);
    handBack();
    expect(uploadConsentAt()).toBe(AT);
    expect(writes).toEqual([]);
  });

  it('D6. sharing turned off by the person meanwhile stays off', () => {
    refuse();
    settleTraceSettings();
    withdrawUploadConsent();
    try { handBack(); } catch { /* the withdrawal removed it */ }
    vi.advanceTimersByTime(LOOK_AGAIN_MS);
    expect(uploadConsentAt()).toBeUndefined();
    expect(tracesOf(memory).uploadConsentAt).toBeUndefined();
    expect(fs.existsSync(TRACES_CONSENT_FILE) && fs.readFileSync(TRACES_CONSENT_FILE, 'utf8') !== '').toBe(false);
  });

  it('D7. a revoke that cannot be written meanwhile leaves the consent, and says a restart would share again', () => {
    refuse();
    settleTraceSettings();
    failWrite = Object.assign(new Error('ENOSPC'), { code: 'ENOSPC' });
    expect(holdRevoke({ ...memory, traces: { ...tracesOf(memory), projects: [] } } as unknown as AppSettings)).toMatch(/a restart before they are saved would share it again/);
    expect(uploadPersistence().unsavedKind).toBe('revoke-comes-back');
    failWrite = null;
    handBack();
    expect(fs.readFileSync(TRACES_CONSENT_FILE, 'utf8')).toBe(AT);
  });
});

describe.each([['b', 'cut in the middle', cutInTheMiddle], ['c', 'of 0 byte', empty]] as const)('(%s) the file %s', (_letter, _how, damage) => {
  it('D9. says no: nothing is sent, and the consent is taken back', () => {
    damage(TRACES_CONSENT_FILE);
    settleTraceSettings();
    expect(uploadConsentAt()).toBeUndefined();
    expect(tracesOf(memory).uploadConsentAt).toBeUndefined();
  });
});

it('(d) D10. half a file under the temporary name changes nothing', () => {
  interruptedWrite(TRACES_CONSENT_FILE, '2026-12-27T05:00:00.000Z');
  settleTraceSettings();
  expect(uploadConsentAt()).toBe(AT);
});

it.runIf(onWindows)(`${WINDOWS_ONLY}(e) D1, D3. held open by another program: suspended, nothing deleted, and on again once it is let go`, async () => {
  vi.useRealTimers();
  const letGo = await heldByAnotherProgram(TRACES_CONSENT_FILE);
  try {
    settleTraceSettings();
    expect(uploadConsentAt()).toBeUndefined();
    expect(tracesOf(memory).uploadConsentAt).toBe(AT);
    expect(tracesOf(memory).uploadDeletedAt).toBeUndefined();
  } finally {
    await letGo();
  }
  settleTraceSettings();
  expect(uploadConsentAt()).toBe(AT);
  expect(writes).toEqual([]);
}, 60_000);

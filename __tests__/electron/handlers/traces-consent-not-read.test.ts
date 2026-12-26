// First: the home's guard, before anything loads electron/constants (throwaway-home.ts).
import '../../setup/throwaway-home';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as fs from 'node:fs';
import { DATA_DIR, PRIVATE_DIR } from '../../../electron/constants';
import type { AppSettings } from '../../../electron/types';
import { registerTracesHandlers } from '../../../electron/handlers/traces-handlers';
import {
  HIDDEN_SETTINGS_RESET_FILE, TRACES_CONSENT_FILE, TRACES_ENDPOINT_NO_ASKED_FILE, TRACES_INSTALL_FILE, TRACES_TWO_SWITCHES_ASKED_FILE,
  configureTraces, recordConsent, settleTraceSettings, stopTracesRuntime, traceUploader, uploadConsentAt, uploadPersistence,
} from '../../../electron/services/traces-runtime';
import { assertThrowaway } from '../../setup/throwaway-dirs';
import { refuseToRead } from '../../setup/unread-files';

/**
 * Sharing turned on in the window (traces:giveUploadConsent) while the settings or the consent cannot be read, or when
 * the settings cannot be written: what the consent's file holds is not lost. It goes on from
 * services/trace-consent-unreadable.test.ts (D1 to D10).
 *
 * Every way it can fail, written before the code (2026-12-26):
 * D11. The settings cannot be read: the new consent is written over the one they name, and once they are back that one
 *      is taken for a deletion, asked of the back-office.
 * D12. The settings cannot be written: the consent's file is removed, or keeps the new time, whatever it held before.
 * D13. The consent's file itself cannot be read, and is written over.
 * D14. A consent that stands is given again, and a write that fails then takes it back.
 * D15. The window cannot tell the note that says something is not read from the ones that say a change is not saved.
 */

const handlers = new Map<string, (...args: unknown[]) => unknown>();
vi.mock('electron', () => ({
  ipcMain: { handle: (channel: string, fn: (...args: unknown[]) => unknown) => { handlers.set(channel, fn); } },
  dialog: { showOpenDialog: vi.fn() },
  BrowserWindow: { getAllWindows: () => [], getFocusedWindow: () => null },
}));
vi.mock('../../../electron/core/agent-manager', () => ({ agents: new Map() }));

assertThrowaway({ DATA_DIR, PRIVATE_DIR });

const AT = '2026-12-26T05:00:00.000Z';
/** Nothing listens there, and no request may leave at all: `sent` counts those tried. */
const NOWHERE = 'http://127.0.0.1:9';
type Traces = { uploadConsentAt?: string; uploadDeletedAt?: number; uploadDeletionOwed?: boolean };
let memory: AppSettings;
let unread: 'refused' | 'damaged' | undefined;
let failWrite: Error | null;
let writes: AppSettings[];
let sent: string[];
let giveBack: (() => void) | undefined;

const settingsWith = (traces: Traces) => ({ traces: { record: true, projects: [], pairs: [], excludeClosedModels: true, uploadUrl: NOWHERE, ...traces } }) as unknown as AppSettings;
const tracesOf = (s: AppSettings) => (s as unknown as { traces: Traces }).traces;
const held = () => (fs.existsSync(TRACES_CONSENT_FILE) ? fs.readFileSync(TRACES_CONSENT_FILE, 'utf8') : null);
const give = () => handlers.get('traces:giveUploadConsent')!({}) as { ok: boolean; error?: string; at?: string };
const full = () => Object.assign(new Error('no space left on device'), { code: 'ENOSPC' });

beforeEach(() => {
  fs.rmSync(PRIVATE_DIR, { recursive: true, force: true });
  fs.mkdirSync(PRIVATE_DIR, { recursive: true, mode: 0o700 });
  memory = settingsWith({});
  unread = undefined;
  failWrite = null;
  writes = [];
  sent = [];
  giveBack = undefined;
  // An install that shares, and what a start asks once, asked.
  recordConsent(AT);
  fs.writeFileSync(TRACES_INSTALL_FILE, JSON.stringify({ url: NOWHERE, installId: 'invented', token: 'invented', secret: 's'.repeat(64), registeredAt: 1 }), { mode: 0o600 });
  for (const file of [TRACES_ENDPOINT_NO_ASKED_FILE, TRACES_TWO_SWITCHES_ASKED_FILE, HIDDEN_SETTINGS_RESET_FILE]) fs.writeFileSync(file, '{}');
  vi.stubGlobal('fetch', async (url: unknown) => { sent.push(String(url)); throw new TypeError('no network in this test'); });
  const write = (s: AppSettings) => { if (failWrite) throw failWrite; writes.push(structuredClone(s)); };
  configureTraces({
    getSettings: () => memory, setSettings: (s) => { memory = s; }, writeSettings: write, unreadSettings: () => unread,
    getAgent: () => undefined, emit: () => {},
  });
  handlers.clear();
  registerTracesHandlers({ getAppSettings: () => memory, setAppSettings: (s) => { memory = s; }, writeAppSettings: write });
  vi.spyOn(console, 'error').mockImplementation(() => {});
});
afterEach(() => {
  giveBack?.();
  stopTracesRuntime();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('D11. the settings cannot be read', () => {
  it.each(['refused', 'damaged'] as const)('%s: sharing is refused with the reason, before anything is written', (why) => {
    unread = why;
    const answer = give();
    expect(answer.ok).toBe(false);
    expect(answer.error).toMatch(/cannot read your settings/);
    expect(held()).toBe(AT);
    expect(writes).toEqual([]);
    expect(uploadConsentAt()).toBeUndefined();
  });

  it('once they are back, the consent they name stands, and no deletion is owed or asked', async () => {
    unread = 'refused';
    settleTraceSettings();
    give();
    memory = settingsWith({ uploadConsentAt: AT });
    unread = undefined;
    settleTraceSettings();
    expect(uploadConsentAt()).toBe(AT);
    expect(held()).toBe(AT);
    expect(tracesOf(memory).uploadDeletedAt).toBeUndefined();
    expect(tracesOf(memory).uploadDeletionOwed).toBeUndefined();
    expect(traceUploader().isDeletionOwed()).toBe(false);
    expect(sent).toEqual([]);
  });
});

describe('D12. the settings cannot be written', () => {
  it('the consent file holds again what it held', () => {
    failWrite = full();
    expect(give()).toMatchObject({ ok: false, error: expect.stringMatching(/ENOSPC/) });
    expect(held()).toBe(AT);
    expect(uploadConsentAt()).toBeUndefined();
  });

  it('and is gone again when there was none', () => {
    fs.rmSync(TRACES_CONSENT_FILE);
    failWrite = full();
    expect(give().ok).toBe(false);
    expect(held()).toBeNull();
  });
});

it('D13. the consent cannot be read: refused with the reason, and its file is as it was', () => {
  memory = settingsWith({ uploadConsentAt: AT });
  giveBack = refuseToRead(TRACES_CONSENT_FILE);
  const answer = give();
  expect(answer.ok).toBe(false);
  expect(answer.error).toMatch(/cannot read your consent/);
  giveBack();
  giveBack = undefined;
  expect(held()).toBe(AT);
  expect(uploadConsentAt()).toBe(AT);
  expect(writes).toEqual([]);
});

it('D14. a consent that stands is given already: nothing is written, and it stands', () => {
  memory = settingsWith({ uploadConsentAt: AT });
  failWrite = full();
  expect(give()).toMatchObject({ ok: true, at: AT });
  expect(held()).toBe(AT);
  expect(uploadConsentAt()).toBe(AT);
});

describe('D15. what the window is told', () => {
  it('the settings: that they cannot be read, under a kind of its own, and nothing once they read', () => {
    unread = 'refused';
    expect(uploadPersistence()).toEqual({ unsaved: expect.stringMatching(/cannot read your settings/), unsavedKind: 'unread' });
    unread = undefined;
    expect(uploadPersistence()).toEqual({});
  });

  it('the consent: the same kind', () => {
    memory = settingsWith({ uploadConsentAt: AT });
    giveBack = refuseToRead(TRACES_CONSENT_FILE);
    expect(uploadPersistence()).toEqual({ unsaved: expect.stringMatching(/cannot read your consent/), unsavedKind: 'unread' });
  });
});

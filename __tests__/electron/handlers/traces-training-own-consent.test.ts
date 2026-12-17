// First: the home's guard, before anything loads electron/constants (throwaway-home.ts).
import '../../setup/throwaway-home';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import * as fs from 'fs';
import * as path from 'path';
import type { AgentStatus, AppSettings } from '../../../electron/types';
import { DATA_DIR, PRIVATE_DIR } from '../../../electron/constants';
import { assertThrowaway } from '../../setup/throwaway-dirs';

/**
 * Training has its own yes and its own no (the owner's decision of 17/12, for 2.1.0), apart from sharing: the window
 * shows two boxes. The back-office learns the install's value through `PUT /v1/installs/me/consent {"training": ...}`,
 * sent again at each change until it answers (trace-upload.ts sendTraining, its own tests in trace-training.test.ts).
 *
 * How it fails, written before the code (17/12):
 * T1. Sharing turned on turns training on, or a session opened then is trainable without training's own yes.
 * T2. Training's own yes, sharing on, is not taken: the install's value is not yes and owed, or a session opened now is
 *     not trainable; or its own no leaves training on, the no not owed, or the session running still trainable.
 * T3. Training's yes is taken while sharing is off (nothing would be shared to train on, and sharing on later would
 *     find a yes the user gave for nothing); or a value that is not a boolean is taken.
 * T4. Sharing turned off leaves training on; or sharing turned on again reopens it.
 * T5. After the update, the yes of the one-switch era (a training file with no mark of its own consent, or no file at
 *     all) still counts: training is on for someone who never ticked its own box. Every install starts with it off,
 *     its no owed when the old value was yes, and the sessions the old switch let train are trainable no more.
 * T6. The upload state does not say training's value and whether it is owed, so the window cannot show its box.
 */

assertThrowaway({ DATA_DIR, PRIVATE_DIR });

const handlers = new Map<string, (...args: unknown[]) => unknown>();
vi.mock('electron', () => ({
  ipcMain: { handle: (channel: string, fn: (...args: unknown[]) => unknown) => { handlers.set(channel, fn); } },
  dialog: { showOpenDialog: vi.fn() },
  BrowserWindow: { getAllWindows: () => [], getFocusedWindow: () => null },
}));
vi.mock('../../../electron/core/agent-manager', () => ({ agents: new Map() }));

const call = (channel: string, ...args: unknown[]) => {
  const fn = handlers.get(channel);
  if (!fn) throw new Error(`no handler for ${channel}`);
  return fn({}, ...args) as Record<string, unknown>;
};

const P1 = path.join(DATA_DIR, '..', 'projects', 'own-consent');
const EP = 'ep-0a0b0f';
const BASE = 'http://127.0.0.1:9/v1';
const AGENT = 'agent-t';
const TRAINING_FILE = path.join(PRIVATE_DIR, 'traces-training.json');
const ALLOWED_FILE = path.join(PRIVATE_DIR, 'traces-training-allowed.json');
let memory: AppSettings;
let runtime: typeof import('../../../electron/services/traces-runtime');

const settings = (): AppSettings => ({
  inferenceEndpoints: [{ id: EP, name: 'Local', baseUrl: BASE, approved: true, approvedBaseUrl: BASE, models: ['open-coder-1'] }],
  traces: { projects: [P1], pairs: [{ harness: 'claude', models: '*' }], excludeClosedModels: true, uploadUrl: 'https://backoffice.example.com' },
}) as unknown as AppSettings;

const consentOf = (traceId: string) => runtime.traceStore().session(traceId)?.session.consent;
const seen = new Set<string>();
const opened = (): string => {
  runtime.openEndpointSession(AGENT);
  const fresh = runtime.traceStore().list({}).sessions.map(s => s.traceId).filter(t => !seen.has(t));
  if (fresh.length !== 1) throw new Error(`expected one new session, found ${fresh.length}`);
  seen.add(fresh[0]);
  return fresh[0];
};
const shareOn = () => expect(call('traces:giveUploadConsent')).toMatchObject({ ok: true });
const shareOff = () => call('traces:stopSharing');
const train = (value: unknown) => call('traces:setTraining', value);

beforeEach(async () => {
  handlers.clear();
  memory = settings();
  fs.rmSync(TRAINING_FILE, { recursive: true, force: true });
  fs.rmSync(ALLOWED_FILE, { force: true });
  runtime = await import('../../../electron/services/traces-runtime');
  fs.rmSync(runtime.TRACES_CONSENT_FILE, { force: true });
  fs.rmSync(runtime.TRACES_INSTALL_FILE, { force: true });
  const getAgent = (id: string) => (id === AGENT ? ({ id, name: 'T', traces: true, projectPath: P1, provider: 'claude', model: 'open-coder-1', endpointId: EP } as unknown as AgentStatus) : undefined);
  runtime.configureTraces({ getSettings: () => memory, setSettings: (s) => { memory = s; }, writeSettings: () => {}, getAgent, emit: () => {} });
  const { registerTracesHandlers } = await import('../../../electron/handlers/traces-handlers');
  registerTracesHandlers({ getAppSettings: () => memory, setAppSettings: (s) => { memory = s; }, writeAppSettings: () => {} });
  seen.clear();
  vi.spyOn(console, 'error').mockImplementation(() => {});
});

afterEach(() => {
  vi.restoreAllMocks();
  runtime.stopTracesRuntime();
  fs.rmSync(runtime.TRACES_CONSENT_FILE, { force: true });
  fs.rmSync(runtime.TRACES_INSTALL_FILE, { force: true });
  fs.rmSync(TRAINING_FILE, { recursive: true, force: true });
  fs.rmSync(ALLOWED_FILE, { force: true });
  fs.rmSync(path.dirname(runtime.TRACES_DB_FILE), { recursive: true, force: true });
});

describe('training has its own yes', () => {
  it('T1. sharing on leaves training off', () => {
    shareOn();
    expect(runtime.readTraining()).toEqual({ value: false, owed: false });
    expect(consentOf(opened())).toEqual({ training: false });
  });

  it('T2. its own yes, then its own no', () => {
    shareOn();
    expect(train(true)).toMatchObject({ ok: true });
    expect(runtime.readTraining()).toEqual({ value: true, owed: true });
    const running = opened();
    expect(consentOf(running)).toEqual({ training: true });
    expect(train(false)).toMatchObject({ ok: true });
    expect(runtime.readTraining()).toEqual({ value: false, owed: true });
    expect(consentOf(running)).toEqual({ training: false });
    expect(consentOf(opened())).toEqual({ training: false });
    // Sharing stays on through both.
    expect(runtime.uploadConsentAt()).toBeDefined();
  });

  it('T3. no yes while sharing is off, and only a boolean', () => {
    expect(train(true)).toMatchObject({ ok: false });
    expect(runtime.readTraining()).toEqual({ value: false, owed: false });
    expect(fs.existsSync(TRAINING_FILE)).toBe(false);
    shareOn();
    for (const bad of ['yes', 1, null, undefined, {}]) expect(train(bad), String(bad)).toMatchObject({ ok: false });
    expect(runtime.readTraining().value).toBe(false);
  });

  it('T4. sharing off takes training off, and sharing on again does not reopen it', () => {
    shareOn();
    train(true);
    shareOff();
    expect(runtime.readTraining()).toEqual({ value: false, owed: true });
    shareOn();
    expect(runtime.readTraining()).toEqual({ value: false, owed: true });
    expect(consentOf(opened())).toEqual({ training: false });
  });

  it('T5. after the update, the one-switch era\'s yes is a no, owed, and its sessions train no more', () => {
    // No file at all: off.
    expect(runtime.readTraining()).toEqual({ value: false, owed: false });
    // The one-switch era's file, its yes, and a session its switch let train.
    fs.mkdirSync(PRIVATE_DIR, { recursive: true });
    fs.writeFileSync(TRAINING_FILE, JSON.stringify({ training: true, owed: false, at: '2026-12-10T00:00:00Z' }), { mode: 0o600 });
    fs.writeFileSync(ALLOWED_FILE, JSON.stringify({ ids: ['tr_old_session'] }), { mode: 0o600 });
    expect(runtime.readTraining()).toEqual({ value: false, owed: true });
    runtime.migrateTraining();
    expect(runtime.readTraining()).toEqual({ value: false, owed: true });
    expect(runtime.sessionTrainable('tr_old_session')).toBe(false);
    // Its file now carries the mark of the own consent: the user's own yes after it counts.
    shareOn();
    expect(train(true)).toMatchObject({ ok: true });
    runtime.migrateTraining();
    expect(runtime.readTraining()).toEqual({ value: true, owed: true });
    // An old file that said no owes nothing new.
    fs.writeFileSync(TRAINING_FILE, JSON.stringify({ training: false, owed: false }), { mode: 0o600 });
    expect(runtime.readTraining()).toEqual({ value: false, owed: false });
  });

  it('T6. the upload state says training\'s value and whether it is owed', () => {
    expect(call('traces:uploadState')).toMatchObject({ training: false, trainingOwed: false });
    shareOn();
    train(true);
    expect(call('traces:uploadState')).toMatchObject({ training: true, trainingOwed: true });
    expect(train(false)).toMatchObject({ ok: true, state: { training: false, trainingOwed: true } });
  });
});

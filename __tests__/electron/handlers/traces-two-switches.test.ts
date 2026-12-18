// First: the home's guard, before anything loads electron/constants (throwaway-home.ts).
import '../../setup/throwaway-home';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import * as fs from 'fs';
import * as path from 'path';
import type { AgentStatus, AppSettings } from '../../../electron/types';
import { DATA_DIR, PRIVATE_DIR } from '../../../electron/constants';
import { assertThrowaway } from '../../setup/throwaway-dirs';
import { hasPosixModes } from '../../setup/platform-limits';

/**
 * Traces in two switches (the owner's order of 18/12, B4): (1) record my agents' sessions on this computer, (2) share
 * them with Tars. Until now a session was recorded only when five settings, kept in five places, all said yes: the
 * endpoint approved, the project opted in, the agent opted in, the model not closed, and the harness and model pair on
 * a list that shipped empty. On the owner's Mac nothing was ever recorded, and the agent's form greyed its switch out.
 * Now (1) and the safety rules alone decide: the endpoint approved, a closed model never recorded by default.
 *
 * How it fails, written before the code (18/12):
 * R1. Settings that never named recording (a new install): it reads on, or a session of an agent on an approved
 *     endpoint is recorded.
 * R2. Recording turned on through the window (`traces:setSettings({ record: true })`) and nothing else, no project,
 *     no pair, an agent with no switch of its own: its next session is not recorded.
 * R3. Recording on, and the safety rules no longer hold: a session on an endpoint not approved (or whose address moved
 *     since its approval) is recorded, or one on a closed model while closed models are left out.
 * R4. Recording turned off: the next session is recorded, or a session recorded before is still among those a pass
 *     would send (sharing on).
 * R5. A `record` that is not on or off is taken.
 * R6. Settings an earlier 2.1.0 build wrote (projects opted in, pairs named, no `record`): recording reads on, which
 *     would widen what is recorded without the owner's act (the old rule also asked an agent's switch); or an explicit
 *     `record` is overridden. (The orchestrator's decision of 18/12, after the Audit's B1 on #956: no carry-over.)
 * R7. The window's question for one harness, model and endpoint (`traces:offer`) still names a project or a pair, or
 *     says it is offered while recording is off.
 * R8. Sharing (2) is off: a pass sends a recorded session, or is not told it is off.
 * R9. The list of pairs, in Advanced: an empty list refuses a pair (it lets every one through), or a list that is not
 *     empty lets through a pair it does not hold. Removing the last pair widens to every pair: applied before it is
 *     written, so a disk that refuses it leaves more recorded than the owner's settings say. A first pair on an empty
 *     list narrows: written before it applies, so a disk that refuses it leaves it unapplied and the answer an error.
 * R10. A consent to share given before the two switches (under words that covered only the agents and projects opted
 *     in): it still stands after the first start with them; or the ask runs again, so a consent the owner gives under
 *     the new words is taken back at the next start; or an install not sharing has anything changed (training's no owed
 *     for nothing); or a record of the ask that cannot be written leaves the old consent standing.
 * R11. (The Audit's I3 on #959, added before its code.) The withdrawal could be written nowhere (the consent's file
 *     neither removed nor emptied, the settings refused): the ask is recorded all the same, so the next start, which
 *     reads the old consent back, never asks again and shares under the old words.
 * R12. (The Audit's M1 on #964, added before its code.) The consent's file is removed but the settings cannot be
 *     written: the ask is recorded all the same, though the settings on disk still say the old consent, which the
 *     next start reads (reconcileConsent) without its file. Done only once both hold.
 */

assertThrowaway({ DATA_DIR, PRIVATE_DIR });

// R11: the consent's file refused to unlink and to truncate, and to nothing else (a spy on fs is refused in ESM).
const refusal = vi.hoisted(() => ({ file: null as string | null }));
vi.mock('fs', async (original) => {
  const fs = await original<typeof import('fs')>();
  const refuse = (file: unknown) => { if (refusal.file && file === refusal.file) throw Object.assign(new Error('permission denied'), { code: 'EACCES' }); };
  const unlinkSync = ((file: unknown) => { refuse(file); return fs.unlinkSync(file as string); }) as typeof fs.unlinkSync;
  const truncateSync = ((file: unknown, len?: number) => { refuse(file); return fs.truncateSync(file as string, len); }) as typeof fs.truncateSync;
  return { ...fs, default: { ...fs, unlinkSync, truncateSync }, unlinkSync, truncateSync };
});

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

const P1 = path.join(DATA_DIR, '..', 'projects', 'one');
const EP = 'ep-0a0b2f';
const BASE = 'http://127.0.0.1:9/v1';
const AGENT = 'agent-two-switches';
let memory: AppSettings;
let agent: Partial<AgentStatus>;
let runtime: typeof import('../../../electron/services/traces-runtime');

/** A new install's settings: an approved endpoint, an address for the back-office, and nothing about recording. */
const fresh = (): AppSettings => ({
  inferenceEndpoints: [{ id: EP, name: 'Local', baseUrl: BASE, approved: true, approvedBaseUrl: BASE, models: ['open-coder-1'] }],
  traces: { uploadUrl: 'https://backoffice.example.com' },
}) as unknown as AppSettings;

const sessionsOfAgent = () => runtime.traceStore().list({ agentId: AGENT }).sessions.length;
/** A terminal of the agent opened and closed: whether its session was recorded. */
const recorded = (): boolean => {
  const before = sessionsOfAgent();
  const s = runtime.openEndpointSession(AGENT);
  runtime.closeEndpointSession(s.token);
  return sessionsOfAgent() > before;
};
const pending = () => runtime.traceUploader().state().pendingSessions;

beforeEach(async () => {
  handlers.clear();
  memory = fresh();
  // No `traces` field of its own: the agent's switch is gone.
  agent = { id: AGENT, name: 'A', projectPath: P1, provider: 'qwen-code', model: 'open-coder-1', endpointId: EP };
  runtime = await import('../../../electron/services/traces-runtime');
  for (const f of [runtime.TRACES_CONSENT_FILE, runtime.TRACES_TRAINING_FILE, runtime.TRACES_TRAINING_ALLOWED_FILE, runtime.TRACES_INSTALL_FILE]) fs.rmSync(f, { recursive: true, force: true });
  const getAgent = (id: string) => (id === AGENT ? (agent as AgentStatus) : undefined);
  runtime.configureTraces({ getSettings: () => memory, setSettings: (s) => { memory = s; }, writeSettings: () => {}, getAgent, emit: () => {} });
  const { registerTracesHandlers } = await import('../../../electron/handlers/traces-handlers');
  registerTracesHandlers({ getAppSettings: () => memory, setAppSettings: (s) => { memory = s; }, writeAppSettings: () => {} });
  vi.spyOn(console, 'error').mockImplementation(() => {});
});

afterEach(() => {
  vi.restoreAllMocks();
  runtime.stopTracesRuntime();
  for (const f of [runtime.TRACES_CONSENT_FILE, runtime.TRACES_TRAINING_FILE, runtime.TRACES_TRAINING_ALLOWED_FILE, runtime.TRACES_INSTALL_FILE]) fs.rmSync(f, { recursive: true, force: true });
  fs.rmSync(path.dirname(runtime.TRACES_DB_FILE), { recursive: true, force: true });
});

describe('switch (1): record my agents\' sessions on this computer', () => {
  it('R1. off until the owner turns it on: nothing is recorded', () => {
    expect(runtime.traceSettingsOf(memory).record).toBe(false);
    expect((call('traces:settings') as { record?: boolean }).record).toBe(false);
    expect(recorded()).toBe(false);
  });

  it('R2. turned on, and nothing else: no project, no pair, no switch on the agent, and its next session is recorded', () => {
    expect(call('traces:setSettings', { record: true })).toMatchObject({ ok: true, settings: { record: true } });
    expect(runtime.traceSettingsOf(memory)).toMatchObject({ record: true, projects: [], pairs: [] });
    expect(recorded()).toBe(true);
  });

  it('R3. on, the safety rules still hold: an endpoint not approved, an address moved since, a closed model', () => {
    call('traces:setSettings', { record: true });
    const endpoint = memory.inferenceEndpoints![0];
    memory = { ...memory, inferenceEndpoints: [{ ...endpoint, approved: false }] };
    expect(recorded(), 'not approved').toBe(false);
    memory = { ...memory, inferenceEndpoints: [{ ...endpoint, approved: true, baseUrl: 'http://127.0.0.1:10/v1' }] };
    expect(recorded(), 'its address moved since its approval').toBe(false);
    memory = { ...memory, inferenceEndpoints: [endpoint] };
    agent = { ...agent, model: 'gpt-5-mini' };
    expect(runtime.traceSettingsOf(memory).excludeClosedModels).toBe(true);
    expect(recorded(), 'a closed model').toBe(false);
    agent = { ...agent, model: 'open-coder-1' };
    expect(recorded(), 'all of them holding again').toBe(true);
  });

  it('R4. turned off: the next session is not recorded, and one recorded before is no longer sent', () => {
    call('traces:setSettings', { record: true });
    expect(recorded()).toBe(true);
    runtime.recordConsent('2026-12-18T12:00:00.000Z');
    memory = { ...memory, traces: { ...memory.traces!, uploadConsentAt: '2026-12-18T12:00:00.000Z' } };
    expect(pending()).toBe(1);
    expect(call('traces:setSettings', { record: false })).toMatchObject({ ok: true, settings: { record: false } });
    expect(pending()).toBe(0);
    expect(recorded()).toBe(false);
  });

  it('R5. a record that is not on or off is refused, and nothing changes', () => {
    for (const record of ['yes', 1, null]) {
      expect(call('traces:setSettings', { record }), String(record)).toMatchObject({ ok: false });
    }
    expect(runtime.traceSettingsOf(memory).record).toBe(false);
  });
});

describe('an earlier 2.1.0 setup is not carried over', () => {
  const legacy = (traces: Record<string, unknown>) => ({ ...fresh(), traces: { uploadUrl: 'https://backoffice.example.com', ...traces } }) as unknown as AppSettings;

  it('R6. projects opted in and pairs named: recording off, nothing recorded; an explicit record wins', () => {
    const old = legacy({ projects: [P1], pairs: [{ harness: 'qwen-code', models: '*' }] });
    expect(runtime.traceSettingsOf(old).record).toBe(false);
    expect(runtime.traceSettingsOf(legacy({ projects: [P1], record: true })).record).toBe(true);
    expect(runtime.traceSettingsOf(legacy({ record: 'yes' })).record).toBe(false);
    memory = old;
    agent = { ...agent, traces: true };
    expect(recorded(), 'its project, its agent and its pair all on, as they were').toBe(false);
  });
});

describe('a consent given before the two switches', () => {
  const ASKED = () => runtime.TRACES_TWO_SWITCHES_ASKED_FILE;
  const AT = '2026-12-10T10:00:00.000Z';
  const consentGiven = () => {
    runtime.recordConsent(AT);
    memory = { ...memory, traces: { ...memory.traces!, uploadConsentAt: AT } };
  };
  afterEach(() => { fs.rmSync(ASKED(), { force: true }); });

  it('R10. taken back once at the first start, never again; an install not sharing is untouched', () => {
    consentGiven();
    expect(runtime.uploadConsentAt()).toBe(AT);
    runtime.askConsentAgainForTwoSwitches();
    expect(runtime.uploadConsentAt(), 'the old consent').toBeUndefined();
    expect(runtime.traceSettingsOf(memory).uploadConsentAt).toBeUndefined();
    expect(JSON.parse(fs.readFileSync(ASKED(), 'utf8'))).toMatchObject({ sharingTurnedOff: true });
    // Given again under the new words: the next start keeps it.
    expect(call('traces:giveUploadConsent')).toMatchObject({ ok: true });
    runtime.askConsentAgainForTwoSwitches();
    expect(typeof runtime.uploadConsentAt(), 'the owner\'s new yes').toBe('string');
  });

  it('R10. not sharing: nothing changes, and the ask is recorded', () => {
    const before = structuredClone(memory);
    runtime.askConsentAgainForTwoSwitches();
    expect(memory).toEqual(before);
    expect(runtime.readTraining().owed).toBe(false);
    expect(JSON.parse(fs.readFileSync(ASKED(), 'utf8'))).toMatchObject({ sharingTurnedOff: false });
  });

  it('R11. a withdrawal written nowhere: the ask is not recorded, and runs again at the next start', () => {
    consentGiven();
    refusal.file = runtime.TRACES_CONSENT_FILE;
    const getAgent = (id: string) => (id === AGENT ? (agent as AgentStatus) : undefined);
    runtime.configureTraces({ getSettings: () => memory, setSettings: (s) => { memory = s; }, writeSettings: () => { throw Object.assign(new Error('no space left on device'), { code: 'ENOSPC' }); }, getAgent, emit: () => {} });
    try {
      runtime.askConsentAgainForTwoSwitches();
    } finally {
      refusal.file = null;
    }
    expect(fs.readFileSync(runtime.TRACES_CONSENT_FILE, 'utf8'), 'the consent\'s file, as it was').toBe(AT);
    expect(runtime.uploadConsentAt(), 'withdrawn in memory').toBeUndefined();
    expect(fs.existsSync(ASKED()), 'the ask, not recorded').toBe(false);
  });

  it('R12. the consent\'s file removed, the settings refused: the ask is not recorded', () => {
    consentGiven();
    const getAgent = (id: string) => (id === AGENT ? (agent as AgentStatus) : undefined);
    runtime.configureTraces({ getSettings: () => memory, setSettings: (s) => { memory = s; }, writeSettings: () => { throw Object.assign(new Error('no space left on device'), { code: 'ENOSPC' }); }, getAgent, emit: () => {} });
    runtime.askConsentAgainForTwoSwitches();
    expect(fs.existsSync(runtime.TRACES_CONSENT_FILE) ? fs.readFileSync(runtime.TRACES_CONSENT_FILE, 'utf8') : '', 'the consent\'s file').toBe('');
    expect(runtime.uploadConsentAt(), 'withdrawn in memory').toBeUndefined();
    expect(fs.existsSync(ASKED()), 'the ask, not recorded').toBe(false);
  });

  it.skipIf(!hasPosixModes())('R10. a record that cannot be written: the old consent goes all the same', () => {
    consentGiven();
    fs.chmodSync(PRIVATE_DIR, 0o500);
    try {
      runtime.askConsentAgainForTwoSwitches();
      expect(runtime.uploadConsentAt()).toBeUndefined();
      expect(fs.existsSync(ASKED())).toBe(false);
    } finally {
      fs.chmodSync(PRIVATE_DIR, 0o700);
    }
  });
});

describe('the list of pairs, in Advanced', () => {
  let refuse: boolean;
  beforeEach(async () => {
    refuse = false;
    const write = () => { if (refuse) throw Object.assign(new Error('no space left on device'), { code: 'ENOSPC' }); };
    const getAgent = (id: string) => (id === AGENT ? (agent as AgentStatus) : undefined);
    runtime.configureTraces({ getSettings: () => memory, setSettings: (s) => { memory = s; }, writeSettings: write, getAgent, emit: () => {} });
    handlers.clear();
    const { registerTracesHandlers } = await import('../../../electron/handlers/traces-handlers');
    registerTracesHandlers({ getAppSettings: () => memory, setAppSettings: (s) => { memory = s; }, writeAppSettings: write });
    call('traces:setSettings', { record: true });
  });

  it('R9. empty lets every pair through, a list only its pairs; the last pair removed waits for its write, a first pair does not', () => {
    expect(recorded(), 'an empty list').toBe(true);
    expect(call('traces:addPair', { harness: 'codex', models: '*' })).toMatchObject({ ok: true });
    expect(recorded(), 'a list without qwen-code').toBe(false);
    expect(call('traces:addPair', { harness: 'qwen-code', models: 'open-*' })).toMatchObject({ ok: true });
    expect(recorded(), 'a list holding it').toBe(true);
    call('traces:removePair', { harness: 'qwen-code', models: 'open-*' });
    expect(recorded(), 'its pair removed, another stays').toBe(false);
    // The last one removed widens: refused by the disk, nothing changes.
    refuse = true;
    expect(call('traces:removePair', { harness: 'codex', models: '*' })).toMatchObject({ ok: false });
    expect(runtime.traceSettingsOf(memory).pairs).toEqual([{ harness: 'codex', models: '*' }]);
    expect(recorded(), 'still narrowed').toBe(false);
    refuse = false;
    expect(call('traces:removePair', { harness: 'codex', models: '*' })).toMatchObject({ ok: true });
    expect(recorded(), 'the list emptied').toBe(true);
    // A first pair on an empty list narrows: it applies even on a disk that refuses it, and says it is not saved yet.
    refuse = true;
    const first = call('traces:addPair', { harness: 'codex', models: '*' }) as { ok: boolean; unsaved?: string };
    expect(first.ok).toBe(true);
    expect(first.unsaved).toMatch(/ENOSPC|space/);
    expect(recorded(), 'narrowed at once').toBe(false);
  });
});

describe('the window\'s question and sharing', () => {
  it('R7. offer: recording off says so; on, an approved endpoint is offered, whatever the project', () => {
    const q = { provider: 'qwen-code', model: 'open-coder-1', endpointId: EP, projectPath: P1 };
    expect(call('traces:offer', q)).toMatchObject({ offered: false, code: 'recording-off' });
    call('traces:setSettings', { record: true });
    expect(call('traces:offer', q)).toMatchObject({ offered: true, code: 'traced', projectOptedIn: true });
    expect(call('traces:offer', { ...q, projectPath: path.join(DATA_DIR, '..', 'projects', 'never-named') })).toMatchObject({ offered: true, code: 'traced' });
    expect(call('traces:offer', { ...q, model: 'claude-sonnet-5-5' })).toMatchObject({ offered: false, code: 'closed-model' });
  });

  it('R8. sharing off: a pass sends nothing of a recorded session', async () => {
    call('traces:setSettings', { record: true });
    expect(recorded()).toBe(true);
    expect(runtime.uploadConsentAt()).toBeUndefined();
    expect(await runtime.traceUploader().runOnce()).toMatchObject({ sent: 0, skipped: 'off' });
  });
});

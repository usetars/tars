// First: the home's guard, before anything loads electron/constants (throwaway-home.ts).
import '../../setup/throwaway-home';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import * as fs from 'fs';
import * as path from 'path';
import type { AgentStatus, AppSettings } from '../../../electron/types';
import { DATA_DIR, PRIVATE_DIR } from '../../../electron/constants';
import { assertThrowaway } from '../../setup/throwaway-dirs';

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
 * R6. Settings an earlier 2.1.0 build wrote (projects opted in, pairs named, no `record`): recording reads off, so
 *     its owner silently stops recording; or it reads on where that build could record nothing (no project, or no
 *     pair); or an explicit `record` is overridden by them. And once written, `record` is kept as it was read.
 * R7. The window's question for one harness, model and endpoint (`traces:offer`) still names a project or a pair, or
 *     says it is offered while recording is off.
 * R8. Sharing (2) is off: a pass sends a recorded session, or is not told it is off.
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
  fs.rmSync(runtime.TRACES_CONSENT_FILE, { force: true });
  const getAgent = (id: string) => (id === AGENT ? (agent as AgentStatus) : undefined);
  runtime.configureTraces({ getSettings: () => memory, setSettings: (s) => { memory = s; }, writeSettings: () => {}, getAgent, emit: () => {} });
  const { registerTracesHandlers } = await import('../../../electron/handlers/traces-handlers');
  registerTracesHandlers({ getAppSettings: () => memory, setAppSettings: (s) => { memory = s; }, writeAppSettings: () => {} });
  vi.spyOn(console, 'error').mockImplementation(() => {});
});

afterEach(() => {
  vi.restoreAllMocks();
  runtime.stopTracesRuntime();
  fs.rmSync(runtime.TRACES_CONSENT_FILE, { force: true });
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

describe('an earlier 2.1.0 setup carried over', () => {
  const legacy = (traces: Record<string, unknown>) => ({ ...fresh(), traces: { uploadUrl: 'https://backoffice.example.com', ...traces } }) as unknown as AppSettings;

  it('R6. a project opted in and a pair named: on; either missing: off; an explicit record wins; kept once written', () => {
    expect(runtime.traceSettingsOf(legacy({ projects: [P1], pairs: [{ harness: 'codex', models: '*' }] })).record).toBe(true);
    expect(runtime.traceSettingsOf(legacy({ projects: [], pairs: [{ harness: 'codex', models: '*' }] })).record).toBe(false);
    expect(runtime.traceSettingsOf(legacy({ projects: [P1], pairs: [] })).record).toBe(false);
    expect(runtime.traceSettingsOf(legacy({ projects: [P1], pairs: [{ harness: 'codex', models: '*' }], record: false })).record).toBe(false);
    expect(runtime.traceSettingsOf(legacy({ record: true })).record).toBe(true);
    // The owner of such a setup goes on recording, for every agent on an approved endpoint, its own pair or not.
    memory = legacy({ projects: [P1], pairs: [{ harness: 'codex', models: 'other-*' }] });
    expect(recorded()).toBe(true);
    // A later save writes `record` as it was read: removing the last pair then turns nothing off.
    call('traces:removePair', { harness: 'codex', models: 'other-*' });
    expect((memory.traces as { record?: boolean }).record).toBe(true);
    expect(recorded()).toBe(true);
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

// First: the home's guard, before anything loads electron/constants (throwaway-home.ts).
import '../../setup/throwaway-home';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import * as fs from 'fs';
import * as path from 'path';
import type { AgentStatus, AppSettings } from '../../../electron/types';
import { DATA_DIR, PRIVATE_DIR } from '../../../electron/constants';
import { assertThrowaway } from '../../setup/throwaway-dirs';

/**
 * The sweep of the trace store in the safe-start record (BAC-1057, the Audit's M2 and M3 on #1020), written before the
 * code. How it fails:
 * 1. A launch that skips the sweep at its start runs it all the same: an hour later, or once a request is recorded. Or a
 *    request sweeps in any launch, since the store is larger than the number of bytes in the settings: from then on,
 *    each request would.
 * 2. The hourly sweep is not on the record while it runs: Tars dies in it three minutes or three days after its start,
 *    and the next launch does not know.
 * 3. Two sweeps overlap (the store's part of the first has ended, not its branch checks): the end of one takes the step
 *    off the record while the other still runs.
 * 4. The sweep the user asks for, by saving the traces' settings, is refused in a launch that skips the others.
 */

assertThrowaway({ DATA_DIR, PRIVATE_DIR });

type Recorded = { record: (rec: { traceId: string }) => void };
const proxy = vi.hoisted(() => ({ deps: undefined as unknown }));
vi.mock('../../../electron/services/endpoint-proxy', async (importOriginal) => ({
  ...await importOriginal<typeof import('../../../electron/services/endpoint-proxy')>(),
  startEndpointProxy: (_port: number, deps: unknown) => { proxy.deps = deps; },
  stopEndpointProxy: () => {},
}));
vi.mock('electron', () => ({ ipcMain: { handle: vi.fn() }, dialog: {}, BrowserWindow: { getAllWindows: () => [], getFocusedWindow: () => null } }));
vi.mock('../../../electron/core/agent-manager', () => ({ agents: new Map() }));

const HOUR = 3_600_000;
const EP = 'ep-0a0b0e';
const BASE = 'http://127.0.0.1:9/v1';
const P1 = path.join(DATA_DIR, '..', 'projects', 'one');
const settings = {
  inferenceEndpoints: [{ id: EP, name: 'Local', baseUrl: BASE, approved: true, approvedBaseUrl: BASE, models: ['open-coder-1'] }],
  traces: { record: true, projects: [P1], pairs: [], capBytes: 1000, retentionDays: 30 },
} as unknown as AppSettings;
const agent = { id: 'a', name: 'A', traces: true, projectPath: P1, provider: 'qwen-code', model: 'open-coder-1', endpointId: EP } as unknown as AgentStatus;

let runtime: typeof import('../../../electron/services/traces-runtime');
let said: string[];
/** Each branch check under way: called, it ends. */
let checks: Array<() => void>;
let sweeps: number;

function start(skip: boolean): void {
  runtime.traceStore();
  vi.spyOn(runtime.traceStore(), 'sweep').mockImplementation(() => { sweeps++; return { deleted: 0 } as never; });
  vi.spyOn(runtime.turnWorkspace(), 'finalizeDue').mockImplementation(() => new Promise((resolve) => { checks.push(() => resolve([])); }));
  runtime.startTracesRuntime({
    getSettings: () => settings, setSettings: () => {}, writeSettings: () => {}, getAgent: (id) => (id === 'a' ? agent : undefined), emit: () => {},
    startupSweep: { skip, begin: () => said.push('begin'), end: () => said.push('end'), skipped: () => said.push('skipped') },
  });
}
const settle = async () => { for (const end of checks.splice(0)) end(); await vi.advanceTimersByTimeAsync(10); };

beforeEach(async () => {
  vi.useFakeTimers();
  vi.spyOn(console, 'error').mockImplementation(() => {});
  said = [];
  checks = [];
  sweeps = 0;
  runtime = await import('../../../electron/services/traces-runtime');
});

afterEach(() => {
  runtime.stopTracesRuntime();
  vi.restoreAllMocks();
  vi.useRealTimers();
  fs.rmSync(path.dirname(runtime.TRACES_DB_FILE), { recursive: true, force: true });
});

describe('the traces sweep in the safe-start record', () => {
  it('1 and 4. a launch that skips the sweep starts none by the hour nor for a request, and runs the one the user asks for', async () => {
    start(true);
    await vi.advanceTimersByTimeAsync(3 * HOUR + 1000);
    expect(sweeps, 'after three hours').toBe(0);

    runtime.openEndpointSession('a');
    vi.spyOn(runtime.traceStore(), 'ingest').mockReturnValue(true as never);
    vi.spyOn(runtime.traceStore(), 'bytes').mockReturnValue(10_000_000 as never);
    (proxy.deps as Recorded).record({ traceId: runtime.liveTraceOf('a')! });
    await vi.advanceTimersByTimeAsync(10);
    expect(sweeps, 'after a request, in a large store').toBe(0);
    expect(said).toEqual(['skipped']);

    void runtime.sweepTraces();
    expect(sweeps, 'the one the user asks for').toBe(1);
    await settle();
    expect(said).toEqual(['skipped', 'begin', 'end']);
  });

  it('1. a launch that does not skip it sweeps by the hour, never for a request, however large the store', async () => {
    start(false);
    await settle();
    expect(sweeps).toBe(1);
    await vi.advanceTimersByTimeAsync(HOUR);
    await settle();
    expect(sweeps).toBe(2);
    runtime.openEndpointSession('a');
    vi.spyOn(runtime.traceStore(), 'ingest').mockReturnValue(true as never);
    vi.spyOn(runtime.traceStore(), 'bytes').mockReturnValue(10_000_000 as never);
    (proxy.deps as Recorded).record({ traceId: runtime.liveTraceOf('a')! });
    await vi.advanceTimersByTimeAsync(10);
    expect(sweeps, 'after a request, in a large store').toBe(2);
  });

  it('2. every sweep is on the record while it runs, the hourly one too', async () => {
    start(false);
    expect(said, 'the start\'s, under way').toEqual(['begin']);
    await settle();
    expect(said).toEqual(['begin', 'end']);
    await vi.advanceTimersByTimeAsync(HOUR);
    expect(said, 'the hourly one, under way').toEqual(['begin', 'end', 'begin']);
    await settle();
    expect(said).toEqual(['begin', 'end', 'begin', 'end']);
  });

  it('3. two that overlap are one step, off the record once both have ended', async () => {
    start(false);
    void runtime.sweepTraces();
    await vi.advanceTimersByTimeAsync(10);
    expect(checks, 'two branch checks under way').toHaveLength(2);
    checks.shift()!();
    await vi.advanceTimersByTimeAsync(10);
    expect(said, 'one ended').toEqual(['begin']);
    await settle();
    expect(said, 'both ended').toEqual(['begin', 'end']);
  });
});

import { describe, it, expect, vi, afterEach } from 'vitest';

/**
 * machineNow (services/heavy-slot-runtime.ts, #883): one reading of the machine, shared by the heavy-run slot and the
 * machine's alerts (services/machine-alerts.ts), taken again at most every 5 s. Written by QA on 13/12 (t-bc905baa),
 * after QA's mutant that reads the machine at every call survived the PR's tests.
 *
 * How it fails:
 * C1. Two calls within 5 s read the machine twice: its commands (the disk, the memory, the swap) run twice over.
 * C2. The second call within 5 s gives other figures than the first: the slot and the alerts decide on two readings.
 * C3. A call 5 s or more after the last reading gives the old figures: the machine is never read again.
 */

const { reads } = vi.hoisted(() => ({ reads: { n: 0 } }));
// The reading stood in, each one numbered in its free memory; the module's pure helpers (swapOutMbPer10s) kept.
vi.mock('../../../electron/services/health/machine', async (orig) => ({
  ...(await orig<typeof import('../../../electron/services/health/machine')>()),
  readMachine: async () => {
    reads.n += 1;
    return {
      memFreePct: 40 + reads.n, memFreeMb: 1000, compressedMb: null, swapUsedMb: 0, swapGrowthMbPerMin: null,
      diskFreeGb: 100, load1: 1, readMs: 1,
    };
  },
}));
vi.mock('../../../electron/services/stall-watch', () => ({ readProcesses: async () => undefined }));
vi.mock('../../../electron/utils/broadcast', () => ({ broadcastToAllWindows: vi.fn() }));

const T0 = '2026-12-13T10:00:00.000Z';

/** machineNow from a fresh module (its reading not yet taken), at T0, the clock then set by the test. */
async function fresh() {
  vi.resetModules();
  reads.n = 0;
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(new Date(T0));
  const { machineNow } = await import('../../../electron/services/heavy-slot-runtime');
  return machineNow;
}

afterEach(() => { vi.useRealTimers(); });

describe('machineNow: one reading of the machine, shared, taken again at most every 5 s', () => {
  it('C1, C2. two calls 4 s apart read the machine once, and give the same figures', async () => {
    const machineNow = await fresh();
    const first = await machineNow();
    vi.setSystemTime(new Date(Date.parse(T0) + 4_000));
    const second = await machineNow();
    expect(reads.n, 'the machine read again within 5 s').toBe(1);
    expect(second).toEqual(first);
  });

  it('C3. a call 5 s after the last reading reads the machine again, and gives its figures', async () => {
    const machineNow = await fresh();
    const first = await machineNow();
    vi.setSystemTime(new Date(Date.parse(T0) + 5_000));
    const second = await machineNow();
    expect(reads.n, 'the machine not read again after 5 s').toBe(2);
    expect(second.memFreePct).toBe(42);
    expect(second.at).not.toBe(first.at);
  });
});

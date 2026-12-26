import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

/**
 * A shared MCP server comes back after it has been given up (2.1.3). Measured at the PC on 25/12: one kill came back
 * in 1.5 to 3.4 s; six kills in a minute never came back (RESTARTS_PER_MINUTE = 5, then onGiveUp, and no start until
 * Tars restarted). A server that did not say its port within START_WAIT_MS was left alive, with no target and no
 * restart.
 *
 * How it fails, written before the code (25/12):
 * R1. After five deaths in a minute, the server is never started again: it stays down until Tars restarts.
 * R2. Once given up, the waits do not grow, or grow without a ceiling: a broken bundle restarts in a tight loop.
 * R3. A server that stays healthy for a few minutes does not reset its count: a later death goes straight back to the
 *     backoff instead of starting again at once, and a new give-up starts at the old delay.
 * R4. A start that never says its port in START_WAIT_MS is left running with no target and no restart: on a loaded
 *     machine it stays dead for good.
 * R5. A spawn that fails (an error, no exit) is never restarted.
 * R6. onGiveUp is called on every death during the backoff instead of once per give-up, or onReturn is called before
 *     the server has been healthy, or never.
 * R7. A pending restart or health timer survives stopSharedMcp(): a server starts again after Tars quits, or a timer
 *     fires after the stop.
 * R8. ensureSharedMcp called while a retry is pending leaves the old timer alive (two processes, two timers).
 * R9. Over-correction: a healthy server is killed at START_WAIT_MS, or a normal restart waits on the backoff.
 *
 * Whatever fails around it, a server that ended is started again (written before the code, 26/12):
 * R10. onGiveUp throws, as a write of claude's files does on a full disk, and the retry is never scheduled; or the
 *      files that were not written are left on the entry of a server that is down, and never asked for again.
 * R11. onReturn throws out of a timer, and the shared entry is never asked for again; or, once written, it still is.
 * R12. spawn throws instead of emitting its error: at the first start, which then rejects for every server; in a retry,
 *      after which nothing starts it again; or it is tried again in a loop that never waits.
 */

const spawnHook = vi.hoisted(() => ({ failNext: false, throws: 0 }));
vi.mock('child_process', async (importOriginal) => {
  const actual = await importOriginal<typeof import('child_process')>();
  return {
    ...actual,
    spawn: ((...args: Parameters<typeof actual.spawn>) => {
      if (spawnHook.throws > 0) {
        spawnHook.throws -= 1;
        throw Object.assign(new Error('spawn EBADF'), { code: 'EBADF' });
      }
      if (!spawnHook.failNext) return actual.spawn(...args);
      spawnHook.failNext = false;
      const fake = new actual.ChildProcess();
      setImmediate(() => fake.emit('error', new Error('spawn ENOENT')));
      return fake;
    }) as unknown as typeof actual.spawn,
  };
});

import { ensureSharedMcp, setSharedMcpTimingsForTest, sharedMcpTarget, stopSharedMcp } from '../../../electron/services/mcp-shared';

const NAME = 'claude-mgr-kanban';
const API = 'http://127.0.0.1:31415';
const ENV = { apiUrl: API, instanceId: 'x' };
const BACKOFF = [100, 200, 300, 400] as const;
const START_WAIT = 5_000;
const HEALTHY = 60_000;

let dir: string;
let script: string;
const file = (name: string) => path.join(dir, name);
const runs = () => {
  try { return fs.readFileSync(file('runs.log'), 'utf8').split('\n').filter(Boolean).length; } catch { return 0; }
};

async function until(cond: () => boolean, ms = 15_000): Promise<void> {
  const end = performance.now() + ms;
  while (!cond()) {
    if (performance.now() > end) throw new Error('timed out waiting for the shared server');
    await new Promise(resolve => setImmediate(resolve));
  }
}

beforeEach(() => {
  Object.assign(spawnHook, { failNext: false, throws: 0 });
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mcp-shared-restart-'));
  script = file('server.cjs');
  fs.writeFileSync(script, [
    "const fs = require('fs'), path = require('path');",
    'const here = __dirname;',
    "fs.appendFileSync(path.join(here, 'runs.log'), 'run\\n');",
    "if (fs.existsSync(path.join(here, 'silent'))) {",
    '  process.stdin.resume();',
    '} else {',
    "  process.stdout.write('listening 1\\n');",
    "  if (fs.existsSync(path.join(here, 'hold'))) {",
    '    process.stdin.resume();',
    "    setInterval(() => { if (fs.existsSync(path.join(here, 'quit'))) process.exit(4); }, 5);",
    '  } else {',
    '    setTimeout(() => process.exit(3), 10);',
    '  }',
    '}',
  ].join('\n'));
  setSharedMcpTimingsForTest({ startWaitMs: START_WAIT, healthyMs: HEALTHY, backoffMs: BACKOFF });
});

afterEach(() => {
  stopSharedMcp();
  setSharedMcpTimingsForTest(undefined);
  vi.useRealTimers();
  fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 20 });
});

describe('a shared MCP server that is given up comes back', { timeout: 30_000 }, () => {
  it('R1, R2, R6. after five deaths in a minute it is given up, then retried at 5, 15, 30, 60 and 60 s', async () => {
    const gaveUp: string[] = [];
    const returned: string[] = [];
    const running = await ensureSharedMcp({ [NAME]: script }, ENV, name => gaveUp.push(name), name => returned.push(name));
    expect(running).toEqual([NAME]);
    await until(() => gaveUp.length === 1);
    expect(gaveUp).toEqual([NAME]);
    expect(runs()).toBe(5);
    expect(sharedMcpTarget(NAME)).toBeUndefined();

    fs.writeFileSync(file('hold'), '');
    let seen = 5;
    for (const delay of [...BACKOFF, BACKOFF[BACKOFF.length - 1]]) {
      await vi.advanceTimersByTimeAsync(delay - 1);
      expect(runs(), `restarted before ${delay} ms`).toBe(seen);
      await vi.advanceTimersByTimeAsync(2);
      await until(() => runs() === seen + 1 && sharedMcpTarget(NAME) !== undefined);
      expect(gaveUp, 'onGiveUp told again during the backoff').toEqual([NAME]);
      expect(returned, 'onReturn told before the server was healthy').toEqual([]);
      fs.writeFileSync(file('quit'), '');
      await until(() => sharedMcpTarget(NAME) === undefined);
      fs.rmSync(file('quit'));
      seen += 1;
    }
    expect(runs()).toBe(10);
  });

  it('R3, R6. a few minutes of good health reset the count, the delay, and give claude its shared entries back', async () => {
    const gaveUp: string[] = [];
    const returned: string[] = [];
    await ensureSharedMcp({ [NAME]: script }, ENV, name => gaveUp.push(name), name => returned.push(name));
    await until(() => gaveUp.length === 1);
    expect(runs()).toBe(5);

    fs.writeFileSync(file('hold'), '');
    await vi.advanceTimersByTimeAsync(BACKOFF[0] + 1);
    await until(() => runs() === 6 && sharedMcpTarget(NAME) !== undefined);
    await vi.advanceTimersByTimeAsync(HEALTHY - 1);
    expect(returned).toEqual([]);
    await vi.advanceTimersByTimeAsync(2);
    expect(returned).toEqual([NAME]);
    expect(gaveUp).toEqual([NAME]);

    fs.writeFileSync(file('quit'), '');
    await until(() => sharedMcpTarget(NAME) === undefined);
    await until(() => runs() >= 7);
    expect(returned).toEqual([NAME]);
  });

  it('R4. a start that does not say its port in START_WAIT_MS is killed and retried, not left hanging', async () => {
    fs.writeFileSync(file('silent'), '');
    setSharedMcpTimingsForTest({ startWaitMs: 200, healthyMs: HEALTHY, backoffMs: BACKOFF });
    const gaveUp: string[] = [];
    const pending = ensureSharedMcp({ [NAME]: script }, ENV, name => gaveUp.push(name));
    // The wait is on a clock the test moves: moved at once, the process is killed before it has written its run.
    await until(() => runs() === 1);
    await vi.advanceTimersByTimeAsync(200);
    const running = await pending;
    expect(running).toEqual([]);
    expect(sharedMcpTarget(NAME)).toBeUndefined();
    await until(() => runs() === 2);
    expect(gaveUp).toEqual([]);
  });

  it('R5. a spawn that fails is a death: it is started again instead of staying with no child', async () => {
    fs.writeFileSync(file('hold'), '');
    spawnHook.failNext = true;
    const running = await ensureSharedMcp({ [NAME]: script }, ENV);
    expect(running).toEqual([]);
    await until(() => runs() === 1 && sharedMcpTarget(NAME) !== undefined);
  });

  it('R7. stopSharedMcp clears a pending restart: nothing starts after Tars quits, and no timer is left', async () => {
    const gaveUp: string[] = [];
    await ensureSharedMcp({ [NAME]: script }, ENV, name => gaveUp.push(name));
    await until(() => gaveUp.length === 1);
    expect(runs()).toBe(5);
    stopSharedMcp();
    expect(vi.getTimerCount()).toBe(0);
    await vi.advanceTimersByTimeAsync(10_000);
    expect(runs()).toBe(5);
    expect(gaveUp).toEqual([NAME]);
  });

  it('R8. ensureSharedMcp called while a retry is pending replaces it: one timer, one process', async () => {
    const gaveUp: string[] = [];
    await ensureSharedMcp({ [NAME]: script }, ENV, name => gaveUp.push(name));
    await until(() => gaveUp.length === 1);
    expect(runs()).toBe(5);
    expect(vi.getTimerCount()).toBe(1);
    fs.writeFileSync(file('hold'), '');
    const again = ensureSharedMcp({ [NAME]: script }, ENV, name => gaveUp.push(name));
    expect(vi.getTimerCount()).toBe(1);
    expect(await again).toEqual([NAME]);
    await until(() => sharedMcpTarget(NAME) !== undefined);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(runs()).toBe(6);
    expect(gaveUp).toEqual([NAME]);
  });

  it('R10. a give-up whose files cannot be written: the server is started again, and the files are asked for again', async () => {
    const gaveUp: string[] = [];
    await ensureSharedMcp({ [NAME]: script }, ENV, name => {
      gaveUp.push(name);
      if (gaveUp.length === 1) throw Object.assign(new Error('ENOSPC: no space left on device, write'), { code: 'ENOSPC' });
    });
    await until(() => gaveUp.length === 1);
    expect(runs()).toBe(5);

    fs.writeFileSync(file('hold'), '');
    let seen = 5;
    // The first retry ends too: its files are written then, and not a third time.
    for (const delay of BACKOFF.slice(0, 3)) {
      await vi.advanceTimersByTimeAsync(delay + 1);
      seen += 1;
      await until(() => runs() === seen && sharedMcpTarget(NAME) !== undefined);
      fs.writeFileSync(file('quit'), '');
      await until(() => sharedMcpTarget(NAME) === undefined);
      fs.rmSync(file('quit'));
      expect(gaveUp).toEqual([NAME, NAME]);
    }
    await vi.advanceTimersByTimeAsync(BACKOFF[3] + 1);
    await until(() => runs() === 9 && sharedMcpTarget(NAME) !== undefined);
  });

  it('R11. a return whose files cannot be written is asked for again, and the server still restarts after it', async () => {
    const gaveUp: string[] = [];
    const returned: string[] = [];
    await ensureSharedMcp({ [NAME]: script }, ENV, name => gaveUp.push(name), name => {
      returned.push(name);
      if (returned.length === 1) throw Object.assign(new Error('EPERM: operation not permitted, rename'), { code: 'EPERM' });
    });
    await until(() => gaveUp.length === 1);
    fs.writeFileSync(file('hold'), '');
    await vi.advanceTimersByTimeAsync(BACKOFF[0] + 1);
    await until(() => runs() === 6 && sharedMcpTarget(NAME) !== undefined);

    await vi.advanceTimersByTimeAsync(HEALTHY);
    expect(returned).toEqual([NAME]);
    await vi.advanceTimersByTimeAsync(HEALTHY);
    expect(returned, 'the return was not asked for again').toEqual([NAME, NAME]);
    await vi.advanceTimersByTimeAsync(3 * HEALTHY);
    expect(returned, 'the return was asked for once written').toEqual([NAME, NAME]);

    fs.writeFileSync(file('quit'), '');
    await until(() => sharedMcpTarget(NAME) === undefined);
    fs.rmSync(file('quit'));
    await until(() => runs() === 7 && sharedMcpTarget(NAME) !== undefined);
  });

  it('R12. a spawn that throws is a death: at the first start, and in each retry, until one starts', async () => {
    fs.writeFileSync(file('hold'), '');
    const gaveUp: string[] = [];
    // The first start and its four restarts at once, then the first two retries.
    spawnHook.throws = 7;
    expect(await ensureSharedMcp({ [NAME]: script }, ENV, name => gaveUp.push(name))).toEqual([]);
    expect(spawnHook.throws, 'five starts, then a wait').toBe(2);
    expect(gaveUp).toEqual([NAME]);

    await vi.advanceTimersByTimeAsync(BACKOFF[0] + 1);
    expect(spawnHook.throws).toBe(1);
    await vi.advanceTimersByTimeAsync(BACKOFF[1] + 1);
    expect(spawnHook.throws).toBe(0);
    expect(runs()).toBe(0);
    await vi.advanceTimersByTimeAsync(BACKOFF[2] + 1);
    await until(() => runs() === 1 && sharedMcpTarget(NAME) !== undefined);
    expect(gaveUp).toEqual([NAME]);
  });
});

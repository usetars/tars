import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import type * as RunState from '../../../electron/services/run-state';

/**
 * Why Tars closed, written in its run's record for the version an update installs (BAC-1135): 2.1.4 resumes the agents
 * an update cut, and reads it from the 2.1.3 it replaces. 2.1.3 writes it and resumes nobody.
 *
 * How it can fail, written before the code:
 * 1. An update's quit is written as any other, or not in the words 2.1.4 reads: `endedFor: "update"`, the working agents
 *    with their session, `cleanExit`.
 * 2. A quit the person made is written as an update's: one long after an update that did not go through included.
 * 3. The working agents are read again as the terminals end, all at rest by then: none is named.
 * 4. 2.1.3 itself acts on it: an agent is resumed after a clean end.
 * 5. A record that cannot be written stops the quit.
 * 6. (the Test Engineer) A system where Tars cannot be told of an update's quit: the start throws there, and Tars never
 *    finishes opening. Or nothing says so. Or, told of it, it writes nothing.
 */

let state: typeof RunState;
let dir: string;
let file: string;
const START = Date.UTC(2026, 11, 26, 8, 0);
const busy = { id: 'w', status: 'running', currentSessionId: 'its-session', currentTask: 'build it', lastTurnStartedAt: '2026-12-26T08:00:00.000Z' };
const at = (ms: number) => ({ file, now: () => START + ms, startOf: () => null, bootedAt: START - 3_600_000 });
const record = () => JSON.parse(fs.readFileSync(file, 'utf8')) as Record<string, unknown>;
/** The quit as main.ts does it: held, then written again as the terminals end, then closed. */
function quit(ms: number): void {
  state.freezeRun([busy], at(ms));
  state.recordRun([{ ...busy, status: 'idle' }], at(ms + 1000));
  state.endRun(at(ms + 1000));
}

beforeEach(async () => {
  vi.resetModules();
  state = await import('../../../electron/services/run-state');
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tars-why-closed-'));
  file = path.join(dir, 'run-state.json');
  state.beginRun({ ...at(0), appVersion: '2.1.3' });
});
afterEach(() => { vi.restoreAllMocks(); fs.rmSync(dir, { recursive: true, force: true }); });

describe('why Tars closed', () => {
  it("1, 3. an update's quit says so, with who was at work", () => {
    state.noteQuitForUpdate(at(600_000));
    quit(601_000);
    expect(record()).toMatchObject({
      version: 1, appVersion: '2.1.3', cleanExit: true, endedFor: 'update',
      working: [{ agentId: 'w', status: 'running', sessionId: 'its-session', task: 'build it', turnStartedAt: '2026-12-26T08:00:00.000Z' }],
    });
  });

  it.each([['with no update', undefined], ['a minute after an update that did not go through', 540_000]])('2. a quit the person made, %s, says nothing of one', (_when, asked) => {
    if (asked !== undefined) state.noteQuitForUpdate(at(asked));
    quit(601_000);
    expect(record()).not.toHaveProperty('endedFor');
    expect(record()).toMatchObject({ cleanExit: true });
  });

  it('4. this version resumes nobody after it', async () => {
    state.noteQuitForUpdate(at(600_000));
    quit(601_000);
    vi.resetModules();
    const next = await import('../../../electron/services/run-state');
    expect(next.beginRun(at(700_000))).toBeNull();
    expect(record()).not.toHaveProperty('endedFor');
  });

  it('6. told of it by the updater, the quit that follows says so', () => {
    vi.spyOn(Date, 'now').mockReturnValue(START + 600_000);
    state.followUpdateQuit((quits) => { quits(); });
    quit(601_000);
    expect(record()).toMatchObject({ endedFor: 'update' });
  });

  it('6. an updater that cannot be followed does not stop the start, and it is said', () => {
    const said = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    expect(() => state.followUpdateQuit(() => { throw new Error('no updater on this system'); })).not.toThrow();
    expect(said).toHaveBeenCalledWith(expect.stringContaining('will not know why it closes'), expect.any(Error));
    quit(601_000);
    expect(record()).toMatchObject({ cleanExit: true });
    expect(record()).not.toHaveProperty('endedFor');
  });

  it('5. a record that cannot be written does not stop the quit', () => {
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const nowhere = { ...at(601_000), file: path.join(file, 'not-a-folder', 'run-state.json') };
    state.noteQuitForUpdate(at(600_000));
    expect(() => { state.freezeRun([busy], nowhere); state.endRun(nowhere); }).not.toThrow();
  });
});

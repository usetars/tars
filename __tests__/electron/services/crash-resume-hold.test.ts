import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';

vi.mock('fs', async (importOriginal) => (await import('../../setup/slow-disk')).slowDisk(await importOriginal<typeof import('fs')>()));

import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { resumeInterrupted, turnCutOf, type ResumeAgent, type ResumeDeps } from '../../../electron/services/crash-resume';
import type { PreviousRun } from '../../../electron/services/run-state';
import { HOLD_MAX_MS, steadyHold } from '../../setup/longest-hold';
import { disk } from '../../setup/slow-disk';

/**
 * After an abrupt stop, how each working agent's last turn ended is read in its transcript while the rest of Tars runs
 * (BAC-1241): the window has just opened, and a transcript may be tens of megabytes.
 *
 * How it fails, written before the code:
 * 1. A transcript is read in one go, and the window waits for it; or three agents' add up.
 * 2. Read in pieces, a tool call is named as cut although its result comes much later in the file.
 * 3. An agent stopped, deleted, or whose folder went while its transcript was read is started all the same.
 * 4. An agent the Dashboard started while its transcript was read is started a second time.
 */

const line = (o: unknown) => JSON.stringify(o);
const use = (id: string, name: string) => line({ type: 'assistant', message: { content: [{ type: 'tool_use', id, name, input: {} }] } });
const result = (id: string, content = 'ok') => line({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: id, content }] } });
const filler = line({ type: 'assistant', message: { content: [{ type: 'text', text: 'x'.repeat(4000) }] } });

let dir: string;
let big: string;
beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tars-crash-hold-'));
  big = path.join(dir, 'big.jsonl');
  // 32 MB: half a second of this disk.
  fs.writeFileSync(big, [use('t0', 'Read'), ...Array<string>(8000).fill(filler), result('t0'), use('t1', 'Bash')].join('\n') + '\n');
  disk.slow = true;
});
afterEach(() => {
  disk.slow = false;
  fs.rmSync(dir, { recursive: true, force: true });
});

describe('how the last turns ended, read while the rest of Tars runs', () => {
  it('1 and 2. a transcript of 32 MB never keeps the main process, and is read whole', async () => {
    let cut: unknown;
    expect(await steadyHold(() => {}, async () => { cut = await turnCutOf(big); })).toBeLessThan(HOLD_MAX_MS);
    expect(cut).toEqual({ kind: 'tool', tool: 'Bash' });
  }, 60_000);

  const agent = (id: string): ResumeAgent => ({ id, status: 'idle', projectPath: dir });
  const previous = (ids: string[]): PreviousRun => ({
    startedAt: 1, lastWriteAt: 2, resumedAndCrashedAgain: false,
    working: ids.map(agentId => ({ agentId, status: 'running' as const, sessionId: `s-${agentId}` })),
  });
  /** `meanwhile` happens once the agent's transcript has begun to be read. */
  async function resume(fleet: Map<string, ResumeAgent>, over: Partial<ResumeDeps> = {}, meanwhile?: () => void) {
    const launched: string[] = [];
    const typed: string[] = [];
    const outcomes = await resumeInterrupted(previous([...fleet.keys()]), {
      agent: id => fleet.get(id), cliRunning: () => false,
      launch: async id => { launched.push(id); return { success: true }; },
      typeNote: async id => { typed.push(id); return true; },
      sessionUp: async () => true,
      transcriptOf: () => { if (meanwhile) setImmediate(meanwhile); return big; },
      tmpDirOf: () => undefined, log: () => {}, ...over,
    });
    return { launched, typed, outcomes };
  }

  it('1. three agents at once keep it no longer', async () => {
    const fleet = new Map(['a', 'b', 'c'].map(id => [id, agent(id)]));
    let launched: string[] = [];
    expect(await steadyHold(() => {}, async () => { ({ launched } = await resume(fleet)); })).toBeLessThan(HOLD_MAX_MS);
    expect([...launched].sort()).toEqual(['a', 'b', 'c']);
  }, 60_000);

  it('3. one stopped, deleted, or whose folder went meanwhile is left alone', async () => {
    const changes: Array<(fleet: Map<string, ResumeAgent>) => void> = [
      f => { f.get('a')!.status = 'stopped'; }, f => { f.delete('a'); }, f => { f.get('a')!.pathMissing = true; },
    ];
    for (const change of changes) {
      const fleet = new Map([['a', agent('a')]]);
      const got = await resume(fleet, {}, () => change(fleet));
      expect(got.launched).toEqual([]);
      expect(got.outcomes).toEqual([{ agentId: 'a', how: 'skipped', why: expect.any(String) }]);
    }
  }, 60_000);

  it('4. one the Dashboard started meanwhile is given the note, not a second start', async () => {
    let running = false;
    const got = await resume(new Map([['a', agent('a')]]), { cliRunning: () => running }, () => { running = true; });
    expect(got.launched).toEqual([]);
    expect(got.typed).toEqual(['a']);
  }, 60_000);
});

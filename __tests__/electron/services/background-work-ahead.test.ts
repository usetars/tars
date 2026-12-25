import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';

/**
 * What an agent left running in the background is read from its transcript without keeping the main process: read ahead,
 * a slice at a time, so that whoever decides on it reads only what was added since (BAC-1241).
 *
 * How it fails, written before the code:
 * 1. Reading ahead holds the loop for as long as one transcript, or all of them, take.
 * 2. After it, the answer reads the transcripts again: nothing was kept, or a fleet larger than what is kept drops the
 *    first agents while the last are read, every minute.
 * 3. The answer changes: work that ended is said to run, or the reverse, against the same transcript read in one go.
 * 4. Asked in the middle of a read ahead, the answer is of half the transcript; or the read that goes on afterwards
 *    loses what was added meanwhile.
 * 5. A transcript replaced in the middle of a read ahead goes on being answered from the old one.
 * 6. An agent with no session, or no transcript, makes it fail.
 * 7. Nothing reads ahead for an agent that works, so its first rest reads everything at once (task-watch.ts); the minute's
 *    look at who may sleep is in agent-sleep-held.test.ts.
 * 8. Many agents at work are read ahead at once, each taking its slice in the same turn of the loop: the slices add up.
 */

const { tmpHome } = vi.hoisted(() => ({
  tmpHome: process.getBuiltinModule('node:path').join(process.getBuiltinModule('node:os').tmpdir(), `tars-bg-ahead-${process.pid}-${Date.now()}`),
}));
vi.mock('os', async (importOriginal) => {
  const actual = await importOriginal<typeof import('os')>();
  return { ...actual, homedir: () => tmpHome, default: { ...actual, homedir: () => tmpHome } };
});
vi.mock('node-pty', () => ({ spawn: vi.fn() }));
vi.mock('electron', () => ({
  app: { getPath: () => tmpHome, getAppPath: () => process.cwd(), isPackaged: false, getVersion: () => '2.1.3', getName: () => 'Tars', on: vi.fn(), whenReady: vi.fn() },
  BrowserWindow: Object.assign(vi.fn(), { getAllWindows: () => [] }),
  Notification: vi.fn(),
  ipcMain: { handle: vi.fn() },
}));

import * as fs from 'node:fs';
import * as path from 'node:path';
import { agents } from '../../../electron/core/agent-manager';
import { emitAgentStatus } from '../../../electron/services/agent-events';
import { pendingBackgroundWork, readBackgroundAhead } from '../../../electron/services/agent-truth';
import { startTaskWatch, stopTaskWatch } from '../../../electron/services/task-watch';
import type { AgentStatus } from '../../../electron/types';
import { HOLD_MAX_MS, longestHold } from '../../setup/longest-hold';

const T0 = Date.UTC(2026, 11, 25, 8, 0, 0);
const at = (ms: number) => new Date(ms).toISOString();
const started = (id: string) => JSON.stringify({ type: 'user', timestamp: at(T0 + 1000), message: { content: [{ type: 'tool_result', tool_use_id: 'u', text: '' }] }, toolUseResult: { backgroundTaskId: id } });
const done = (id: string) => JSON.stringify({ type: 'user', timestamp: at(T0 + 2000), message: { content: `<task-notification><task-id>${id}</task-id><status>completed</status></task-notification>` } });
const FILLER = `${JSON.stringify({ type: 'assistant', timestamp: at(T0 + 500), message: { content: [{ type: 'text', text: 'x'.repeat(3000) }] } })}\n`;

let next = 0;
const PROJECT = '/work/harbor';
const dir = path.join(tmpHome, '.claude', 'projects', '-work-harbor');

/** An agent whose transcript is about `mb` megabytes, `lines` spread over it. */
function agentWith(mb: number, lines: string[]): { agent: { currentSessionId: string; projectPath: string }; file: string } {
  const currentSessionId = `0941a7e6-7262-4068-ba83-${String(next++).padStart(12, '0')}`;
  const file = path.join(dir, `${currentSessionId}.jsonl`);
  const between = FILLER.repeat(Math.ceil((mb * 1e6) / FILLER.length / (lines.length + 1)));
  fs.writeFileSync(file, between);
  for (const line of lines) fs.appendFileSync(file, `${line}\n${between}`);
  return { agent: { currentSessionId, projectPath: PROJECT }, file };
}
const pending = (agent: { currentSessionId: string; projectPath: string }) => pendingBackgroundWork(agent, T0);

beforeEach(() => { fs.mkdirSync(dir, { recursive: true }); });
afterEach(() => {
  agents.clear();
  fs.rmSync(tmpHome, { recursive: true, force: true });
});

describe('the background work of a long transcript', () => {
  it('1, 2, 3. forty agents are read ahead without keeping the loop, then answered from what is kept', async () => {
    const { file } = agentWith(20, [started('b1'), started('b2'), done('b1')]);
    const fleet = Array.from({ length: 40 }, (_, i) => {
      const currentSessionId = `ba83aaaa-7262-4068-ba83-${String(i).padStart(12, '0')}`;
      fs.linkSync(file, path.join(dir, `${currentSessionId}.jsonl`));
      return { currentSessionId, projectPath: PROJECT };
    });
    expect(await longestHold(async () => { for (const agent of fleet) await readBackgroundAhead(agent); })).toBeLessThan(HOLD_MAX_MS);
    let answers: string[][] = [];
    expect(await longestHold(() => { answers = fleet.map(pending); })).toBeLessThan(HOLD_MAX_MS);
    expect(answers).toEqual(fleet.map(() => ['b2']));
  }, 180_000);

  it('8. sixty agents read ahead at once share the loop as one does', async () => {
    const { file } = agentWith(8, [started('b1')]);
    const fleet = Array.from({ length: 60 }, (_, i) => {
      const currentSessionId = `ba83bbbb-7262-4068-ba83-${String(i).padStart(12, '0')}`;
      fs.linkSync(file, path.join(dir, `${currentSessionId}.jsonl`));
      return { currentSessionId, projectPath: PROJECT };
    });
    expect(await longestHold(() => Promise.all(fleet.map(agent => readBackgroundAhead(agent))))).toBeLessThan(HOLD_MAX_MS);
    expect(fleet.map(pending)).toEqual(fleet.map(() => ['b1']));
  }, 120_000);

  it('4. asked in the middle of a read ahead, it answers for the whole transcript, and goes on from there', async () => {
    const { agent, file } = agentWith(30, [started('b1'), started('b2'), done('b1')]);
    const ahead = readBackgroundAhead(agent);
    await new Promise(resolve => setImmediate(resolve));
    expect(pending(agent)).toEqual(['b2']);
    fs.appendFileSync(file, `${started('b3')}\n${done('b2')}\n`);
    await ahead;
    expect(pending(agent)).toEqual(['b3']);
    await readBackgroundAhead(agent);
    expect(pending(agent)).toEqual(['b3']);
  }, 60_000);

  it('4. two reads ahead at once, with lines added between them, say the same as one', async () => {
    const { agent, file } = agentWith(30, [started('b1')]);
    const first = readBackgroundAhead(agent);
    fs.appendFileSync(file, `${started('b2')}\n`);
    await Promise.all([first, readBackgroundAhead(agent)]);
    expect(pending(agent).sort()).toEqual(['b1', 'b2']);
  }, 60_000);

  it('5. a transcript replaced in the middle of a read ahead is answered from the new one', async () => {
    const { agent, file } = agentWith(30, [started('old')]);
    const ahead = readBackgroundAhead(agent);
    await new Promise(resolve => setImmediate(resolve));
    fs.writeFileSync(`${file}.new`, `${started('new')}\n`);
    fs.renameSync(`${file}.new`, file);
    expect(pending(agent)).toEqual(['new']);
    await ahead;
    expect(pending(agent)).toEqual(['new']);
  }, 60_000);

  it('6. no session, or no transcript, is nothing to read', async () => {
    await expect(readBackgroundAhead({ projectPath: PROJECT })).resolves.toBeUndefined();
    await expect(readBackgroundAhead({ currentSessionId: 'gone', projectPath: PROJECT })).resolves.toBeUndefined();
  });

  it('7. an agent that works is read ahead, so its rest reads only what the turn added', async () => {
    const { agent } = agentWith(150, [started('b1')]);
    agents.set('w', { id: 'w', name: 'w', status: 'running', provider: 'claude', skills: [], output: [], lastActivity: '', ...agent } as unknown as AgentStatus);
    startTaskWatch(path.join(tmpHome, 'tasks.jsonl'), path.join(tmpHome, 'texts.jsonl'), path.join(tmpHome, 'results.jsonl'));
    try {
      emitAgentStatus('w');
      await new Promise(resolve => setTimeout(resolve, 15_000));
      let answer: string[] = [];
      expect(await longestHold(() => { answer = pending(agent); })).toBeLessThan(HOLD_MAX_MS);
      expect(answer).toEqual(['b1']);
    } finally {
      stopTaskWatch();
    }
  }, 60_000);
});

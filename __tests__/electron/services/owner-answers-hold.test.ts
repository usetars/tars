import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';

vi.mock('fs', async (importOriginal) => (await import('../../setup/slow-disk')).slowDisk(await importOriginal<typeof import('fs')>()));

import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { createOwnerAnswers, type AnswerAgent } from '../../../electron/services/owner-answers';
import { HOLD_MAX_MS, longestHold } from '../../setup/longest-hold';
import { disk } from '../../setup/slow-disk';

/**
 * The owner's answer is read in the asker's transcript while the rest of Tars runs (BAC-1241), and what is recorded is
 * what held when its window ended (SECURITY.md §8; the ways a forgery is refused are owner-answers.test.ts's).
 *
 * How it fails, written before the code:
 * 1. A transcript of tens of megabytes is read in one go, five seconds after each answer.
 * 2. Read in pieces, the question asked before the key is taken for one asked after it, or a line the key's moment
 *    cut in two is lost, or a line not ended yet is taken.
 * 3. What the owner types while the transcript is read counts for the answer being judged, whose window has ended.
 * 4. A transcript replaced or shortened while it is read has its answer recorded.
 * 5. The answer is recorded for the project the agent moved to while its transcript was read.
 * 6. What is written after the window ended is read.
 * 7. A record that fails takes the main process down, or nothing says so.
 */

const SESSION = '11111111-2222-4333-8444-555555555555';
const WINDOW_MS = 600;
const QUESTION = 'Merge #900 tonight?';
const questions = [{ question: QUESTION, options: [{ label: 'Yes, after the gate' }, { label: 'No, wait for Monday' }] }];
const ask = JSON.stringify({
  type: 'assistant', sessionId: SESSION, timestamp: '2026-12-11T10:00:00.000Z',
  message: { content: [{ type: 'tool_use', id: 'toolu_1', name: 'AskUserQuestion', input: { questions } }] },
});
const answered = (text: string) => JSON.stringify({
  type: 'user', sessionId: SESSION, message: { content: [{ type: 'tool_result', tool_use_id: 'toolu_1', content: 'answered' }] },
  toolUseResult: { questions, answers: { [QUESTION]: text }, annotations: {} },
});
const filler = JSON.stringify({ type: 'user', sessionId: SESSION, message: { content: [{ type: 'tool_result', tool_use_id: 'toolu_0', content: 'x'.repeat(4000) }] } });

let dir: string;
let file: string;
let agent: AnswerAgent;
let recorded: Array<{ text: string; projectPath?: string }>;
let log: string[];
let dialog: boolean;
/** Happens once the window has ended and the transcript has begun to be read. */
let meanwhile: (() => void) | undefined;
let record: ((words: { text: string; projectPath?: string }) => void) | undefined;
/** How many times an agent was asked for: once as its window opens, once as it ends. */
let asked: number;

/** What a watch records and says is kept for the test that made it, whenever its last window ends. */
const make = () => {
  const [kept, lines, keep, transcript] = [recorded, log, record, file];
  return createOwnerAnswers({
    agentOf: () => {
      asked++;
      if (meanwhile) { setImmediate(meanwhile); meanwhile = undefined; }
      return agent;
    },
    transcriptOf: () => transcript,
    record: (w) => { if (keep) keep(w); else kept.push(w); return w as never; },
    dialogShows: () => dialog,
    askDialogShows: () => true,
    screenText: () => `${QUESTION}\n1. Yes, after the gate\n2. No, wait for Monday\nEnter to select`,
    log: line => lines.push(line),
    windowMs: WINDOW_MS,
  });
};
/** The window's end, and what follows it: until something is recorded or said, or five seconds pass. */
const ended = async () => {
  const until = Date.now() + 5_000;
  while (!recorded.length && !log.length && Date.now() < until) await new Promise(resolve => setTimeout(resolve, 20));
};
const enter = (watch: ReturnType<typeof make>) => { watch.dialogKeys('lead-a', '\r'); dialog = false; };

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'owner-answers-hold-'));
  file = path.join(dir, `${SESSION}.jsonl`);
  // 32 MB: half a second of this disk.
  fs.writeFileSync(file, [ask, ...Array<string>(8000).fill(filler)].join('\n') + '\n');
  agent = { id: 'lead-a', name: 'lead-a', projectPath: '/projects/alpha', provider: 'claude', currentSessionId: SESSION, role: 'orchestrator' };
  recorded = [];
  log = [];
  dialog = true;
  meanwhile = undefined;
  record = undefined;
  asked = 0;
  disk.slow = true;
});
afterEach(() => {
  disk.slow = false;
  fs.rmSync(dir, { recursive: true, force: true });
});

describe("the owner's answer, read while the rest of Tars runs", () => {
  it('1 and 2. a transcript of 32 MB never keeps the main process, and the answer is recorded', async () => {
    const held = await longestHold(async () => {
      enter(make());
      fs.appendFileSync(file, `${answered('No, wait for Monday')}\n`);
      await ended();
    });
    expect(recorded.map(w => w.text)).toEqual(['No, wait for Monday']);
    expect(held).toBeLessThan(HOLD_MAX_MS);
  }, 30_000);

  it('2. a line the key cut in two is whole, and one not ended yet is nobody\'s', async () => {
    const line = answered('No, wait for Monday');
    fs.appendFileSync(file, line.slice(0, 40));
    enter(make());
    fs.appendFileSync(file, `${line.slice(40)}\n${answered('Yes, after the gate')}`);
    await ended();
    expect(recorded.map(w => w.text)).toEqual(['No, wait for Monday']);
  }, 30_000);

  it('3. what is typed after the window ended does not count for it', async () => {
    const watch = make();
    enter(watch);
    fs.appendFileSync(file, `${answered('Merge everything')}\n`);
    // Its own window opens and outlives this one: only the first is judged here.
    meanwhile = () => { watch.dialogKeys('lead-a', 'Merge everything'); watch.dialogKeys('lead-a', '\r'); };
    await ended();
    expect(recorded).toEqual([]);
    expect(log.join('\n')).toMatch(/typed/);
    // The second window ends in this test, not in the next one, whose agent it would ask for.
    await vi.waitFor(() => expect(asked).toBe(4), { timeout: 5_000 });
  }, 30_000);

  it('4. a transcript replaced or shortened meanwhile records nothing', async () => {
    const whole = fs.readFileSync(file);
    for (const change of [
      // Windows does not let a file another program has open be replaced.
      ...(process.platform === 'win32' ? [] : [() => { fs.writeFileSync(`${file}.new`, `${ask}\n`); fs.renameSync(`${file}.new`, file); }]),
      () => { fs.truncateSync(file, 10); },
    ]) {
      fs.writeFileSync(file, whole);
      recorded = [];
      log = [];
      dialog = true;
      const watch = make();
      enter(watch);
      fs.appendFileSync(file, `${answered('No, wait for Monday')}\n`);
      meanwhile = change;
      await ended();
      expect(recorded).toEqual([]);
      expect(log.join('\n')).toMatch(/not recorded: its transcript/);
    }
  }, 60_000);

  it('5 and 6. it is recorded for the project the window ended in, and what is written since is not read', async () => {
    enter(make());
    fs.appendFileSync(file, `${answered('No, wait for Monday')}\n`);
    meanwhile = () => { agent.projectPath = '/projects/beta'; fs.appendFileSync(file, `${answered('Yes, after the gate')}\n`); };
    await ended();
    expect(recorded).toEqual([expect.objectContaining({ text: 'No, wait for Monday', projectPath: '/projects/alpha' })]);
  }, 30_000);

  it('7. a record that fails is said', async () => {
    record = () => { throw new Error('no room'); };
    enter(make());
    fs.appendFileSync(file, `${answered('No, wait for Monday')}\n`);
    await ended();
    expect(log.join('\n')).toMatch(/not recorded.*no room/);
  }, 30_000);
});

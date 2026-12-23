import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { describe, expect, it } from 'vitest';
import { CodexSessionWatch } from '../../../electron/services/codex-sessions';
import { readFinalAnswerWhenReady } from '../../../electron/services/terminal-answer';
import { transcriptPath } from '../../../electron/utils/resume-session';

/**
 * A finished task whose final report its asker never got: only its agent's working sentences (BAC-1108, 22/12). The
 * records have the shape Claude Code and codex write, their words made up. What can go wrong:
 *  1. The report is in the transcript only a moment after the end (200 ms, 1 s, 2.9 s), with no message at all: the
 *     sentences already there are given at once.
 *  2. A note typed during the turn, or two, or one during a tool call, is taken for the next request, and what comes
 *     after it, report included, is left out.
 *  3. A note that waited for the end goes in while the report is still waited for: the report is left out, or the
 *     answer to the note is given with it.
 *  4. codex: the same notes, in its own log.
 */

const T0 = Date.parse('2026-12-22T17:13:28.000Z');
const END = 60;
const stamp = (s: number) => new Date(T0 + s * 1000).toISOString();
const base = { isSidechain: false, userType: 'external', sessionId: 's1', version: '2.1.300' };
const claude = (s: number, id: string, block: object, stop: string) => JSON.stringify({
  ...base, type: 'assistant', uuid: `${id}-${s}`, timestamp: stamp(s), message: { id, type: 'message', role: 'assistant', content: [block], stop_reason: stop },
});
const words = (s: number, id: string, text: string) => claude(s, id, { type: 'text', text }, 'tool_use');
const tool = (s: number, id: string) => claude(s, id, { type: 'tool_use', id: `tu-${id}`, name: 'Read', input: {} }, 'tool_use');
const result = (s: number, id: string) => JSON.stringify({ ...base, type: 'user', uuid: `r-${id}`, timestamp: stamp(s), message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: `tu-${id}`, content: 'read' }] } });
const typed = (s: number, text: string) => JSON.stringify({ ...base, type: 'user', uuid: `u-${s}`, timestamp: stamp(s), message: { role: 'user', content: text } });
/** A message typed while the turn runs: queued, taken out of the queue, then handed to the model beside a tool's result. */
const during = (s: number, text: string) => [
  JSON.stringify({ type: 'queue-operation', operation: 'enqueue', timestamp: stamp(s), sessionId: 's1', content: text }),
  JSON.stringify({ type: 'queue-operation', operation: 'remove', timestamp: stamp(s + 1), sessionId: 's1', content: text, reason: 'delivered' }),
  JSON.stringify({ ...base, type: 'attachment', uuid: `q-${s}`, timestamp: stamp(s + 1), attachment: { type: 'queued_command', prompt: text, commandMode: 'prompt', timestamp: stamp(s), humanTurn: true } }),
];
const NOTE = 'Message from agent "Lead" ("a-1"):\n[Note for information] The branch moved.';
const REPORT = 'Final report: the three pages are checked, two need a new title.';
const LONG = 'I am reading the first page now, then the second, then the third, to compare their titles with the list I was given.';
const final = claude(END - 0.3, 'm9', { type: 'text', text: REPORT }, 'end_turn');
const work = (n: number, s: number) => [words(s, `m${n}`, n === 1 ? LONG : `Looking at page ${n}.`), tool(s + 1, `m${n}`), result(s + 2, `m${n}`)];

/** Reads the task as its end is heard, `later` written that many ms after. */
async function answerOf(there: string[], later: Array<[number, string]> = []) {
  const homeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'terminal-answer-1108-'));
  const project = path.join(homeDir, 'p');
  fs.mkdirSync(project);
  const file = transcriptPath(project, 's1', homeDir);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, [typed(0, 'Message from agent "Lead" ("a-1"), task t-1a2b3c4d:\nCheck the pages.'), ...there].map((l) => `${l}\n`).join(''));
  const writes = later.map(([ms, line]) => new Promise<void>((resolve) => { setTimeout(() => { fs.appendFileSync(file, `${line}\n`); resolve(); }, ms); }));
  const read = await readFinalAnswerWhenReady({ sessionIds: ['s1'], projectPath: project, worktreePath: null, startedAt: T0, endedAt: T0 + END * 1000 }, homeDir);
  await Promise.all(writes);
  return read.answer;
}

describe('Claude Code: the report written after the end', () => {
  it.each([200, 1_000, 2_900])('1: %i ms after, with no message', async (ms) => {
    expect(await answerOf([...work(1, 2), ...work(2, 10)], [[ms, final]])).toBe(REPORT);
  });

  it('3: a note that waited for the end goes in before the report is written', async () => {
    expect(await answerOf([...work(1, 2), ...work(2, 10)], [[300, typed(END + 0.2, NOTE)], [600, final]])).toBe(REPORT);
  });

  it('3: the report, then such a note and its answer', async () => {
    const reply = claude(END + 1.4, 'm10', { type: 'text', text: `Noted. ${LONG}` }, 'end_turn');
    expect(await answerOf([...work(1, 2), ...work(2, 10)], [[300, final], [300, typed(END + 1, NOTE)], [300, reply]])).toBe(REPORT);
  });
});

describe('Claude Code: a message during the turn', () => {
  it.each([0, 1_000])('2: one, the report %i ms after the end', async (ms) => {
    const lines = [...work(1, 2), ...during(6, NOTE), ...work(2, 10)];
    expect(await (ms ? answerOf(lines, [[ms, final]]) : answerOf([...lines, final]))).toBe(REPORT);
  });

  it('2: two', async () => {
    expect(await answerOf([...work(1, 2), ...during(6, NOTE), ...work(2, 10), ...during(14, `${NOTE} Again.`), ...work(3, 20)], [[200, final]])).toBe(REPORT);
  });

  it('2: one while a tool runs', async () => {
    expect(await answerOf([words(2, 'm1', LONG), tool(3, 'm1'), ...during(4, NOTE), result(8, 'm1'), ...work(2, 10)], [[200, final]])).toBe(REPORT);
  });
});

describe('codex: a message during the turn', () => {
  const AGENT = 'aaaa1111-0000-4000-8000-00000000c0de';
  const SESSION = '01a14ed5-56c5-78e0-9779-9be42587f6e6';
  const now = Date.parse('2026-12-22T13:46:06Z');
  const line = (type: string, payload: object) => JSON.stringify({ timestamp: new Date(now).toISOString(), type, payload });
  const item = (type: string, text: string) => line('event_msg', { type: 'item_completed', item: { type, content: [{ type: 'text', text }] } });
  const call = line('response_item', { type: 'function_call', name: 'shell', arguments: '{}', call_id: 'c' });
  const says = (text: string) => item('AgentMessage', text);
  const note = item('UserMessage', NOTE);

  it.each<[string, string[]]>([
    ['one', [says(LONG), call, note, says('Looking at page 2.'), call]],
    ['two', [says(LONG), call, note, says('Looking at page 2.'), call, note, call]],
    ['one while a tool runs', [says(LONG), call, note, call]],
  ])('4: %s', async (_name, turn) => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-1108-'));
    const project = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-1108-project-'));
    const outputs: unknown[] = [];
    const watch = new CodexSessionWatch({
      codexHome: () => root, now: () => now, dialogTitle: () => undefined, heldOpenBy: async () => AGENT, openFilesReadable: () => true,
      post: async (_agentId, post) => { if (post.path === '/api/hooks/output') outputs.push(post.body.output); },
    });
    watch.noteLaunch(AGENT, project);
    const d = new Date(now);
    const dir = path.join(root, 'sessions', String(d.getFullYear()), String(d.getMonth() + 1).padStart(2, '0'), String(d.getDate()).padStart(2, '0'));
    fs.mkdirSync(dir, { recursive: true });
    const file = path.join(dir, `rollout-2026-12-22T13-46-06-${SESSION}.jsonl`);
    fs.writeFileSync(file, [
      line('session_meta', { id: SESSION, timestamp: new Date(now).toISOString(), cwd: project, source: 'cli' }),
      line('event_msg', { type: 'task_started', turn_id: 't1' }), item('UserMessage', 'Check the pages.'), ...turn, says(REPORT),
      line('event_msg', { type: 'task_complete', turn_id: 't1', last_agent_message: REPORT }),
    ].map((l) => `${l}\n`).join(''));
    fs.utimesSync(file, d, d);
    await watch.tick();
    expect(outputs).toEqual([REPORT]);
  });
});

import { describe, it, expect, vi } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { FINAL_ANSWER_WAIT_MS, answerBeingRead, answerToRead, finalAnswerOf, finalGrokAnswerOf, readFinalAnswer, readFinalAnswerWhenReady } from '../../../electron/services/terminal-answer';
import { encodeProjectDirName, transcriptPath } from '../../../electron/utils/resume-session';

/**
 * The answer delegate_task returns for a task typed into an agent's permanent
 * terminal (2.0.4): the agent's final message for that task, read from the
 * transcript Claude Code keeps, in full (services/terminal-answer.ts). The
 * hooks' copy of it is cut at 4000 bytes; this is not.
 *
 * How this can fail, written before the code:
 * 1. an earlier message is returned (the first of the turn, one between two
 *    tools), not the last the agent wrote for the task;
 * 2. Claude Code writes one record per content block, under one message id:
 *    only the last block of the final message is returned, its first text cut;
 * 3. a record written after the final text (a tool call, a thinking block, a
 *    usage line) blanks the answer, or takes its place;
 * 4. the permanent session's earlier conversation (before the task started,
 *    or copied by a resume with its old dates) is returned as this task's;
 * 5. the next task's turn, typed in once this one ended, is read as this one's;
 * 6. a subagent's message (isSidechain) or Tars's injected context (isMeta) is
 *    returned as the agent's answer;
 * 7. a long answer (past the hooks' 4000 bytes) comes back cut, or cut inside
 *    a character;
 * 8. a damaged line stops the reading, and the answer before or after it is lost;
 * 9. no text since the task started gives "" or an older answer, never null;
 * 10. the task's session changed during it (its CLI started again): the first
 *     session's answer is returned, not the last;
 * 11. a transcript that is not there (another CLI, a session never written)
 *     throws instead of giving null.
 * 12. an agent on a Claude account other than the first runs with that
 *     account's folder as CLAUDE_CONFIG_DIR, which keeps its transcripts:
 *     looked for under ~/.claude alone, its answer is never found, and the
 *     hooks' 4000 byte copy is returned instead (added before its code).
 *
 * Added with the orchestrators' feedback of 28/10 (the DB brief
 * fix-answer-per-task-2810.md), before the code: the answer is the task's
 * report, the longest message of its turn, and what the agent wrote after it.
 * 13. a memory note, or a short closing line ("Done."), written after the
 *     report replaces it: the asker reads "Saving the durable lessons to
 *     memory" where the report was (aspen-meadow's t-acc9dc33, t-0bc5637d);
 * 14. the narration written before the report ("Let me read the notes") is
 *     taken into the answer;
 * 15. an answer past what is kept is cut without saying so;
 * 16. two messages as long as each other: the earlier is taken, and what the
 *     agent wrote last is lost.
 *
 * Added with BAC-1072 (a delegated task returns its final answer, or says it
 * is missing), before the code:
 * 17. Claude Code: a message written with `stop_reason: "tool_use"` (narration
 *     beside a tool call) is returned instead of the later message with
 *     `stop_reason: "end_turn"`.
 * 18. Claude Code: the final message is shorter than an earlier narration:
 *     the longest message wins instead of the final one.
 * 19. Qwen Code writes no `stop_reason`: a message carrying a `functionCall`
 *     part is taken for the final answer instead of the text-only message
 *     after the last tool call.
 * 20. The final answer is absent (only tool-call messages, or no text after
 *     the last tool call): an earlier narration is returned instead of null.
 * 21. The final answer is split over several final messages: only the last
 *     is kept, and the report before it is dropped.
 * 22. Grok: a text-only narration before a tool call is longer than the final
 *     answer, and wins.
 * 23. A report that ended a turn (`end_turn`), then a memory note and a
 *     closing line in the turn a Stop hook or a background task went on with:
 *     the report is lost with the narration (2.0.5's rule, 13).
 * 24. The final message is half written (its thinking is there, its text is
 *     not): the earlier turn's answer is returned as the final one.
 * 25. The next turn began within the slack after the task's end: its tool
 *     call hides this task's answer, or its text is taken for it.
 * 26. A task cut, stopped or failed loses what its agent had written: it ends
 *     on a tool call as often as not, and what was said is all there is.
 * 27. A line of another type that carries the text of a message (Claude
 *     Code's `api-request-blob`) is read as the agent's own.
 * 28. The task's later session is at work, with no final answer yet: the
 *     answer an earlier session of the task gave is returned.
 * 29. The final line is written after the task ended: it is not waited for,
 *     or the wait never ends, or it gives an earlier sentence at its limit.
 * 30. Antigravity: the last reply before a tool step is taken for the final
 *     answer though the model has not answered since.
 * 31. The caller is not told that the wait begins, so it holds the agent's
 *     next task meanwhile; or it is told so for an answer already there.
 *
 * Added with the Audit's B1 on #1034 (what Tars types about a question cut the
 * late answer off), before the code:
 * 32. An answer is said to be read while its task still runs, once it was
 *     read, or for another agent; or not in the moment between the task's end
 *     and the first look at its transcript.
 * 33. The reading fails or never ends: what waits for it waits for ever.
 * 34. The agent's next task began meanwhile: the end of the first one's
 *     reading is taken for the end of the next one's.
 */

const T0 = Date.parse('2026-10-18T03:00:00.000Z');
const at = (s: number) => new Date(T0 + s * 1000).toISOString();
const assistant = (s: number, id: string, content: unknown[], extra: Record<string, unknown> = {}) => JSON.stringify({
  type: 'assistant', timestamp: at(s), ...extra, message: { id, role: 'assistant', model: 'claude-opus-5', content },
});
const user = (s: number, text: string, extra: Record<string, unknown> = {}) => JSON.stringify({
  type: 'user', timestamp: at(s), ...extra, message: { role: 'user', content: text },
});
const text = (t: string) => ({ type: 'text', text: t });
const window = { since: T0, until: T0 + 60_000 };
const claude = (s: number, id: string, content: unknown[], stopReason: string) => JSON.stringify({
  type: 'assistant', timestamp: at(s), message: { id, role: 'assistant', model: 'claude-opus-5', stop_reason: stopReason, content },
});
const qwen = (s: number, parts: unknown[]) => JSON.stringify({
  type: 'assistant', timestamp: at(s), message: { role: 'assistant', parts },
});
const grokPrompt = (textValue: string) => JSON.stringify({
  role: 'user', message: { content: [{ type: 'text', text: `<timestamp>2026-10-18T03:00:00.000Z</timestamp>\n<user_query>\n${textValue}\n</user_query>` }] },
});
const grokAssistant = (textValue: string) => JSON.stringify({ role: 'assistant', message: { content: [{ type: 'text', text: textValue }] } });
const grokToolTurn = (narration: string) => JSON.stringify({
  role: 'assistant', message: { content: [{ type: 'text', text: narration }, { type: 'tool_use', id: 'c1', name: 'Read', input: {} }] },
});
const grokToolResult = () => JSON.stringify({ role: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 'c1', content: 'ok' }] } });

describe('the report of a task, and what follows it (the DB brief fix-answer-per-task-2810.md)', () => {
  const REPORT = `## Report\n\nPR #658 updated: the migration is reversible, and the two queries got their index. ${'Detail. '.repeat(40)}`;
  it('keeps the report when a memory note and a closing line follow it (13)', () => {
    const lines = [
      user(1, 'ship the migration'),
      assistant(2, 'm1', [text('Let me look at the migration.')]),
      assistant(3, 'm2', [text(REPORT)]),
      assistant(4, 'm3', [{ type: 'tool_use', id: 'tu1', name: 'Write', input: { file_path: 'memory/MEMORY.md' } }]),
      user(5, 'ok', { toolUseResult: {} }),
      assistant(6, 'm4', [text('Saving the durable lessons to memory.')]),
      assistant(7, 'm5', [text('Done.')]),
    ];
    expect(finalAnswerOf(lines, window)).toBe(`${REPORT}\n\nSaving the durable lessons to memory.\n\nDone.`);
  });

  it('leaves out what was written before the report (14)', () => {
    const lines = [assistant(2, 'm1', [text('Let me look at the migration.')]), assistant(3, 'm2', [text(REPORT)])];
    expect(finalAnswerOf(lines, window)).toBe(REPORT);
  });

  it('says where it cut an answer past what is kept (15)', async () => {
    const { ANSWER_MAX } = await import('../../../electron/services/terminal-answer');
    const long = 'x'.repeat(ANSWER_MAX + 500);
    const answer = finalAnswerOf([assistant(2, 'm1', [text(long)])], window)!;
    expect(answer.startsWith('x'.repeat(1000))).toBe(true);
    expect(answer).toMatch(new RegExp(`\\[cut at ${ANSWER_MAX} of ${ANSWER_MAX + 500} characters\\]$`));
    expect(Array.from(answer).length).toBeLessThan(ANSWER_MAX + 100);
  });

  it('takes the later of two messages as long as each other (16)', () => {
    const lines = [assistant(2, 'm1', [text('first of two')]), assistant(3, 'm2', [text('later of two')])];
    expect(finalAnswerOf(lines, window)).toBe('later of two');
  });
});

describe('the final answer of a task, from its transcript lines', () => {
  it('is the last message the agent wrote for the task (1, 3)', () => {
    const lines = [
      user(1, 'review the notes'),
      assistant(2, 'm1', [text('Let me read them.')]),
      assistant(3, 'm2', [{ type: 'tool_use', id: 'tu1', name: 'Read', input: { file_path: 'a' } }]),
      user(4, 'ok', { toolUseResult: {} }),
      assistant(5, 'm3', [text('The notes are fine.')]),
      assistant(6, 'm3', [{ type: 'thinking', thinking: 'done' }]),
      JSON.stringify({ type: 'system', subtype: 'turn_duration', timestamp: at(7) }),
    ];
    expect(finalAnswerOf(lines, window)).toBe('The notes are fine.');
  });

  it('joins every text block of the final message, in order (2)', () => {
    const lines = [
      assistant(5, 'm9', [text('First part.')]),
      assistant(5.1, 'm9', [{ type: 'tool_use', id: 'x', name: 'Bash', input: {} }]),
      assistant(5.2, 'm9', [text('Second part.')]),
    ];
    expect(finalAnswerOf(lines, window)).toBe('First part.\n\nSecond part.');
  });

  it('reads nothing from before the task or after it (4, 5)', () => {
    const lines = [
      assistant(-30, 'old', [text('an answer to an earlier task')]),
      user(1, 'this task'),
      assistant(2, 'mine', [text('this task done')]),
      user(70, 'the next task'),
      assistant(71, 'next', [text('the next task done')]),
    ];
    expect(finalAnswerOf(lines, window)).toBe('this task done');
  });

  it('never takes a subagent\'s message or Tars\'s injected context (6)', () => {
    const lines = [
      assistant(2, 'mine', [text('the real answer')]),
      assistant(3, 'sub', [text('a subagent speaking')], { isSidechain: true }),
      assistant(4, 'meta', [text('context Tars injected')], { isMeta: true }),
    ];
    expect(finalAnswerOf(lines, window)).toBe('the real answer');
  });

  it('keeps a long answer whole, past the hooks\' 4000 bytes (7)', () => {
    const long = `${'é'.repeat(3000)} ${'answer '.repeat(1500)}END`;
    expect(Buffer.byteLength(long)).toBeGreaterThan(4000);
    expect(finalAnswerOf([assistant(2, 'm', [text(long)])], window)).toBe(long);
  });

  it('skips a damaged line and reads on (8)', () => {
    const lines = [assistant(2, 'a', [text('before')]), '{"type":"assistant", broken', assistant(3, 'b', [text('after')])];
    // Both read: the longer first, as the report, and what followed it (13, since 2.0.5).
    expect(finalAnswerOf(lines, window)).toBe('before\n\nafter');
    expect(finalAnswerOf([assistant(2, 'a', [text('before')]), '{oops'], window)).toBe('before');
  });

  it('is null when the agent wrote no text for the task (9)', () => {
    expect(finalAnswerOf([], window)).toBeNull();
    expect(finalAnswerOf([assistant(-5, 'old', [text('older')]), assistant(2, 'm', [{ type: 'tool_use', id: 'x', name: 'Read', input: {} }])], window)).toBeNull();
    expect(finalAnswerOf([assistant(2, 'm', [text('   ')])], window)).toBeNull();
  });
});

describe('the final answer of a task, read from its sessions\' transcripts', () => {
  const home = () => fs.mkdtempSync(path.join(os.tmpdir(), 'terminal-answer-'));
  const write = (homeDir: string, project: string, sessionId: string, lines: string[]) => {
    const file = transcriptPath(project, sessionId, homeDir);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, lines.join('\n') + '\n');
  };

  it('is read from the last session that answered (10)', async () => {
    const homeDir = home();
    const project = path.join(homeDir, 'p');
    fs.mkdirSync(project);
    write(homeDir, project, 's1', [assistant(2, 'a', [text('first session')])]);
    write(homeDir, project, 's2', [assistant(20, 'b', [text('second session, the end')])]);
    const task = { sessionIds: ['s1', 's2'], projectPath: project, worktreePath: null, startedAt: T0, endedAt: T0 + 60_000 };
    expect(await readFinalAnswer(task, homeDir)).toBe('second session, the end');
    // The later session wrote nothing for the task: the earlier one's answer stands.
    write(homeDir, project, 's3', [user(30, 'nothing said')]);
    expect(await readFinalAnswer({ ...task, sessionIds: ['s1', 's2', 's3'] }, homeDir)).toBe('second session, the end');
  });

  it('is read under the worktree the CLI ran in, before the project (10)', async () => {
    const homeDir = home();
    const project = path.join(homeDir, 'p');
    const tree = path.join(homeDir, 'w');
    fs.mkdirSync(project);
    fs.mkdirSync(tree);
    write(homeDir, tree, 's1', [assistant(2, 'a', [text('from the worktree')])]);
    expect(await readFinalAnswer({ sessionIds: ['s1'], projectPath: project, worktreePath: tree, startedAt: T0, endedAt: T0 + 60_000 }, homeDir)).toBe('from the worktree');
  });

  it('is read from the folder of the Claude account the agent runs on (12)', async () => {
    const homeDir = home();
    const project = path.join(homeDir, 'p');
    fs.mkdirSync(project);
    const accountHome = path.join(homeDir, 'acct');
    const file = path.join(accountHome, 'projects', encodeProjectDirName(project), 's1.jsonl');
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, assistant(2, 'a', [text('from account two')]) + '\n');
    const task = { sessionIds: ['s1'], projectPath: project, worktreePath: null, startedAt: T0, endedAt: T0 + 60_000 };
    expect(await readFinalAnswer(task, homeDir)).toBeNull();
    expect(await readFinalAnswer({ ...task, configDir: accountHome }, homeDir)).toBe('from account two');
  });

  it('is null, and throws nothing, when no transcript is there (11)', async () => {
    const homeDir = home();
    expect(await readFinalAnswer({ sessionIds: ['nope'], projectPath: path.join(homeDir, 'p'), worktreePath: null, startedAt: T0, endedAt: T0 + 1 }, homeDir)).toBeNull();
    expect(await readFinalAnswer({ sessionIds: [], projectPath: null, worktreePath: null, startedAt: T0, endedAt: null }, homeDir)).toBeNull();
  });
});

describe('the final answer after the last action (BAC-1072)', () => {
  const NARRATION = 'Let me inspect every file of the project and check the migration before I answer the question. '.repeat(3);

  it('Claude Code (17, 18): the end_turn message wins over a longer tool_use narration', () => {
    const lines = [
      user(1, 'review the migration'),
      claude(2, 'm1', [text(NARRATION)], 'tool_use'),
      claude(3, 'm1', [{ type: 'tool_use', id: 'tu1', name: 'Read', input: { file_path: 'a' } }], 'tool_use'),
      user(4, 'ok', { toolUseResult: {} }),
      claude(5, 'm2', [text('The migration is fine.')], 'end_turn'),
    ];
    expect(finalAnswerOf(lines, window)).toBe('The migration is fine.');
  });

  it('Claude Code (17): a final answer longer than the narration is still the final one', () => {
    const final = `The migration is fine. ${'Detail. '.repeat(30)}`;
    const lines = [
      claude(2, 'm1', [text('Reading the files.')], 'tool_use'),
      claude(3, 'm1', [{ type: 'tool_use', id: 'tu1', name: 'Read', input: { file_path: 'a' } }], 'tool_use'),
      user(4, 'ok', { toolUseResult: {} }),
      claude(5, 'm2', [text(final)], 'end_turn'),
    ];
    expect(finalAnswerOf(lines, window)).toBe(final);
  });

  it('Claude Code (20): no end_turn message means no final answer, never the tool_use narration', () => {
    const lines = [
      claude(2, 'm1', [text(NARRATION)], 'tool_use'),
      claude(3, 'm1', [{ type: 'tool_use', id: 'tu1', name: 'Read', input: { file_path: 'a' } }], 'tool_use'),
      user(4, 'ok', { toolUseResult: {} }),
    ];
    expect(finalAnswerOf(lines, window)).toBeNull();
  });

  it('Claude Code (21): several final messages are joined in order, not cut at the longest', () => {
    const lines = [
      claude(2, 'm1', [text('Reading.')], 'tool_use'),
      claude(3, 'm1', [{ type: 'tool_use', id: 'tu1', name: 'Read', input: { file_path: 'a' } }], 'tool_use'),
      user(4, 'ok', { toolUseResult: {} }),
      claude(5, 'm2', [text('The first part, which is the report.')], 'end_turn'),
      claude(6, 'm3', [text('The second part.')], 'end_turn'),
    ];
    expect(finalAnswerOf(lines, window)).toBe('The first part, which is the report.\n\nThe second part.');
  });

  it('Qwen Code (19): a functionCall message is never final, even when its text is the longest', () => {
    const lines = [
      qwen(2, [{ text: NARRATION }, { functionCall: { name: 'read_file', args: { path: 'a' } } }]),
      qwen(3, [{ functionCall: { name: 'read_file', args: { path: 'b' } } }]),
      qwen(4, [{ text: 'Both files are fine.' }]),
    ];
    expect(finalAnswerOf(lines, window)).toBe('Both files are fine.');
  });

  it('Qwen Code (20): only tool-call messages means no final answer', () => {
    const lines = [
      qwen(2, [{ text: NARRATION }, { functionCall: { name: 'read_file', args: { path: 'a' } } }]),
      qwen(3, [{ functionCall: { name: 'read_file', args: { path: 'b' } } }]),
    ];
    expect(finalAnswerOf(lines, window)).toBeNull();
  });

  it('Qwen Code (19): a text-only narration before a later tool call is dropped', () => {
    const lines = [
      qwen(2, [{ text: NARRATION }]),
      qwen(3, [{ text: 'Reading now.' }, { functionCall: { name: 'read_file', args: { path: 'a' } } }]),
      qwen(4, [{ text: 'Fine.' }]),
    ];
    expect(finalAnswerOf(lines, window)).toBe('Fine.');
  });

  it('Qwen Code (21): several final text-only messages are joined in order', () => {
    const lines = [
      qwen(2, [{ text: 'The first part, which is the report.' }]),
      qwen(3, [{ text: 'The second part.' }]),
    ];
    expect(finalAnswerOf(lines, window)).toBe('The first part, which is the report.\n\nThe second part.');
  });

  it('Grok (22): a text-only narration before a tool call does not beat the final answer', () => {
    const lines = [
      grokPrompt('review the notes'),
      grokAssistant(NARRATION),
      grokToolTurn('Let me read the notes.'),
      grokToolResult(),
      grokAssistant('The notes are fine.'),
    ];
    expect(finalGrokAnswerOf(lines, { text: 'review the notes' })).toBe('The notes are fine.');
  });

  it('keeps a report that ended a turn when the agent went on to a memory note and a closing line (23)', () => {
    const report = `## Report\n\nThe migration is reversible. ${'Detail. '.repeat(40)}`;
    const lines = [
      claude(2, 'm1', [text(NARRATION)], 'tool_use'),
      claude(2.1, 'm1', [{ type: 'tool_use', id: 'tu1', name: 'Read', input: {} }], 'tool_use'),
      claude(5, 'm2', [text(report)], 'end_turn'),
      user(5.1, 'Stop hook feedback', { isMeta: true }),
      claude(6, 'm3', [text('Saving the lessons.')], 'tool_use'),
      claude(6.1, 'm3', [{ type: 'tool_use', id: 'tu2', name: 'Write', input: {} }], 'tool_use'),
      claude(8, 'm4', [text('Done.')], 'end_turn'),
    ];
    expect(finalAnswerOf(lines, window)).toBe(`${report}\n\nDone.`);
  });

  it('gives nothing while the final message has its thinking and not its text (24)', () => {
    const lines = [
      claude(2, 'm1', [text('I started the tests, and wait for them.')], 'end_turn'),
      claude(4, 'm2', [{ type: 'tool_use', id: 'tu1', name: 'Read', input: {} }], 'tool_use'),
      claude(6, 'm3', [{ type: 'thinking', thinking: '' }], 'end_turn'),
    ];
    expect(finalAnswerOf(lines, window)).toBeNull();
    expect(finalAnswerOf(lines.slice(0, 2), window)).toBeNull();
    expect(finalAnswerOf([...lines, claude(6.5, 'm3', [text('They pass.')], 'end_turn')], window)).toContain('They pass.');
  });

  it("reads nothing of the turn that began right after the task's end (25)", () => {
    const own = [claude(9, 'm1', [text('Mine.')], 'end_turn')];
    const next = [
      user(10.5, 'the next task'),
      claude(11, 'n1', [text('A longer sentence of the next task.')], 'tool_use'),
      claude(11.1, 'n1', [{ type: 'tool_use', id: 'tu1', name: 'Read', input: {} }], 'tool_use'),
    ];
    const ended = { since: T0, until: T0 + 12_000, endedAt: T0 + 10_000 };
    expect(finalAnswerOf([...own, ...next], ended)).toBe('Mine.');
    expect(finalAnswerOf([...own, next[0], claude(11, 'n1', [text('The answer of the next task.')], 'end_turn')], ended)).toBe('Mine.');
    // The next turn's answer is never this task's, though this task's is not there.
    expect(finalAnswerOf([next[0], claude(11, 'n1', [text('The answer of the next task.')], 'end_turn')], ended)).toBeNull();
  });

  it("takes only the agent's own lines (27)", () => {
    const blob = JSON.stringify({ type: 'api-request-blob', timestamp: at(3), message: { role: 'assistant', content: [text(NARRATION)] }, body: JSON.stringify([{ role: 'assistant', content: [text(NARRATION)] }]) });
    expect(finalAnswerOf([blob], window)).toBeNull();
    expect(finalAnswerOf([blob, claude(5, 'm2', [text('Fine.')], 'end_turn'), blob], window)).toBe('Fine.');
  });

  describe('from the files', () => {
    const start = (lines: string[], sessionId = 's1') => {
      const homeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'terminal-answer-late-'));
      const project = path.join(homeDir, 'p');
      fs.mkdirSync(project);
      const file = (id: string) => transcriptPath(project, id, homeDir);
      fs.mkdirSync(path.dirname(file(sessionId)), { recursive: true });
      fs.writeFileSync(file(sessionId), lines.map((l) => `${l}\n`).join(''));
      return { homeDir, file, task: { sessionIds: [sessionId], projectPath: project, worktreePath: null, startedAt: T0, endedAt: T0 + 10_000 } };
    };
    const atWork = [
      claude(2, 'm1', [text(NARRATION)], 'tool_use'),
      claude(2.1, 'm1', [{ type: 'tool_use', id: 'tu1', name: 'Read', input: {} }], 'tool_use'),
    ];

    it('gives back what a task that was cut had written, a tool call last or not (26)', async () => {
      const { homeDir, task } = start(atWork);
      expect(await readFinalAnswer(task, homeDir, true)).toBe(NARRATION);
      expect(await readFinalAnswer(task, homeDir)).toBeNull();
    });

    it("does not go back to an earlier session's answer while the later one is at work (28)", async () => {
      const { homeDir, file, task } = start([claude(1, 'm0', [text('The earlier session.')], 'end_turn')]);
      fs.writeFileSync(file('s2'), atWork.map((l) => `${l}\n`).join(''));
      expect(await readFinalAnswer({ ...task, sessionIds: ['s1', 's2'] }, homeDir)).toBeNull();
    });

    it('waits for a final line written after the end, whole, its two halves apart (29)', async () => {
      const { homeDir, file, task } = start(atWork);
      const final = claude(9.9, 'm2', [text('The migration is fine.')], 'end_turn');
      setTimeout(() => fs.appendFileSync(file('s1'), final.slice(0, 60)), 120);
      setTimeout(() => fs.appendFileSync(file('s1'), `${final.slice(60)}\n`), 260);
      const began = Date.now();
      expect(await readFinalAnswerWhenReady(task, homeDir, 5_000)).toEqual({ answer: 'The migration is fine.', spoke: true });
      expect(Date.now() - began).toBeLessThan(3_000);
    });

    it('stops waiting at its limit, and gives no earlier sentence (29)', async () => {
      const { homeDir, task } = start(atWork);
      const began = Date.now();
      expect(await readFinalAnswerWhenReady(task, homeDir, 300)).toEqual({ answer: null, spoke: true });
      expect(Date.now() - began).toBeGreaterThanOrEqual(290);
      // No transcript at all: said apart, since the hooks' copy is then all there is.
      expect(await readFinalAnswerWhenReady({ ...task, sessionIds: ['nope'] }, homeDir, 0)).toEqual({ answer: null, spoke: false });
    });

    it('says once that it begins to wait, and nothing when the answer is there (31)', async () => {
      const { homeDir, file, task } = start(atWork);
      let waits = 0;
      const read = readFinalAnswerWhenReady(task, homeDir, 5_000, () => {
        waits += 1;
        fs.appendFileSync(file('s1'), `${claude(9.9, 'm2', [text('Fine.')], 'end_turn')}\n`);
      });
      expect((await read).answer).toBe('Fine.');
      expect(waits).toBe(1);
      expect((await readFinalAnswerWhenReady(task, homeDir, 5_000, () => { waits += 1; })).answer).toBe('Fine.');
      expect(waits).toBe(1);
    });
  });
});

describe('whether an agent\'s final answer is being read', () => {
  it('from the end of its task until it was read, for that agent alone (32)', async () => {
    let endedAt: number | null = null;
    const read = answerToRead('a-32', () => endedAt);
    expect(answerBeingRead('a-32')).toBeUndefined();
    endedAt = Date.now();
    const wait = answerBeingRead('a-32');
    expect(wait).toBeInstanceOf(Promise);
    expect(answerBeingRead('b-32')).toBeUndefined();
    read();
    await wait;
    expect(answerBeingRead('a-32')).toBeUndefined();
  });

  it('no longer than its limit, whatever becomes of the reading (33)', async () => {
    vi.useFakeTimers();
    try {
      const endedAt = Date.now();
      answerToRead('a-33', () => endedAt);
      let over = false;
      void answerBeingRead('a-33')!.then(() => { over = true; });
      await vi.advanceTimersByTimeAsync(FINAL_ANSWER_WAIT_MS);
      expect(over).toBe(false);
      await vi.advanceTimersByTimeAsync(3_000);
      expect(over).toBe(true);
      expect(answerBeingRead('a-33')).toBeUndefined();
    } finally {
      vi.useRealTimers();
    }
  });

  it('the next task\'s own, once it began (34)', () => {
    const first = answerToRead('a-34', () => Date.now());
    const second = answerToRead('a-34', () => Date.now());
    first();
    expect(answerBeingRead('a-34')).toBeInstanceOf(Promise);
    second();
    expect(answerBeingRead('a-34')).toBeUndefined();
  });
});

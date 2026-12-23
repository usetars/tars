import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { createHash } from 'node:crypto';
import { finalGrokAnswerOf, grokTranscriptPath, readFinalAnswer } from '../../../electron/services/terminal-answer';

/**
 * A Grok worker's final answer for a task delegated into its terminal, read
 * from Grok's own session transcript (2.1.2, BAC-906). Grok writes one JSONL
 * file per session, without timestamps, so the task is told by its prompt and
 * its task id; the hooks' lastCleanOutput is cut at 4000 bytes.
 *
 * How it can fail, written before the code:
 * 1. An earlier task's answer, or one inherited from the conversation before
 *    this task, is returned as this task's.
 * 2. Two tasks in one session are not told apart by their task id: the second
 *    task reads the first's answer, or a task whose turn wrote nothing yet
 *    reads the previous answer instead of null.
 * 3. A prompt written with other whitespace than the ledger's clipped text is
 *    not found, so the answer falls back to the last task's.
 * 4. An auto-wake prompt splits the task's turn, so what the agent wrote
 *    after it is lost, or the synthetic prompt is taken as a task.
 * 5. Narration written beside a tool call is taken for the final answer.
 * 6. Several pure text messages of one turn lose the report, or a long answer
 *    is cut at 4000 bytes.
 * 7. A tool-use-only turn, a turn with no text, or a transcript with no real
 *    user prompt gives an older answer or "" instead of null.
 * 8. A malformed line stops the reading, or a missing transcript throws.
 * 9. A session id that is not a UUID, or a subagent's transcript, is read as
 *    the agent's own.
 * 10. The worktree is not preferred over the project, or $GROK_HOME is ignored.
 * 11. A project slug over 255 characters is not tailed and hashed as Grok
 *     names its project folder.
 */

const S1 = '0193f6a2-7c1e-7d3b-9a4e-5f2b8c1d0e7a';
const S2 = '0193f6a2-7c1e-7d3b-9a4e-5f2b8c1d0e7b';

const userText = (text: string) => JSON.stringify({ role: 'user', message: { content: [{ type: 'text', text }] } });
const prompt = (text: string) => userText(`<timestamp>2026-12-19T10:00:00.000Z</timestamp>\n<user_query>\n${text}\n</user_query>`);
const assistant = (text: string) => JSON.stringify({ role: 'assistant', message: { content: [{ type: 'text', text }] } });
const toolTurn = (narration: string) => JSON.stringify({
  role: 'assistant',
  message: { content: [{ type: 'text', text: narration }, { type: 'tool_use', id: 'call-1', name: 'Read', input: { file_path: 'x' } }] },
});
const toolOnly = JSON.stringify({ role: 'assistant', message: { content: [{ type: 'tool_use', id: 'call-2', name: 'Read', input: {} }] } });
const toolResult = () => JSON.stringify({ role: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 'call-1', content: 'ok' }] } });
const AUTO_WAKE = 'Perform any necessary follow-up actions in response to the subagent completion above. If no follow-up work is needed, no further action is required. Don\'t repeat the same confirmation every time.';

const task = (over: Record<string, unknown> = {}) => ({
  sessionIds: [S1], projectPath: null as string | null, worktreePath: null as string | null,
  startedAt: 0, endedAt: null, provider: 'grok', ...over,
});

function writeAt(file: string, lines: string[]): string {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, lines.join('\n') + '\n');
  return file;
}

const savedGrokHome = process.env.GROK_HOME;
beforeEach(() => { delete process.env.GROK_HOME; });
afterEach(() => {
  if (savedGrokHome === undefined) delete process.env.GROK_HOME;
  else process.env.GROK_HOME = savedGrokHome;
});

describe('a Grok worker\'s final answer, read from its session transcript', () => {
  it('reads the task\'s own turn, never an earlier one or one inherited before it (1)', () => {
    const lines = [
      prompt('an earlier task'),
      assistant('an earlier answer'),
      prompt('review the notes'),
      assistant('The notes are fine.'),
      prompt('the next task'),
      assistant('the next answer'),
    ];
    expect(finalGrokAnswerOf(lines, { text: 'review the notes' })).toBe('The notes are fine.');
    expect(finalGrokAnswerOf(lines)).toBe('the next answer');
  });

  it('tells tasks apart by the task id on the prompt, and gives null when that task wrote no text yet (2)', () => {
    const lines = [
      prompt('Message from agent "Lead" ("lead"), task t-aaaaaaaa: review the notes'),
      assistant('first answer'),
      prompt('Message from agent "Lead" ("lead"), task t-bbbbbbbb: review the notes'),
      assistant('second answer'),
    ];
    expect(finalGrokAnswerOf(lines, { ref: 't-bbbbbbbb', text: 'review the notes' })).toBe('second answer');
    expect(finalGrokAnswerOf(lines, { ref: 't-aaaaaaaa', text: 'review the notes' })).toBe('first answer');
    const noAnswer = [
      prompt('Message from agent "Lead" ("lead"), task t-aaaaaaaa: review the notes'),
      assistant('first answer'),
      prompt('Message from agent "Lead" ("lead"), task t-bbbbbbbb: review the notes'),
    ];
    expect(finalGrokAnswerOf(noAnswer, { ref: 't-bbbbbbbb', text: 'review the notes' })).toBeNull();
  });

  it('finds a task by its clipped ledger text across whitespace, without a task id (3)', () => {
    const longTask = `review   the\nnotes ${'detail '.repeat(40)}`;
    const clipped = Array.from(longTask.replace(/\s+/g, ' ').trim()).slice(0, 200).join('');
    const lines = [prompt(longTask), assistant('The notes are fine.')];
    expect(finalGrokAnswerOf(lines, { text: clipped })).toBe('The notes are fine.');
  });

  it('does not split a task on an auto-wake prompt, and ignores the synthetic prompt as a task (4)', () => {
    const report = `THE REPORT ${'detail '.repeat(40)}`;
    const lines = [
      prompt('Message from agent "Lead" ("lead"), task t-aaaaaaaa: review the notes'),
      assistant(report),
      prompt(AUTO_WAKE),
      assistant('Done.'),
    ];
    expect(finalGrokAnswerOf(lines, { ref: 't-aaaaaaaa' })).toBe(`${report}\n\nDone.`);
    expect(finalGrokAnswerOf([prompt(AUTO_WAKE), assistant('a synthetic answer')])).toBeNull();
    expect(finalGrokAnswerOf([prompt('review'), assistant(report), prompt(AUTO_WAKE), assistant('Done.')], { text: 'review' })).toBe(`${report}\n\nDone.`);
    expect(finalGrokAnswerOf([prompt('<system_notification>background done</system_notification>'), assistant('x')])).toBeNull();
  });

  it('leaves out narration written beside a tool call (5)', () => {
    const lines = [
      prompt('review the notes'),
      toolTurn('Let me read the notes first.'),
      toolResult(),
      assistant('The notes are fine.'),
    ];
    expect(finalGrokAnswerOf(lines, { text: 'review the notes' })).toBe('The notes are fine.');
  });

  it('keeps the report and what follows, and a long answer whole past 4000 bytes (6)', () => {
    const long = `The report. ${'detail '.repeat(900)}END`;
    expect(Buffer.byteLength(long)).toBeGreaterThan(4000);
    const lines = [prompt('review'), assistant('Let me check.'), assistant(long), assistant('Saving the durable lessons to memory.')];
    expect(finalGrokAnswerOf(lines, { text: 'review' })).toBe(`${long}\n\nSaving the durable lessons to memory.`);
  });

  it('is null when the task wrote no text, only used tools, or there is no real prompt (7)', () => {
    expect(finalGrokAnswerOf([prompt('review'), toolOnly], { text: 'review' })).toBeNull();
    expect(finalGrokAnswerOf([assistant('orphan answer')])).toBeNull();
    expect(finalGrokAnswerOf([], { text: 'review' })).toBeNull();
  });

  it('skips malformed lines and reads on (8)', () => {
    const lines = ['not json', '{}', '{"role":"user"}', prompt('review'), '{"role":"assistant","message":', assistant('The notes are fine.')];
    expect(finalGrokAnswerOf(lines, { text: 'review' })).toBe('The notes are fine.');
  });

  it('refuses a session id that is not a UUID, never reads a subagent, and is null when the file is missing (9)', async () => {
    const homeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'grok-answer-'));
    const project = path.join(homeDir, 'project');
    fs.mkdirSync(project);
    expect(grokTranscriptPath(project, '../../etc', homeDir)).toBeNull();
    expect(grokTranscriptPath(project, 'latest', homeDir)).toBeNull();

    const parent = grokTranscriptPath(project, S1, homeDir)!;
    const subagent = path.join(path.dirname(parent), 'subagents', S2, `${S2}.jsonl`);
    writeAt(subagent, [prompt('review'), assistant('a subagent answer')]);
    expect(await readFinalAnswer(task({ sessionIds: [S1], projectPath: project, text: 'review' }), homeDir)).toBeNull();
    expect(await readFinalAnswer(task({ sessionIds: [S2], projectPath: project, text: 'review' }), homeDir)).toBeNull();
  });

  it('prefers the worktree over the project, and reads from $GROK_HOME (10)', async () => {
    const homeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'grok-answer-'));
    const project = path.join(homeDir, 'project');
    const tree = path.join(homeDir, 'worktree');
    fs.mkdirSync(project);
    fs.mkdirSync(tree);
    writeAt(grokTranscriptPath(tree, S1, homeDir)!, [prompt('review'), assistant('from the worktree')]);
    writeAt(grokTranscriptPath(project, S1, homeDir)!, [prompt('review'), assistant('from the project')]);
    const t = task({ sessionIds: [S1], projectPath: project, worktreePath: tree, text: 'review' });
    expect(await readFinalAnswer(t, homeDir)).toBe('from the worktree');
    expect(await readFinalAnswer({ ...t, worktreePath: null }, homeDir)).toBe('from the project');

    const grokDir = path.join(homeDir, 'custom-grok');
    process.env.GROK_HOME = grokDir;
    writeAt(grokTranscriptPath(project, S2, homeDir)!, [prompt('from custom home'), assistant('custom home answer')]);
    expect(await readFinalAnswer(task({ sessionIds: [S2], projectPath: project, text: 'from custom home' }), homeDir)).toBe('custom home answer');
  });

  it('takes the tail and a 16-hex hash of the path for a project slug over 255 characters (11)', () => {
    const homeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'grok-answer-'));
    const longProject = path.join(homeDir, ...Array.from({ length: 60 }, (_, i) => `segment${String(i).padStart(2, '0')}x`.repeat(2)));
    const file = grokTranscriptPath(longProject, S1, homeDir)!;
    const projectDir = path.basename(path.dirname(path.dirname(path.dirname(file))));
    expect(projectDir.length).toBeLessThanOrEqual(255);
    const resolved = path.resolve(longProject);
    const sanitized = resolved.replace(/[^a-zA-Z0-9]/g, '-').replace(/-+/g, '-').replace(/^-+|-+$/g, '');
    const hash16 = createHash('sha256').update(resolved).digest('hex').slice(0, 16);
    expect(projectDir.endsWith(`-${hash16}`)).toBe(true);
    const tail = sanitized.slice(-238).replace(/^-+/, '');
    expect(projectDir).toBe(`${tail}-${hash16}`);
  });
});

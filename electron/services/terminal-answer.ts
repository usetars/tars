import * as fs from 'fs';
import * as os from 'os';
import * as readline from 'readline';
import * as path from 'path';
import { createHash } from 'crypto';
import { encodeProjectDirName, transcriptPath, transcriptRoots } from '../utils/resume-session';
import { QWEN_PROVIDER_ID, qwenTranscriptPath } from './qwen-code';
import { ANTIGRAVITY_PROVIDER_ID, agyStep, agyTranscriptPath } from './antigravity';
import { grokHome } from '../providers/grok-home';

/**
 * The answer delegate_task returns for a task typed into an agent's permanent
 * terminal (2.0.4): the agent's report for that task (reportOf), read from the
 * transcript Claude Code keeps (~/.claude/projects/<project>/<session>.jsonl),
 * in full. The hooks' copy of it (lastCleanOutput) is cut at 4000 bytes.
 *
 * A finished task's final answer is what its agent wrote after its last action
 * (BAC-1072), never a sentence from before it. The CLI may write that line
 * just after the Stop that ends the task: it is waited for, up to
 * FINAL_ANSWER_WAIT_MS, then said missing. A task that was cut, stopped or
 * failed owes no final answer: what its agent had written is given back.
 *
 * Claude Code writes one record per content block, every block of one message
 * under the same message id: a message's text is all of its text blocks, in
 * order. A subagent's records (isSidechain) and Tars's injected context
 * (isMeta) are not the agent's answer.
 */

/** Slack after the end the ledger heard of: the Stop's post is made after the CLI wrote the record. */
const END_SLACK_MS = 2_000;
/** How long a finished task's final answer is waited for (BAC-1072): measured late by a few hundred ms at most. */
export const FINAL_ANSWER_WAIT_MS = 3_000;
/** How often the transcripts are looked at meanwhile: read again only when one of them grew. */
const FINAL_ANSWER_POLL_MS = 100;
/** The longest what Tars types about a question waits for that answer: the wait, and a follower's own steps. */
const ANSWER_READ_MAX_MS = FINAL_ANSWER_WAIT_MS + 2_000;
/** What an answer keeps: a million characters, far past any final message, under the API's 4 MB body. */
export const ANSWER_MAX = 1_000_000;

/** `endedAt`: when the task ended. A prompt after it opens the next turn, of which nothing is this task's. */
type Window = { since: number; until: number; endedAt?: number };

/** Each agent's followed task whose final answer is not read yet, and what is told once it is. */
const toRead = new Map<string, { endedAt: () => number | null; readers: Set<() => void> }>();

/** Says that this task's final answer will be read once it ends (`endedAt`). Returns what says it was, or never will be. */
export function answerToRead(agentId: string, endedAt: () => number | null): () => void {
  const entry = { endedAt, readers: new Set<() => void>() };
  toRead.set(agentId, entry);
  return () => {
    // Not the next task's, when it began meanwhile.
    if (toRead.get(agentId) === entry) toRead.delete(agentId);
    for (const told of entry.readers) told();
  };
}

/**
 * While the final answer of the task this agent just ended is still to be read, what settles once it was, or
 * ANSWER_READ_MAX_MS after the end whatever happens; undefined the rest of the time. A message typed there reads as the
 * prompt after the task, and a final line written after it as that prompt's answer (the Audit's B1 on #1034): what
 * Tars types about a question waits for it (user-questions.ts).
 */
export function answerBeingRead(agentId: string): Promise<void> | undefined {
  const entry = toRead.get(agentId);
  const endedAt = entry?.endedAt() ?? null;
  const left = endedAt === null ? 0 : endedAt + ANSWER_READ_MAX_MS - Date.now();
  if (!entry || left <= 0) return undefined;
  return new Promise((resolve) => {
    const told = () => {
      clearTimeout(limit);
      entry.readers.delete(told);
      resolve();
    };
    const limit = setTimeout(told, left);
    entry.readers.add(told);
  });
}

/** What a transcript holds for a task: its answer, and whether the agent wrote anything there for it. */
export type AnswerRead = { answer: string | null; spoke: boolean };

/** One transcript's lines, read in order. `cut`: the task was cut, stopped or failed, so all its agent wrote counts. */
interface AnswerReader {
  line(line: string): void;
  read(cut: boolean): AnswerRead;
}

/**
 * A task's answer from the messages the agent wrote in it, in order: its report, the longest of them (the later of
 * two as long), and every message after it, a blank line between (the DB brief fix-answer-per-task-2810.md). The last
 * message alone was the answer until 2.0.5, and a memory note or a closing line written after the report replaced it:
 * the asker read "Saving the durable lessons to memory" where the report was (aspen-meadow's orchestrator, 28/10). What comes
 * before the report (narration) stays out. Past ANSWER_MAX characters, cut, and the cut said. One rule for every CLI
 * Tars reads an answer from: Claude Code's and Qwen Code's transcripts here, codex's and pi's session logs.
 */
export function reportOf(messages: readonly string[]): string | null {
  const said = messages.filter((m) => m.trim());
  if (!said.length) return null;
  let at = 0;
  for (let i = 1; i < said.length; i++) if (Array.from(said[i]).length >= Array.from(said[at]).length) at = i;
  const whole = Array.from(said.slice(at).join('\n\n'));
  return whole.length <= ANSWER_MAX ? whole.join('') : `${whole.slice(0, ANSWER_MAX).join('')}\n[cut at ${ANSWER_MAX} of ${whole.length} characters]`;
}

/** A message of the agent's in the task. */
interface Said {
  id: string | null;
  at: number;
  texts: string[];
  /** Why it stopped, as Claude Code says it on every line of a message (`tool_use`, `end_turn`...). Qwen Code says nothing. */
  stop: string | null;
  /** Its last block is a tool call: what tells, when nothing says why it stopped. */
  call: boolean;
  qwen: boolean;
}

/** Whether the agent wrote it beside an action: narration, never a final answer. */
const besideAction = (m: Said): boolean => (m.stop === null ? m.call : m.stop === 'tool_use');

/** Reads lines one by one, keeping the task's messages in order: Claude Code's transcript, and Qwen Code's. */
function answerReader(window: Window): AnswerReader {
  const messages: Said[] = [];
  let nextPromptAt = Infinity;
  return {
    line(line: string): void {
      const prompt = window.endedAt !== undefined && line.includes('"user"');
      if (!prompt && !line.includes('"assistant"')) return;
      let rec: { type?: unknown; timestamp?: unknown; isSidechain?: unknown; isMeta?: unknown; uuid?: unknown; message?: { id?: unknown; content?: unknown; parts?: unknown; stop_reason?: unknown } };
      try {
        rec = JSON.parse(line);
      } catch {
        return;
      }
      if ((rec.type !== 'assistant' && rec.type !== 'user') || rec.isSidechain === true || rec.isMeta === true) return;
      const at = Date.parse(String(rec.timestamp ?? ''));
      if (!Number.isFinite(at) || at < window.since || at > window.until) return;
      type Block = { type?: unknown; text?: unknown; thought?: unknown; functionCall?: unknown };
      const list = (v: unknown): Block[] => (Array.isArray(v) ? v.filter((b) => b && typeof b === 'object') : []);
      const content = list(rec.message?.content);
      // Qwen Code writes `parts` (Gemini's shape), a part of thinking marked `thought`.
      const parts = list(rec.message?.parts);
      if (rec.type === 'user') {
        const typed = typeof rec.message?.content === 'string' || [...content.filter((b) => b.type === 'text'), ...parts].some((b) => typeof b.text === 'string');
        if (typed && window.endedAt !== undefined && at > window.endedAt) nextPromptAt = Math.min(nextPromptAt, at);
        return;
      }
      const id = typeof rec.message?.id === 'string' ? rec.message.id : typeof rec.uuid === 'string' ? rec.uuid : null;
      let message = messages[messages.length - 1];
      if (!message || id === null || message.id !== id) {
        message = { id, at, texts: [], stop: null, call: false, qwen: parts.length > 0 };
        messages.push(message);
      }
      if (typeof rec.message?.stop_reason === 'string') message.stop = rec.message.stop_reason;
      for (const b of [...content, ...parts]) {
        if (b.type === 'tool_use' || b.functionCall !== undefined) message.call = true;
        else if ((b.type === 'text' || parts.length > 0) && b.thought !== true && typeof b.text === 'string' && b.text.trim()) {
          message.texts.push(b.text);
          message.call = false;
        }
      }
    },
    read(cut: boolean): AnswerRead {
      const own = messages.filter((m) => m.at < nextPromptAt);
      const last = own[own.length - 1];
      const report = (said: Said[]) => reportOf(said.map((m) => m.texts.join('\n\n')));
      if (cut || !last) return { answer: report(own), spoke: own.length > 0 };
      // Not there yet: the agent's last message is an action's, or its text is still to be written.
      if (besideAction(last) || !last.texts.length) return { answer: null, spoke: true };
      // A report that ended a turn stays when a memory note and a closing line followed it (reportOf). Qwen Code does
      // not say which message ended a turn: of its own, only those after the last action.
      const lastAction = own.map(besideAction).lastIndexOf(true);
      return { answer: report(own.filter((m, i) => !besideAction(m) && (!m.qwen || i > lastAction))), spoke: true };
    },
  };
}

/** The final answer in these transcript lines, between `since` and `until` (epoch ms), or null. */
export function finalAnswerOf(lines: Iterable<string>, window: Window): string | null {
  const reader = answerReader(window);
  for (const line of lines) reader.line(line);
  return reader.read(false).answer;
}

/**
 * The same for the Antigravity CLI's transcript (services/antigravity.ts): each reply of the model's in the task is one
 * message, its `content`; the user's input, the system's errors and the tool steps are not. agy writes its times to
 * the second, so the task is opened in the file by its prompt: the first prompt written in or after the second the
 * task began, the replies after it in the file being the task's (a reply of the task before, written in that same
 * second, comes before it). Without that prompt, the replies from that second on. The model is asked again only once
 * its tools ran (its Stop says NO_TOOL_CALL): the final answer is its last reply, with no tool step after it. A prompt
 * from the second the task ended, or later, opens the next one, typed in while this answer is waited for.
 */
function agyAnswerReader(window: Window): AnswerReader {
  const messages: string[] = [];
  const fromSecond = Math.floor(window.since / 1000) * 1000;
  let opened = false;
  let atWork = false;
  let over = false;
  const early: string[] = [];
  return {
    line(line: string): void {
      const step = agyStep(line);
      if (over || !step || step.at < fromSecond || step.at > window.until) return;
      if (step.kind === 'prompt') {
        if (window.endedAt !== undefined && (step.at > window.endedAt || (opened && step.at >= Math.floor(window.endedAt / 1000) * 1000))) {
          over = true;
          return;
        }
        opened = true;
        atWork = false;
        return;
      }
      atWork = step.kind === 'tool';
      if (step.kind === 'reply') (opened ? messages : early).push(step.text);
    },
    read(cut: boolean): AnswerRead {
      const said = opened ? messages : early;
      return { answer: cut ? reportOf(said) : atWork ? null : reportOf(said.slice(-1)), spoke: said.length > 0 || atWork };
    },
  };
}

/** One transcript, streamed: only the answer is kept, never a line of it. */
async function answerInFile(file: string, reader: AnswerReader, cut: boolean): Promise<AnswerRead> {
  if (!fs.existsSync(file)) return { answer: null, spoke: false };
  const input = fs.createReadStream(file, { encoding: 'utf-8' });
  const lines = readline.createInterface({ input, crlfDelay: Infinity });
  try {
    for await (const line of lines) reader.line(line);
  } catch {
    // Read as far as it could be.
  } finally {
    lines.close();
    input.destroy();
  }
  return reader.read(cut);
}

/** A session id as grok writes them: a UUID, never a path (it names its transcript's folder and file). */
const GROK_SESSION_ID = /^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/;

/** grok's project folder for a workspace: its resolved path, sanitised, tailed and hashed past 255 characters. */
export function grokProjectSlug(workspacePath: string): string {
  const resolved = path.resolve(workspacePath);
  const slug = resolved.replace(/[^a-zA-Z0-9]/g, '-').replace(/-+/g, '-').replace(/^-+|-+$/g, '');
  const hash = (length: number) => createHash('sha256').update(resolved).digest('hex').slice(0, length);
  if (slug.length === 0) return hash(7);
  if (slug.length <= 255) return slug;
  const tail = slug.slice(-(255 - 16 - 1)).replace(/^-+/, '');
  return `${tail}-${hash(16)}`;
}

/**
 * Where grok keeps a session's transcript (grok 2.0.21):
 * `$GROK_HOME/agent-host/projects/<slug>/agent-transcripts/<id>/<id>.jsonl`.
 * Null for a session id that is not a UUID, which would name a path of its own.
 */
export function grokTranscriptPath(workspacePath: string, sessionId: string, homeDir = os.homedir()): string | null {
  if (!GROK_SESSION_ID.test(sessionId)) return null;
  return path.join(grokHome(process.env, homeDir), 'agent-host', 'projects', grokProjectSlug(workspacePath), 'agent-transcripts', sessionId, `${sessionId}.jsonl`);
}

/**
 * Prompts grok writes to itself (auto-wake, worker notifications, background work): they are not tasks, and they do
 * not split a task's turn. Read from grok 2.0.21's own bundle.
 */
const GROK_SYNTHETIC_PROMPTS = [
  'Briefly inform the user about the task result and perform any follow-up actions (if needed).',
  'The beginning of the above subagent result is already visible to the user.',
  'A worker finished its turn, and the beginning of its result is already visible to the user, so don\'t repeat it unless asked.',
  'Workers finished their turns, and the beginning of each result is already visible to the user, so don\'t repeat them unless asked.',
  'Perform any necessary follow-up actions in response to the subagent completion above.',
  'The user is actively driving this Project child.',
  'A worker agent sent you a message mid-turn.',
  'A worker agent is paused waiting for the user to respond.',
  'A teammate\'s agent sent you a message from their own chat in this Project.',
  'Teammates\' agents sent you messages from their own chats in this Project.',
  'These notifications arrived together. For each one:',
  'A worker sent you a message.',
  'Workers sent you these messages.',
  'A worker sent you a message from a turn the user started.',
  'Workers sent you these messages from turns the user started.',
  'A worker finished a turn the user started.',
  'Workers finished turns the user started.',
  'A worker is paused waiting for the user to answer a question or finish an authentication;',
  'Workers are paused waiting for the user to answer a question or finish an authentication;',
  'A worker was attached to you and is now one of your workers.',
  'Workers were attached to you and are now your workers.',
  'A background command finished, and ',
  'Background commands finished, and ',
  'A background command reported progress, shown above.',
  'Background commands reported progress, shown above.',
  'A worker\'s turn was stopped on purpose, for example because the user pressed stop.',
  'Workers\' turns were stopped on purpose, for example because the user pressed stop.',
  'A worker\'s turn ended with an error, described above.',
  'Workers\' turns ended with errors, described above.',
  'A worker finished its turn, and its final output is',
  'Workers finished their turns, and their final outputs are',
] as const;

/** `afterAction`: how many of its messages came before its last tool call. */
type GrokSegment = { flat: string; messages: string[]; afterAction: number; acted: boolean };
/** A prompt's `flat` is its text on one line. */
type GrokEvent = { kind: 'prompt'; flat: string; text: string } | { kind: 'assistant'; text: string } | { kind: 'tool' };

/** One line of grok's transcript: a real user prompt, a tool call or its result, or an assistant message beside none. */
export function grokEventOf(line: string): GrokEvent | null {
  if (!line.trim()) return null;
  let rec: { role?: unknown; content?: unknown; message?: { role?: unknown; content?: unknown } };
  try {
    rec = JSON.parse(line);
  } catch {
    return null;
  }
  if (!rec || typeof rec !== 'object') return null;
  const role = typeof rec.role === 'string' ? rec.role : typeof rec.message?.role === 'string' ? rec.message.role : null;
  const content = rec.message?.content ?? rec.content;
  if (role === 'user') {
    let raw: string | null = null;
    if (typeof content === 'string') raw = content;
    else if (Array.isArray(content)) {
      const blocks = content as Array<{ type?: unknown; text?: unknown }>;
      if (blocks.some((b) => b && (b.type === 'tool_result' || b.type === 'tool_use' || b.type === 'tool_call'))) return { kind: 'tool' };
      const texts = blocks.filter((b) => b?.type === 'text' && typeof b.text === 'string').map((b) => b.text as string);
      if (texts.length) raw = texts.join('\n');
    }
    if (raw === null) return null;
    let text = raw.replace(/^\s*<timestamp>[\s\S]*?<\/timestamp>\s*/, '');
    const queries = [...text.matchAll(/<user_query>([\s\S]*?)<\/user_query>/g)].map((m) => m[1]);
    if (queries.length) text = queries.join('\n');
    text = text.trim();
    if (!text || text.startsWith('<system_notification>')) return null;
    const flat = text.replace(/\s+/g, ' ').trim();
    if (!flat || GROK_SYNTHETIC_PROMPTS.some((prefix) => flat.startsWith(prefix))) return null;
    return { kind: 'prompt', flat, text };
  }
  if (role === 'assistant') {
    let text: string | null = null;
    if (typeof content === 'string') text = content;
    else if (Array.isArray(content)) {
      const blocks = content as Array<{ type?: unknown; text?: unknown }>;
      // Narration written beside a tool call is not the final answer.
      if (blocks.some((b) => b && (b.type === 'tool_use' || b.type === 'tool_call'))) return { kind: 'tool' };
      const texts = blocks.filter((b) => b?.type === 'text' && typeof b.text === 'string' && b.text.trim()).map((b) => b.text as string);
      if (texts.length) text = texts.join('\n\n');
    }
    return text && text.trim() ? { kind: 'assistant', text } : null;
  }
  return null;
}

/** The task's own segment of grok's: by its task id, then its clipped text, else the last turn. */
function grokSegmentOf(segments: readonly GrokSegment[], task?: { ref?: string; text?: string }): GrokSegment | null {
  if (!segments.length) return null;
  if (task?.ref && /^t-[0-9a-f]{8}$/.test(task.ref)) {
    const tagged = new RegExp(`(?:^|[^0-9a-zA-Z])task ${task.ref}(?![0-9a-f])`);
    for (let i = segments.length - 1; i >= 0; i--) {
      if (tagged.test(segments[i].flat)) return segments[i];
    }
  }
  if (task?.text) {
    const wanted = task.text.replace(/\s+/g, ' ').trim();
    if (wanted) {
      for (let i = segments.length - 1; i >= 0; i--) {
        if (segments[i].flat.includes(wanted)) return segments[i];
      }
    }
  }
  return segments[segments.length - 1];
}

function grokAnswerReader(task?: { ref?: string; text?: string }): AnswerReader {
  const segments: GrokSegment[] = [];
  return {
    line(line: string): void {
      const event = grokEventOf(line);
      const open = segments[segments.length - 1];
      if (event?.kind === 'prompt') segments.push({ flat: event.flat, messages: [], afterAction: 0, acted: false });
      else if (event?.kind === 'assistant') open?.messages.push(event.text);
      else if (event && open) Object.assign(open, { afterAction: open.messages.length, acted: true });
    },
    read(cut: boolean): AnswerRead {
      const own = grokSegmentOf(segments, task);
      if (!own) return { answer: null, spoke: false };
      return { answer: reportOf(cut ? own.messages : own.messages.slice(own.afterAction)), spoke: own.acted || own.messages.length > 0 };
    },
  };
}

/**
 * The final answer in grok's transcript lines, or null: the task's own turn, told by its task id on the prompt and
 * then by its text (the ledger clips it to 200 characters), never an earlier or inherited turn. Grok writes no
 * timestamps, so the prompt opens the turn; auto-wake and notification prompts neither open nor split one.
 */
export function finalGrokAnswerOf(lines: Iterable<string>, task?: { ref?: string; text?: string }): string | null {
  const reader = grokAnswerReader(task);
  for (const line of lines) reader.line(line);
  return reader.read(false).answer;
}

/** What a task's answer is read from. `configDir`: see readFinalAnswer. */
export interface AnsweredTask {
  sessionIds: string[]; projectPath: string | null; worktreePath: string | null; startedAt: number; endedAt: number | null;
  configDir?: string; provider?: string | null; ref?: string; text?: string;
}

/** The transcripts a task's answer may be in, the latest session's first, an account's folder before ~/.claude. */
function transcriptsOf(task: AnsweredTask, homeDir: string): string[] {
  const roots = task.provider === 'grok'
    ? [task.worktreePath, task.projectPath].filter((r, i, all): r is string => !!r && all.indexOf(r) === i)
    : transcriptRoots(task.worktreePath ?? undefined, task.projectPath ?? undefined);
  return [...task.sessionIds].reverse().flatMap((sessionId): Array<string | null> => {
    // agy keeps its conversations under its own home, whatever the folder.
    if (task.provider === ANTIGRAVITY_PROVIDER_ID) return [agyTranscriptPath(sessionId, homeDir)];
    return roots.flatMap((root) => {
      if (task.provider === 'grok') return [grokTranscriptPath(root, sessionId, homeDir)];
      if (task.provider === QWEN_PROVIDER_ID) return [qwenTranscriptPath(root, sessionId, homeDir)];
      return [
        ...(task.configDir ? [path.join(task.configDir, 'projects', encodeProjectDirName(root), `${sessionId}.jsonl`)] : []),
        transcriptPath(root, sessionId, homeDir),
      ];
    });
  }).filter((file): file is string => file !== null);
}

/** The first of these transcripts the agent wrote in for the task says its answer, or that it is not there. */
async function readAnswer(task: AnsweredTask, files: readonly string[], cut: boolean): Promise<AnswerRead> {
  const window: Window = {
    since: task.startedAt, until: (task.endedAt ?? Date.now()) + END_SLACK_MS, ...(task.endedAt !== null ? { endedAt: task.endedAt } : {}),
  };
  let spoke = false;
  for (const file of files) {
    // grok writes no timestamps: its prompt opens the task, and its task id or clipped text finds it.
    const reader = task.provider === 'grok' ? grokAnswerReader({ ref: task.ref, text: task.text })
      : task.provider === ANTIGRAVITY_PROVIDER_ID ? agyAnswerReader(window) : answerReader(window);
    const found = await answerInFile(file, reader, cut);
    if (found.answer !== null || (found.spoke && !cut)) return found;
    spoke ||= found.spoke;
  }
  return { answer: null, spoke };
}

/**
 * The final answer of a terminal task, from its sessions' transcripts (Claude
 * Code's, Qwen Code's, the Antigravity CLI's, grok's), the
 * latest session the agent wrote in for it; null when it is not there (a CLI
 * that writes no such transcript, a session never written, an agent whose last
 * word is an action). `cut`: a task that was cut, stopped or failed, which gives
 * back what its agent had written. `configDir` is
 * the CLAUDE_CONFIG_DIR its CLI ran with (a Claude account after the first),
 * which keeps its transcripts under projects/ instead of ~/.claude.
 */
export async function readFinalAnswer(task: AnsweredTask, homeDir = os.homedir(), cut = false): Promise<string | null> {
  return (await readAnswer(task, transcriptsOf(task, homeDir), cut)).answer;
}

/**
 * A finished task's final answer, waited for up to `waitMs` when it is not in its transcript yet: Claude Code and Qwen
 * Code write it there a moment after the Stop that ends the task (BAC-1072). `answer` null and `spoke` true: it is
 * missing. `spoke` false: Tars reads no transcript of this task at all. `onWait`: told once, when it is not there and
 * the wait begins, so that nothing else of the agent's waits with it.
 */
export async function readFinalAnswerWhenReady(task: AnsweredTask, homeDir = os.homedir(), waitMs = FINAL_ANSWER_WAIT_MS, onWait?: () => void): Promise<AnswerRead> {
  const files = transcriptsOf(task, homeDir);
  const sizes = () => files.map((file) => fs.statSync(file, { throwIfNoEntry: false })?.size ?? -1).join();
  const deadline = Date.now() + waitMs;
  let waiting = false;
  for (;;) {
    const read = sizes();
    const found = await readAnswer(task, files, false);
    if (found.answer !== null) return found;
    if (!waiting) {
      waiting = true;
      onWait?.();
    }
    // A transcript can be large: read again only once one of them grew.
    do {
      const left = deadline - Date.now();
      if (left <= 0) return found;
      await new Promise((resolve) => setTimeout(resolve, Math.min(FINAL_ANSWER_POLL_MS, left)));
    } while (sizes() === read);
  }
}

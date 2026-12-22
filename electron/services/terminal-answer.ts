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
 * Claude Code writes one record per content block, every block of one message
 * under the same message id: the final message is the last assistant message
 * with text in the task's time, and its text is all of its text blocks, in
 * order. A subagent's records (isSidechain) and Tars's injected context
 * (isMeta) are not the agent's answer.
 */

/** Slack after the end the ledger heard of: the Stop's post is made after the CLI wrote the record. */
const END_SLACK_MS = 2_000;
/** How long a finished task waits for the last transcript line to appear (BAC-1072): bounded, then the answer is missing. */
export const FINAL_ANSWER_WAIT_MS = 3_000;
/** How often the transcript is read again while waiting for that last line. */
const FINAL_ANSWER_POLL_MS = 100;
/** What an answer keeps: a million characters, far past any final message, under the API's 4 MB body. */
export const ANSWER_MAX = 1_000_000;

type Window = { since: number; until: number };

function clipAnswer(text: string): string {
  const whole = Array.from(text);
  return whole.length <= ANSWER_MAX ? text : `${whole.slice(0, ANSWER_MAX).join('')}\n[cut at ${ANSWER_MAX} of ${whole.length} characters]`;
}

function joinFinal(parts: readonly string[]): string | null {
  const said = parts.filter((p) => p.trim());
  return said.length ? clipAnswer(said.join('\n\n')) : null;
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
  return clipAnswer(said.slice(at).join('\n\n'));
}

type SaidMessage = { id: string | null; texts: string[]; tool: boolean; stop: string | null; qwen: boolean };

/**
 * The final answer among the task's messages (BAC-1072): only what the agent wrote after its last action.
 * - Claude Code says why a message stopped (`stop_reason`): a message with `tool_use` is narration beside a tool call,
 *   never the answer; the final messages are the non-tool messages after the last tool call, joined in order.
 * - Qwen Code writes no `stop_reason`: a message with a `functionCall` part is a tool call, and only text-only
 *   messages after the last one are final.
 * - A transcript with no `stop_reason` at all keeps the 2.0.5 rule (reportOf), so older logs and stand-ins read as before.
 */
function finalAnswerOfMessages(messages: readonly SaidMessage[]): string | null {
  if (!messages.length) return null;
  if (messages.some((m) => m.qwen)) {
    let lastTool = -1;
    for (let i = 0; i < messages.length; i++) if (messages[i].tool) lastTool = i;
    const finals = messages.slice(lastTool + 1).filter((m) => !m.tool && m.texts.some((t) => t.trim()));
    return joinFinal(finals.map((m) => m.texts.join('\n\n')));
  }
  if (messages.some((m) => m.stop !== null)) {
    let lastTool = -1;
    for (let i = 0; i < messages.length; i++) if (messages[i].tool || messages[i].stop === 'tool_use') lastTool = i;
    const finals = messages.slice(lastTool + 1)
      .filter((m) => !m.tool && m.stop !== null && m.stop !== 'tool_use' && m.texts.some((t) => t.trim()));
    return joinFinal(finals.map((m) => m.texts.join('\n\n')));
  }
  return reportOf(messages.map((m) => m.texts.join('\n\n')));
}

/** Reads lines one by one, keeping the task's messages in order, each message's text blocks joined, and whether it called a tool. */
function answerReader(window: Window) {
  let current: SaidMessage | null = null;
  const messages: SaidMessage[] = [];
  const flush = () => {
    if (current) messages.push(current);
    current = null;
  };
  return {
    line(line: string): void {
      if (!line.includes('"assistant"')) return;
      let rec: { type?: unknown; timestamp?: unknown; isSidechain?: unknown; isMeta?: unknown; uuid?: unknown; message?: { id?: unknown; content?: unknown; parts?: unknown; stop_reason?: unknown } };
      try {
        rec = JSON.parse(line);
      } catch {
        return;
      }
      if (rec.type !== 'assistant' || rec.isSidechain === true || rec.isMeta === true) return;
      const at = Date.parse(String(rec.timestamp ?? ''));
      if (!Number.isFinite(at) || at < window.since || at > window.until) return;
      const content = Array.isArray(rec.message?.content) ? rec.message.content as Array<{ type?: unknown; text?: unknown }> : [];
      // Qwen Code writes `parts` (Gemini's shape), a part of thinking marked `thought`.
      const qwenParts = Array.isArray(rec.message?.parts) ? rec.message.parts as Array<{ text?: unknown; thought?: unknown; functionCall?: unknown; function_call?: unknown }> : [];
      const stop = typeof rec.message?.stop_reason === 'string' ? rec.message.stop_reason : null;
      const messageId = typeof rec.message?.id === 'string' ? rec.message.id : typeof rec.uuid === 'string' ? rec.uuid : null;
      if (!current || messageId === null || current.id !== messageId) {
        flush();
        current = { id: messageId, texts: [], tool: false, stop: null, qwen: qwenParts.length > 0 };
      }
      const message: SaidMessage = current;
      // A text written with stop_reason tool_use is narration beside the tool call, not the final answer.
      const narration = stop === 'tool_use';
      if (narration) {
        message.tool = true;
        message.texts = [];
      }
      for (const block of content) {
        if (!block || typeof block !== 'object') continue;
        if (block.type === 'tool_use' || block.type === 'server_tool_use' || block.type === 'mcp_tool_use') {
          message.tool = true;
          message.texts = [];
        } else if (block.type === 'text' && typeof block.text === 'string' && block.text.trim() && !narration) {
          message.texts.push(block.text);
        }
      }
      for (const part of qwenParts) {
        if (!part || typeof part !== 'object') continue;
        if (part.functionCall !== undefined || part.function_call !== undefined) {
          message.tool = true;
          message.texts = [];
        } else if (part.thought !== true && typeof part.text === 'string' && part.text.trim()) {
          message.texts.push(part.text);
        }
      }
      if (stop !== null) message.stop = stop;
    },
    answer(): string | null {
      flush();
      return finalAnswerOfMessages(messages);
    },
  };
}

/** The final answer in these transcript lines, between `since` and `until` (epoch ms), or null. */
export function finalAnswerOf(lines: Iterable<string>, window: Window): string | null {
  const reader = answerReader(window);
  for (const line of lines) reader.line(line);
  return reader.answer();
}

/**
 * The same for the Antigravity CLI's transcript (services/antigravity.ts): each reply of the model's in the task is one
 * message, its `content`; the user's input, the system's errors and the tool steps are not. agy writes its times to
 * the second, so the task is opened in the file by its prompt: the first prompt written in or after the second the
 * task began, the replies after it in the file being the task's (a reply of the task before, written in that same
 * second, comes before it). Without that prompt, the replies from that second on.
 */
function agyAnswerReader(window: Window) {
  const replies: string[] = [];
  const fromSecond = Math.floor(window.since / 1000) * 1000;
  let opened = false;
  const early: string[] = [];
  return {
    line(line: string): void {
      const step = agyStep(line);
      if (!step || step.at < fromSecond || step.at > window.until) return;
      if (step.kind === 'prompt') {
        opened = true;
        return;
      }
      (opened ? replies : early).push(step.text);
    },
    answer(): string | null {
      const said = opened ? replies : early;
      const last = said[said.length - 1];
      return last && last.trim() ? clipAnswer(last) : null;
    },
  };
}

/** One transcript, streamed: only the answer is kept, never a line of it. */
async function answerInFile(file: string, window: Window, agy = false): Promise<string | null> {
  if (!fs.existsSync(file)) return null;
  const reader = agy ? agyAnswerReader(window) : answerReader(window);
  const input = fs.createReadStream(file, { encoding: 'utf-8' });
  const lines = readline.createInterface({ input, crlfDelay: Infinity });
  try {
    for await (const line of lines) reader.line(line);
  } catch {
    return reader.answer();
  } finally {
    lines.close();
    input.destroy();
  }
  return reader.answer();
}

/** A session id as grok writes them: a UUID, never a path (it names its transcript's folder and file). */
const GROK_SESSION_ID = /^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/;

/** grok's project folder for a workspace: its resolved path, sanitised, tailed and hashed past 255 characters. */
function grokProjectSlug(workspacePath: string): string {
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

type GrokSegment = { flat: string; messages: string[] };
type GrokEvent = { kind: 'prompt'; flat: string } | { kind: 'assistant'; text: string } | { kind: 'tool' };

/** One line of grok's transcript: a real user prompt, an assistant message, or a tool call/result (which resets the answer). */
function grokEventOf(line: string): GrokEvent | null {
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
    return { kind: 'prompt', flat };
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

/** The final answer of the task from grok's segments: by its task id, then its clipped text, else the last turn. */
function grokAnswerOfSegments(segments: readonly GrokSegment[], task?: { ref?: string; text?: string }): string | null {
  if (!segments.length) return null;
  if (task?.ref && /^t-[0-9a-f]{8}$/.test(task.ref)) {
    const tagged = new RegExp(`(?:^|[^0-9a-zA-Z])task ${task.ref}(?![0-9a-f])`);
    for (let i = segments.length - 1; i >= 0; i--) {
      if (tagged.test(segments[i].flat)) return reportOf(segments[i].messages);
    }
  }
  if (task?.text) {
    const wanted = task.text.replace(/\s+/g, ' ').trim();
    if (wanted) {
      for (let i = segments.length - 1; i >= 0; i--) {
        if (segments[i].flat.includes(wanted)) return reportOf(segments[i].messages);
      }
    }
  }
  return reportOf(segments[segments.length - 1].messages);
}

/**
 * The final answer in grok's transcript lines, or null: the task's own turn, told by its task id on the prompt and
 * then by its text (the ledger clips it to 200 characters), never an earlier or inherited turn. Grok writes no
 * timestamps, so the prompt opens the turn; auto-wake and notification prompts neither open nor split one.
 */
export function finalGrokAnswerOf(lines: Iterable<string>, task?: { ref?: string; text?: string }): string | null {
  const segments: GrokSegment[] = [];
  for (const line of lines) {
    const event = grokEventOf(line);
    if (!event) continue;
    if (event.kind === 'prompt') segments.push({ flat: event.flat, messages: [] });
    else if (segments.length && event.kind === 'tool') segments[segments.length - 1].messages = [];
    else if (segments.length) segments[segments.length - 1].messages.push(event.text);
  }
  return grokAnswerOfSegments(segments, task);
}

/** One grok transcript, streamed: only the segments are kept, never a line of it. */
async function grokAnswerInFile(file: string, task?: { ref?: string; text?: string }): Promise<string | null> {
  if (!fs.existsSync(file)) return null;
  const segments: GrokSegment[] = [];
  const input = fs.createReadStream(file, { encoding: 'utf-8' });
  const lines = readline.createInterface({ input, crlfDelay: Infinity });
  try {
    for await (const line of lines) {
      const event = grokEventOf(line);
      if (!event) continue;
      if (event.kind === 'prompt') segments.push({ flat: event.flat, messages: [] });
      else if (segments.length && event.kind === 'tool') segments[segments.length - 1].messages = [];
      else if (segments.length) segments[segments.length - 1].messages.push(event.text);
    }
  } catch {
    return grokAnswerOfSegments(segments, task);
  } finally {
    lines.close();
    input.destroy();
  }
  return grokAnswerOfSegments(segments, task);
}

/**
 * The final answer of a terminal task, from its sessions' transcripts (Claude
 * Code's, Qwen Code's, the Antigravity CLI's, grok's), the
 * latest session that answered first; null when none is there to read (a CLI
 * that writes no such transcript, a session never written). `configDir` is
 * the CLAUDE_CONFIG_DIR its CLI ran with (a Claude account after the first),
 * which keeps its transcripts under projects/ instead of ~/.claude.
 */
export async function readFinalAnswer(
  task: { sessionIds: string[]; projectPath: string | null; worktreePath: string | null; startedAt: number; endedAt: number | null; configDir?: string; provider?: string | null; ref?: string; text?: string },
  homeDir = os.homedir(),
): Promise<string | null> {
  const window = { since: task.startedAt, until: (task.endedAt ?? Date.now()) + END_SLACK_MS };
  // agy keeps its conversations under its own home, whatever the folder.
  if (task.provider === ANTIGRAVITY_PROVIDER_ID) {
    for (const sessionId of [...task.sessionIds].reverse()) {
      const answer = await answerInFile(agyTranscriptPath(sessionId, homeDir), window, true);
      if (answer !== null) return answer;
    }
    return null;
  }
  // grok writes no timestamps: its prompt opens the task, and its task id or clipped text finds it.
  if (task.provider === 'grok') {
    const roots = [task.worktreePath, task.projectPath].filter((r, i, all): r is string => !!r && all.indexOf(r) === i);
    for (const sessionId of [...task.sessionIds].reverse()) {
      for (const root of roots) {
        const file = grokTranscriptPath(root, sessionId, homeDir);
        if (!file) continue;
        const answer = await grokAnswerInFile(file, { ref: task.ref, text: task.text });
        if (answer !== null) return answer;
      }
    }
    return null;
  }
  const roots = transcriptRoots(task.worktreePath ?? undefined, task.projectPath ?? undefined);
  for (const sessionId of [...task.sessionIds].reverse()) {
    for (const root of roots) {
      const files = task.provider === QWEN_PROVIDER_ID ? [qwenTranscriptPath(root, sessionId, homeDir)] : [
        ...(task.configDir ? [path.join(task.configDir, 'projects', encodeProjectDirName(root), `${sessionId}.jsonl`)] : []),
        transcriptPath(root, sessionId, homeDir),
      ];
      for (const file of files) {
        const answer = await answerInFile(file, window);
        if (answer !== null) return answer;
      }
    }
  }
  return null;
}

/**
 * The final answer, waiting up to `waitMs` (FINAL_ANSWER_WAIT_MS by default) for the last transcript line to be
 * written: the CLI sometimes writes it just after the Stop that ends the task (BAC-1072). While it waits, the window
 * reaches the present, so a line written after endedAt is seen. Null when no final answer came in time.
 */
export async function readFinalAnswerWhenReady(
  task: Parameters<typeof readFinalAnswer>[0],
  homeDir = os.homedir(),
  waitMs = FINAL_ANSWER_WAIT_MS,
): Promise<string | null> {
  const deadline = Date.now() + waitMs;
  for (;;) {
    const now = Date.now();
    const answer = await readFinalAnswer({ ...task, endedAt: Math.max(task.endedAt ?? 0, now) }, homeDir);
    if (answer !== null) return answer;
    const left = deadline - Date.now();
    if (left <= 0) return null;
    await new Promise((r) => setTimeout(r, Math.min(FINAL_ANSWER_POLL_MS, left)));
  }
}

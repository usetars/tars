import { agyStep } from './antigravity';
import { transcriptItems } from './chat-transcript';
import { codexEventOfEntry } from './codex-sessions';
import type { StoredMessage } from './opencode-store';
import { piEventOfEntry } from './pi-sessions';
import { grokEventOf } from './terminal-answer';
import * as path from 'path';

/**
 * What the transcripts of each CLI say, for the lists of past sessions (project-sessions.ts): the words written in a line,
 * by whom, and what the two ends of a file say of the session. Nothing here opens a file.
 *
 * Where each form comes from: Claude Code's, codex's, pi's, the Antigravity CLI's and grok's in a terminal are the ones
 * Tars measured to follow its own agents (recent-conversations.ts, codex-sessions.ts, pi-sessions.ts, antigravity.ts,
 * terminal-answer.ts). Qwen Code's title and archive, and grok's `summary.json`, are read in their public code and
 * documentation, not measured.
 */

/** The CLIs whose sessions Tars reads. */
export type SessionProvider = 'claude' | 'codex' | 'pi' | 'qwen-code' | 'opencode' | 'kilo' | 'grok' | 'antigravity';
export const LABEL: Record<SessionProvider, string> = {
  claude: 'Claude Code', codex: 'Codex', pi: 'Pi', 'qwen-code': 'Qwen Code', opencode: 'OpenCode', kilo: 'Kilo', grok: 'Grok', antigravity: 'Antigravity',
};

export interface SessionMessage { who: 'you' | 'agent'; text: string; at: string | null; from?: string }

/** A longer line is an image or a tool's output, never words: it is not parsed. */
const LINE_MAX = 16 * 1024 * 1024;
const FIRST_MAX = 4_000;

export type Obj = Record<string, unknown>;
export const isObj = (v: unknown): v is Obj => !!v && typeof v === 'object' && !Array.isArray(v);
export const str = (v: unknown): string | null => (typeof v === 'string' && v ? v : null);
export const parse = (line: string): Obj | null => {
  if (!line.trim() || line.length > LINE_MAX) return null;
  try { const o: unknown = JSON.parse(line); return isObj(o) ? o : null; } catch { return null; }
};
/** `created_at` is the Antigravity CLI's. */
const timeOf = (o: Obj): number | null => {
  const written = o.timestamp ?? o.created_at;
  const at = typeof written === 'string' ? Date.parse(written) : NaN;
  return Number.isFinite(at) ? at : null;
};

// ---- what was said, line by line ---------------------------------------------------------------------------------

/** `twin`: codex writes a message as an event and as an item; the events are taken when it wrote any. */
export interface Said extends SessionMessage { twin?: true }

const SKILLS_LINE = /^\s*\[IMPORTANT: Use these skills for this session:[^\n]*?\]\s*/;
const TARS_LINE = /^\s*\[Tars: [^\n]*\][ \t]*(?:\n|$)/;
const IDENTITY = /^\s*(?:\[IMPORTANT: Use these skills for this session:[^\n]*?\]\s*)?\[Tars: you are agent ".*?" \(id ([0-9A-Za-z-]{4,})\)/;
/** The guide a CLI with no session hook starts on ends with the team (agent-guide.ts startSection), then the memory (memory-hub.ts). */
const GUIDE = /^[\s\S]*?(?:^|\n)## Your team \(project [^\n]*\)\n(?:(?:- |\(no other agents)[^\n]*(?:\n|$))*/;
const MEMORY = /^\s*<project-memory>[\s\S]*?<\/project-memory>\s*/;

/** What the user or an agent wrote, without what Tars wrote above it at the session's start. */
function withoutHeader(text: string): string {
  const unmarked = (t: string) => { let rest = t; while (TARS_LINE.test(rest)) rest = rest.replace(TARS_LINE, ''); return rest; };
  const rest = text.replace(SKILLS_LINE, '');
  if (!TARS_LINE.test(rest)) return rest;
  return unmarked(unmarked(rest).replace(GUIDE, '').replace(MEMORY, '')).trim();
}

/** A message typed to the agent, by who wrote it: the user, a channel of theirs, or another agent, named. */
function typed(text: string, at: string | null): Said[] {
  const own = withoutHeader(text);
  if (!own.trim() || own.startsWith('[Request interrupted')) return [];
  const [item] = transcriptItems(`${JSON.stringify({ type: 'user', message: { content: own } })}\n`, '');
  if (!item || item.kind === 'note') return [];
  if (item.kind !== 'message') return [{ who: 'you', text: item.text, at }];
  const agent = /^\s*Message from agent "/.test(own);
  return [{ who: agent ? 'agent' : 'you', text: item.text, at, ...(item.from ? { from: item.from } : {}) }];
}

const itemText = (content: unknown): string => (Array.isArray(content)
  ? content.map(c => (isObj(c) && typeof c.text === 'string' ? c.text : '')).join('') : typeof content === 'string' ? content : '');

function claudeSaid(line: string): Said[] {
  if (!line.includes('"user"') && !line.includes('"assistant"') && !line.includes('"queued_command"')) return [];
  // Most of a transcript is what the tools gave back: passed over unparsed. A quote inside a string is escaped, so
  // these match the line's own parts alone.
  if (line.includes('"type":"tool_result"') && !line.includes('"type":"text"')) return [];
  const o = parse(line);
  if (!o || o.isMeta || o.isCompactSummary || o.isSidechain) return [];
  const at = str(o.timestamp);
  if (o.type === 'attachment') {
    const a = o.attachment;
    return isObj(a) && a.type === 'queued_command' && typeof a.prompt === 'string' ? typed(a.prompt, at) : [];
  }
  if (!isObj(o.message)) return [];
  const content = o.message.content;
  // A message of an answer written in parts, between its tool calls, is one line of the transcript each.
  if (o.type === 'assistant') return Array.isArray(content) ? content.flatMap((c): Said[] => (isObj(c) && c.type === 'text' && typeof c.text === 'string' && c.text.trim() ? [{ who: 'agent', text: c.text, at }] : [])) : [];
  if (o.type !== 'user') return [];
  const images = Array.isArray(content) ? content.filter(c => isObj(c) && c.type === 'image').length : 0;
  const words = itemText(content);
  return typed(images ? `${words}${words ? ' ' : ''}[${images} image${images > 1 ? 's' : ''}]` : words, at);
}

function codexSaid(line: string): Said[] {
  // A tool's output is none of these: passed over unparsed.
  if (!line.includes('"message"') && !line.includes('"UserMessage"') && !line.includes('"AgentMessage"')) return [];
  const o = parse(line);
  if (!o) return [];
  const at = str(o.timestamp);
  if (o.type === 'response_item' && isObj(o.payload) && o.payload.type === 'message') {
    const text = itemText(o.payload.content);
    if (o.payload.role === 'assistant') return text.trim() ? [{ who: 'agent', text, at, twin: true }] : [];
    // What codex puts there itself: its environment, the instruction files.
    if (o.payload.role !== 'user' || /^\s*(<|# AGENTS\.md instructions)/.test(text)) return [];
    return typed(text, at).map((s): Said => ({ ...s, twin: true }));
  }
  const e = codexEventOfEntry(o);
  if (e?.kind === 'user') return typed(e.text, at);
  return e?.kind === 'agent' && e.text.trim() ? [{ who: 'agent', text: e.text, at }] : [];
}

function piSaid(line: string): Said[] {
  const o = parse(line);
  const e = piEventOfEntry(o);
  if (!o || !e || e.kind === 'session' || !e.text.trim()) return [];
  return e.kind === 'user' ? typed(e.text, str(o.timestamp)) : [{ who: 'agent', text: e.text, at: str(o.timestamp) }];
}

/** Qwen Code writes Gemini's shape: `parts`, one of thinking marked `thought`. A record with a subtype is no prompt. */
function qwenSaid(line: string): Said[] {
  if (!line.includes('"user"') && !line.includes('"assistant"')) return [];
  const o = parse(line);
  if (!o || o.isSidechain === true || o.subtype !== undefined || (o.type !== 'user' && o.type !== 'assistant') || !isObj(o.message)) return [];
  if (o.type === 'user' && o.provenance !== undefined && o.provenance !== 'real_user') return [];
  const at = str(o.timestamp);
  const parts = Array.isArray(o.message.parts) ? o.message.parts : [];
  const words = parts.map(p => (isObj(p) && p.thought !== true && typeof p.text === 'string' ? p.text : '')).join('');
  if (o.type === 'user') return typed(words, at);
  return words.trim() ? [{ who: 'agent', text: words, at }] : [];
}

/** grok says when for the user's prompts alone, and in its text. */
function grokSaid(line: string): Said[] {
  const e = grokEventOf(line);
  if (e?.kind === 'prompt') return typed(e.text, null);
  return e?.kind === 'assistant' ? [{ who: 'agent', text: e.text, at: null }] : [];
}

function agySaid(line: string): Said[] {
  const step = agyStep(line);
  if (step?.kind === 'reply') return [{ who: 'agent', text: step.text, at: new Date(step.at).toISOString() }];
  if (step?.kind !== 'prompt') return [];
  const content = parse(line)?.content;
  if (typeof content !== 'string') return [];
  return typed(/<USER_REQUEST>\n?([\s\S]*?)\n?<\/USER_REQUEST>/.exec(content)?.[1] ?? content, new Date(step.at).toISOString());
}

/** A message of OpenCode's or Kilo's database: an answer's texts, between its tool calls, are one message each, as in a transcript. */
export function storedSaid(m: StoredMessage): Said[] {
  const at = m.at > 0 ? new Date(m.at).toISOString() : null;
  return m.role === 'user' ? typed(m.texts.join('\n'), at) : m.texts.map(text => ({ who: 'agent', text, at }));
}

/** The CLIs that write their sessions as files of lines. */
export type FileProvider = Exclude<SessionProvider, 'opencode' | 'kilo'>;
export const SAID: Record<FileProvider, (line: string) => Said[]> = {
  claude: claudeSaid, codex: codexSaid, pi: piSaid, 'qwen-code': qwenSaid, grok: grokSaid, antigravity: agySaid,
};

/** The agent Tars's own line names, at the start of the first prompt. */
export const agentNamedIn = (text: string): string | null => IDENTITY.exec(text)?.[1] ?? null;

// ---- what the ends of a file say ---------------------------------------------------------------------------------

export interface Meta {
  id: string;
  folder: string | null;
  /** The CLI's own title, as it is; masked when it is shown. */
  title: string | null;
  first: string | null;
  agentId: string | null;
  at: number;
}
/** The two ends of a file, as lines: its first ones, and its last ones from the end. */
export interface Ends { head: string[]; tail: string[]; whole: boolean }

/** What grok and the Antigravity CLI write before the user's words. */
const BEFORE_WORDS = /^\s*(?:<timestamp>[\s\S]*?<\/timestamp>\s*)?<(?:user_query|USER_REQUEST)>\s*/;

/** The first thing written to the agent, and who it says it is, from a file's first lines. */
function opening(provider: FileProvider, lines: string[]): { first: string | null; agentId: string | null } {
  let agentId: string | null = null;
  for (const line of lines) {
    const named = agentId ? null : /\[Tars: you are agent /.test(line) ? parse(line) : null;
    if (named) {
      const text = provider === 'codex' && isObj(named.payload) ? itemText(named.payload.content ?? (isObj(named.payload.item) ? named.payload.item.content : ''))
        : isObj(named.message) ? itemText(named.message.parts ?? named.message.content) : '';
      agentId = agentNamedIn(text.replace(BEFORE_WORDS, ''));
    }
    const [said] = SAID[provider](line).filter(s => s.who === 'you' || s.from);
    if (said) return { first: said.text.slice(0, FIRST_MAX), agentId };
  }
  return { first: null, agentId };
}

function lastTime(lines: string[]): number | null {
  for (let i = lines.length - 1; i >= 0; i--) {
    if (!lines[i].includes('"timestamp"') && !lines[i].includes('"created_at"')) continue;
    const o = parse(lines[i]);
    const at = o && timeOf(o);
    if (at) return at;
  }
  return null;
}

/** The title Claude Code or Qwen Code last wrote. */
function titleIn(lines: string[]): string | null {
  for (let i = lines.length - 1; i >= 0; i--) {
    if (!lines[i].includes('-title"') && !lines[i].includes('"custom_title"')) continue;
    const o = parse(lines[i]);
    const title = o?.type === 'custom-title' ? str(o.customTitle) ?? str(o.title) : o?.type === 'ai-title' ? str(o.aiTitle)
      : o?.subtype === 'custom_title' && isObj(o.systemPayload) ? str(o.systemPayload.customTitle) : null;
    if (title) return title;
  }
  return null;
}

/** What a file's two ends say of it; null when it is no conversation to list. `more`: its start says too little. */
export function metaOf(provider: FileProvider, file: string, ends: Ends, mtimeMs: number): { meta: Meta | null; more?: boolean } {
  const at = lastTime(ends.tail) ?? mtimeMs;
  if (provider === 'claude' || provider === 'qwen-code') {
    const name = path.basename(file, '.jsonl');
    // Before Claude Code gave subagents a folder, theirs were here.
    if (name.startsWith('agent-')) return { meta: null };
    let folder: string | null = null;
    for (const line of ends.head) {
      if (!line.includes('"cwd"')) continue;
      const o = parse(line);
      if (o?.isSidechain === true) return { meta: null };
      if (o && (folder = str(o.cwd))) break;
    }
    const { first, agentId } = opening(provider, ends.head);
    if (!folder) return { meta: null, more: !ends.whole };
    return { meta: { id: name, folder, title: titleIn(ends.tail) ?? titleIn(ends.head), first, agentId, at }, more: !first && !ends.whole };
  }
  if (provider === 'codex') {
    const head = ends.head.map(l => (l.includes('"session_meta"') ? parse(l) : null)).find(o => o?.type === 'session_meta');
    const p = isObj(head?.payload) ? head.payload : null;
    if (!p) return { meta: null, more: !ends.whole };
    // A one-shot run (exec) and a subagent are nobody's conversation.
    if (p.source !== undefined && p.source !== 'cli' && p.source !== 'vscode') return { meta: null };
    const id = str(p.id) ?? str(p.session_id);
    if (!id) return { meta: null };
    const { first, agentId } = opening('codex', ends.head);
    return { meta: { id, folder: str(p.cwd), title: null, first, agentId, at }, more: !first && !ends.whole };
  }
  if (provider === 'grok') {
    if (path.basename(file) === GROK_SUMMARY) return { meta: grokSummary(ends.head.join('\n'), at) };
    return { meta: { id: path.basename(file, '.jsonl'), folder: null, title: null, ...opening('grok', ends.head), at: mtimeMs } };
  }
  // <conversation>/.system_generated/logs/transcript.jsonl: its folder is nowhere in it.
  if (provider === 'antigravity') return { meta: { id: file.split(/[\\/]/).slice(-4)[0], folder: null, title: null, ...opening('antigravity', ends.head), at } };
  const head = parse(ends.head[0] ?? '');
  const id = head?.type === 'session' ? str(head.id) : null;
  if (!head || !id) return { meta: null };
  return { meta: { id, folder: str(head.cwd), title: null, first: opening('pi', ends.head).first, agentId: path.basename(path.dirname(file)), at } };
}

/** grok's own record of a session, in the folder it documents. */
export const GROK_SUMMARY = 'summary.json';

function grokSummary(text: string, at: number): Meta | null {
  const o = parse(text);
  const id = o && isObj(o.info) ? str(o.info.id) : null;
  if (!o || !id || !isObj(o.info) || o.hidden === true) return null;
  const updated = typeof o.updated_at === 'string' ? Date.parse(o.updated_at) : NaN;
  return { id, folder: str(o.info.cwd), title: str(o.generated_title) ?? str(o.session_summary), first: null, agentId: null, at: Number.isFinite(updated) ? updated : at };
}

/**
 * The folder a session ran in, from the start of its file, whole or not: the first `cwd` written as a key (a quote inside a
 * text is escaped). `null`: a one-shot run, a subagent's or a hidden session, which is nobody's conversation. `undefined`: not in this much.
 */
export function folderIn(provider: FileProvider, start: string): string | null | undefined {
  const cwd = /(?<!\\)"cwd":\s*("(?:[^"\\]|\\.)*")/.exec(start);
  if (!cwd) return undefined;
  if (provider === 'grok' && /"hidden":\s*true/.test(start)) return null;
  if (provider === 'codex') {
    const source = /(?<!\\)"source":\s*("(?:[^"\\]|\\.)*"|\{)/.exec(start)?.[1];
    if (source && source !== '"cli"' && source !== '"vscode"') return null;
  }
  try { return str(JSON.parse(cwd[1])); } catch { return undefined; }
}

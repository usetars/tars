import type { IPty } from 'node-pty';
import type { AgentProvider } from '../types';
import { stripAnsi } from '../utils/ansi';
import { screenText } from './terminal-mirror';

/**
 * Whether a CLI that has just started takes keys, read from what its terminal shows. What is typed before is lost,
 * and its sender was told it went in: until 3.0.0 every CLI without Claude Code's hooks counted as up the moment its
 * process ran (#862). agent-launch.ts asks here for the CLIs that say nothing better themselves.
 *
 * Its own module, so agent-pty.ts can tell it what each terminal prints without an import cycle.
 */

/** How long a TUI is given, from its first drawing, before it is taken to read. */
export const TUI_SETTLE_MS = 2_000;
/**
 * How long a field is looked for once the session has registered: one that reads otherwise (a new version, another
 * language) must not hold every message for the whole launch. Also how long a drawing that may be the login files'
 * is given (`by`, below).
 */
export const FIELD_WAIT_MS = 10_000;
/** The rows from the screen's last one with text among which the field is looked for: over it is the conversation. */
const FIELD_ROWS = 6;

/**
 * The field of the CLIs whose SessionStart hook comes before they read. Measured on Qwen Code 0.25.2 (2026-12-08):
 * typed before SessionStart or while its hooks ran, lost; once the field is drawn, about 80 ms after them, kept.
 * Gemini, which Qwen Code is a fork of, has the same field; its timing is assumed.
 */
const FIELDS: Partial<Record<AgentProvider, RegExp>> = { 'qwen-code': /Type your message/, gemini: /Type your message/ };

/**
 * The first drawing of the CLI each terminal runs; null while it has drawn nothing. `by` is who held the terminal: a
 * terminal opened for its CLI alone starts as the shell that reads the login files, and what those print is no sign
 * of the CLI. It still counts, later: a CLI that is itself a shell script never shows another name.
 */
type Drawing = { at: number; by: 'cli' | 'shell' };
const drawings = new WeakMap<object, Drawing | null>();
/** The terminals whose CLI has yet to be typed its launch task (typed-task.ts). */
const owedTask = new WeakSet<object>();

/** From now on this terminal's output is told to heardInTerminal. One never listened to keeps the rule it had. */
export function listenForDrawing(terminal: object): void {
  drawings.set(terminal, null);
}

/** Another CLI is launched in this terminal: what the one before drew says nothing of it. */
export function newCliIn(terminal: object): void {
  if (drawings.has(terminal)) drawings.set(terminal, null);
}

const OSC = /\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g;

/** Something to see, once the escapes are out: a Windows terminal opens with a chunk of escapes alone. */
function hasText(data: string): boolean {
  return /\S/.test(stripAnsi(data.replace(OSC, '')).replace(/[\x00-\x1f\x7f]/g, ''));
}

/** A chunk of this terminal's output; `holder` says who holds it, null at a shell's prompt. */
export function heardInTerminal(terminal: object, data: string, holder: () => Drawing['by'] | null): void {
  const drawing = drawings.get(terminal);
  if (drawing === undefined || drawing?.by === 'cli' || !hasText(data)) return;
  const by = holder();
  if (by && (by === 'cli' || !drawing)) drawings.set(terminal, { at: Date.now(), by });
}

/** Whether `settleMs` have passed since the CLI first drew: undefined for a terminal nobody listens to. */
export function screenSettled(terminal: object, settleMs = TUI_SETTLE_MS): boolean | undefined {
  const drawing = drawings.get(terminal);
  if (drawing === undefined) return undefined;
  return !!drawing && Date.now() - drawing.at >= (drawing.by === 'cli' ? settleMs : Math.max(settleMs, FIELD_WAIT_MS));
}

/** Whether this CLI is one whose field says it reads. */
export function hasField(provider: AgentProvider | undefined): boolean {
  return !!provider && !!FIELDS[provider];
}

/** Whether its field is on the screen; undefined with no mirror to read. */
export function fieldShown(terminal: IPty, provider: AgentProvider | undefined): boolean | undefined {
  const field = provider && FIELDS[provider];
  const screen = field && screenText(terminal);
  if (!field || screen === undefined) return undefined;
  return (screen || '').split('\n').filter((row) => row.trim()).slice(-FIELD_ROWS).some((row) => field.test(row));
}

/** The task this terminal's CLI starts on is still to be typed: nothing else goes in before it. */
export function oweLaunchTask(terminal: object): () => void {
  owedTask.add(terminal);
  return () => { owedTask.delete(terminal); };
}

export function launchTaskOwed(terminal: object): boolean {
  return owedTask.has(terminal);
}

import { execFileHeld } from '../core/held-exec';
import { priceFor } from './model-catalog';
import type { Pricing, UsageLine } from './transcript-usage';

/**
 * A grok session's tokens, from `grok usage <id>` (2.1.0, grok 2.0.21; its docs, 17-sessions.md:319-336, measured on
 * 2026-12-17 in the test sandbox). grok puts no token in its hooks, and documents no field of its session files: its own
 * command is the way it gives them, per turn and per model, as JSON.
 *
 * - Only `turns[]` is read: the `session` totals of a resumed or forked session carry what it inherited. Its `turns[]`
 *   holds the inherited turns too, with their own end: task-cost.ts takes a turn by when it ended. A sub-agent's turns
 *   are listed in its parent's, which bills the task that ran it.
 * - The same JSON is grok's own file, $GROK_HOME/agent-host/sessions/<id>/usage.json, written at each turn's end, with
 *   a `turnId` per turn: a reader needs no process (`readGrokUsage` runs `grok usage` for when it has no file).
 * - grok's `inputTokens` holds the cached part (`totalTokens` is input plus output, measured): Tars's counts keep the
 *   uncached input apart from the cached read, as Claude Code's do, so the cached and written parts are taken off it.
 * - No cost is read: none comes on a subscription (14-headless-mode.md:323). Tars prices the tokens from its catalogue,
 *   or says the price is unknown.
 */

/** A session id as grok makes them, and nothing else on its command line. */
export const GROK_SESSION_ID = /^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/;
/** `grok usage <id>` answers from local data (measured): a deadline that a slow disk passes and a hung grok does not. */
const USAGE_TIMEOUT_MS = 15_000;
/** Model names that would become keys of Object.prototype downstream. */
const UNSAFE = new Set(['__proto__', 'constructor', 'prototype']);

const tokens = (v: unknown): number | undefined => (typeof v === 'number' && Number.isInteger(v) && v >= 0 ? v : undefined);

/** The usage lines of `grok usage <id>`'s answer, one per model of each turn; null when it is not that answer. */
export function grokUsageLines(text: string, sessionId: string): UsageLine[] | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return null;
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
  const turns = (parsed as { turns?: unknown }).turns;
  if (!Array.isArray(turns)) return null;
  const lines: UsageLine[] = [];
  for (const turn of turns) {
    if (!turn || typeof turn !== 'object') continue;
    const { turnNumber, turnId, endedAt, modelUsage } = turn as { turnNumber?: unknown; turnId?: unknown; endedAt?: unknown; modelUsage?: unknown };
    // The turn's id where grok gives one (its usage.json): a sub-agent's turn is listed in its parent's session under
    // the parent's numbers, `1` beside the parent's own first turn (measured). Its number where it gives none (`grok usage`).
    // grok's own id for the turn alone, not the session's: a fork or a resume lists the turns it inherits again under
    // their same id (measured), and task-cost.ts counts a reply once by its key across every file (Tars-Backend-2).
    const turnKey = typeof turnId === 'string' && turnId ? turnId : `${sessionId}:${String(turnNumber ?? '')}`;
    if (!modelUsage || typeof modelUsage !== 'object' || Array.isArray(modelUsage)) continue;
    for (const model of Object.keys(modelUsage)) {
      if (!model || UNSAFE.has(model)) continue;
      const u = (modelUsage as Record<string, unknown>)[model];
      if (!u || typeof u !== 'object' || Array.isArray(u)) return null;
      const rawInput = tokens((u as Record<string, unknown>).inputTokens);
      const output = tokens((u as Record<string, unknown>).outputTokens);
      const cacheRead = tokens((u as Record<string, unknown>).cachedReadTokens);
      const cacheWrite = tokens((u as Record<string, unknown>).cacheCreationTokens);
      if (rawInput === undefined || output === undefined || cacheRead === undefined || cacheWrite === undefined) return null;
      const input = Math.max(0, rawInput - cacheRead - cacheWrite);
      if (input + output + cacheRead + cacheWrite === 0) continue;
      lines.push({
        key: `grok:${turnKey}:${model}`,
        model,
        timestamp: typeof endedAt === 'string' ? endedAt : null,
        counts: { input, output, cacheRead, cacheWrite, write1h: 0, write5m: 0, searches: 0 },
      });
    }
  }
  return lines;
}

/** `grok usage <sessionId>`, read; null when the id is not one, or grok fails, cannot start or does not answer in time. */
export function readGrokUsage(binaryPath: string, sessionId: string): Promise<UsageLine[] | null> {
  if (!GROK_SESSION_ID.test(sessionId)) return Promise.resolve(null);
  return new Promise((resolve) => {
    try {
      execFileHeld(binaryPath, ['usage', sessionId], { timeout: USAGE_TIMEOUT_MS, encoding: 'utf8', env: process.env }, (error, stdout) => {
        resolve(error ? null : grokUsageLines(String(stdout ?? ''), sessionId));
      });
    } catch {
      resolve(null);
    }
  });
}

/**
 * grok's replies at the catalogue's xAI price, or none: never Claude's family rate (transcript-usage.ts knownPricingFor)
 * when the catalogue does not list the model. grok reports no cache write, so a write is priced at the input's rate.
 */
export function grokPricing(model: string): Pricing | null {
  if (!model) return null;
  const live = priceFor(model, 'grok');
  if (!live || typeof live.input !== 'number' || typeof live.output !== 'number') return null;
  return { input: live.input, output: live.output, cacheRead: live.cache_read ?? live.input, cache5m: live.cache_write ?? live.input, cache1h: live.cache_write ?? live.input };
}

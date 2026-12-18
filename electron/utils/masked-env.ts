import { SECRET_MASK } from '../services/settings-secrets';

/**
 * An env as the window sees it and as a save writes it (the evening's rule of 18/12: no secret comes back to the window
 * in clear): an MCP server's (handlers/mcp-config-handlers.ts) and Claude Code's own (settings:get and settings:save).
 */

/** Each non-empty value, of any type, as the mask; an empty one as it is; every key as it is. */
export function maskEnv(env: unknown): Record<string, unknown> {
  if (!env || typeof env !== 'object' || Array.isArray(env)) return {};
  return Object.fromEntries(Object.entries(env as Record<string, unknown>).map(([key, value]) => [
    key, value === '' || value === null || value === undefined ? value : SECRET_MASK,
  ]));
}

/**
 * The env a save writes. A value sent as the mask is the one saved under that key, of any type; any other value is
 * written as sent, and a key not sent goes. Refused, naming the keys, nothing to write: the mask for a key with nothing
 * saved (written, the CLI would run with eight dots as its value), and a mask edited in part, two bullets in a row
 * (a dot deleted or a letter typed after it, which the field holds as the value: the Audit's I1 on #962).
 */
export function unmaskEnv(sent: unknown, stored: unknown): { env: Record<string, unknown> } | { error: string } {
  if (!sent || typeof sent !== 'object' || Array.isArray(sent)) return { env: {} };
  const saved = stored && typeof stored === 'object' && !Array.isArray(stored) ? stored as Record<string, unknown> : {};
  const entries = Object.entries(sent as Record<string, unknown>);
  const isSaved = (value: unknown) => value !== undefined && value !== null && value !== '';
  const retype = entries
    .filter(([key, value]) => typeof value === 'string' && (value === SECRET_MASK ? !isSaved(saved[key]) : value.includes('\u2022\u2022')))
    .map(([key]) => key);
  if (retype.length > 0) {
    return { error: `Not saved: type the value of ${retype.join(', ')} again. A value Tars shows hidden is kept only as it is, under the key it was saved under.` };
  }
  return { env: Object.fromEntries(entries.map(([key, value]) => [key, value === SECRET_MASK ? saved[key] : value])) };
}

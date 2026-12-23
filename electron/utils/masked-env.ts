import { SECRET_MASK } from '../services/settings-secrets';

/**
 * An env and a server's arguments as the window sees them and as a save writes them (the evening's rule of 18/12: no
 * secret comes back to the window in clear): an MCP server's env and args (handlers/mcp-config-handlers.ts) and Claude
 * Code's own env (settings:get and settings:save).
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

/**
 * A server's arguments as the window sees them: the value after a secret flag (key, token, secret, password, any case;
 * `--name`, `-name` or Windows' `/name`) and the value of a secret NAME=value, or of a flag written `/name:value`, are
 * the mask; an empty value and every other argument stay as they are.
 */
export function maskArgs(args: unknown): unknown[] {
  if (!Array.isArray(args)) return [];
  const out = [...args];
  for (const slot of secretArgSlots(out)) {
    if (slot.value === '' || slot.value === null || slot.value === undefined) continue;
    if (slot.kind === 'flag') out[slot.valueIndex] = SECRET_MASK;
    else out[slot.index] = `${slot.prefix}${SECRET_MASK}`;
  }
  return out;
}

/**
 * The args a save writes: a mask sent back is the value saved under that flag (or NAME=value), of any type, matched by
 * name and occurrence; any other value is written as sent. Refused, naming the arguments, nothing to write: a mask for
 * an argument with nothing saved, and a mask edited in part (two bullets in a row, a letter typed after them), as for env.
 */
export function unmaskArgs(sent: unknown, stored: unknown): { args: unknown[] } | { error: string } {
  if (!Array.isArray(sent)) return { args: [] };
  const saved = savedSecretArgs(stored);
  const out = [...sent];
  const seen = new Map<string, number>();
  const retype = new Set<string>();
  const missing = new Set<string>();
  for (const slot of secretArgSlots(sent)) {
    const ordinal = seen.get(slot.key) ?? 0;
    seen.set(slot.key, ordinal + 1);
    const value = slot.value;
    if (value === '' || value === null || value === undefined) continue;
    if (value === SECRET_MASK) {
      const kept = saved.get(slot.key)?.[ordinal];
      if (kept === undefined || kept === null || kept === '') missing.add(slot.label);
      else if (slot.kind === 'flag') out[slot.valueIndex] = kept;
      else out[slot.index] = `${slot.prefix}${String(kept)}`;
    } else if (typeof value === 'string' && value.includes('\u2022\u2022')) {
      retype.add(slot.label);
    }
  }
  const refused = [...retype, ...missing];
  if (refused.length > 0) {
    return { error: `Not saved: type the value of ${refused.join(', ')} again. A value Tars shows hidden is kept only as it is, under the argument it was saved under.` };
  }
  return { args: out };
}

type SecretArgSlot =
  | { kind: 'flag'; key: string; label: string; index: number; valueIndex: number; value: unknown }
  | { kind: 'kv'; key: string; label: string; index: number; prefix: string; value: string };

/**
 * Whole words that hold one of the four and name no secret. A list of what is left alone, never of what is masked: a
 * spelling nobody listed (`--apikey`, `--commonKey`) is masked, and a mask too many costs a display, not a value.
 */
const LOOK_ALIKES = /(?<![a-z])(?:monkeys?|donkeys?|turkeys?|hotkeys?|keyboards?|keymaps?|keyspaces?|keywords?|tokeni[sz](?:e|ers?|ation)|secretar(?:y|ies|iat))(?![a-z])/gi;

function isSecretArgName(name: string): boolean {
  return /key|token|secret|password/i.test(name.replace(LOOK_ALIKES, ' '));
}

/** `/name` alone is one of Windows' flags; a second separator makes it a path. */
function isFlag(arg: string): boolean {
  return arg.startsWith('-') || /^\/[A-Za-z][\w-]*$/.test(arg);
}

/**
 * Whether what follows a secret flag is the next flag, the secret flag having no value: `--name`, one letter (`-v`),
 * `/verbose` in lowercase, or one dash and a secret name (`-password`), whose own value is then the one to mask.
 * Anything else that begins with a dash or a slash is a value, as a generated token may.
 */
function isNextFlag(arg: unknown): boolean {
  if (typeof arg !== 'string') return false;
  if (/^(?:--[A-Za-z][\w-]*|-[A-Za-z]|\/[a-z]+(?:-[a-z]+)*)(?:[:=][\s\S]*)?$/.test(arg)) return true;
  return /^-[a-z]+(?:[-_][a-z]+)*(?:[:=][\s\S]*)?$/.test(arg) && isSecretArgName(arg.split(/[:=]/, 1)[0]);
}

function argKey(name: string): string {
  return name.replace(/^[-/]+/, '').toLowerCase();
}

function secretArgSlots(args: unknown): SecretArgSlot[] {
  const slots: SecretArgSlot[] = [];
  if (!Array.isArray(args)) return slots;
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (typeof arg !== 'string') continue;
    const named = /^((?:--?|\/)[A-Za-z][\w.-]*)([:=])([\s\S]*)$/.exec(arg) ?? /^([^=]+)(=)([\s\S]*)$/.exec(arg);
    if (named) {
      const [, name, separator, value] = named;
      if (isSecretArgName(name)) {
        slots.push({ kind: 'kv', key: argKey(name), label: name, index: i, prefix: `${name}${separator}`, value });
      }
      continue;
    }
    if (!isFlag(arg) || !isSecretArgName(arg) || i + 1 >= args.length || isNextFlag(args[i + 1])) continue;
    slots.push({ kind: 'flag', key: argKey(arg), label: arg, index: i, valueIndex: i + 1, value: args[i + 1] });
    i++;
  }
  return slots;
}

function savedSecretArgs(stored: unknown): Map<string, unknown[]> {
  const saved = new Map<string, unknown[]>();
  for (const slot of secretArgSlots(stored)) {
    const values = saved.get(slot.key) ?? [];
    values.push(slot.value);
    saved.set(slot.key, values);
  }
  return saved;
}

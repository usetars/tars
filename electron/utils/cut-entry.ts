import { parse as parseToml } from 'smol-toml';
import { HEADER } from './toml-tables';

/**
 * One entry cut out of the text of a person's settings file, every other byte left as it is: spacing, key order,
 * comments, line ends. Reading the file and writing it again whole (utils/mcp-json.ts) keeps what it says, not how it
 * is written.
 *
 * Both take a text that parses, and both work on its text alone: the caller parses what they return and compares it
 * with what it meant to get (services/dead-mcp-servers.ts), so a text they read wrong is never written.
 */

const pastSpace = (text: string, i: number): number => {
  while (i < text.length && /\s/.test(text[i])) i++;
  return i;
};

/** Past the closing quote of the string whose opening quote is at `i`. */
function pastString(text: string, i: number): number {
  let j = i + 1;
  while (j < text.length && text[j] !== '"') j += text[j] === '\\' ? 2 : 1;
  return j + 1;
}

/** Past the JSON value that starts at `i`. */
function pastValue(text: string, i: number): number {
  if (text[i] === '"') return pastString(text, i);
  if (text[i] !== '{' && text[i] !== '[') {
    while (i < text.length && !/[\s,}\]]/.test(text[i])) i++;
    return i;
  }
  let depth = 0;
  while (i < text.length) {
    const c = text[i];
    if (c === '"') { i = pastString(text, i); continue; }
    if (c === '{' || c === '[') depth++;
    if ((c === '}' || c === ']') && --depth === 0) return i + 1;
    i++;
  }
  return i;
}

type Member = { key: string; start: number; value: number; end: number };

/** The members of the JSON object whose `{` is at `open`, and where each one is. */
function membersOf(text: string, open: number): Member[] {
  const members: Member[] = [];
  let i = pastSpace(text, open + 1);
  while (text[i] === '"') {
    const keyEnd = pastString(text, i);
    const value = pastSpace(text, pastSpace(text, keyEnd) + 1);
    const end = pastValue(text, value);
    members.push({ key: JSON.parse(text.slice(i, keyEnd)) as string, start: i, value, end });
    i = pastSpace(text, end);
    if (text[i] !== ',') break;
    i = pastSpace(text, i + 1);
  }
  return members;
}

/** `text` without the member `name` of its object `parent` (a key of the file, or the file itself with none). */
export function withoutJsonMember(text: string, parent: string | undefined, name: string): string {
  let open = pastSpace(text, 0);
  if (text[open] !== '{') return text;
  if (parent !== undefined) {
    const holder = membersOf(text, open).find(m => m.key === parent);
    if (!holder || text[holder.value] !== '{') return text;
    open = holder.value;
  }
  const members = membersOf(text, open);
  const n = members.findIndex(m => m.key === name);
  if (n === -1) return text;
  if (n < members.length - 1) return text.slice(0, members[n].start) + text.slice(members[n + 1].start);
  if (n > 0) return text.slice(0, members[n - 1].end) + text.slice(members[n].end);
  return text.slice(0, open + 1) + text.slice(pastValue(text, open) - 1);
}

/** Whether a TOML header line opens the table `[parent.name]`, or one inside it, however its keys are quoted. */
function opensTable(line: string, parent: string, name: string): boolean {
  if (!line.includes(name)) return false;
  let header: unknown;
  // Split at \n, a line of a file with Windows line ends keeps its \r, which TOML refuses alone.
  try { header = parseToml(line.replace(/\r$/, '')); } catch { return false; }
  const own = (value: unknown, key: string): unknown =>
    (value && typeof value === 'object' && !Array.isArray(value) && Object.prototype.hasOwnProperty.call(value, key)
      ? (value as Record<string, unknown>)[key] : undefined);
  return own(own(header, parent), name) !== undefined;
}

/**
 * `text` without the table `[parent.name]` and the tables inside it: an `[….env]` left alone is a server with nothing
 * to run, on which codex refuses its whole config. The blank lines and comments after its last key stay: they belong
 * to what follows.
 */
export function withoutTomlTable(text: string, parent: string, name: string): string {
  const out: string[] = [];
  // While inside the table: the blank lines and comments since its last key.
  let since: string[] | undefined;
  for (const line of text.split('\n')) {
    if (HEADER.test(line)) {
      if (since) out.push(...since);
      since = opensTable(line, parent, name) ? [] : undefined;
      if (!since) out.push(line);
    } else if (!since) out.push(line);
    else if (/^\s*(#.*)?\r?$/.test(line)) since.push(line);
    else since = [];
  }
  // Cut from the end of a file with no final newline: the line before keeps its own.
  if (since) out.push(...(since.length ? since : ['']));
  return out.join('\n');
}

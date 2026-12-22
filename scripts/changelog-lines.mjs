/**
 * Pending changelog lines: one file per pull request under changelog/next/.
 *
 * Each file is plain text, one user-visible change per line, with no title
 * and no list mark. The module reads and checks the folder, renders a new
 * entry at the top of src/data/changelog.ts without touching existing entries,
 * and removes only files whose bytes are still the ones that were gathered.
 */

import { readFileSync, readdirSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

/** The longest line in src/data/changelog.ts when this check was written. */
export const MAX_LINE_LENGTH = 1273;

const DASH = /[\u2013\u2014]/;
const CONTROL = /[\u0000-\u001F\u007F-\u009F]/;
const HIDDEN = /[\u00AD\u200B-\u200F\u202A-\u202E\u2060-\u206F\u2028\u2029\uFEFF]/;
const TITLE = /^\s{0,3}#{1,6}(?:\s|$)/;
const LIST = /^\s*(?:[-*+]|\d+[.)])\s+/;

export class ChangelogError extends Error {
  constructor(message) {
    super(message);
    this.name = 'ChangelogError';
  }
}

/** Plain code-point order, independent of the machine's locale. */
export function compareCodePoints(a, b) {
  const left = Array.from(a);
  const right = Array.from(b);
  const count = Math.min(left.length, right.length);
  for (let i = 0; i < count; i++) {
    const x = left[i].codePointAt(0);
    const y = right[i].codePointAt(0);
    if (x !== y) return x < y ? -1 : 1;
  }
  return left.length - right.length;
}

/** Returns why a pending line is refused, or null when it is valid. */
export function checkLine(line) {
  if (typeof line !== 'string') return 'is not text';
  if (line.trim() === '') return 'is empty';
  if (line.length > MAX_LINE_LENGTH) return `is longer than ${MAX_LINE_LENGTH} characters`;
  if (DASH.test(line)) return 'holds an em or en dash';
  if (CONTROL.test(line)) return 'holds a control character';
  if (HIDDEN.test(line)) return 'holds a hidden character';
  if (TITLE.test(line)) return 'starts with a title';
  if (LIST.test(line)) return 'starts with a list mark';
  return null;
}

/** The pending line files under root/changelog/next/, sorted by code point. */
export function pendingChangelogFiles(root) {
  const dir = join(root, 'changelog', 'next');
  let entries;
  try {
    entries = readdirSync(dir, { withFileTypes: true });
  } catch (err) {
    if (err?.code === 'ENOENT') return [];
    throw new ChangelogError(`changelog/next/ cannot be read: ${err.message}`);
  }
  return entries
    .filter(entry => entry.isFile() && entry.name.endsWith('.md'))
    .map(entry => entry.name)
    .sort(compareCodePoints);
}

/**
 * Reads and checks every pending line. Nothing is written, and the first bad
 * file is named in the error.
 */
export function readPendingChangelog(root) {
  const dir = join(root, 'changelog', 'next');
  const names = pendingChangelogFiles(root);
  const files = [];
  const lines = [];
  for (const name of names) {
    const rel = `changelog/next/${name}`;
    let raw;
    try {
      raw = readFileSync(join(dir, name), 'utf8');
    } catch (err) {
      throw new ChangelogError(`${rel} cannot be read: ${err.message}`);
    }
    const fileLines = raw.split(/\r?\n/);
    if (fileLines.at(-1) === '') fileLines.pop();
    if (fileLines.length === 0 || fileLines.every(line => line.trim() === '')) {
      throw new ChangelogError(`${rel} is empty`);
    }
    const checked = [];
    for (let i = 0; i < fileLines.length; i++) {
      const problem = checkLine(fileLines[i]);
      if (problem) throw new ChangelogError(`${rel}:${i + 1} ${problem}`);
      checked.push(fileLines[i]);
    }
    checked.sort(compareCodePoints);
    files.push({ name, rel, raw, lines: checked });
    lines.push(...checked);
  }
  return { files, lines };
}

/** The same checks as gathering, without writing or removing anything. */
export function checkPendingChangelog(root) {
  return readPendingChangelog(root);
}

/** Escapes a line for a single-quoted TypeScript string without changing its value. */
export function escapeForSingleQuoted(text) {
  return text
    .replace(/\\/g, '\\\\')
    .replace(/'/g, "\\'")
    .replace(/"/g, '\\"');
}

/**
 * Inserts a version's entry at the top of CHANGELOG, leaving every existing
 * character of the file untouched. Refuses a version already present.
 */
export function insertChangelogEntry(source, { version, date, lines }) {
  if (!/^\d+\.\d+\.\d+$/.test(version)) throw new ChangelogError(`invalid version "${version}"`);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) throw new ChangelogError(`invalid date "${date}"`);
  if (!Array.isArray(lines) || lines.length === 0) throw new ChangelogError('a changelog entry needs at least one line');
  for (const line of lines) {
    const problem = checkLine(line);
    if (problem) throw new ChangelogError(`a changelog line ${problem}`);
  }

  const marker = 'export const CHANGELOG: Release[] = [';
  const markerAt = source.indexOf(marker);
  if (markerAt === -1) throw new ChangelogError('src/data/changelog.ts has no CHANGELOG array');
  const newlineAt = source.indexOf('\n', markerAt);
  if (newlineAt === -1) throw new ChangelogError('src/data/changelog.ts has no CHANGELOG entries');
  const afterOpen = newlineAt + 1;
  const arrayText = source.slice(markerAt);

  const versionAt = new RegExp(`\\bversion:\\s*['"]${version.replace(/\./g, '\\.')}['"]`).test(arrayText);
  if (versionAt) throw new ChangelogError(`version ${version} already exists in src/data/changelog.ts`);

  const firstId = /\bid:\s*(\d+)/.exec(arrayText);
  const id = firstId ? Number(firstId[1]) + 1 : 1;
  const updates = lines.map(line => `      '${escapeForSingleQuoted(line)}',`).join('\n');
  const entry = [
    '  {',
    `    id: ${id},`,
    `    version: '${escapeForSingleQuoted(version)}',`,
    `    date: '${escapeForSingleQuoted(date)}',`,
    '    updates: [',
    updates,
    '    ],',
    '  },',
    '',
  ].join('\n');
  return source.slice(0, afterOpen) + entry + source.slice(afterOpen);
}

/** Refuses a release while a line file is still waiting in changelog/next/. */
export function assertNoPendingChangelog(root) {
  const pending = pendingChangelogFiles(root);
  if (pending.length === 0) return;
  const names = pending.map(name => `changelog/next/${name}`).join(', ');
  throw new ChangelogError(
    `changelog/next/ still holds a line's file (${names}); run npm run changelog:gather -- <version> <date> before releasing`,
  );
}

/**
 * Validates every pending file, writes one entry, then removes only the files
 * whose bytes still match what was read. A file added or changed meanwhile
 * stays in place, so no line can be lost between reading and removing.
 */
export function gatherChangelog({ root, version, date, hooks = {} }) {
  const pending = readPendingChangelog(root);
  if (pending.lines.length === 0) throw new ChangelogError('changelog/next/ holds no line file');

  const changelogPath = join(root, 'src', 'data', 'changelog.ts');
  let source;
  try {
    source = readFileSync(changelogPath, 'utf8');
  } catch (err) {
    throw new ChangelogError(`src/data/changelog.ts cannot be read: ${err.message}`);
  }
  const nextSource = insertChangelogEntry(source, { version, date, lines: pending.lines });
  writeFileSync(changelogPath, nextSource, 'utf8');
  hooks.afterWrite?.();

  const dir = join(root, 'changelog', 'next');
  const removed = [];
  const kept = [];
  for (const file of pending.files) {
    const abs = join(dir, file.name);
    let now;
    try {
      now = readFileSync(abs, 'utf8');
    } catch {
      kept.push(file.name);
      continue;
    }
    if (now !== file.raw) {
      kept.push(file.name);
      continue;
    }
    try {
      unlinkSync(abs);
      removed.push(file.name);
    } catch {
      kept.push(file.name);
    }
  }

  return {
    written: changelogPath,
    lines: pending.lines,
    removed,
    kept,
    remaining: pendingChangelogFiles(root),
  };
}

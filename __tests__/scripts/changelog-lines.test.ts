import { describe, it, expect, afterAll } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import * as vm from 'node:vm';
import * as ts from 'typescript';
import {
  MAX_LINE_LENGTH,
  assertNoPendingChangelog,
  checkLine,
  compareCodePoints,
  gatherChangelog,
} from '../../scripts/changelog-lines.mjs';

/**
 * Pending changelog lines, one file per change under `changelog/next/`.
 *
 * How this can fail, written before the code (2026-12-22):
 * 1. An apostrophe, a backslash, a backtick with `${` or a double quote breaks
 *    the generated TypeScript, or is changed when the file is loaded as code.
 * 2. Two files are ordered differently on another machine, or lines inside one
 *    file are not in plain code-point order.
 * 3. An empty file is gathered, or writes an entry.
 * 4. A malformed line is gathered, or a failed gather writes anything.
 * 5. An existing released entry is changed by inserting the next one.
 * 6. A file added or changed between reading and removing is deleted, losing a
 *    line that was never written into the changelog.
 * 7. Windows line endings leave a carriage return in the entry.
 * 8. A release goes ahead while `changelog/next/` still holds a line file.
 * 9. A line longer than the current maximum, or one with an em or en dash, a
 *    control character or a hidden character, passes the check.
 */

const BASE = `export interface Release {
  id: number;
  version: string;
  date: string;
  updates: string[];
}

export const CHANGELOG: Release[] = [
  {
    id: 67,
    version: '2.1.2',
    date: '2026-12-21',
    updates: [
      'Existing line with an apostrophe: it\\'s here.',
    ],
  },
];
`;

const made: string[] = [];

afterAll(() => {
  for (const dir of made) fs.rmSync(dir, { recursive: true, force: true });
});

function project(files: Record<string, string>): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'tars-changelog-lines-'));
  made.push(root);
  fs.mkdirSync(path.join(root, 'src', 'data'), { recursive: true });
  fs.mkdirSync(path.join(root, 'changelog', 'next'), { recursive: true });
  fs.writeFileSync(path.join(root, 'src', 'data', 'changelog.ts'), BASE);
  for (const [name, content] of Object.entries(files)) {
    fs.writeFileSync(path.join(root, 'changelog', 'next', name), content);
  }
  return root;
}

function loadChangelog(source: string): Array<{ id: number; version: string; date: string; updates: string[] }> {
  const { outputText } = ts.transpileModule(source, {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 },
  });
  const compiled = { exports: {} as { CHANGELOG: Array<{ id: number; version: string; date: string; updates: string[] }> } };
  vm.runInNewContext(outputText, { module: compiled, exports: compiled.exports }, { filename: 'changelog.ts' });
  return compiled.exports.CHANGELOG;
}

const changelogOf = (root: string) => fs.readFileSync(path.join(root, 'src', 'data', 'changelog.ts'), 'utf8');

describe('changelog lines', () => {
  it('1. keeps an apostrophe, a backslash, a backtick with ${ and a double quote when loaded as code', () => {
    const lines = [
      "An agent's change",
      'A path C:\\Users\\tars\\file',
      'A literal `${process.exit(1)}` stays text',
      'He said "ready" and it stayed ready',
    ];
    const root = project({ 'bac-1064-special.md': `${lines.join('\n')}\n` });

    gatherChangelog({ root, version: '2.2.0', date: '2026-12-22' });

    const [entry] = loadChangelog(changelogOf(root));
    expect(entry.version).toBe('2.2.0');
    expect(entry.date).toBe('2026-12-22');
    expect(entry.updates).toEqual([...lines].sort(compareCodePoints));
  });

  it('2. sorts files by name and lines by code point, whatever order the filesystem returns', () => {
    const root = project({
      'z.md': 'z line\nA line\n',
      'a.md': 'alpha\n',
      'B.md': 'B line\n',
    });

    gatherChangelog({ root, version: '2.2.0', date: '2026-12-22' });

    expect(loadChangelog(changelogOf(root))[0].updates).toEqual(['B line', 'alpha', 'A line', 'z line']);
  });

  it('3. refuses an empty file and writes nothing', () => {
    const root = project({ 'bac-1064-empty.md': '' });

    expect(() => gatherChangelog({ root, version: '2.2.0', date: '2026-12-22' })).toThrow(/bac-1064-empty\.md/);
    expect(changelogOf(root)).toBe(BASE);
  });

  it('4. refuses a malformed file and writes nothing', () => {
    const root = project({ 'bac-1064-malformed.md': '# A title is not a line\n' });

    expect(() => gatherChangelog({ root, version: '2.2.0', date: '2026-12-22' })).toThrow(/bac-1064-malformed\.md/);
    expect(changelogOf(root)).toBe(BASE);
  });

  it('5. never edits an entry already in the changelog', () => {
    const before = loadChangelog(BASE)[0];
    const root = project({ 'bac-1064-next.md': 'A new line.\n' });

    gatherChangelog({ root, version: '2.2.0', date: '2026-12-22' });

    const after = loadChangelog(changelogOf(root));
    expect(after[0].id).toBe(68);
    expect(after[1]).toEqual(before);
    expect(changelogOf(root).slice(changelogOf(root).indexOf("  {\n    id: 67")))
      .toBe(BASE.slice(BASE.indexOf("  {\n    id: 67")));
  });

  it('6. keeps a file added or changed between reading and removing, so no line is lost', () => {
    const root = project({ 'a.md': 'first\n' });

    const result = gatherChangelog({
      root,
      version: '2.2.0',
      date: '2026-12-22',
      hooks: {
        afterWrite: () => {
          fs.writeFileSync(path.join(root, 'changelog', 'next', 'late.md'), 'late line\n');
          fs.writeFileSync(path.join(root, 'changelog', 'next', 'a.md'), 'changed after read\n');
        },
      },
    });

    expect(result.remaining).toEqual(['a.md', 'late.md']);
    expect(fs.readFileSync(path.join(root, 'changelog', 'next', 'a.md'), 'utf8')).toBe('changed after read\n');
    expect(fs.readFileSync(path.join(root, 'changelog', 'next', 'late.md'), 'utf8')).toBe('late line\n');
    expect(loadChangelog(changelogOf(root))[0].updates).toEqual(['first']);
  });

  it('7. strips Windows line endings before writing the entry', () => {
    const root = project({ 'bac-1064-windows.md': 'First line\r\nSecond line\r\n' });

    gatherChangelog({ root, version: '2.2.0', date: '2026-12-22' });

    const [entry] = loadChangelog(changelogOf(root));
    expect(entry.updates).toEqual(['First line', 'Second line']);
    expect(changelogOf(root)).not.toContain('\r');
  });

  it('8. refuses a release while a line file is left behind', () => {
    const root = project({ 'bac-1064-left.md': 'A line left for the release.\n' });

    expect(() => assertNoPendingChangelog(root)).toThrow(/changelog\/next\/.*bac-1064-left\.md.*changelog:gather/s);
  });

  it('9. refuses a line that is too long, has a dash, a control or a hidden character', () => {
    const em = String.fromCharCode(0x2014);
    const en = String.fromCharCode(0x2013);
    const control = String.fromCharCode(7);
    const hidden = String.fromCharCode(0x200b);

    expect(checkLine('a'.repeat(MAX_LINE_LENGTH))).toBeNull();
    expect(checkLine('a'.repeat(MAX_LINE_LENGTH + 1))).toMatch(/longer/);
    expect(checkLine(`a ${em} b`)).toMatch(/dash/);
    expect(checkLine(`a ${en} b`)).toMatch(/dash/);
    expect(checkLine(`a${control}b`)).toMatch(/control/);
    expect(checkLine(`a${hidden}b`)).toMatch(/hidden/);
  });

  it('10. every npm run command in the changelog docs exists in package.json', () => {
    const root = path.resolve(__dirname, '../..');
    const scripts = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8')).scripts as Record<string, string>;
    const lines = ['AGENTS.md', 'OPERATIONS.md'].flatMap(file =>
      fs.readFileSync(path.join(root, file), 'utf8').split('\n').filter(line => /changelog/i.test(line)),
    );
    const commands = new Set<string>();
    for (const line of lines) {
      for (const match of line.matchAll(/npm run ([a-z0-9:_-]+)/g)) commands.add(match[1]);
    }

    expect([...commands]).toEqual(expect.arrayContaining(['changelog:gather', 'check:changelog']));
    for (const command of commands) expect(scripts[command], command).toBeDefined();
  });
});

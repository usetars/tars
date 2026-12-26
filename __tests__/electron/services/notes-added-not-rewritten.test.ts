import { describe, it, expect, beforeEach, afterAll } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { writeMemory } from '../../../electron/services/memory-hub';

/**
 * A note an agent keeps (memory_write) is added at the end of the file: what the file held is never written again.
 *
 * The project's notes are Claude Code's own files (~/.claude/projects/<project>/memory), and the vault is the person's.
 *
 * Every way it can fail, written before the code (26/12):
 * 1. The file is read as UTF-8 and written back whole: every byte that is not UTF-8 (a file saved in Latin-1) comes
 *    back as U+FFFD. The same rewrite loses what another program adds between the read and the write, and leaves the
 *    file cut when the disk is full; the bytes are the witness of all three.
 * 2. The note runs into the line before it, in a file without a final newline, or stands without its blank line.
 * 3. A new file starts with blank lines.
 *
 * In the throwaway home of the suite (setup/home-isolation.ts).
 */

const vault = path.join(os.homedir(), 'My vault');
const PROJECT = '/Users/someone/notes-added';
const add = async (target: 'project' | 'obsidian', content: string) => {
  const [result] = await writeMemory({ content, targets: [target], projectPath: PROJECT, settings: { obsidianVaultPaths: [vault] }, file: 'kept.md' });
  expect(result).toMatchObject({ target, success: true });
  return result.path!;
};
const clean = () => { for (const dir of [vault, path.join(os.homedir(), '.claude')]) fs.rmSync(dir, { recursive: true, force: true }); };

beforeEach(() => { clean(); fs.mkdirSync(vault, { recursive: true }); });
afterAll(clean);

describe.each(['project', 'obsidian'] as const)('a note added to the %s file', (target) => {
  it('1. leaves every byte the file held', async () => {
    const file = await add(target, 'first');
    const held = Buffer.from([0x63, 0x61, 0x66, 0xe9, 0x0a]); // "café" and a newline, in Latin-1
    fs.writeFileSync(file, held);
    await add(target, 'second');
    expect(fs.readFileSync(file).subarray(0, held.length)).toEqual(held);
    expect(fs.readFileSync(file, 'latin1')).toBe('caf\u00e9\n\nsecond\n');
  });

  it.each([
    ['no final newline', '# Mine', '# Mine\n\nsecond\n'],
    ['a final newline', '# Mine\n', '# Mine\n\nsecond\n'],
    ['a blank line at its end', '# Mine\n\n', '# Mine\n\nsecond\n'],
    ['Windows line ends', '# Mine\r\n\r\n', '# Mine\r\n\r\nsecond\n'],
  ])('2. stands after one blank line, in a file with %s', async (_what, held, then) => {
    const file = await add(target, 'first');
    fs.writeFileSync(file, held);
    await add(target, 'second');
    expect(fs.readFileSync(file, 'utf-8')).toBe(then);
  });

  it('3. starts a file that is not there', async () => {
    expect(fs.readFileSync(await add(target, '  first \n'), 'utf-8')).toBe('first\n');
  });
});

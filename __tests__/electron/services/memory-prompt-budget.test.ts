import { describe, it, expect, beforeEach, vi } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

/**
 * The project's memory as it travels in the command line of a CLI with no SessionStart hook (codex, gemini, grok,
 * opencode, pi, qwen-code, agy). B1 of 18/12 (Tars-QA-2, reports/canary-backend8-500-1812.md): every `.md` of the
 * memory folder went in, each cut at 4000 characters and nothing cut in total; 1077 files made 2.6 MB, past macOS's
 * ARG_MAX, and every start of a codex agent with a task answered a bare 500.
 *
 * How it fails, written before the code (2026-12-18):
 *  B1. 300 files of 4000 characters: the block is not bounded, over the budget (1.2 MB before).
 *  B2. MEMORY.md, the index, is left out or cut short (under its own 4000) to make room for the other files.
 *  B3. Files are left out with nothing to say so: no line with how many, and the folder that holds them.
 *  B4. The recent activity, Hermes's files or the backends' line are pushed out by the project's files.
 *  B5. The block a claude agent's hook gets (/api/memory/context, assembleDigest with no budget) changes: it is
 *      Claude Code's own context, not a command line, and keeps every file.
 *  B6. Everything that must stay is already over the budget (a long MEMORY.md and Hermes's two files): the block
 *      still goes over it.
 *  B7. A small memory is changed: under the budget, the block is what it was, every file whole.
 *  B8. No memory at all gives a wrapper with nothing in it.
 *  B9. The budget does not fit Windows: a worker's guide, the header, the block at its largest and an 8000
 *      character task go over the 32766 characters CreateProcess takes (checked in multi-cli-guide.test.ts T4,
 *      which now types the block at PROMPT_MEMORY_MAX_CHARS).
 */

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'tars-memory-budget-'));
const fakeHome = path.join(tmp, 'home');

vi.mock('../../../electron/constants', () => ({ DATA_DIR: path.join(tmp, 'tars') }));
vi.mock('os', async (importOriginal) => {
  const actual = await importOriginal<typeof import('os')>();
  return { ...actual, default: { ...actual, homedir: () => fakeHome }, homedir: () => fakeHome };
});
const hermesMock = {
  HERMES_MEMORY_FILES: ['MEMORY.md', 'USER.md'],
  fetchHermesMemoryFile: vi.fn(),
  fetchHermesMemoryFiles: vi.fn(),
  searchHermesSessions: vi.fn(),
  fetchHermesMemoryState: vi.fn(),
};
vi.mock('../../../electron/services/hermes-client', () => hermesMock);
vi.mock('../../../electron/services/mcp-http-client', () => ({ probeMcpEndpoint: vi.fn(), callMcpTool: vi.fn(), listMcpTools: vi.fn() }));

const hub = await import('../../../electron/services/memory-hub');

const PROJECT = '/Users/someone/big';
const memoryDir = path.join(fakeHome, '.claude', 'projects', PROJECT.replace(/[^a-zA-Z0-9]/g, '-'), 'memory');
const settings = { memoryHonchoEnabled: true, memoryHonchoMcpUrl: 'https://mcp.honcho.dev', memoryHonchoApiKey: 'k' };
const hermes = { mode: 'remote' as const, url: 'http://gateway.local:9119' };

const write = (name: string, content: string) => fs.writeFileSync(path.join(memoryDir, name), content);
/** n files of 4000 characters each, named so they sort after MEMORY.md, each with its own marker. */
const many = (n: number) => { for (let i = 0; i < n; i++) write(`note_${String(i).padStart(4, '0')}.md`, `NOTE-${i}-`.padEnd(4000, 'x')); };
const block = () => hub.promptMemoryBlock({ projectPath: PROJECT, settings, hermes });

beforeEach(() => {
  fs.rmSync(fakeHome, { recursive: true, force: true });
  fs.rmSync(path.join(tmp, 'tars'), { recursive: true, force: true });
  fs.mkdirSync(memoryDir, { recursive: true });
  hermesMock.fetchHermesMemoryFile.mockImplementation(async (_c: unknown, name: string) =>
    ({ success: true, file: name === 'MEMORY.md' ? { name, content: 'HERMES-GATEWAY-NOTE' } : null }));
});

describe('the memory block in a command line', () => {
  it('B1. 300 files of 4000 characters stay under the budget', async () => {
    write('MEMORY.md', '# Index\n\nINDEX-LINE');
    many(300);
    const text = await block();
    expect(text.length).toBeLessThanOrEqual(hub.PROMPT_MEMORY_MAX_CHARS);
    expect(text.startsWith('<project-memory>')).toBe(true);
    expect(text.endsWith('</project-memory>')).toBe(true);
  });

  it('B2. MEMORY.md comes first and whole, up to its own 4000', async () => {
    write('MEMORY.md', 'INDEX-START-'.padEnd(3990, 'i') + '-INDEX-END');
    many(300);
    const text = await block();
    expect(text).toContain('## Project memory: MEMORY.md');
    expect(text).toContain('INDEX-START-');
    expect(text).toContain('-INDEX-END');
    // Its section is the block's first: no other file before it.
    expect(text.match(/^## .*/m)?.[0]).toBe('## Project memory: MEMORY.md');
  });

  it('B3. the files left out are counted, with the folder that holds them', async () => {
    write('MEMORY.md', 'INDEX');
    many(300);
    const text = await block();
    const kept = (text.match(/## Project memory: note_/g) ?? []).length;
    expect(kept).toBeGreaterThan(0);
    expect(text).toContain(`## Project memory: ${300 - kept} more files not included here`);
    expect(text).toContain(memoryDir);
    expect(text).toContain('memory_search');
  });

  it('B4. Hermes and the backends stay, after the project\'s files', async () => {
    write('MEMORY.md', 'INDEX');
    many(300);
    const text = await block();
    expect(text).toContain('HERMES-GATEWAY-NOTE');
    expect(text).toContain('Honcho is connected');
  });

  it('B5. the hook\'s digest, with no budget, keeps every file', async () => {
    write('MEMORY.md', 'INDEX');
    many(300);
    const digest = await hub.assembleDigest({ projectPath: PROJECT, settings, hermes });
    expect((digest.match(/## Project memory: note_/g) ?? []).length).toBe(300);
    expect(digest).not.toContain('more files not included');
  });

  it('B6. what must stay is over the budget: the block is cut, and says so', async () => {
    write('MEMORY.md', 'm'.repeat(20_000));
    hermesMock.fetchHermesMemoryFile.mockImplementation(async (_c: unknown, name: string) =>
      ({ success: true, file: { name, content: 'h'.repeat(20_000) } }));
    many(10);
    const text = await block();
    expect(text.length).toBeLessThanOrEqual(hub.PROMPT_MEMORY_MAX_CHARS);
    expect(text).toContain('cut here to fit the command line');
    expect(text.endsWith('</project-memory>')).toBe(true);
  });

  it('B7. a small memory is the digest as it was, wrapped', async () => {
    write('MEMORY.md', 'INDEX');
    many(1);
    const digest = await hub.assembleDigest({ projectPath: PROJECT, settings, hermes });
    expect(await block()).toBe(hub.wrapDigestForPrompt(digest));
    expect(digest).toContain('NOTE-0-');
  });

  it('B8. no memory, no block', async () => {
    fs.rmSync(memoryDir, { recursive: true, force: true });
    const text = await hub.promptMemoryBlock({ projectPath: PROJECT, settings: {}, hermes: null });
    expect(text).toBe('');
  });
});

import { describe, it, expect, vi, beforeEach, afterAll } from 'vitest';
import * as fs from 'node:fs';
import * as path from 'node:path';

/**
 * ~/.claude-manager, Tars's oldest folder, goes only once everything in it was copied (migrateFromClaudeManager).
 *
 * Seven names are copied into ~/.tars, and the folder is then deleted whole.
 *
 * Every way it can fail, written before the code (26/12):
 * 1. A copy failed (a full disk, a file held): the error goes to the log and the only copy of the agents is deleted.
 * 2. Something the seven names leave out, a person's own file or a folder of theirs, is deleted without a copy.
 * 3. One of the seven that ~/.tars has already is not copied, and is deleted all the same.
 * 4. Over-correction: a folder copied whole stays, and is copied again at each start.
 * 5. The check itself stops Tars's start: ~/.claude-manager is a file.
 *
 * In the throwaway home of the suite (setup/home-isolation.ts).
 */

const disk = vi.hoisted(() => ({ full: false }));
vi.mock('fs', async (importOriginal) => {
  const real = await importOriginal<typeof import('fs')>();
  const cpSync: typeof real.cpSync = (from, to, options) => {
    if (disk.full && String(from).endsWith('scripts')) throw Object.assign(new Error('ENOSPC: no space left on device'), { code: 'ENOSPC' });
    real.cpSync(from, to, options);
  };
  return { ...real, cpSync, default: { ...real, cpSync } };
});
vi.mock('electron', () => ({ app: { getAppPath: () => process.cwd() }, Notification: vi.fn(), BrowserWindow: vi.fn() }));

import { DATA_DIR, OLD_DATA_DIR } from '../../../electron/constants';
import { migrateFromClaudeManager } from '../../../electron/utils';

const old = (...name: string[]) => path.join(OLD_DATA_DIR, ...name);
const now = (...name: string[]) => path.join(DATA_DIR, ...name);
const clean = () => { for (const dir of [OLD_DATA_DIR, DATA_DIR]) fs.rmSync(dir, { recursive: true, force: true }); };

beforeEach(() => {
  for (const level of ['log', 'error', 'warn'] as const) vi.spyOn(console, level).mockImplementation(() => {});
  disk.full = false;
  clean();
  fs.mkdirSync(DATA_DIR, { recursive: true });
  fs.mkdirSync(old('scripts'), { recursive: true });
  fs.writeFileSync(old('agents.json'), '["the agents"]');
  fs.writeFileSync(old('scripts', 'mine.sh'), 'echo mine');
});
afterAll(clean);

describe('the oldest folder', () => {
  it('4. goes once everything in it was copied', () => {
    migrateFromClaudeManager();
    expect(fs.readFileSync(now('agents.json'), 'utf-8')).toBe('["the agents"]');
    expect(fs.readFileSync(now('scripts', 'mine.sh'), 'utf-8')).toBe('echo mine');
    expect(fs.existsSync(OLD_DATA_DIR)).toBe(false);
  });

  it('1. stays whole when a copy failed', () => {
    disk.full = true;
    migrateFromClaudeManager();
    expect(fs.readFileSync(old('agents.json'), 'utf-8')).toBe('["the agents"]');
    expect(fs.readFileSync(old('scripts', 'mine.sh'), 'utf-8')).toBe('echo mine');
  });

  it('2. stays when it holds something that is not copied', () => {
    fs.writeFileSync(old('notes.md'), 'my own notes');
    migrateFromClaudeManager();
    expect(fs.readFileSync(old('notes.md'), 'utf-8')).toBe('my own notes');
    expect(fs.readFileSync(now('agents.json'), 'utf-8')).toBe('["the agents"]');
  });

  it('3. stays when ~/.tars had one of its files already', () => {
    fs.writeFileSync(now('agents.json'), '["newer"]');
    migrateFromClaudeManager();
    expect(fs.readFileSync(now('agents.json'), 'utf-8')).toBe('["newer"]');
    expect(fs.readFileSync(old('agents.json'), 'utf-8')).toBe('["the agents"]');
  });

  it('5. is left alone, and stops nothing, when it is a file', () => {
    fs.rmSync(OLD_DATA_DIR, { recursive: true });
    fs.writeFileSync(OLD_DATA_DIR, 'a file');
    expect(() => migrateFromClaudeManager()).not.toThrow();
    expect(fs.readFileSync(OLD_DATA_DIR, 'utf-8')).toBe('a file');
  });
});

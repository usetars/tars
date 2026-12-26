import { describe, it, expect, vi, beforeEach, afterAll } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { cannotSymlink } from '../../setup/symlink-privilege';

/**
 * The world-builder skill of older versions of Tars is taken out of each command-line tool's skills, and only it.
 *
 * Its folder was deleted whole at each start, when its SKILL.md named the tools that are gone.
 *
 * Every way it can fail, written before the code (26/12):
 * 1. What the person added beside Tars's SKILL.md, a file or a folder, is deleted with it.
 * 2. The folder is a link to a folder of the person's: Tars only ever made a copy, and a file taken out through the
 *    link is taken out of theirs.
 * 3. Over-correction: Tars's SKILL.md stays, and agents go on listing a skill whose tools are gone; or its folder
 *    stays, empty.
 * 4. A person's own skill of that name is touched.
 */

const skills = path.join(os.homedir(), 'skills-of-a-cli');
vi.mock('electron', () => ({
  app: { getPath: () => os.tmpdir(), getAppPath: () => process.cwd(), getVersion: () => '0.0.0', on: vi.fn(), isPackaged: false },
  ipcMain: { handle: vi.fn() },
  BrowserWindow: Object.assign(vi.fn(), { getAllWindows: () => [] }),
}));
vi.mock('../../../electron/providers', () => ({
  getAllProviders: () => [{ id: 'fake', getSkillDirectories: () => [skills] }],
  getProvider: () => undefined,
}));

import { setupMcpOrchestrator } from '../../../electron/services/mcp-orchestrator';

const TARS_SKILL = '# World builder\n\nCall create_zone to make a zone.\n';
const at = (...name: string[]) => path.join(skills, 'world-builder', ...name);
const start = async () => {
  // Run from a disk image, a start registers no server: it only looks after the skills.
  (process as unknown as { resourcesPath: string }).resourcesPath = '/Volumes/Tars/Tars.app/Contents/Resources';
  await setupMcpOrchestrator();
};

beforeEach(() => {
  for (const level of ['log', 'warn', 'error'] as const) vi.spyOn(console, level).mockImplementation(() => {});
  fs.rmSync(skills, { recursive: true, force: true });
  fs.mkdirSync(at(), { recursive: true });
  fs.writeFileSync(at('SKILL.md'), TARS_SKILL);
});
afterAll(() => fs.rmSync(skills, { recursive: true, force: true }));

describe('the world-builder skill at a start', () => {
  it('3. goes, and its folder with it when nothing else is there', async () => {
    await start();
    expect(fs.existsSync(at())).toBe(false);
    expect(fs.existsSync(skills)).toBe(true);
  });

  it('1. leaves what the person added beside it', async () => {
    fs.writeFileSync(at('my-zones.md'), 'my zones');
    fs.mkdirSync(at('maps'));
    fs.writeFileSync(at('maps', 'one.json'), '{}');
    await start();
    expect(fs.existsSync(at('SKILL.md'))).toBe(false);
    expect(fs.readFileSync(at('my-zones.md'), 'utf-8')).toBe('my zones');
    expect(fs.readFileSync(at('maps', 'one.json'), 'utf-8')).toBe('{}');
  });

  it.skipIf(cannotSymlink())('2. is left alone behind a link of the person\'s', async () => {
    const theirs = path.join(skills, 'theirs');
    fs.renameSync(at(), theirs);
    fs.symlinkSync(theirs, at(), 'dir');
    await start();
    expect(fs.readFileSync(path.join(theirs, 'SKILL.md'), 'utf-8')).toBe(TARS_SKILL);
    expect(fs.lstatSync(at()).isSymbolicLink()).toBe(true);
  });

  it('4. leaves a skill of that name that is not Tars\'s', async () => {
    fs.writeFileSync(at('SKILL.md'), '# My worlds\n');
    await start();
    expect(fs.readFileSync(at('SKILL.md'), 'utf-8')).toBe('# My worlds\n');
  });
});

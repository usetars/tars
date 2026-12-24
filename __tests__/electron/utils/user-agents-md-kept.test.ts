import { describe, it, expect, beforeEach, afterAll, vi } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

/**
 * A `~/.tars/AGENTS.md` the user wrote is left alone (BAC-1071).
 *
 * 2.1.2 writes only `~/.tars/CLAUDE.md`, as 2.1.1 did. Writing, moving or
 * removing an `AGENTS.md` in `~/.tars` is BAC-1091, for the next version.
 * How it fails: a start replaces, moves or removes the user's file, with or
 * without a `CLAUDE.md` beside it; or the rules every agent gets are not in
 * `~/.tars/CLAUDE.md` after two starts.
 */

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'tars-user-agents-md-'));
const dataDir = path.join(home, '.tars');

vi.mock('../../../electron/constants', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../electron/constants')>();
  return { ...actual, DATA_DIR: dataDir, dataPath: (f: string) => path.join(dataDir, f) };
});

vi.mock('electron', () => ({
  app: { getPath: () => home, getAppPath: () => process.cwd() },
  Notification: class { on() {} show() {} },
  shell: { openExternal: vi.fn() },
}));

let utils: typeof import('../../../electron/utils');

beforeEach(async () => {
  fs.rmSync(dataDir, { recursive: true, force: true });
  fs.mkdirSync(dataDir, { recursive: true });
  vi.resetModules();
  utils = await import('../../../electron/utils');
});

afterAll(() => {
  fs.rmSync(home, { recursive: true, force: true });
});

describe("the user's own ~/.tars/AGENTS.md", () => {
  for (const withClaude of [false, true]) {
    it(`is byte for byte the same after two starts, ${withClaude ? 'with' : 'without'} a CLAUDE.md beside it`, () => {
      const agentsMd = path.join(dataDir, 'AGENTS.md');
      const claudeMd = path.join(dataDir, 'CLAUDE.md');
      const mine = Buffer.from('# My own rules\n\nKeep this, byte for byte.\r\n');
      fs.writeFileSync(agentsMd, mine);
      if (withClaude) fs.writeFileSync(claudeMd, 'the rules 2.1.1 wrote\n');

      utils.ensureAgentInstructions();
      utils.ensureAgentInstructions();

      expect(fs.readFileSync(agentsMd).equals(mine)).toBe(true);
      expect(fs.readFileSync(claudeMd, 'utf-8')).toBe(fs.readFileSync(utils.getAgentInstructionsPath(), 'utf-8'));
      expect(fs.readdirSync(dataDir).filter((f) => f.startsWith('AGENTS.before-tars-'))).toEqual([]);
    });
  }
});

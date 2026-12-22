import { describe, it, expect, beforeEach, vi } from 'vitest';
import * as fs from 'node:fs';
import * as path from 'node:path';

/**
 * An agent whose CLI reads nothing in Tars's own folder is told where Tars's rules are, and to read them first (BAC-1048).
 *
 * Claude Code loads ~/.tars/CLAUDE.md itself, handed with --add-dir. Codex and Qwen Code were measured to read no file
 * there (22/12): the start text is all they have of Tars's rules, and it holds the delivery rules, not the others.
 *
 * The ways it fails, written before the code:
 *  R1. The start text of a codex or Qwen Code agent does not name the file, or names it after its role and its rules, or
 *      only when Tars gives it a task (`identity: false`), or only to a worker.
 *  R2. It names a file that is not there: CLAUDE.md once Tars writes AGENTS.md, AGENTS.md before it does, or either when
 *      the folder has none. Or a path that is not absolute.
 *  R3. The rule on stopping a process, which protects the other agents, is not there in full for an agent that reads no
 *      further.
 *  R4. A CLI that was not measured is told so too, or Claude Code's own text changes.
 *  R5. Qwen Code, which reads QWEN.md and AGENTS.md, is not told of a project's CLAUDE.md when that is all it has; or is
 *      told of it beside one of the others; or codex is told of it, which reads it by its own setting.
 *  R6. An agent in a worktree is told of the project's file instead of its own folder's.
 */

const h = vi.hoisted(() => {
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const { mkdtempSync } = require('node:fs') as typeof import('node:fs');
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const { join } = require('node:path') as typeof import('node:path');
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const { tmpdir } = require('node:os') as typeof import('node:os');
  return { home: mkdtempSync(join(tmpdir(), 'tars-rules-line-')) };
});
vi.mock('os', async (original) => {
  const actual = await original<typeof import('os')>();
  return { ...actual, default: { ...actual, homedir: () => h.home }, homedir: () => h.home };
});
vi.mock('node-pty', () => ({ spawn: vi.fn() }));
vi.mock('electron', () => ({ app: { getPath: () => h.home, getAppPath: () => process.cwd(), getVersion: () => '0' }, BrowserWindow: { getAllWindows: () => [] } }));

const { agents } = await import('../../../electron/core/agent-manager');
const { bootstrapText, guideForPrompt } = await import('../../../electron/services/agent-guide');
const { getProvider } = await import('../../../electron/providers');

const TARS = path.join(h.home, '.tars');
const PROJECT = path.join(h.home, 'projects', 'probe');
const put = (file: string) => { fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, 'rules\n'); };
const told = (provider: string, more: Record<string, unknown> = {}, identity = true) => {
  const agent = { id: 'a', name: 'Ada', status: 'idle', provider, role: 'worker', projectPath: PROJECT, skills: [], output: [], permissionMode: 'bypass', savedPrompt: 'You keep the parser.', ...more } as never;
  agents.set('a', agent);
  return guideForPrompt(agent, getProvider(provider as never).configDir, { identity });
};

beforeEach(() => {
  agents.clear();
  for (const dir of [TARS, PROJECT]) { fs.rmSync(dir, { recursive: true, force: true }); fs.mkdirSync(dir, { recursive: true }); }
  put(path.join(TARS, 'CLAUDE.md'));
});

describe('where Tars\'s rules are, for a CLI that reads nothing in its folder', () => {
  for (const cli of ['codex', 'qwen-code']) {
    it.each([['worker', true], ['worker', false], ['orchestrator', true]] as const)(`R1. ${cli}, %s, identity %s: named above its role, to be read first`, (role, identity) => {
      const text = told(cli, { role }, identity);
      const at = text.indexOf(path.join(TARS, 'CLAUDE.md'));
      expect(at).toBeGreaterThanOrEqual(0);
      expect(at).toBeLessThan(text.indexOf('## Your role'));
      expect(text.slice(0, text.indexOf('## Your role'))).toMatch(/read it before you start/);
    });

    it(`R2. ${cli}: AGENTS.md when it is there, and no file that is not`, () => {
      put(path.join(TARS, 'AGENTS.md'));
      expect(told(cli)).toContain(path.join(TARS, 'AGENTS.md'));
      expect(told(cli)).not.toContain(path.join(TARS, 'CLAUDE.md'));
      fs.rmSync(path.join(TARS, 'AGENTS.md'));
      fs.rmSync(path.join(TARS, 'CLAUDE.md'));
      expect(told(cli)).not.toMatch(/read it before you start/);
    });

    it(`R3. ${cli}: how a process is stopped, in full, with or without the file`, () => {
      const rule = /Never stop a process by a name or a pattern \(pkill, killall, taskkill \/IM\)[^\n]*only by the PID of what you started/;
      expect(told(cli)).toMatch(rule);
      fs.rmSync(path.join(TARS, 'CLAUDE.md'));
      expect(told(cli)).toMatch(rule);
    });
  }

  it('R4. no other CLI is told, and claude\'s text is the same', () => {
    for (const cli of ['opencode', 'pi', 'grok', 'gemini', 'kilo', 'amp']) expect(told(cli), cli).not.toMatch(/read it before you start|Never stop a process/);
    expect(told('claude')).toBe('');
    expect(bootstrapText(agents.get('a')!)).not.toMatch(/read it before you start|Never stop a process/);
  });

  it('R5. Qwen Code is told of a project\'s CLAUDE.md when it has nothing else, codex never', () => {
    const own = path.join(PROJECT, 'CLAUDE.md');
    expect(told('qwen-code')).not.toContain(own);
    put(own);
    expect(told('qwen-code')).toContain(own);
    expect(told('codex')).not.toContain(own);
    for (const read of ['AGENTS.md', 'QWEN.md']) {
      put(path.join(PROJECT, read));
      expect(told('qwen-code'), read).not.toContain(own);
      fs.rmSync(path.join(PROJECT, read));
    }
  });

  it('R6. in a worktree, it is told of that folder\'s file', () => {
    const worktree = path.join(h.home, 'worktrees', 'one');
    put(path.join(PROJECT, 'CLAUDE.md'));
    put(path.join(worktree, 'CLAUDE.md'));
    const text = told('qwen-code', { worktreePath: worktree });
    expect(text).toContain(path.join(worktree, 'CLAUDE.md'));
    expect(text).not.toContain(path.join(PROJECT, 'CLAUDE.md'));
  });
});

import { describe, it, expect, beforeEach, vi } from 'vitest';
import * as fs from 'node:fs';
import * as path from 'node:path';

/**
 * An agent whose CLI reads nothing in Tars's own folder is told where Tars's rules are, and to read them first (BAC-1048).
 *
 * Claude Code loads ~/.tars/CLAUDE.md itself, handed with --add-dir. Codex, Qwen Code and Kilo read no file there
 * (22/12): the start text is all they have of Tars's rules, and it holds the delivery rules, not the others.
 *
 * The ways it fails, written before the code:
 *  R1. The start text of a codex, Qwen Code or Kilo agent does not name the file, or names it after its role and its rules, or
 *      only when Tars gives it a task (`identity: false`), or only to a worker.
 *  R2. It names an AGENTS.md the user keeps in Tars's folder, which Tars never writes and leaves alone, as Tars's rules:
 *      beside CLAUDE.md, or alone. Or it names CLAUDE.md when it is not there. Or a path that is not absolute.
 *  R3. The rule on stopping a process, which protects the other agents, is not there in full for an agent that reads no
 *      further.
 *  R4. A CLI that was not measured is told so too, or Claude Code's own text changes.
 *  R5. Qwen Code, which reads QWEN.md and AGENTS.md, is not told of a project's CLAUDE.md when that is all it has; or is
 *      told of it beside one of the others; or codex is told of it, which reads it by its own setting.
 *  R6. An agent in a worktree is told of the project's file instead of its own folder's.
 *  R7. A project with both an AGENTS.md and a CLAUDE.md: codex, Qwen Code or Kilo, which read the first only, is not told
 *      of the second; or is told of it when it says the same, a link to the first (either way) or the one line @AGENTS.md.
 *  R8. Qwen Code has its start text from its hook in a conversation begun by /clear: the line is not in it; or it takes
 *      the hook's text past the 10,000 characters Claude Code lets through, which the same bootstrap is held to.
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
const { bootstrapText, guideForPrompt, HOOK_TEXT_MAX_CHARS } = await import('../../../electron/services/agent-guide');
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
  for (const cli of ['codex', 'qwen-code', 'kilo']) {
    it.each([['worker', true], ['worker', false], ['orchestrator', true]] as const)(`R1. ${cli}, %s, identity %s: named above its role, to be read first`, (role, identity) => {
      const text = told(cli, { role }, identity);
      const at = text.indexOf(path.join(TARS, 'CLAUDE.md'));
      expect(at).toBeGreaterThanOrEqual(0);
      expect(at).toBeLessThan(text.indexOf('## Your role'));
      expect(text.slice(0, text.indexOf('## Your role'))).toMatch(/read it before you start/);
    });

    it(`R2. ${cli}: Tars's CLAUDE.md, never an AGENTS.md of the user's, and no file that is not there`, () => {
      put(path.join(TARS, 'AGENTS.md'));
      expect(told(cli)).toContain(`Tars's working rules are in ${path.join(TARS, 'CLAUDE.md')}: read it before you start.`);
      expect(told(cli)).not.toContain(path.join(TARS, 'AGENTS.md'));
      fs.rmSync(path.join(TARS, 'CLAUDE.md'));
      expect(told(cli), 'the user\'s file alone').not.toMatch(/AGENTS\.md|read it before you start/);
      fs.rmSync(path.join(TARS, 'AGENTS.md'));
      expect(told(cli), 'no file').not.toMatch(/read it before you start/);
    });

    it(`R3. ${cli}: how a process is stopped, in full, with or without the file`, () => {
      const rule = /Never stop a process by a name or a pattern \(pkill, killall, taskkill \/IM\)[^\n]*only by the PID of what you started/;
      expect(told(cli)).toMatch(rule);
      fs.rmSync(path.join(TARS, 'CLAUDE.md'));
      expect(told(cli)).toMatch(rule);
    });
  }

  it('R4. no other CLI is told, and claude\'s text is the same', () => {
    for (const cli of ['opencode', 'pi', 'grok', 'gemini', 'amp']) expect(told(cli), cli).not.toMatch(/read it before you start|Never stop a process/);
    expect(told('claude')).toBe('');
    expect(bootstrapText(agents.get('a')!)).not.toMatch(/read it before you start|Never stop a process/);
  });

  it('R5. Qwen Code is told of a project\'s CLAUDE.md when it has nothing else, codex and Kilo are not', () => {
    const own = path.join(PROJECT, 'CLAUDE.md');
    expect(told('qwen-code')).not.toContain(own);
    put(own);
    expect(told('qwen-code')).toContain(own);
    for (const cli of ['codex', 'kilo']) expect(told(cli), cli).not.toContain(own);
    put(path.join(PROJECT, 'QWEN.md'));
    expect(told('qwen-code')).not.toContain(own);
  });

  it('R7. a project with both files: codex, Qwen Code and Kilo are told of its CLAUDE.md, unless it says the same', () => {
    const [own, theirs] = ['CLAUDE.md', 'AGENTS.md'].map(name => path.join(PROJECT, name));
    put(theirs);
    fs.writeFileSync(own, 'other rules\n');
    for (const cli of ['codex', 'qwen-code', 'kilo']) expect(told(cli), cli).toContain(`This project has rules of its own in ${own}`);
    fs.writeFileSync(own, '\n@AGENTS.md\n');
    for (const cli of ['codex', 'qwen-code', 'kilo']) expect(told(cli), `${cli}, one line`).not.toContain(own);
    // Windows makes a link for an administrator only.
    for (const [link, target] of process.platform === 'win32' ? [] : [[own, theirs], [theirs, own]]) {
      fs.rmSync(own, { force: true });
      fs.rmSync(theirs, { force: true });
      put(target);
      fs.symlinkSync(path.basename(target), link);
      for (const cli of ['codex', 'qwen-code', 'kilo']) expect(told(cli), `${cli}, a link`).not.toContain(own);
    }
  });

  it('R8. Qwen Code\'s hook says it, above its role, within the hook\'s 10,000 characters', () => {
    told('qwen-code', { savedPrompt: 'You keep the parser. '.repeat(1000) });
    const text = bootstrapText(agents.get('a')!);
    const at = text.indexOf(`Tars's working rules are in ${path.join(TARS, 'CLAUDE.md')}: read it before you start.`);
    expect(at).toBeGreaterThan(0);
    expect(at).toBeLessThan(text.indexOf('## Your role'));
    expect(text).toContain('Never stop a process by a name or a pattern');
    expect(text.length).toBeLessThanOrEqual(HOOK_TEXT_MAX_CHARS);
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

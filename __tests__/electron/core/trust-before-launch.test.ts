import { describe, it, expect, vi, beforeEach } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

/**
 * A claude agent's folder is still trusted when its command is typed (2.1.0, BAC-903).
 *
 * QA saw it on the Mac: 2 of 9 Claude leads stopped on "Quick safety check… trust this folder?", "No, exit" selected,
 * each time at the first case after the app opened. Tars writes the folder's trust into ~/.claude.json when the agent's
 * shell opens (ensureProjectTrusted, spawnShell), then types `claude ...` into that shell later. Meanwhile Tars ran
 * `claude auth status` as it opened, and that claude wrote ~/.claude.json back as it had read it, before the trust:
 * the flag was gone when the agent's claude read the file.
 *
 * How it fails, written before the code:
 *  T1. The file is rewritten without the trust between the shell's opening and the typed launch: the claude typed in
 *      reads no trust, and asks.
 *  T2. It is rewritten during the wait before the command is typed (the window's launch waits 500 ms for its shell).
 *  T3. A provider on the claude binary (an API-key provider) is left out: it reads the same file.
 *  T4. A trust already there is written again at every launch: every live Claude Code reads and rewrites this file, and
 *      a write that changes nothing is one more race with them.
 *  T5. Another CLI's launch writes into Claude Code's file.
 */

/** Each line Tars typed, and whether the folder was trusted in ~/.claude.json at that moment. */
const typed = vi.hoisted(() => [] as Array<{ line: string; trusted: boolean }>);

vi.mock('node-pty', () => ({ spawn: vi.fn() }));
vi.mock('uuid', () => ({ v4: vi.fn(() => 'test-uuid') }));
vi.mock('electron', () => ({ app: { getPath: () => os.tmpdir() }, BrowserWindow: vi.fn(), Notification: vi.fn() }));
vi.mock('../../../electron/utils/broadcast', () => ({ broadcastToAllWindows: vi.fn() }));
vi.mock('../../../electron/utils/agents-tick', () => ({ scheduleTick: vi.fn() }));
vi.mock('../../../electron/services/agent-events', () => ({ emitAgentStatus: vi.fn() }));
vi.mock('../../../electron/services/tasmania-client', () => ({ getTasmaniaStatus: vi.fn(async () => ({ status: 'stopped' })) }));
vi.mock('../../../electron/utils/path-builder', () => ({ buildFullPath: vi.fn(() => '/usr/bin') }));
vi.mock('../../../electron/core/pty-manager', async (importOriginal) => {
  const real = await importOriginal<typeof import('../../../electron/core/pty-manager')>();
  return { ...real, writeProgrammaticInput: vi.fn((_pty: unknown, line: string) => { typed.push({ line, trusted: trustedNow() }); return true; }) };
});

import { ensureProjectTrusted, launchIntoTerminal } from '../../../electron/core/agent-manager';
import type { AgentStatus } from '../../../electron/types';
import type { Launch } from '../../../electron/platform';
import type { IPty } from 'node-pty';

const claudeJson = () => path.join(os.homedir(), '.claude.json');
const cwd = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'trust-before-launch-')));

function trustedNow(): boolean {
  try {
    const config = JSON.parse(fs.readFileSync(claudeJson(), 'utf8')) as { projects?: Record<string, { hasTrustDialogAccepted?: boolean }> };
    return config.projects?.[cwd]?.hasTrustDialogAccepted === true;
  } catch {
    return false;
  }
}

/** What `claude auth status` left: the file as it read it, before Tars wrote the trust. */
const rewrittenWithoutTrust = () => fs.writeFileSync(claudeJson(), JSON.stringify({ numStartups: 3, projects: {} }));

const agent = (provider: string): AgentStatus => ({ id: `a-${provider}`, name: 'A', provider, status: 'idle', projectPath: cwd, skills: [], output: [], lastActivity: new Date().toISOString() } as AgentStatus);
const launch = (line: string): Launch => ({ platform: 'posix', shell: '/bin/bash', args: ['-l', '-c', `cd '${cwd}' && exec ${line}`], typedLine: `cd '${cwd}' && ${line}`, cwd, env: {} } as Launch);
const terminals = { ptyProcesses: new Map(), initAgentPty: vi.fn(async () => 'x') };
const pty = {} as IPty;

beforeEach(() => {
  typed.length = 0;
  fs.rmSync(claudeJson(), { force: true });
});

describe('the folder is trusted when the claude command is typed', () => {
  it('T1: the file rewritten without the trust after the shell opened', async () => {
    ensureProjectTrusted(cwd);
    expect(trustedNow()).toBe(true);
    rewrittenWithoutTrust();
    await launchIntoTerminal(agent('claude'), pty, launch('claude'), { ...terminals, delayMs: 0 });
    expect(typed).toEqual([{ line: `cd '${cwd}' && claude`, trusted: true }]);
  });

  it('T2: the file rewritten during the wait before the command is typed', async () => {
    ensureProjectTrusted(cwd);
    setTimeout(rewrittenWithoutTrust, 20);
    await launchIntoTerminal(agent('claude'), pty, launch('claude'), { ...terminals, delayMs: 120 });
    expect(typed).toHaveLength(1);
    expect(typed[0].trusted).toBe(true);
  });

  it('T3: a provider on the claude binary too', async () => {
    rewrittenWithoutTrust();
    await launchIntoTerminal(agent('qwen'), pty, launch('claude'), { ...terminals, delayMs: 0 });
    expect(typed[0].trusted).toBe(true);
  });

  it('T4: a trust already there is not written again', async () => {
    ensureProjectTrusted(cwd);
    const before = fs.readFileSync(claudeJson(), 'utf8');
    const mtime = fs.statSync(claudeJson()).mtimeMs;
    await new Promise((r) => setTimeout(r, 20));
    await launchIntoTerminal(agent('claude'), pty, launch('claude'), { ...terminals, delayMs: 0 });
    expect(fs.readFileSync(claudeJson(), 'utf8')).toBe(before);
    expect(fs.statSync(claudeJson()).mtimeMs).toBe(mtime);
  });

  it('T5: another CLI\'s launch leaves Claude Code\'s file alone', async () => {
    await launchIntoTerminal(agent('opencode'), pty, launch('opencode'), { ...terminals, delayMs: 0 });
    expect(fs.existsSync(claudeJson())).toBe(false);
  });
});

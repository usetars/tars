import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

/**
 * An agent whose claude is started by a script is launched with the state mod (BAC-919). What the script is asked, and
 * what is made of its answer, is in services/state-mod.test.ts (8 to 19); here, the launch itself: the real
 * initAgentPty, a real script, and node-pty replaced by a terminal that records its environment.
 *
 * How it fails, written before the code (2026-12-24):
 * L1. The terminal opens before the script has answered: the agent's first session, the one that counts for a new
 *     worker, goes without the mod.
 * L2. The answer is read for another claude than the agent's own.
 * L3. A script that gives no version stops the launch, instead of leaving it without the mod.
 * L4. An agent stopped or deleted while its script is asked is started all the same.
 * L5. An agent on another CLI has its program run for a version nobody reads.
 * L6. One of the places that open an agent's terminal does not ask first, the second of a file included.
 * L7. Windows, whose environment spells it `Path`: a claude found on the PATH alone is not read, and gets no mod.
 * L8. (after the second reading) The version is read for another folder than the launch's: an agent in a folder that
 *     pins an older claude gets the mod, or one beside it goes without.
 */

const spawnCalls: Array<{ env: Record<string, string> }> = [];

vi.mock('node-pty', () => ({
  spawn: vi.fn((_shell: string, _args: string[], opts: { env: Record<string, string> }) => {
    spawnCalls.push({ env: opts.env });
    return { onData: vi.fn(), onExit: vi.fn(), kill: vi.fn(), write: vi.fn(), pid: 1, resize: vi.fn() };
  }),
}));
const { userData } = vi.hoisted(() => ({
  userData: process.getBuiltinModule('node:fs').mkdtempSync(process.getBuiltinModule('node:path').join(process.getBuiltinModule('node:os').tmpdir(), 'tars-mod-launch-')),
}));
vi.mock('electron', () => ({
  app: { getPath: () => userData, getAppPath: () => process.cwd(), isPackaged: false },
  BrowserWindow: vi.fn(),
  Notification: vi.fn(),
}));
vi.mock('../../../electron/utils/broadcast', () => ({ broadcastToAllWindows: vi.fn() }));
vi.mock('../../../electron/utils/agents-tick', () => ({ scheduleTick: vi.fn() }));
vi.mock('../../../electron/services/agent-events', () => ({ emitAgentStatus: vi.fn() }));
vi.mock('../../../electron/services/tasmania-client', () => ({ getTasmaniaStatus: vi.fn(async () => ({ status: 'stopped' })) }));

import { initAgentPty, agents } from '../../../electron/core/agent-manager';
import { noteEndAsked } from '../../../electron/core/agent-stop';
import { resetStateMod } from '../../../electron/services/state-mod';
import type { AgentStatus } from '../../../electron/types';
import { cannotPlantPosixInstall } from '../../setup/posix-install-layout';
import { CMD_SHIM_NODE } from '../services/cli-updater-windows-fakes';

let dir: string;
beforeEach(() => {
  spawnCalls.length = 0;
  agents.clear();
  resetStateMod();
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tars-mod-launch-case-'));
});
afterEach(() => { agents.clear(); });

function script(name: string, body: string): string {
  const file = path.join(dir, name);
  fs.writeFileSync(file, `#!/bin/sh\necho "$*" >> "$0.asked"\n${body}\n`, { mode: 0o755 });
  return file;
}
function agentOn(cliPath: string | undefined, provider = 'claude', projectPath = dir): AgentStatus {
  const agent = {
    id: `on-${path.basename(cliPath ?? 'the-path')}-${path.basename(projectPath)}`, name: 'Worker', status: 'idle', provider, cliPath, projectPath,
    skills: [], output: [], lastActivity: new Date().toISOString(),
  } as unknown as AgentStatus;
  agents.set(agent.id, agent);
  return agent;
}
const start = (agent: AgentStatus) => initAgentPty(agent, null, vi.fn(), vi.fn());

describe.skipIf(cannotPlantPosixInstall())('an agent\'s terminal, its claude started by a script (BAC-919)', { timeout: 30_000 }, () => {
  it('L1, L2. its first terminal has the mod', async () => {
    await start(agentOn(script('mine', "sleep 0.3\necho '2.1.312 (Claude Code)'")));
    expect(spawnCalls).toHaveLength(1);
    expect(spawnCalls[0].env.CLAUDE_CODE_ENABLE_FUNCTION_HOOKS).toBe('1');
    expect(spawnCalls[0].env.CLAUDE_CODE_PLUGIN_DIRS).toBe(path.join(userData, 'mods', 'tars-state'));
  });

  it('L3. a script that gives no version: the terminal opens, without the mod', async () => {
    await start(agentOn(script('mute', 'exit 1')));
    expect(spawnCalls).toHaveLength(1);
    expect(spawnCalls[0].env).not.toHaveProperty('CLAUDE_CODE_PLUGIN_DIRS');
    expect(spawnCalls[0].env).not.toHaveProperty('CLAUDE_CODE_ENABLE_FUNCTION_HOOKS');
  });

  it('L4. stopped while its script is asked, it is not started', async () => {
    const file = script('slow', "sleep 1\necho '2.1.312 (Claude Code)'");
    const agent = agentOn(file);
    const started = start(agent).then(() => 'started', (err: Error) => err.message);
    await expect.poll(() => fs.existsSync(`${file}.asked`), { timeout: 10_000 }).toBe(true);
    noteEndAsked(agent.id);
    expect(await started).toContain('was stopped or deleted while it waited to start');
    expect(spawnCalls).toEqual([]);
  });

  it('L5. an agent on another CLI is started without its program being run', async () => {
    const file = script('gemini', 'exit 0');
    await start(agentOn(file, 'gemini'));
    expect(spawnCalls).toHaveLength(1);
    expect(fs.existsSync(`${file}.asked`)).toBe(false);
  });

  it('L8. a script that starts the claude of the folder it runs in: each agent by its own', async () => {
    const file = script('by-folder', `case "$PWD" in */pinned) echo '2.1.200 (Claude Code)';; *) echo '2.1.312 (Claude Code)';; esac`);
    for (const name of ['pinned', 'fresh']) {
      fs.mkdirSync(path.join(dir, name));
      await start(agentOn(file, 'claude', path.join(dir, name)));
    }
    expect(spawnCalls.map(call => call.env.CLAUDE_CODE_ENABLE_FUNCTION_HOOKS)).toEqual([undefined, '1']);
  });
});

describe.skipIf(process.platform !== 'win32')('an agent\'s terminal on Windows', { timeout: 30_000 }, () => {
  it('L7. a claude on the PATH alone is asked, and its terminal has the mod', async () => {
    fs.writeFileSync(path.join(dir, 'mine.js'), "console.log('2.1.312 (Claude Code)');");
    fs.writeFileSync(path.join(dir, 'claude.cmd'), CMD_SHIM_NODE('mine.js'));
    const before = process.env.Path;
    process.env.Path = `${dir}${path.delimiter}${before}`;
    try {
      await start(agentOn(undefined));
    } finally { process.env.Path = before; }
    expect(spawnCalls).toHaveLength(1);
    expect(spawnCalls[0].env.CLAUDE_CODE_ENABLE_FUNCTION_HOOKS).toBe('1');
  });
});

describe('every place that opens an agent\'s terminal', () => {
  it.each([
    ['electron/core/agent-manager.ts', 1],
    ['electron/services/api-routes/agent-routes.ts', 1],
    ['electron/handlers/ipc-handlers.ts', 2],
  ])('L6. %s asks before it opens one', (file, asks) => {
    const source = fs.readFileSync(file, 'utf8');
    const places = (what: RegExp) => [...source.matchAll(what)].map(found => found.index);
    const asked = places(/await claudeVersionBeforeLaunch\(/g);
    const opened = places(/= spawnAgentPty\(\{/g);
    expect(asked).toHaveLength(asks);
    // Each before the terminal it is for, and after the one before that: agent-manager.ts asks once for its two.
    asked.forEach((at, i) => {
      expect(at).toBeLessThan(opened[i]);
      if (i > 0) expect(at).toBeGreaterThan(opened[i - 1]);
    });
  });
});

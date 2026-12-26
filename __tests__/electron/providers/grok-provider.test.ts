import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import * as fs from 'fs';
import * as path from 'path';
import * as os from 'os';

import { pinPlatform } from './win-fake-disk';

let tmpDir: string;
let unpin: () => void;
let mockExecFileSync: ReturnType<typeof vi.fn>;

vi.mock('os', async (importOriginal) => {
  const mod = await importOriginal<typeof import('os')>();
  return { ...mod, homedir: () => tmpDir };
});

// A CLI is started through held-exec, never with the main process held (BAC-1241): the same mock answers for it.
vi.mock('../../../electron/core/held-exec', () => ({
  execFileHeldAsync: async (...args: unknown[]) => ({ stdout: String(mockExecFileSync(...args) ?? ''), stderr: '' }),
}));
vi.mock('child_process', () => ({
  execFileSync: (...args: unknown[]) => mockExecFileSync(...args),
}));

beforeEach(() => {
  vi.resetModules();
  // The argv read below is the darwin/linux contract: the CLI's name as given.
  // How win32 resolves the same calls (an npm .cmd shim, a .exe) is proven
  // against a real shim in mcp-registration-cli.test.ts.
  unpin = pinPlatform('linux');
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'grok-prov-test-'));
  mockExecFileSync = vi.fn();
});

afterEach(() => {
  vi.restoreAllMocks();
  unpin();
  if (fs.existsSync(tmpDir)) fs.rmSync(tmpDir, { recursive: true, force: true });
});

async function getProvider() {
  const { GrokProvider } = await import('../../../electron/providers/grok-provider');
  return new GrokProvider();
}

// ── Tests ────────────────────────────────────────────────────────────────────

describe('GrokProvider', () => {
  describe('identity', () => {
    it('exposes the grok id and binary', async () => {
      const provider = await getProvider();
      expect(provider.id).toBe('grok');
      expect(provider.binaryName).toBe('grok');
      expect(provider.displayName).toBe('Grok CLI');
    });

    it('lists the models `grok models` gave a signed-in account of 2.0.21 (measured), its default first', async () => {
      const provider = await getProvider();
      expect(provider.getModels().map(m => m.id)).toEqual(['grok-4.7', 'grok-4.6', 'grok-4.5', 'composer-2.5']);
    });

    it('names its hooks file (2.1.0: $GROK_HOME/hooks/tars.json)', async () => {
      const provider = await getProvider();
      expect(provider.getHookConfig().settingsFile).toContain(path.join('.grok', 'hooks', 'tars.json'));
    });

    it('reports no --add-dir flag (Grok has no multi-root flag)', async () => {
      const provider = await getProvider();
      expect(provider.getAddDirFlag()).toBe('');
    });
  });

  describe('resolveBinaryPath', () => {
    it('uses the configured path when present', async () => {
      const provider = await getProvider();
      const p = provider.resolveBinaryPath({ cliPaths: { grok: '/opt/bin/grok' } } as never);
      expect(p).toBe('/opt/bin/grok');
    });

    it('falls back to the bare binary name', async () => {
      const provider = await getProvider();
      const p = provider.resolveBinaryPath({ cliPaths: {} } as never);
      expect(p).toBe('grok');
    });
  });

  describe('buildInteractiveCommand', () => {
    it('passes the model with -m and the prompt positionally', async () => {
      const provider = await getProvider();
      const cmd = provider.buildInteractiveCommand({
        binaryPath: 'grok',
        prompt: 'hello',
        model: 'grok-build',
      });
      expect(cmd).toContain("-m 'grok-build'");
      expect(cmd).toMatch(/'hello'$/);
    });

    it('rejects an invalid model name', async () => {
      const provider = await getProvider();
      expect(() =>
        provider.buildInteractiveCommand({ binaryPath: 'grok', prompt: 'x', model: 'bad model!' }),
      ).toThrow('Invalid model name');
    });

    it('maps permission modes to --permission-mode', async () => {
      const provider = await getProvider();
      const auto = provider.buildInteractiveCommand({ binaryPath: 'grok', prompt: 'x', permissionMode: 'auto' });
      expect(auto).toContain('--permission-mode auto');

      const bypass = provider.buildInteractiveCommand({ binaryPath: 'grok', prompt: 'x', permissionMode: 'bypass' });
      expect(bypass).toContain('--permission-mode bypassPermissions');
    });
  });

  /**
   * 2.1.0, grok 2.0.21 (its docs, ~/.grok/docs/user-guide; t-ee19a85b). How it fails, written before the code:
   *  1. `normal` sends no mode, and grok's TUI starts in auto-review when none is given (22-permissions-and-safety.md:107):
   *     an agent the user set to ask before acting acts on grok's own review instead. `normal` is `default`.
   *  2. `plan` sends no mode, and the agent starts out of plan mode. `plan` is `plan` (19-plan-mode.md:46).
   *  3. The agent's folder is not trusted: grok draws its folder-trust question at the start, which holds the task typed
   *     after it, and until it is answered grok runs none of the user's hooks, Tars's included (10-hooks.md:86).
   *     `--trust` records the trust of the folder it starts in (10-hooks.md:86, 18-sandbox.md:141), and only that one.
   *  4. `--trust` reads the token after it as its own value, the prompt with it: a flag always follows it.
   *  5. grok also runs the hooks and the MCP servers of Claude Code's settings (10-hooks.md:64-84, 05:396-411): Tars's
   *     own Claude hooks fire in a grok agent beside grok's, twice and with Claude's names, and Tars's servers load twice.
   *     Both are turned off for the agent's run only (GROK_CLAUDE_HOOKS_ENABLED, GROK_CLAUDE_MCPS_ENABLED, 26:154-156),
   *     never in the user's configuration.
   *  6. A session to resume is not resumed (`--resume <id>`, 17-sessions.md:105), or a restart resumes the session it just
   *     killed instead of continuing it under a new id (`--fork-session`, 17:257): every post of the old id is refused.
   *  7. Something that is not a session id reaches the command line after `--resume`.
   *  8. `grok mcp add` is given the command before `--`, the form of 0.2.64: in 2.0.21 everything after `--` is the server
   *     command (07-mcp-servers.md:104-106).
   */
  describe('2.1.0: modes, trust, Claude\'s hooks, resume', () => {
    const SESSION = '0193f6a2-7c1e-7d3b-9a4e-5f2b8c1d0e7a';

    it('normal is default, and plan is plan (1, 2)', async () => {
      const provider = await getProvider();
      expect(provider.buildInteractiveCommand({ binaryPath: 'grok', prompt: 'x', permissionMode: 'normal' })).toContain('--permission-mode default');
      expect(provider.buildInteractiveCommand({ binaryPath: 'grok', prompt: 'x' })).toContain('--permission-mode default');
      expect(provider.buildInteractiveCommand({ binaryPath: 'grok', prompt: 'x', permissionMode: 'plan' })).toContain('--permission-mode plan');
    });

    it('trusts the folder it starts in, with a flag after --trust, never the prompt (3, 4)', async () => {
      const provider = await getProvider();
      for (const permissionMode of ['normal', 'plan', 'auto', 'bypass'] as const) {
        const cmd = provider.buildInteractiveCommand({ binaryPath: 'grok', prompt: 'the task', permissionMode });
        expect(cmd).toMatch(/ --trust --/);
        expect(cmd.indexOf(' --trust ')).toBeLessThan(cmd.indexOf("'the task'"));
      }
    });

    it('turns Claude\'s hooks and MCP servers off for the agent\'s run (5)', async () => {
      const provider = await getProvider();
      const env = provider.getPtyEnvVars('a1', '/work/p', []);
      expect(env.GROK_CLAUDE_HOOKS_ENABLED).toBe('false');
      expect(env.GROK_CLAUDE_MCPS_ENABLED).toBe('false');
    });

    it('resumes a session, and a restart continues it under a new id (6)', async () => {
      const provider = await getProvider();
      const resumed = provider.buildInteractiveCommand({ binaryPath: 'grok', prompt: '', resumeSessionId: SESSION });
      expect(resumed).toContain(`--resume '${SESSION}'`);
      expect(resumed).not.toContain('--fork-session');
      const forked = provider.buildInteractiveCommand({ binaryPath: 'grok', prompt: 'next', resumeSessionId: SESSION, forkSession: true });
      expect(forked).toContain(`--resume '${SESSION}' --fork-session`);
      expect(forked).toMatch(/'next'$/);
      expect(provider.buildInteractiveCommand({ binaryPath: 'grok', prompt: 'x' })).not.toContain('--resume');
    });

    it('nothing but a session id after --resume (7)', async () => {
      const provider = await getProvider();
      for (const bad of ['latest', '-1', "x'; rm -rf ~; '", `${SESSION} --yolo`]) {
        expect(provider.buildInteractiveCommand({ binaryPath: 'grok', prompt: 'x', resumeSessionId: bad })).not.toContain('--resume');
      }
    });

    it('passes non-default effort with --effort', async () => {
      const provider = await getProvider();
      const high = provider.buildInteractiveCommand({ binaryPath: 'grok', prompt: 'x', effort: 'high' });
      expect(high).toContain('--effort high');

      const medium = provider.buildInteractiveCommand({ binaryPath: 'grok', prompt: 'x', effort: 'medium' });
      expect(medium).not.toContain('--effort');
    });

    it('does not emit --add-dir for secondary directories', async () => {
      const provider = await getProvider();
      const cmd = provider.buildInteractiveCommand({
        binaryPath: 'grok',
        prompt: 'x',
        secondaryProjectPath: '/work/other',
      });
      expect(cmd).not.toContain('--add-dir');
    });
  });

  describe('buildOneShotCommand', () => {
    it('places -m before -p so the prompt is the value of -p', async () => {
      const provider = await getProvider();
      const cmd = provider.buildOneShotCommand({ binaryPath: 'grok', prompt: 'hi', model: 'grok-build' });
      // -m must come before -p (which consumes its following token as the prompt)
      expect(cmd).toContain("-m 'grok-build'");
      expect(cmd.indexOf("-m 'grok-build'")).toBeLessThan(cmd.indexOf('-p '));
      expect(cmd).toMatch(/-p 'hi'$/);
    });
  });

  describe('getMcpConfigStrategy', () => {
    it('returns config-file', async () => {
      const provider = await getProvider();
      expect(provider.getMcpConfigStrategy()).toBe('config-file');
    });
  });

  describe('registerMcpServer', () => {
    it('uses grok mcp add with the command and its args after --', async () => {
      const provider = await getProvider();
      mockExecFileSync.mockReturnValue('Added stdio MCP server');

      await provider.registerMcpServer('my-mcp', 'node', ['/path/to/bundle.js']);

      // 2.1.0 (8): everything after -- is the server command (07-mcp-servers.md:104-106).
      expect(mockExecFileSync).toHaveBeenCalledWith(
        'grok',
        ['mcp', 'add', 'my-mcp', '--', 'node', '/path/to/bundle.js'],
        expect.objectContaining({ encoding: 'utf-8', timeout: expect.any(Number) }),
      );
      // No fallback file written on CLI success.
      const configPath = path.join(tmpDir, '.grok', 'config.toml');
      expect(fs.existsSync(configPath)).toBe(false);
    });

    it('falls back to config.toml ([mcp_servers.<name>]) when the CLI throws', async () => {
      const provider = await getProvider();
      mockExecFileSync.mockImplementation(() => { throw new Error('command not found'); });

      await provider.registerMcpServer('my-mcp', 'node', ['/bundle.js']);

      const configPath = path.join(tmpDir, '.grok', 'config.toml');
      expect(fs.existsSync(configPath)).toBe(true);
      const toml = fs.readFileSync(configPath, 'utf-8');
      expect(toml).toContain('[mcp_servers.my-mcp]');
      expect(toml).toContain('command = "node"');
      expect(toml).toContain('args = ["/bundle.js"]');
    });
  });

  describe('isMcpServerRegistered', () => {
    it('detects a server with the expected path in config.toml', async () => {
      const provider = await getProvider();
      mockExecFileSync.mockImplementation(() => { throw new Error('no cli'); });
      await provider.registerMcpServer('vault', 'node', ['/abs/vault-mcp.js']);

      expect(provider.isMcpServerRegistered('vault', '/abs/vault-mcp.js')).toBe(true);
      expect(provider.isMcpServerRegistered('vault', '/other/path.js')).toBe(false);
      expect(provider.isMcpServerRegistered('missing', '/abs/vault-mcp.js')).toBe(false);
    });
  });
});

/**
 * 2.1.0, what grok 2.0.21 does, measured in the test sandbox (reports/grok-mesures-1712.md). How it fails, written
 * before the code:
 *  9. Tars's hooks are not where grok reads them ($GROK_HOME/hooks/*.json, 10-hooks.md:64), or are written into a file
 *     of the user's (config.toml, another hooks file), or name a script that is not there.
 * 10. grok's turns are unknown to Tars: its native hooks are not declared, or
 *     its final answer is never read from its transcript, so its tasks are
 *     only "delivered".
 * 11. Tars does not know which session it started: a grok run inside the agent's terminal, which inherits everything,
 *     takes the agent's session (its hooks cannot name their CLI: `ps` reads nothing under grok's sandbox, measured).
 *     Every launch names its session (`-s <uuid>`), a fork its new one, and the route takes only that one.
 * 12. grok's question card (ask_user_question) waits in a terminal nobody watches; with GROK_ASK_USER_QUESTION=false
 *     grok answers in text instead (measured).
 * 13. Agents share one background service, started with the first one's environment, and run their hooks and MCP
 *     servers with another agent's identity: one service per window (`features.shared_daemon` false, through the
 *     GROK_CONFIG overlay), the user's own GROK_CONFIG kept.
 * 14. grok's own cross-session memory is on for an agent because the user's config turns it on: an agent keeps Tars's
 *     memory only, as Qwen Code's own is off (row 8). `--no-memory` on every launch.
 * 15. grok's background workflows, and the hidden Execute / host.run tool on its daemon route, are on by default: an
 *     agent can execute host commands outside its sandbox. GROK_WORKFLOWS=0 removes them for the agent's run.
 */
describe('2.1.0: hooks, the session Tars starts, questions, one service per window', () => {
  const SESSION = '0193f6a2-7c1e-7d3b-9a4e-5f2b8c1d0e7a';
  const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
  const savedConfig = process.env.GROK_CONFIG;
  afterEach(() => { if (savedConfig === undefined) delete process.env.GROK_CONFIG; else process.env.GROK_CONFIG = savedConfig; });

  it('writes its hooks into $GROK_HOME/hooks/tars.json, and nothing else (9)', async () => {
    const provider = await getProvider();
    const hooksDir = path.join(tmpDir, 'app', 'hooks');
    fs.mkdirSync(path.join(tmpDir, '.grok', 'hooks'), { recursive: true });
    fs.writeFileSync(path.join(tmpDir, '.grok', 'hooks', 'mine.json'), '{"hooks":{}}');
    await provider.configureHooks(hooksDir);
    const file = path.join(tmpDir, '.grok', 'hooks', 'tars.json');
    const table = JSON.parse(fs.readFileSync(file, 'utf8')).hooks as Record<string, Array<{ hooks: Array<{ type: string; command: string; timeout: number }> }>>;
    const events = { SessionStart: 'session-start', UserPromptSubmit: 'user-prompt-submit', Stop: 'on-stop', StopFailure: 'stop-failure', StopCancelled: 'turn-cancelled', Notification: 'notification' };
    expect(Object.keys(table).sort()).toEqual(Object.keys(events).sort());
    for (const [event, script] of Object.entries(events)) {
      const [{ type, command, timeout }] = table[event][0].hooks;
      expect(type).toBe('command');
      expect(command).toBe(`'${path.join(hooksDir, 'grok', 'tars-grok.sh')}' ${script}`);
      expect(timeout).toBeGreaterThanOrEqual(10);
    }
    expect(fs.readFileSync(path.join(tmpDir, '.grok', 'hooks', 'mine.json'), 'utf8')).toBe('{"hooks":{}}');
    expect(fs.existsSync(path.join(tmpDir, '.grok', 'config.toml'))).toBe(false);
    expect(fs.existsSync(path.join(__dirname, '../../../hooks/grok/tars-grok.sh'))).toBe(true);
  });

  it('on Windows, the Node runner\'s grok/<event> (9)', async () => {
    const provider = await getProvider();
    const hooksDir = path.join(tmpDir, 'app', 'hooks');
    await provider.configureHooks(hooksDir, 'win32');
    const table = JSON.parse(fs.readFileSync(path.join(tmpDir, '.grok', 'hooks', 'tars.json'), 'utf8')).hooks as Record<string, Array<{ hooks: Array<{ command: string }> }>>;
    const command = table.Stop[0].hooks[0].command;
    expect(command).toContain('tars-hook.mjs');
    expect(command).toMatch(/grok\/on-stop/);
  });

  it('tells Tars its turns (10)', async () => {
    const provider = await getProvider();
    expect(provider.getHookConfig().supportsNativeHooks).toBe(true);
    expect(provider.getHookConfig().settingsFile).toBe(path.join(tmpDir, '.grok', 'hooks', 'tars.json'));
  });

  it('names the session it starts, its new one for a fork, and expects that one (11)', async () => {
    const provider = await getProvider();
    const { expectedLaunchSession } = await import('../../../electron/core/launch-session');
    const fresh = provider.buildInteractiveCommand({ binaryPath: 'grok', prompt: 'x', agentId: 'g1' });
    const chosen = /-s '([^']+)'/.exec(fresh)?.[1];
    expect(chosen).toMatch(UUID);
    expect(expectedLaunchSession('g1')).toBe(chosen);

    const resumed = provider.buildInteractiveCommand({ binaryPath: 'grok', prompt: '', agentId: 'g1', resumeSessionId: SESSION });
    expect(resumed).not.toMatch(/ -s /);
    expect(expectedLaunchSession('g1')).toBe(SESSION);

    const forked = provider.buildInteractiveCommand({ binaryPath: 'grok', prompt: 'x', agentId: 'g1', resumeSessionId: SESSION, forkSession: true });
    const child = /--fork-session -s '([^']+)'/.exec(forked)?.[1];
    expect(child).toMatch(UUID);
    expect(child).not.toBe(SESSION);
    expect(expectedLaunchSession('g1')).toBe(child);

    const another = provider.buildInteractiveCommand({ binaryPath: 'grok', prompt: 'x', agentId: 'g2' });
    expect(/-s '([^']+)'/.exec(another)?.[1]).not.toBe(chosen);
  });

  it('turns grok\'s own memory off for the agent\'s run, whatever the user\'s config says (14)', async () => {
    // Tars's memory only (Tars-Backend-5, row 8 of BAC-906), as for Qwen Code: a user's own [memory] enabled would turn
    // grok's back on for every agent. `--no-memory`: "Disable cross-session memory for this process" (grok 2.0.21 --help).
    const provider = await getProvider();
    for (const permissionMode of ['normal', 'plan', 'auto', 'bypass'] as const) {
      expect(provider.buildInteractiveCommand({ binaryPath: 'grok', prompt: 'x', permissionMode })).toContain(' --no-memory');
    }
    expect(provider.buildInteractiveCommand({ binaryPath: 'grok', prompt: '', resumeSessionId: '0193f6a2-7c1e-7d3b-9a4e-5f2b8c1d0e7a' })).toContain(' --no-memory');
    expect(provider.getPtyEnvVars('g1', '/work/p', []).GROK_MEMORY).toBeUndefined();
  });

  it('turns the question card off (12) and gives each window its own service, the user\'s overlay kept (13)', async () => {
    const provider = await getProvider();
    delete process.env.GROK_CONFIG;
    let env = provider.getPtyEnvVars('g1', '/work/p', []);
    expect(env.GROK_ASK_USER_QUESTION).toBe('false');
    expect(JSON.parse(env.GROK_CONFIG)).toEqual({ features: { shared_daemon: false } });

    process.env.GROK_CONFIG = '{"models":{"default_reasoning_effort":"high"},"features":{"auto_wake":true}}';
    env = provider.getPtyEnvVars('g1', '/work/p', []);
    expect(JSON.parse(env.GROK_CONFIG)).toEqual({ models: { default_reasoning_effort: 'high' }, features: { auto_wake: true, shared_daemon: false } });

    process.env.GROK_CONFIG = 'not json';
    env = provider.getPtyEnvVars('g1', '/work/p', []);
    expect(env.GROK_CONFIG).toBeUndefined();
  });

  it('turns grok\'s background workflows off, removing its hidden Execute tool (15)', async () => {
    const provider = await getProvider();
    expect(provider.getPtyEnvVars('g1', '/work/p', []).GROK_WORKFLOWS).toBe('0');
  });
});

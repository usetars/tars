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

    it('lists the grok-build default model', async () => {
      const provider = await getProvider();
      const models = provider.getModels();
      expect(models.length).toBeGreaterThan(0);
      expect(models.map(m => m.id)).toContain('grok-build');
    });

    it('uses config.toml for hooks/config', async () => {
      const provider = await getProvider();
      expect(provider.getHookConfig().settingsFile).toContain('config.toml');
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
        expect.objectContaining({ encoding: 'utf-8', stdio: 'pipe' }),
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

import { describe, expect, it, vi } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { parse as parseToml } from 'smol-toml';
import * as stallWatch from '../../../electron/services/stall-watch';
import { sleepRefusal } from '../../../electron/services/agent-sleep';
import { isConfiguredMcpServer } from '../../../electron/services/cli-mcp-servers';
import type { Proc } from '../../../electron/services/stall-watch';

/**
 * The PR #981 audit findings must stay fixed (BAC-965). Written before the code. Every way this fails:
 *
 * 1. A Claude project .mcp.json in the agent's worktree or pty cwd is ignored when projectPath names another folder,
 *    so a live MCP server stays counted as a tool at work and the agent never sleeps.
 * 2. A Claude agent on a secondary account (~/.claude-accounts/<id>) misses the servers of that account's
 *    .claude.json, and account 1 keeps reading a global CLAUDE_CONFIG_DIR its terminal removed.
 * 3. A Codex config.toml smol-toml refuses loses every declared MCP server, instead of falling back to a safe text
 *    read and saying so in the log without a secret.
 * 4. Matching by an argument path alone takes a real tool for an MCP server, and matching an executable without its
 *    declared arguments misclassifies a tool using the same binary.
 */

const SHELL = 8000;
const CLI = 8001;
const p = (pid: number, ppid: number, command: string, stat = 'S'): Proc => ({ pid, ppid, stat, age: 3000, command });
const NOW = Date.parse('2026-12-19T00:00:00.000Z');
const ago = (minutes: number) => new Date(NOW - minutes * 60_000).toISOString();

type ServerSpec = { command: string; args?: readonly string[] };

function toolAtWorkWith(cliPid: number, procs: Proc[], servers: ServerSpec[]): string | undefined {
  return (stallWatch.toolAtWork as unknown as (pid: number, table: Proc[], specs: ServerSpec[]) => string | undefined)(cliPid, procs, servers);
}

function sleepRefusalWith(over: Record<string, unknown>): string | null {
  const facts = {
    agent: { status: 'idle', statusSince: ago(40), lastTurnStartedAt: ago(42), workHandedAt: ago(43) },
    orchestrator: false,
    now: NOW,
    cliRunning: true,
    starting: false,
    resumable: true,
    owed: false,
    owes: false,
    pending: false,
    fieldInUse: false,
    procs: [],
    terminalPid: SHELL,
    ...over,
  };
  return (sleepRefusal as unknown as (f: Record<string, unknown>) => string | null)(facts);
}

function discovered(binary: string, agent?: unknown, roots?: unknown): ServerSpec[] {
  const fn = (stallWatch as unknown as Record<string, unknown>).mcpServersFor;
  if (typeof fn !== 'function') throw new Error('mcpServersFor is missing');
  return (fn as (b: string, a?: unknown, r?: unknown) => ServerSpec[])(binary, agent, roots);
}

function withTempRoot(prefix: string, run: (root: string) => void): void {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  try {
    run(root);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
}

describe('PR #981 audit: Claude project and account configuration', () => {
  it('1. reads .mcp.json from the worktree or pty cwd, not only the project path', () => {
    withTempRoot('tars-claude-worktree-mcp-', root => {
      const project = path.join(root, 'project');
      const worktree = path.join(root, 'worktree');
      fs.mkdirSync(project, { recursive: true });
      fs.mkdirSync(worktree, { recursive: true });
      fs.writeFileSync(path.join(project, '.mcp.json'), JSON.stringify({
        mcpServers: { project: { command: '/opt/project-server', args: [] } },
      }));
      fs.writeFileSync(path.join(worktree, '.mcp.json'), JSON.stringify({
        mcpServers: { worktree: { command: '/opt/worktree-server', args: ['--stdio'] } },
      }));

      const byWorktree = discovered('claude', { id: 'a1', projectPath: project, worktreePath: worktree }, { env: {}, home: root });
      expect(byWorktree).toContainEqual({ command: '/opt/worktree-server', args: ['--stdio'] });
      expect(byWorktree.some(s => s.command === '/opt/project-server')).toBe(false);

      const byPtyCwd = discovered('claude', { id: 'a1', projectPath: project, ptyCwd: worktree }, { env: {}, home: root });
      expect(byPtyCwd).toContainEqual({ command: '/opt/worktree-server', args: ['--stdio'] });

      const procs: Proc[] = [
        p(SHELL, 1, '/bin/zsh -l'),
        p(CLI, SHELL, 'claude'),
        p(8002, CLI, '/opt/worktree-server --stdio'),
      ];
      expect(toolAtWorkWith(CLI, procs, byWorktree)).toBeUndefined();
      expect(sleepRefusalWith({ binary: 'claude', procs, mcpServers: byWorktree })).toBeNull();
    });
  });

  it('2. reads the account config folder and ignores a global CLAUDE_CONFIG_DIR for account 1', () => {
    withTempRoot('tars-claude-account-mcp-', root => {
      const decoy = path.join(root, 'decoy-claude');
      const acctId = 'acct-abcdef';
      const acctDir = path.join(root, '.claude-accounts', acctId);
      fs.mkdirSync(decoy, { recursive: true });
      fs.mkdirSync(acctDir, { recursive: true });
      fs.mkdirSync(path.join(root, '.claude'), { recursive: true });
      fs.writeFileSync(path.join(root, '.claude.json'), JSON.stringify({
        mcpServers: { home: { command: '/opt/home-server', args: [] } },
      }));
      fs.writeFileSync(path.join(root, '.claude', 'mcp.json'), JSON.stringify({
        mcpServers: { tars: { command: '/opt/tars-server', args: ['--worker'] } },
      }));
      fs.writeFileSync(path.join(acctDir, '.claude.json'), JSON.stringify({
        mcpServers: { account: { command: '/opt/account-server', args: ['--acct'] } },
      }));
      fs.writeFileSync(path.join(decoy, '.claude.json'), JSON.stringify({
        mcpServers: { decoy: { command: '/opt/decoy-server', args: [] } },
      }));
      fs.writeFileSync(path.join(decoy, 'mcp.json'), JSON.stringify({
        mcpServers: { decoyMcp: { command: '/opt/decoy-mcp-server', args: [] } },
      }));
      const roots = { env: { CLAUDE_CONFIG_DIR: decoy }, home: root };

      const secondary = discovered('claude', { id: 'a2', projectPath: path.join(root, 'p'), claudeAccountId: acctId }, roots);
      expect(secondary).toContainEqual({ command: '/opt/account-server', args: ['--acct'] });
      expect(secondary).toContainEqual({ command: '/opt/tars-server', args: ['--worker'] });
      expect(secondary.some(s => s.command === '/opt/decoy-server' || s.command === '/opt/decoy-mcp-server' || s.command === '/opt/home-server')).toBe(false);

      const accountOne = discovered('claude', { id: 'a1', projectPath: path.join(root, 'p'), claudeAccountId: 'default' }, roots);
      expect(accountOne).toContainEqual({ command: '/opt/home-server', args: [] });
      expect(accountOne).toContainEqual({ command: '/opt/tars-server', args: ['--worker'] });
      expect(accountOne.some(s => s.command === '/opt/decoy-server' || s.command === '/opt/decoy-mcp-server')).toBe(false);

      const accountsOff = discovered('claude', { id: 'a3', projectPath: path.join(root, 'p') }, roots);
      expect(accountsOff).toContainEqual({ command: '/opt/decoy-server', args: [] });

      const procs: Proc[] = [
        p(SHELL, 1, '/bin/zsh -l'),
        p(CLI, SHELL, 'claude'),
        p(8002, CLI, '/opt/account-server --acct'),
      ];
      expect(toolAtWorkWith(CLI, procs, secondary)).toBeUndefined();
      expect(sleepRefusalWith({ binary: 'claude', procs, mcpServers: secondary })).toBeNull();
    });
  });
});

describe('PR #981 audit: Codex TOML fallback and process matching', () => {
  it('3. keeps Codex MCP servers when smol-toml refuses config.toml, and warns without secrets', () => {
    withTempRoot('tars-codex-toml-fallback-', root => {
      const codexHome = path.join(root, 'codex');
      fs.mkdirSync(codexHome, { recursive: true });
      const config = path.join(codexHome, 'config.toml');
      const text = [
        'mcp_servers = {',
        '  node_repl = {',
        '    command = "/Applications/ChatGPT.app/Contents/Resources/cua_node/bin/node_repl",',
        '    args = ["--require-browser-access"],',
        '    env = { OPENAI_API_KEY = "sk-secret-value" },',
        '  },',
        '  off = { command = "/opt/off", enabled = false },',
        '}',
        '',
        'note = """',
        '[mcp_servers.fake]',
        'command = "/opt/fake"',
        '"""',
        '',
        'broken line = = "sk-secret-value"',
        '',
      ].join('\n');
      fs.writeFileSync(config, text);
      expect(() => parseToml(text)).toThrow();

      const warned = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
      try {
        const servers = discovered('codex', undefined, { env: { CODEX_HOME: codexHome }, home: root });
        expect(servers).toContainEqual({
          command: '/Applications/ChatGPT.app/Contents/Resources/cua_node/bin/node_repl',
          args: ['--require-browser-access'],
        });
        expect(servers.some(s => s.command === '/opt/off' || s.command === '/opt/fake')).toBe(false);
        const logged = warned.mock.calls.map(call => call.map(String).join(' ')).join('\n');
        expect(logged).toContain(config);
        expect(logged).not.toContain('sk-secret-value');
        expect(logged).not.toContain('OPENAI_API_KEY');
        expect(logged).not.toContain('--require-browser-access');
      } finally {
        warned.mockRestore();
      }
    });
  });

  it('3b. reads the servers on both sides of a broken line in a table-form config.toml', () => {
    withTempRoot('tars-codex-toml-tables-', root => {
      const codexHome = path.join(root, 'codex');
      fs.mkdirSync(codexHome, { recursive: true });
      fs.writeFileSync(path.join(codexHome, 'config.toml'), [
        '[mcp_servers.first]',
        'command = "/opt/first"',
        'args = ["--one"]',
        '',
        'this line is not toml = =',
        '',
        '[mcp_servers.second]',
        'command = "/opt/second"',
        'args = []',
        '',
      ].join('\n'));
      const servers = discovered('codex', undefined, { env: { CODEX_HOME: codexHome }, home: root });
      expect(servers).toContainEqual({ command: '/opt/first', args: ['--one'] });
      expect(servers).toContainEqual({ command: '/opt/second', args: [] });
    });
  });

  it('4. does not match a real tool by an argument path or a configured command path alone', () => {
    const fsServer: ServerSpec[] = [{ command: '/opt/fs-mcp', args: ['/Users/u/project'] }];
    expect(isConfiguredMcpServer('claude --add-dir /Users/u/project', fsServer)).toBe(false);
    expect(isConfiguredMcpServer('node --add-dir /Users/u/project', fsServer)).toBe(false);
    expect(isConfiguredMcpServer('/opt/fs-mcp /Users/u/project', fsServer)).toBe(true);
    expect(isConfiguredMcpServer('/opt/fs-mcp --other', [{ command: '/opt/fs-mcp', args: ['--stdio'] }])).toBe(false);
    expect(isConfiguredMcpServer('/usr/bin/rsync /opt/tools/helper /backup/', [{ command: '/opt/tools/helper', args: ['--stdio'] }])).toBe(false);
    expect(isConfiguredMcpServer('/opt/tools/helper --stdio', [{ command: '/opt/tools/helper', args: ['--stdio'] }])).toBe(true);
    expect(isConfiguredMcpServer('/usr/bin/tool @sentry/mcp-server', [{ command: 'npx', args: ['-y', '@sentry/mcp-server'] }])).toBe(false);

    const procs: Proc[] = [
      p(SHELL, 1, '/bin/zsh -l'),
      p(CLI, SHELL, 'codex'),
      p(8002, CLI, 'claude --add-dir /Users/u/project'),
    ];
    expect(toolAtWorkWith(CLI, procs, fsServer)).toBe('claude --add-dir /Users/u/project');
    expect(sleepRefusalWith({ binary: 'codex', procs, mcpServers: fsServer })).toBe('busy');
  });

  it('4b. keeps wrapper, package runner and exact executable matches', () => {
    const tars = '/Applications/Tars.app/Contents/Resources/mcp-vault/dist/bundle.js';
    expect(isConfiguredMcpServer(`/Applications/Tars.app/Contents/MacOS/Tars ${tars}`, [
      { command: '/Users/u/.tars/bin/tars-mcp-node', args: [tars] },
    ])).toBe(true);
    expect(isConfiguredMcpServer('npm exec @sentry/mcp-server', [
      { command: 'npx', args: ['-y', '@sentry/mcp-server'] },
    ])).toBe(true);
    expect(isConfiguredMcpServer('/usr/local/bin/node /p/server.js --stdio', [
      { command: 'node', args: ['/p/server.js', '--stdio'] },
    ])).toBe(true);
    expect(isConfiguredMcpServer('/usr/local/bin/node /p/server.js --stdio', [
      { command: '/p/server.js', args: ['--stdio'] },
    ])).toBe(true);
    expect(isConfiguredMcpServer('claude /p/server.js --stdio', [
      { command: '/p/server.js', args: ['--stdio'] },
    ])).toBe(false);
  });
});

import { describe, expect, it } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import * as stallWatch from '../../../electron/services/stall-watch';
import { factsOf, sleepRefusal } from '../../../electron/services/agent-sleep';
import type { AgentStatus } from '../../../electron/types';
import type { Proc } from '../../../electron/services/stall-watch';

/**
 * A Codex agent must sleep at rest even when another app declares MCP servers in Codex's own config (BAC-965).
 * Written before the code. Every way this fails:
 *
 * 1. A foreign app's MCP server (ChatGPT's node_repl) is declared in Codex's config.toml or a plugin .mcp.json and
 *    runs as a Codex child. The old command-line regex does not recognize it, so it reads as a tool at work and
 *    sleepRefusal answers busy forever.
 * 2. A real tool at work, such as `npm test` or an undeclared node_repl, must stay busy and never be skipped.
 * 3. A declared MCP server that is dead or a zombie must not keep the agent busy.
 * 4. The same classification must hold on macOS, Linux and Windows: quoted paths, backslashes, drive letters,
 *    .exe and .cmd, without relying on a substring of the command line.
 * 5. Tars's wrapper execs the app binary: a configured tars-mcp-node command with a bundle argument must match the
 *    live Tars process, and a package argument must match npm exec as well as npx.
 * 6. Config discovery must read Codex's config.toml and plugin .mcp.json servers, skip disabled entries, and
 *    ignore unreadable or malformed files.
 */

const SHELL = 8000;
const CODEX = 8001;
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

const NODE_REPL_MAC = '/Applications/ChatGPT.app/Contents/Resources/cua_node/bin/node_repl';
const codexTree = (...children: Proc[]): Proc[] => [
  p(SHELL, 1, '/bin/zsh -l'),
  p(CODEX, SHELL, '/Users/u/.local/bin/codex resume 01a14fb7-9e95-7c81-8980-2b82c8316805'),
  ...children,
];

describe('Codex sleep with MCP servers declared by another app (BAC-965)', () => {
  it('1. does not count a declared foreign MCP server as a tool at work, so the agent may sleep', () => {
    const procs = codexTree(p(8002, CODEX, NODE_REPL_MAC));
    const servers = [{ command: NODE_REPL_MAC, args: [] }];
    expect(toolAtWorkWith(CODEX, procs, servers)).toBeUndefined();
    expect(sleepRefusalWith({ binary: 'codex', procs, mcpServers: servers })).toBeNull();
  });

  it('1. matches a plugin-declared foreign MCP server with its configured arguments', () => {
    const procs = codexTree(p(8002, CODEX, `${NODE_REPL_MAC} --require-browser-access`));
    const servers = [{ command: NODE_REPL_MAC, args: ['--require-browser-access'] }];
    expect(toolAtWorkWith(CODEX, procs, servers)).toBeUndefined();
    expect(sleepRefusalWith({ binary: 'codex', procs, mcpServers: servers })).toBeNull();
  });

  it('2. keeps a real tool at work busy, beside a declared foreign MCP server', () => {
    const procs = codexTree(
      p(8002, CODEX, NODE_REPL_MAC),
      p(8003, CODEX, '/bin/bash -c npm test'),
    );
    const servers = [{ command: NODE_REPL_MAC, args: [] }];
    expect(toolAtWorkWith(CODEX, procs, servers)).toBe('/bin/bash -c npm test');
    expect(sleepRefusalWith({ binary: 'codex', procs, mcpServers: servers })).toBe('busy');
  });

  it('2. does not skip an undeclared node_repl or a node build tool by command-line pattern', () => {
    const undeclared = codexTree(p(8002, CODEX, NODE_REPL_MAC));
    expect(toolAtWorkWith(CODEX, undeclared, [])).toBe(NODE_REPL_MAC);
    expect(sleepRefusalWith({ binary: 'codex', procs: undeclared, mcpServers: [] })).toBe('busy');

    const build = codexTree(p(8003, CODEX, '/opt/node/bin/node /p/build.js'));
    expect(toolAtWorkWith(CODEX, build, [{ command: NODE_REPL_MAC, args: [] }])).toBe('/opt/node/bin/node /p/build.js');
    expect(sleepRefusalWith({ binary: 'codex', procs: build, mcpServers: [{ command: NODE_REPL_MAC, args: [] }] })).toBe('busy');
  });

  it('3. a declared but dead or zombie MCP server does not keep the agent busy', () => {
    const servers = [{ command: NODE_REPL_MAC, args: [] }];
    expect(toolAtWorkWith(CODEX, codexTree(), servers)).toBeUndefined();
    expect(sleepRefusalWith({ binary: 'codex', procs: codexTree(), mcpServers: servers })).toBeNull();

    const zombie = codexTree(p(8002, CODEX, NODE_REPL_MAC, 'Z+'));
    expect(toolAtWorkWith(CODEX, zombie, servers)).toBeUndefined();
    expect(sleepRefusalWith({ binary: 'codex', procs: zombie, mcpServers: servers })).toBeNull();
  });

  it('4. classifies macOS, Linux and Windows servers by their configured command and arguments', () => {
    const cases: Array<{ name: string; command: string; args: string[]; live: string }> = [
      { name: 'macOS path', command: NODE_REPL_MAC, args: [], live: NODE_REPL_MAC },
      { name: 'Linux path with args', command: '/opt/chatgpt/resources/node_repl', args: ['--stdio'], live: '/opt/chatgpt/resources/node_repl --stdio' },
      {
        name: 'Windows exe with spaces and backslashes',
        command: 'C:\\Program Files\\ChatGPT\\resources\\node_repl.exe',
        args: ['--require-browser-access'],
        live: '"C:\\Program Files\\ChatGPT\\resources\\node_repl.exe" --require-browser-access',
      },
      {
        name: 'Windows cmd wrapper',
        command: 'C:\\Tools\\foreign_server.cmd',
        args: ['--stdio'],
        live: '"C:\\Tools\\foreign_server.cmd" --stdio',
      },
      {
        name: 'Windows forward and back slashes normalized',
        command: 'C:/Program Files/ChatGPT/resources/node_repl.exe',
        args: ['--stdio'],
        live: '"c:\\program files\\chatgpt\\resources\\node_repl.exe" --stdio',
      },
    ];
    for (const c of cases) {
      const procs = codexTree(p(8002, CODEX, c.live));
      expect(toolAtWorkWith(CODEX, procs, [{ command: c.command, args: c.args }]), c.name).toBeUndefined();
    }
  });

  it('5. matches a Tars wrapper that execs the app binary and package arguments under npm exec', () => {
    const tars = '/Applications/Tars.app/Contents/Resources/mcp-vault/dist/bundle.js';
    const wrapper = [{ command: '/Users/u/.tars/bin/tars-mcp-node', args: [tars] }];
    const tarsProcs = codexTree(p(8002, CODEX, `/Applications/Tars.app/Contents/MacOS/Tars ${tars}`));
    expect(toolAtWorkWith(CODEX, tarsProcs, wrapper)).toBeUndefined();

    const sentry = [{ command: 'npx', args: ['-y', '@sentry/mcp-server'] }];
    const sentryProcs = codexTree(p(8003, CODEX, 'npm exec @sentry/mcp-server'));
    expect(toolAtWorkWith(CODEX, sentryProcs, sentry)).toBeUndefined();
  });
});

describe('MCP server discovery from each CLI config', () => {
  it('6. reads Codex config.toml and plugin .mcp.json, skips disabled entries, and tolerates bad files', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'tars-codex-mcp-'));
    const codexHome = path.join(root, 'codex');
    try {
      fs.mkdirSync(codexHome, { recursive: true });
      fs.writeFileSync(path.join(codexHome, 'config.toml'), [
        '[mcp_servers.node_repl]',
        `command = "${NODE_REPL_MAC}"`,
        'args = []',
        '',
        '[mcp_servers.disabled]',
        'command = "/opt/disabled_server"',
        'enabled = false',
        '',
      ].join('\n'));
      const plugin = path.join(codexHome, 'plugins', 'cache', 'openai-bundled', 'unified-computer-use', '26.1215.40051');
      fs.mkdirSync(plugin, { recursive: true });
      fs.writeFileSync(path.join(plugin, '.mcp.json'), JSON.stringify({
        mcpServers: {
          cua_repl: { command: NODE_REPL_MAC, args: ['--require-browser-access'], enabled: true },
          off: { command: '/opt/off_server', enabled: false },
        },
      }));
      const bad = path.join(codexHome, 'plugins', 'broken');
      fs.mkdirSync(bad, { recursive: true });
      fs.writeFileSync(path.join(bad, '.mcp.json'), '{not json');

      const servers = discovered('codex', undefined, { env: { CODEX_HOME: codexHome }, home: root });
      expect(servers).toContainEqual({ command: NODE_REPL_MAC, args: [] });
      expect(servers).toContainEqual({ command: NODE_REPL_MAC, args: ['--require-browser-access'] });
      expect(servers.some(s => s.command === '/opt/disabled_server' || s.command === '/opt/off_server')).toBe(false);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it('6. factsOf hands the CLI\'s configured MCP servers to the sleep rule', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'tars-codex-facts-'));
    const codexHome = path.join(root, 'codex');
    const old = process.env.CODEX_HOME;
    try {
      fs.mkdirSync(codexHome, { recursive: true });
      fs.writeFileSync(path.join(codexHome, 'config.toml'), [
        '[mcp_servers.node_repl]',
        `command = "${NODE_REPL_MAC}"`,
        'args = []',
        '',
      ].join('\n'));
      process.env.CODEX_HOME = codexHome;
      const agent = {
        id: 'cx', name: 'Cody', provider: 'codex', status: 'idle', projectPath: '/p',
        skills: [], output: [], lastActivity: '',
      } as unknown as AgentStatus;
      const facts = factsOf(agent, [], NOW) as unknown as { mcpServers?: ServerSpec[] };
      expect(facts.mcpServers).toContainEqual({ command: NODE_REPL_MAC, args: [] });
    } finally {
      if (old === undefined) delete process.env.CODEX_HOME; else process.env.CODEX_HOME = old;
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
});

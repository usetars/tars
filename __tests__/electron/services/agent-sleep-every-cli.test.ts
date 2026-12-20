import { describe, it, expect } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { factsOf, sleepRefusal, type SleepFacts } from '../../../electron/services/agent-sleep';
import { cliProcess, type McpServerSpec, type Proc } from '../../../electron/services/stall-watch';
import { resolveResumeSessionId } from '../../../electron/utils/resume-session';
import { piSessionDir } from '../../../electron/services/pi-sessions';
import { piSessionFileOf } from '../../../electron/providers/pi-session-file';
import { PiProvider } from '../../../electron/providers/pi-provider';
import { mcpServersFor } from '../../../electron/services/cli-mcp-servers';
import { DATA_DIR } from '../../../electron/constants';
import type { AgentStatus } from '../../../electron/types';

/**
 * Every CLI an agent runs is put to sleep at rest and woken on its own conversation (BAC-906 line 10): Qwen Code and
 * pi here, beside claude, codex and agy (agent-sleep.test.ts). Written before the code. Every way it fails:
 *
 * 1. A Qwen Code agent's CLI is looked for as claude's (sleepBinary knew claude, codex and agy), so it is never found
 *    under its terminal and every pass says `no-process-table`: Qwen Code is never put to sleep (BAC-887).
 * 2. A pi agent is never resumable, though pi keeps each session in a file of the agent's own folder
 *    (PI_CODING_AGENT_SESSION_DIR) and Tars records its id (pi-sessions.ts): the id is looked for under ~/.claude.
 * 3. A pi agent's CLI is looked for as claude's, never found.
 * 4. A claude agent's terminal is taken to run its CLI because a qwen or a pi runs there, or the other way round.
 * 5. A pi agent woken starts a new conversation: its launch names no session file (`--session <file>`).
 * 6. The session file taken is not the one of that id: a file whose header names another session, a file of another
 *    agent's folder, a file outside the folder, or a line that is not pi's header.
 * 7. Something that is not a session id reaches pi's command line.
 * 8. A restart's fork (agent-restart.ts) continues the session under its own id, which the restart has just made a
 *    tombstone: every post of it refused, the agent never seen again.
 * 9. (measured on the VM, 17/12: codex-cli 0.163.0 and qwen-code 0.25.2 installed by npm) The CLI found is the node
 *    that starts the real one, and the real one under it reads as a tool at work, so every pass says `busy` and the
 *    agent never sleeps: codex's node wrapper starts its native binary; Qwen Code relaunches itself in a second node
 *    (its cli.js) with more memory. A tool at work under the real CLI must still keep it awake.
 */

const SHELL = 7100;
const tree = (cli: string): Proc[] => [
  { pid: SHELL, ppid: 1, stat: 'S', age: 3000, command: '/bin/bash -l' },
  { pid: 7101, ppid: SHELL, stat: 'S', age: 2900, command: cli },
  { pid: 7102, ppid: 7101, stat: 'S', age: 2900, command: 'node /opt/Tars/resources/mcp-orchestrator/dist/bundle.js' },
];
const NOW = Date.parse('2026-12-17T12:00:00.000Z');
const ago = (minutes: number) => new Date(NOW - minutes * 60_000).toISOString();
const MCP_SERVERS: McpServerSpec[] = [
  { command: 'node', args: ['/opt/Tars/resources/mcp-orchestrator/dist/bundle.js'] },
];
function facts(over: Partial<SleepFacts>): SleepFacts {
  return {
    agent: { status: 'idle', statusSince: ago(40), lastTurnStartedAt: ago(42), workHandedAt: ago(43) },
    orchestrator: false, now: NOW, cliRunning: true, starting: false, resumable: true, owed: false, owes: false,
    pending: false, fieldInUse: false, procs: [], terminalPid: SHELL, mcpServers: MCP_SERVERS, ...over,
  };
}

const ID = '3f2a9c4e-8b1d-4e6f-a7c2-5d9e0b1f2a3c';
const OTHER = '9a8b7c6d-5e4f-4a3b-8c2d-1e0f9a8b7c6d';
function piAgent(id: string): AgentStatus {
  return { id, name: 'Pip', provider: 'pi', status: 'idle', projectPath: '/p', skills: [], output: [], lastActivity: '', resumableSessionId: ID } as unknown as AgentStatus;
}
/** A session file as pi writes it: its header first, then a line per message. */
function piSession(dir: string, name: string, header: unknown): string {
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, name);
  fs.writeFileSync(file, `${typeof header === 'string' ? header : JSON.stringify(header)}\n{"type":"message","message":{"role":"user","content":"hi"}}\n`);
  return file;
}

describe('a Qwen Code agent (BAC-887)', () => {
  it('1. its qwen is found under its terminal, as npm installs it or as its binary', () => {
    expect(sleepRefusal(facts({ binary: 'qwen', procs: tree('node /usr/local/bin/qwen --resume ' + ID) }))).toBeNull();
    expect(sleepRefusal(facts({ binary: 'qwen', procs: tree('/home/u/.local/bin/qwen') }))).toBeNull();
    const agent = { id: 'qw', name: 'Q', provider: 'qwen-code', status: 'idle', projectPath: '/p', skills: [], output: [], lastActivity: '' } as unknown as AgentStatus;
    expect(factsOf(agent, [], NOW).binary).toBe('qwen');
  });

  it('4. a claude agent\'s terminal running qwen is not a claude, nor the other way round', () => {
    expect(sleepRefusal(facts({ procs: tree('node /usr/local/bin/qwen') }))).toBe('no-process-table');
    expect(sleepRefusal(facts({ binary: 'qwen', procs: tree('/usr/local/bin/claude --resume ' + ID) }))).toBe('no-process-table');
    expect(cliProcess(SHELL, tree('node /usr/local/bin/qwen'), 'claude')).toBeUndefined();
  });
});

describe('a CLI that npm starts through node (measured on the VM, 17/12)', () => {
  const N = '/srv/run/cli';
  const MCP = (ppid: number): Proc => ({ pid: ppid + 50, ppid, stat: 'S', age: 2900, command: 'node /opt/Tars/resources/mcp-orchestrator/dist/bundle.js' });
  // As ps printed them, the paths shortened: the terminal's shell, then what it started.
  const codexTree = (...under: Proc[]): Proc[] => [
    { pid: SHELL, ppid: 1, stat: 'S', age: 3000, command: '/bin/bash -l' },
    { pid: 1951, ppid: SHELL, stat: 'Ssl+', age: 15, command: `node ${N}/codex/node_modules/.bin/codex` },
    { pid: 1958, ppid: 1951, stat: 'Sl+', age: 14, command: `${N}/codex/node_modules/@openai/codex-linux-x64/vendor/x86_64-unknown-linux-musl/bin/codex` },
    MCP(1958),
    ...under,
  ];
  const qwenTree = (...under: Proc[]): Proc[] => [
    { pid: SHELL, ppid: 1, stat: 'S', age: 3000, command: '/bin/bash -l' },
    { pid: 2025, ppid: SHELL, stat: 'Ssl+', age: 15, command: `node ${N}/qwen/node_modules/.bin/qwen` },
    { pid: 2053, ppid: 2025, stat: 'Ssl', age: 10, command: `/opt/node/22/bin/node ${N}/qwen/node_modules/@qwen-code/qwen-code/cli.js` },
    MCP(2053),
    ...under,
  ];

  it('9. codex: the native codex under its node is the CLI, not a tool at work; a tool under it still is', () => {
    expect(cliProcess(SHELL, codexTree(), 'codex')?.pid).toBe(1958);
    expect(sleepRefusal(facts({ binary: 'codex', procs: codexTree() }))).toBeNull();
    expect(sleepRefusal(facts({ binary: 'codex', procs: codexTree({ pid: 1990, ppid: 1958, stat: 'S', age: 5, command: '/bin/bash -c npm test' }) }))).toBe('busy');
  });

  it('9. Qwen Code: the node it relaunches itself in is the CLI, not a tool at work; a tool under it still is', () => {
    expect(cliProcess(SHELL, qwenTree(), 'qwen')?.pid).toBe(2053);
    expect(sleepRefusal(facts({ binary: 'qwen', procs: qwenTree() }))).toBeNull();
    expect(sleepRefusal(facts({ binary: 'qwen', procs: qwenTree({ pid: 2072, ppid: 2053, stat: 'Sl', age: 9, command: 'npm install' }) }))).toBe('busy');
    // A node a qwen starts that is not Qwen Code is a tool at work.
    const other: Proc[] = [...qwenTree().slice(0, 2), { pid: 2060, ppid: 2025, stat: 'S', age: 5, command: '/opt/node/22/bin/node /p/build.js' }];
    expect(sleepRefusal(facts({ binary: 'qwen', procs: other }))).toBe('busy');
  });
});

describe('a pi agent', () => {
  it('3. its pi is found under its terminal; a claude there is not it', () => {
    expect(sleepRefusal(facts({ binary: 'pi', procs: tree('node /usr/local/bin/pi --session /h/.tars/pi/sessions/x/s.jsonl') }))).toBeNull();
    expect(sleepRefusal(facts({ binary: 'pi', procs: tree('/usr/local/bin/claude') }))).toBe('no-process-table');
    expect(sleepRefusal(facts({ procs: tree('node /usr/local/bin/pi') }))).toBe('no-process-table');
    expect(factsOf(piAgent('pi-a'), [], NOW).binary).toBe('pi');
  });

  it('2. is resumable once its session file is in its own folder, and only then', () => {
    const agent = piAgent(`pi-${Math.random().toString(36).slice(2, 8)}`);
    const dir = piSessionDir(DATA_DIR, agent.id);
    fs.rmSync(dir, { recursive: true, force: true });
    expect(resolveResumeSessionId(agent)).toBeNull();
    expect(factsOf(agent, [], NOW).resumable).toBe(false);
    piSession(dir, '2026-12-17T10-00-00-000Z_' + ID + '.jsonl', { type: 'session', version: 3, id: ID, timestamp: ago(60), cwd: '/p' });
    try {
      expect(resolveResumeSessionId(agent)).toBe(ID);
      expect(factsOf(agent, [], NOW).resumable).toBe(true);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('6. the file taken is the one whose header names that id, in that agent\'s folder alone', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-sessions-'));
    piSession(dir, 'a.jsonl', { type: 'session', id: OTHER });
    piSession(dir, `${ID}.jsonl`, 'not json at all');
    piSession(dir, 'c.jsonl', { type: 'message', id: ID });
    expect(piSessionFileOf(dir, ID)).toBeUndefined();
    const good = piSession(dir, 'b.jsonl', { type: 'session', id: ID });
    expect(piSessionFileOf(dir, ID)).toBe(good);
    expect(piSessionFileOf(dir, OTHER)).toBe(path.join(dir, 'a.jsonl'));
    expect(piSessionFileOf(path.join(dir, 'missing'), ID)).toBeUndefined();
    // Another agent's folder holds another agent's sessions: an id found only there is not this agent's.
    const mine = piAgent(`pi-${Math.random().toString(36).slice(2, 8)}`);
    const theirs = piSessionDir(DATA_DIR, `${mine.id}-other`);
    piSession(theirs, 'x.jsonl', { type: 'session', id: ID });
    try {
      expect(resolveResumeSessionId(mine)).toBeNull();
    } finally {
      fs.rmSync(theirs, { recursive: true, force: true });
    }
  });

  it('5 and 7. woken, its launch names its session file; a bad or unknown id names none', () => {
    const agentId = `pi-${Math.random().toString(36).slice(2, 8)}`;
    const dir = piSessionDir(DATA_DIR, agentId);
    const file = piSession(dir, 's.jsonl', { type: 'session', id: ID });
    const pi = new PiProvider();
    const line = (resumeSessionId?: string, forkSession = false) => pi.buildInteractiveCommand({ agentId, binaryPath: 'pi', resumeSessionId, forkSession } as never);
    try {
      expect(line(ID)).toContain(` --session '${file}'`);
      // A restart's fork: pi would go on under the id the restart tombstoned.
      expect(line(ID, true)).not.toContain('--session');
      expect(line()).not.toContain('--session');
      expect(line(OTHER)).not.toContain('--session');
      expect(line(`${ID}'; touch /tmp/owned; '`)).not.toContain('--session');
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('a grok agent (BAC-906 line 10, Grok part 2)', () => {
  const grokAgent = (): AgentStatus => ({
    id: 'gk', name: 'Grok', provider: 'grok', status: 'idle', projectPath: '/p', skills: [], output: [], lastActivity: '',
    statusSince: ago(40), lastTurnStartedAt: ago(42), workHandedAt: ago(43),
    resumableSessionId: ID,
  } as unknown as AgentStatus);

  it('1. is resumable once its session folder is under $GROK_HOME, and never before', () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'tars-grok-sleep-'));
    const saved = process.env.GROK_HOME;
    process.env.GROK_HOME = home;
    try {
      const agent = grokAgent();
      expect(resolveResumeSessionId(agent)).toBeNull();
      const before = factsOf(agent, [], NOW);
      expect(before.binary).toBe('grok');
      expect(before.resumable).toBe(false);
      expect(sleepRefusal({ ...before, cliRunning: true })).toBe('not-resumable');
      fs.mkdirSync(path.join(home, 'agent-host', 'sessions', ID), { recursive: true });
      expect(resolveResumeSessionId(agent)).toBe(ID);
      const after = factsOf(agent, [], NOW);
      expect(after.resumable).toBe(true);
      // With its grok running and nothing at work under it, the sleep pass lets it sleep.
      expect(sleepRefusal({ ...after, cliRunning: true, terminalPid: SHELL, mcpServers: MCP_SERVERS, procs: tree('grok --resume ' + ID) })).toBeNull();
    } finally {
      if (saved === undefined) delete process.env.GROK_HOME;
      else process.env.GROK_HOME = saved;
      fs.rmSync(home, { recursive: true, force: true });
    }
  });

  it('2. its grok is found under its terminal; a claude there is not it, and a tool under grok keeps it awake', () => {
    expect(sleepRefusal(facts({ binary: 'grok', procs: tree('grok --resume ' + ID) }))).toBeNull();
    expect(sleepRefusal(facts({ binary: 'grok', procs: tree('/usr/local/bin/claude') }))).toBe('no-process-table');
    expect(sleepRefusal(facts({ binary: 'grok', procs: tree('/opt/node/bin/node /opt/grok/bin/grok.js') }))).toBeNull();
    const withTool: Proc[] = [...tree('grok --resume ' + ID), { pid: 7103, ppid: 7101, stat: 'S', age: 10, command: '/bin/bash -c npm test' }];
    expect(sleepRefusal(facts({ binary: 'grok', procs: withTool }))).toBe('busy');
  });

  it('3. its MCP servers are read from $GROK_HOME/config.toml, not ~/.grok', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'tars-grok-mcp-'));
    try {
      const grokDir = path.join(root, 'grok-home');
      const home = path.join(root, 'home');
      fs.mkdirSync(grokDir, { recursive: true });
      fs.mkdirSync(path.join(home, '.grok'), { recursive: true });
      fs.writeFileSync(path.join(grokDir, 'config.toml'), '[mcp_servers.tars]\ncommand = "node"\nargs = ["/opt/Tars/resources/mcp-orchestrator/dist/bundle.js"]\n');
      fs.writeFileSync(path.join(home, '.grok', 'config.toml'), '[mcp_servers.other]\ncommand = "node"\nargs = ["/opt/other/server.js"]\n');
      const specs = mcpServersFor('grok', undefined, { env: { GROK_HOME: grokDir }, home });
      expect(specs).toEqual([{ command: 'node', args: ['/opt/Tars/resources/mcp-orchestrator/dist/bundle.js'] }]);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
});

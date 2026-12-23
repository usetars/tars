import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import Database from 'better-sqlite3';
import { factsOf, sleepRefusal, type SleepFacts } from '../../../electron/services/agent-sleep';
import { mcpServersFor, toolAtWork, type McpServerSpec, type Proc } from '../../../electron/services/stall-watch';
import { opencodeDbPath, opencodeUuidOf, sessionRestOf } from '../../../electron/providers/opencode-cli';
import type { AgentStatus } from '../../../electron/types';

/**
 * Grok, OpenCode and Kilo agents are put to sleep at rest (3.0.0: no CLI is the main one), and only when their
 * conversation is known to be taken up again with nothing lost; on any doubt they stay awake. Every way it fails,
 * written before the code:
 *
 * 1. One of the three is never resumable, so it never sleeps, whatever is on disk.
 * 2. It sleeps on a conversation its CLI no longer has: Kilo's id was taken on its shape alone, and woken, the agent
 *    would begin anew.
 * 3. OpenCode's session has two names, its own id and the UUID Tars makes from it: the tombstone, which holds the
 *    UUID, is compared with the id, never matches, and the agent sleeps on the session its restart killed.
 * 4. A subagent works on inside OpenCode or Kilo after the turn, which no process shows: the agent sleeps, and loses
 *    it. One under a subagent too. One that ended must not keep the agent awake.
 * 5. The database is locked, damaged, or laid out otherwise (Kilo is a fork, its tables are not measured): a throw that
 *    ends the pass for the whole fleet, or a guess that nothing works in it.
 * 6. Grok's or Kilo's end of turn carried no count of what it holds (an interrupted turn, an older plugin): read as
 *    nothing held. Claude Code's transcript, the fallback, says nothing of theirs.
 * 7. Grok's own service (a `sh`, a node, and a guard's `sh` and `cat`: measured on 2.0.21) reads as a tool at work, so
 *    grok is `busy` for good; or, looked through, a tool or a server under it is not seen.
 * 8. That look through grok's service changes what the stall watch reads.
 * 9. Kilo's MCP servers, which Tars hands it in its environment, read as tools at work: `busy` for good.
 * 10. Amp, whose conversation no wake resumes, begins to sleep with the others.
 */

const NOW = Date.parse('2026-12-23T12:00:00.000Z');
const SHELL = 7100;
const UUID = '3f2a9c4e-8b1d-4e6f-a7c2-5d9e0b1f2a3c';
const SES = 'ses_0123456789abcdefABCDEFghij';
const CHILD = 'ses_zyxwvutsrqponmlkjihgfedcba';
const GRANDCHILD = 'ses_aaaaaaaaaaaaaaaaaaaaaaaaaa';
const COUNTED = { crons: 0, background: 0 };

let root: string;
let project: string;
beforeEach(() => {
  root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'tars-sleep-three-')));
  project = path.join(root, 'project');
  fs.mkdirSync(project);
  vi.stubEnv('XDG_DATA_HOME', path.join(root, 'data'));
  vi.stubEnv('GROK_HOME', path.join(root, 'grok'));
});
afterEach(() => {
  vi.unstubAllEnvs();
  fs.rmSync(root, { recursive: true, force: true });
});

const agentOn = (provider: string, over: Partial<AgentStatus> = {}): AgentStatus => ({
  id: 'w', name: 'W', provider, status: 'idle', projectPath: project, skills: [], output: [], lastActivity: '', restPending: COUNTED, ...over,
} as unknown as AgentStatus);
const read = (agent: AgentStatus) => { const f = factsOf(agent, [], NOW); return { resumable: f.resumable, pending: f.pending }; };
const SAFE = { resumable: true, pending: false };

type Message = { role: string; completed?: boolean; finish?: string; error?: unknown };
const ENDED: Message = { role: 'assistant', completed: true, finish: 'stop' };
/** A session as opencode 1.19.6 keeps it (e2e/opencode-db.cjs), with the columns read here. */
function session(name: 'opencode' | 'kilo', id: string, messages: Message[], parent: string | null = null): string {
  const file = opencodeDbPath(process.env, os.homedir(), name);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const db = new Database(file);
  db.exec('CREATE TABLE IF NOT EXISTS session (id text PRIMARY KEY, parent_id text, directory text NOT NULL)');
  db.exec('CREATE TABLE IF NOT EXISTS message (id text PRIMARY KEY, session_id text NOT NULL, time_created integer NOT NULL, data text NOT NULL)');
  db.prepare('INSERT OR REPLACE INTO session VALUES (?, ?, ?)').run(id, parent, project);
  db.prepare('DELETE FROM message WHERE session_id = ?').run(id);
  messages.forEach((m, i) => db.prepare('INSERT INTO message VALUES (?, ?, ?, ?)').run(`msg_${id}_${i}`, id, i, JSON.stringify({
    role: m.role, time: { created: i, ...(m.completed ? { completed: i } : {}) }, ...(m.finish ? { finish: m.finish } : {}), ...(m.error ? { error: m.error } : {}),
  })));
  db.close();
  return file;
}
const TURN: Message[] = [{ role: 'user' }, ENDED];

describe('OpenCode and Kilo', () => {
  const both = [
    ['opencode', () => agentOn('opencode', { resumableSessionId: opencodeUuidOf(SES)!, restPending: undefined })],
    ['kilo', () => agentOn('kilo', { resumableSessionId: SES })],
  ] as const;

  it.each(both)('1, 2. %s: safe once its database has the session at rest, and not before', (name, agent) => {
    expect(read(agent()).resumable, 'no database').toBe(false);
    session(name, CHILD, TURN);
    expect(read(agent()).resumable, 'another session').toBe(false);
    session(name, SES, TURN);
    expect(read(agent())).toEqual(SAFE);
  });

  it.each(both)('3. %s: never on the session its restart killed, by the name Tars gives it', (name, make) => {
    session(name, SES, TURN);
    const agent = make();
    agent.lastKilledSessionId = agent.resumableSessionId;
    expect(read(agent).resumable).toBe(false);
  });

  it.each(both)('4. %s: awake while a session under its own works, at any depth, and safe once it ended', (name, agent) => {
    session(name, SES, TURN);
    session(name, CHILD, [{ role: 'user' }, { role: 'assistant' }], SES);
    expect(read(agent())).toEqual({ resumable: true, pending: true });
    session(name, CHILD, TURN, SES);
    expect(read(agent())).toEqual(SAFE);
    session(name, GRANDCHILD, [{ role: 'user' }], CHILD);
    expect(read(agent()).pending).toBe(true);
    session(name, GRANDCHILD, [], CHILD);
    expect(read(agent()).pending, 'made, and not begun').toBe(true);
    session(name, GRANDCHILD, [{ role: 'user' }, { role: 'assistant', error: { name: 'MessageAbortedError' } }], CHILD);
    expect(read(agent())).toEqual(SAFE);
  });

  it.each(both)('4. %s: awake on a step that asked for a tool, or a prompt not answered', (name, agent) => {
    for (const last of [{ role: 'assistant', completed: true, finish: 'tool-calls' }, { role: 'user' }]) {
      session(name, SES, [...TURN, last]);
      expect(read(agent()).pending).toBe(true);
    }
  });

  it.each(both)('5. %s: a database that cannot be read, or is laid out otherwise, is no conversation to sleep on', (name, agent) => {
    const file = session(name, SES, TURN);
    const db = new Database(file);
    db.exec('ALTER TABLE session RENAME COLUMN parent_id TO parent');
    db.close();
    expect(read(agent()).resumable, 'another layout').toBe(false);
    fs.writeFileSync(file, 'not a database, and long enough to be read as the header of one that is damaged');
    expect(read(agent()).resumable, 'damaged').toBe(false);
  });

  it('5. too many sessions under one is no answer, not a long read', () => {
    const file = session('kilo', SES, TURN);
    const db = new Database(file);
    const add = db.prepare('INSERT INTO session VALUES (?, ?, ?)');
    const say = db.prepare('INSERT INTO message VALUES (?, ?, 1, ?)');
    db.transaction(() => {
      for (let i = 0; i < 501; i++) {
        add.run(`ses_${i}`, SES, project);
        say.run(`m${i}`, `ses_${i}`, JSON.stringify({ role: 'assistant', time: { completed: 1 }, finish: 'stop' }));
      }
    })();
    db.close();
    expect(sessionRestOf(SES, file)).toBe('unknown');
  });
});

describe('what the end of a turn did not count (6)', () => {
  it('keeps a Grok and a Kilo agent awake, and a count above zero too', () => {
    session('kilo', SES, TURN);
    fs.mkdirSync(path.join(root, 'grok', 'agent-host', 'sessions', UUID), { recursive: true });
    for (const agent of [agentOn('kilo', { resumableSessionId: SES }), agentOn('grok', { resumableSessionId: UUID })]) {
      expect(read(agent), agent.provider).toEqual(SAFE);
      for (const restPending of [undefined, { crons: 1, background: 0 }, { crons: 0, background: 1 }]) {
        expect(read({ ...agent, restPending }).pending, `${agent.provider} ${JSON.stringify(restPending)}`).toBe(true);
      }
    }
  });
});

describe('Grok', () => {
  const MCP: McpServerSpec[] = [{ command: 'node', args: ['/opt/Tars/resources/mcp-orchestrator/dist/bundle.js'] }];
  const HOST = '/h/.grok/runtime/ab12/node/bin/node /h/.grok/runtime/ab12/host-dist/bin/xai-grok-agent-host.cjs --listen unix:///h/.grok/agent-host/daemon-7101.sock';
  const LAUNCHER = `/bin/sh -c socket=$1; shift; exec "$@" sh /h/.grok/agent-host/daemon-7101.sock ${HOST}`;
  const p = (pid: number, ppid: number, command: string): Proc => ({ pid, ppid, stat: 'S', age: 2900, command });
  /** The tree measured on 2.0.21, one service per window. */
  const tree = (...more: Proc[]): Proc[] => [
    p(SHELL, 1, '/bin/bash -l'), p(7101, SHELL, '/h/.grok/bin/grok --trust'),
    p(7102, 7101, LAUNCHER), p(7103, 7102, HOST), p(7104, 7103, 'node /opt/Tars/resources/mcp-orchestrator/dist/bundle.js'),
    p(7105, 7102, LAUNCHER), p(7106, 7105, 'cat'),
    ...more,
  ];
  const facts = (procs: Proc[]): SleepFacts => ({
    agent: { status: 'idle', statusSince: '2026-12-23T11:00:00.000Z' }, orchestrator: false, now: NOW, cliRunning: true, starting: false,
    resumable: true, owed: false, owes: false, pending: false, fieldInUse: false, procs, terminalPid: SHELL, binary: 'grok', mcpServers: MCP,
  });

  it('1, 2. safe once its session folder is there, and not on its tombstone', () => {
    const agent = agentOn('grok', { resumableSessionId: UUID });
    expect(read(agent).resumable).toBe(false);
    fs.mkdirSync(path.join(root, 'grok', 'agent-host', 'sessions', UUID), { recursive: true });
    expect(read(agent)).toEqual(SAFE);
    expect(read({ ...agent, lastKilledSessionId: UUID }).resumable).toBe(false);
  });

  it('7. its own service is no tool at work, and what runs under it is', () => {
    expect(sleepRefusal(facts(tree()))).toBeNull();
    for (const [what, proc] of [
      ['a tool under the service', p(7200, 7103, 'zsh -c sleep 20')],
      ['a tool that is a cat', p(7200, 7103, 'cat')],
      ['a server Tars does not know', p(7200, 7103, 'node /p/server.js')],
      ['anything beside the service', p(7200, 7101, '/bin/sh -c make')],
      ['a tool that names the service', p(7200, 7103, 'zsh -c cat /h/.grok/runtime/ab12/host-dist/bin/xai-grok-agent-host.cjs')],
    ] as const) expect(sleepRefusal(facts(tree(proc))), what).toBe('busy');
  });

  it('8. the stall watch goes on reading the service as work', () => {
    expect(toolAtWork(7101, tree(), MCP)).toBe(LAUNCHER);
  });
});

describe('the MCP servers of a Kilo agent (9)', () => {
  it('are the ones of Tars\'s record and of the user\'s file', () => {
    fs.mkdirSync(path.join(root, '.tars'));
    fs.writeFileSync(path.join(root, '.tars', 'kilo-mcp.json'), JSON.stringify({ kanban: { command: 'node', args: ['/opt/Tars/resources/mcp-kanban/dist/bundle.js'] } }));
    fs.mkdirSync(path.join(root, 'config', 'kilo'), { recursive: true });
    fs.writeFileSync(path.join(root, 'config', 'kilo', 'kilo.json'), JSON.stringify({ mcp: { notes: { type: 'local', command: ['node', '/srv/notes/server.js'] } } }));
    const servers = mcpServersFor('kilo', undefined, { home: root, env: { XDG_CONFIG_HOME: path.join(root, 'config') } });
    const under = (command: string): Proc[] => [{ pid: 1, ppid: 0, stat: 'S', age: 9, command: 'kilo' }, { pid: 2, ppid: 1, stat: 'S', age: 9, command }];
    expect(toolAtWork(1, under('node /opt/Tars/resources/mcp-kanban/dist/bundle.js'), servers)).toBeUndefined();
    expect(toolAtWork(1, under('node /srv/notes/server.js'), servers)).toBeUndefined();
    expect(toolAtWork(1, under('node /p/build.js'), servers)).toBe('node /p/build.js');
  });
});

describe('Amp (10)', () => {
  it('is never put to sleep: no wake resumes its conversation', () => {
    expect(read(agentOn('amp', { resumableSessionId: UUID })).resumable).toBe(false);
  });
});

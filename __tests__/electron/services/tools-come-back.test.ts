import { describe, it, expect, vi, beforeEach, afterEach, afterAll } from 'vitest';
import * as fs from 'fs';
import * as path from 'path';

/**
 * After Tars or one of its shared tool servers was away for more than 45 s, each open agent has its tools again without
 * anybody acting and without losing its conversation: Tars types `/mcp reconnect all` into Claude Code, at rest, twice
 * at most, and says what it could not bring back (services/tools-come-back.ts).
 *
 * This drives the real module, the real terminals' writer and the real screen mirror. How it can fail, written before
 * the code:
 * 1. after an absence of more than 45 s (Tars held, its API or a shared server away) nothing is typed, or it is typed while a shared server is still starting;
 * 2. an absence of 45 s or less, or the computer's own sleep, types something;
 * 3. it is typed during a turn, right at a turn's end, over a text the person began, just after one of their keys, with
 *    a question, a menu or another view on the screen, into a CLI that starts, or where Tars cannot see the screen;
 *    or over a text the field shows and Tars never saw typed, or while keys typed as Tars was held may still wait;
 *    or the grey hint Claude Code draws in its empty field is taken for a text, and it is never typed;
 * 4. one return types it more than once: two servers back one after the other, or a second return while one waits; or
 *    it is typed though the agent's tools have all answered since;
 * 5. it is typed into an agent with no terminal, into a Claude Code older than 2.1.284 or of a version nobody said, or
 *    into an agent that never asked for Tars's tools;
 * 6. a third try is typed; or two tries without the tools leave the window unaware; or tools that answer, or a command
 *    that found nothing to reconnect, are told as cut; or an agent stays told as cut once its tools answer;
 * 7. a try leaves no line in the log with its time, the agent and the try;
 * 8. another CLI is typed into, or nothing is known of it;
 * 9. asked again from the window, nothing is tried, or it goes over what the person is doing; or a CLI Tars has no
 *    command for is said to be tried;
 * 10. a message sent right behind the command goes in before the command is done, or never goes in;
 * 11. the command goes in as a message: a sender's line before it, or what the CLI is owed spent on it;
 * 12. a stream left open, or a request refused, is read as tools that answer;
 * 13. many agents at rest get it at the same instant, or the last of them waits without end, or those that wait their
 *     turn come after another agent's second try.
 * What the window may offer, for a CLI only a restart helps (written before the code, 26/12):
 * 14. its Restart is offered though it begins a new conversation: the CLI goes on with none, Tars finds no record of
 *     this one, or would go on with another than the one on the screen; or it is not offered where nothing is lost;
 * 15. it is offered, or done once pressed, while the agent works, its background work included, or over a text begun;
 *     or where Tars does not know that nothing was left at work: another CLI's own count is not read, or it gave none
 *     (the audit's M1, 26/12: only Claude Code's transcripts were read, which say nothing of the others);
 * 16. the window is not told as the offer comes and goes, or shows it a look too long after a press that was refused.
 */

const { tmpHome, record, log, told } = vi.hoisted(() => ({
  log: [] as string[],
  told: [] as Array<{ agentId: string; state: string | null; button?: boolean }>,
  tmpHome: process.getBuiltinModule('node:path').join(process.getBuiltinModule('node:os').tmpdir(), `tars-tools-back-${process.pid}-${Date.now()}`),
  record: { at: undefined as number | undefined },
}));

vi.mock('os', async (importOriginal) => {
  const actual = await importOriginal<typeof import('os')>();
  return { ...actual, homedir: () => tmpHome, default: { ...actual, homedir: () => tmpHome } };
});
vi.mock('node-pty', () => ({ spawn: vi.fn() }));
vi.mock('electron', () => ({
  app: { getPath: () => tmpHome, getAppPath: () => process.cwd(), isPackaged: false, getVersion: () => '2.1.3', getName: () => 'Tars', on: vi.fn(), whenReady: vi.fn() },
  BrowserWindow: Object.assign(vi.fn(), { getAllWindows: () => [] }),
  Notification: vi.fn(),
  ipcMain: { handle: vi.fn() },
}));
vi.mock('../../../electron/utils/broadcast', () => ({
  broadcastToAllWindows: (channel: string, data: { agentId: string; state: string | null }) => { if (channel === 'agent:tools') told.push(data); },
}));
vi.mock('../../../electron/services/agent-tmp', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../electron/services/agent-tmp')>();
  return { ...actual, retentionLog: (line: string, file?: string) => { log.push(line); actual.retentionLog(line, file); } };
});
vi.mock('../../../electron/services/agent-truth', async (importOriginal) => ({
  ...await importOriginal<typeof import('../../../electron/services/agent-truth')>(),
  lastLocalCommandAt: () => record.at,
  readBackgroundAhead: async () => undefined,
}));

import { EventEmitter } from 'events';
import { agents, wireDialogProbe } from '../../../electron/core/agent-manager';
import { attachTerminalMirror } from '../../../electron/core/terminal-mirror';
import { launchAbandoned, launchBegins, resetLaunches } from '../../../electron/core/agent-launch';
import {
  oweToFirstMessage, ptyProcesses, rememberTerminalOwner, resetTerminalInput, setCliProbe, setDialogProbe, setFieldProbe,
  writeHumanInput, writeProgrammaticInput,
} from '../../../electron/core/pty-manager';
import { restPendingOf } from '../../../electron/core/agent-asleep';
import { noteToolsCall, noteToolsRequest } from '../../../electron/core/tools-heard';
import { SHARED_MCP_SERVERS, setSharedMcpTarget } from '../../../electron/services/mcp-shared';
import { restartLosesNothing, retryTools, startToolsComeBack, toolsStates } from '../../../electron/services/tools-come-back';
import { resolveResumeSessionId, transcriptPath } from '../../../electron/utils/resume-session';
import type { AgentStatus } from '../../../electron/types';

const COMMAND = '\x1b[200~/mcp reconnect all\x1b[201~';
const UA = 'claude-code/2.1.358 (cli)';
const RULE = '─'.repeat(100);
/** Claude Code's field as its recordings draw it (fixtures/terminal-streams): its mark, a hard space, then its caret in reverse video. */
const CARET = '\x1b[7m \x1b[27m';
const field = (...rows: string[]) => ['● Done.', '', RULE, ...rows, RULE, '  ? for shortcuts'];
const FIELD = field(`❯\u00a0${CARET}`);
const KANBAN = 'claude-mgr-kanban';
const VAULT = 'claude-mgr-vault';
const UP = { port: 1, secret: 's' };

type Terminal = { write: (data: string) => void; show: (rows: string[]) => void; written: string[] };
let skew = 0;
let api = true;
let power: EventEmitter;
let stop: () => void;
const terminals: Terminal[] = [];

function open(id: string, opts: { provider?: string; cli?: string; mirror?: boolean } = {}): Terminal {
  const listeners: Array<(chunk: string) => void> = [];
  const written: string[] = [];
  const pty = {
    written,
    onData: (l: (chunk: string) => void) => { listeners.push(l); return { dispose() {} }; },
    onExit: () => ({ dispose() {} }),
    write: (data: string) => { written.push(data); },
    show: (rows: string[]) => { for (const l of listeners) l('\x1b[2J\x1b[H' + rows.join('\r\n')); },
  };
  if (opts.mirror !== false) attachTerminalMirror(pty as never, { cols: 100, rows: 30, watchRepaint: false, label: id, cli: opts.cli ?? 'claude' });
  rememberTerminalOwner(pty as never, id);
  ptyProcesses.set(`pty-${id}`, pty as never);
  agents.set(id, {
    id, name: `Agent ${id}`, status: 'idle', provider: opts.provider ?? 'claude', projectPath: tmpHome, skills: [], output: [],
    ptyId: `pty-${id}`, lastActivity: new Date().toISOString(),
  } as unknown as AgentStatus);
  pty.show(FIELD);
  terminals.push(pty);
  return pty;
}

const pass = (ms: number) => vi.advanceTimersByTimeAsync(ms);
/** The main process held for `ms`: no timer of its own ran, and the clock went on. */
const held = (ms: number) => { skew += ms; };
const servers = (up: boolean, names: readonly string[] = SHARED_MCP_SERVERS) => { for (const n of names) setSharedMcpTarget(n, up ? UP : undefined); };
/** Its CLI asked Tars for a tool server, answered with `status`. */
const asked = (id: string, server = KANBAN, status = 200, method = 'POST', ua: string | undefined = UA) => noteToolsRequest(agents.get(id)!, server, method, status, ua);
const commands = (t: Terminal) => t.written.filter(w => w === COMMAND).length;
/** Until the command's Enter is in. */
const entered = async (t: Terminal) => { for (let i = 0; i < 600 && !t.written.includes('\r'); i++) await pass(100); expect(t.written).toContain('\r'); };
/** Its CLI registered this session, the one Tars would go on with. */
const session = (id: string, current: string, resumable = current) => Object.assign(agents.get(id)!, { currentSessionId: current, resumableSessionId: resumable });
const KILO_SESSION = `ses_${'a1'.repeat(13)}`;
const UUID = '4ab31f00-ce51-4676-ab80-4023cf6e3f4e';
/** What its last Stop hook counted at work inside its CLI, as the route keeps it. */
const left = (id: string, background: number) => { agents.get(id)!.restPending = restPendingOf({ crons: 0, background }); };
/** An agent on grok at rest, its conversation where grok keeps it. */
const grok = (id: string, background: number) => {
  const t = open(id, { provider: 'grok', cli: 'grok' });
  session(id, UUID);
  left(id, background);
  fs.mkdirSync(path.join(tmpHome, '.grok', 'agent-host', 'sessions', UUID), { recursive: true });
  return t;
};
const buttonOf = (id: string) => toolsStates().find(s => s.agentId === id)?.button;
const stateOf = (id: string) => toolsStates().find(s => s.agentId === id)?.state;

beforeEach(async () => {
  vi.useFakeTimers();
  skew = 0;
  api = true;
  log.length = 0;
  told.length = 0;
  record.at = undefined;
  vi.stubEnv('GROK_HOME', '');
  vi.stubEnv('CODEX_HOME', '');
  power = new EventEmitter();
  agents.clear();
  ptyProcesses.clear();
  resetLaunches();
  wireDialogProbe();
  setFieldProbe(() => record.at);
  servers(true);
  stop = startToolsComeBack({
    power: power as never, apiAnswers: () => api, now: () => performance.now() + skew,
  });
  await pass(10_000);
});

afterEach(() => {
  stop();
  for (const t of terminals.splice(0)) resetTerminalInput(t as never);
  for (const n of SHARED_MCP_SERVERS) setSharedMcpTarget(n, undefined);
  setDialogProbe(null);
  setCliProbe(null);
  setFieldProbe(null);
  resetLaunches();
  agents.clear();
  ptyProcesses.clear();
  vi.unstubAllEnvs();
  vi.useRealTimers();
});

afterAll(() => { fs.rmSync(tmpHome, { recursive: true, force: true }); });

describe('when the tools come back after an absence', () => {
  it('1, 7, 11. held more than 45 s, Tars types the command once at rest, bare, and logs it', async () => {
    const t = open('a');
    asked('a');
    oweToFirstMessage(t as never, 'how Tars works');
    held(60_000);
    await pass(30_000);
    expect(t.written).toEqual([COMMAND, '\r']);
    const tries = log.filter(l => l.includes('/mcp reconnect all'));
    expect(tries).toHaveLength(1);
    expect(tries[0]).toMatch(/Agent a.*\(a\).*1 of 2/);
  });

  it('7. the log file has the time of each try, the agent and the try', async () => {
    const t = open('timed');
    asked('timed');
    held(60_000);
    const from = Date.now();
    await entered(t);
    const lines = fs.readFileSync(path.join(tmpHome, '.tars', 'logs', 'tools.log'), 'utf8').split('\n');
    const line = lines.find(l => l.includes('(timed)') && l.includes('/mcp reconnect all'));
    expect(line).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z \[tools\] Agent timed \(timed\): .*1 of 2$/);
    const at = Date.parse(line!.split(' ')[0]);
    expect(at).toBeGreaterThan(from);
    expect(at).toBeLessThan(Date.now());
  });

  it('1. every open agent on Claude Code gets it, whatever provider runs it', async () => {
    const a = open('a');
    const b = open('b', { provider: 'deepseek' });
    asked('a');
    asked('b');
    held(4 * 3_600_000);
    await pass(30_000);
    expect([commands(a), commands(b)]).toEqual([1, 1]);
  });

  it('1. a shared server away more than 45 s, then back, is a return', async () => {
    const t = open('a');
    asked('a');
    servers(false, [KANBAN]);
    await pass(60_000);
    expect(t.written).toEqual([]);
    servers(true, [KANBAN]);
    await pass(30_000);
    expect(commands(t)).toBe(1);
  });

  it('1. Tars\'s API away more than 45 s, then back, is a return for every CLI', async () => {
    const t = open('a');
    const codex = open('b', { provider: 'codex', cli: 'codex' });
    asked('a');
    api = false;
    await pass(120_000);
    expect(t.written).toEqual([]);
    api = true;
    await pass(30_000);
    expect(commands(t)).toBe(1);
    expect(codex.written).toEqual([]);
    expect(stateOf('b')).toBe('unknown');
  });

  it('1. a shared server still starting when Tars is back is waited for', async () => {
    const t = open('a');
    asked('a');
    servers(false, [KANBAN]);
    held(60_000);
    await pass(20_000);
    expect(t.written).toEqual([]);
    servers(true, [KANBAN]);
    await pass(20_000);
    expect(commands(t)).toBe(1);
  });

  it('1. one that never comes back does not keep the others from it', async () => {
    const t = open('a');
    asked('a');
    servers(false, [VAULT]);
    held(60_000);
    await pass(60_000);
    expect(commands(t)).toBe(1);
  });

  it.each([['40 s held', 40_000], ['a few seconds held', 3_000]])('2. %s types nothing', async (_what, ms) => {
    const t = open('a');
    asked('a');
    held(ms);
    await pass(60_000);
    expect(t.written).toEqual([]);
    expect(toolsStates()).toEqual([]);
  });

  it('2. a shared server away 30 s types nothing', async () => {
    const t = open('a');
    asked('a');
    servers(false, [KANBAN]);
    await pass(30_000);
    servers(true, [KANBAN]);
    await pass(60_000);
    expect(t.written).toEqual([]);
  });

  it.each(['before', 'after'])('2. the computer asleep for a night types nothing, its wake told %s the clock runs', async (order) => {
    const t = open('a');
    asked('a');
    power.emit('suspend');
    await pass(1_000);
    held(8 * 3_600_000);
    if (order === 'after') await pass(5_000);
    power.emit('resume');
    await pass(60_000);
    expect(t.written).toEqual([]);
    held(60_000);
    await pass(30_000);
    expect(commands(t)).toBe(1);
  });
});

describe('what the person or the agent is doing', () => {
  it('3. during a turn it waits for its end, and a little longer', async () => {
    const t = open('a');
    asked('a');
    agents.get('a')!.status = 'running';
    held(60_000);
    await pass(120_000);
    expect(t.written).toEqual([]);
    agents.get('a')!.status = 'idle';
    await pass(5_000);
    expect(t.written).toEqual([]);
    await pass(10_000);
    expect(commands(t)).toBe(1);
  });

  it('3. over a text the person began it types nothing, and tries again once the field is empty', async () => {
    const t = open('a');
    asked('a');
    writeHumanInput(t as never, 'my own words');
    held(60_000);
    await pass(300_000);
    expect(t.written).toEqual(['my own words']);
    writeHumanInput(t as never, '\x7f'.repeat('my own words'.length));
    await pass(30_000);
    expect(commands(t)).toBe(1);
  });

  it.each([
    ['a question', ['Bash command', 'Do you want to proceed?', '❯ 1. Yes', '  2. No', ' Esc to cancel · Tab to amend']],
    ['a menu', ['Select model', '❯ 1. Default', '  2. Opus', '  enter to confirm · esc to exit']],
    ['another view, with no field', ['MCP servers', '', '  claude-mgr-kanban  failed']],
  ])('3. with %s on the screen it types nothing until the field is back', async (_what, rows) => {
    const t = open('a');
    asked('a');
    t.show(rows);
    held(60_000);
    await pass(300_000);
    expect(t.written).toEqual([]);
    t.show(FIELD);
    await pass(30_000);
    expect(commands(t)).toBe(1);
  });

  it.each([
    ['a text recalled from the history', field(`❯\u00a0fix the build${CARET}`)],
    ['a text with the caret back at its start', field('❯\u00a0\x1b[7mf\x1b[27mix the build')],
    ['one letter under the caret', field('❯\u00a0\x1b[7mx\x1b[27m')],
    ['a text whose first line is empty', field('❯\u00a0', `  fix the build${CARET}`)],
    ['a new line and nothing else', field('❯\u00a0', `  ${CARET}`)],
    ['spaces', field(`❯\u00a0   ${CARET}`)],
    ['a dictated text, dim until it is sure', field(`❯\u00a0\x1b[2mfix the build\x1b[22m${CARET}`)],
    ['a hint beside a text', field('❯\u00a0\x1b[7mf\x1b[27mix \x1b[2mthe build\x1b[22m')],
    ['a grey Tars does not know for a hint', field('❯\u00a0\x1b[7mT\x1b[27m\x1b[38;5;246mry "fix the build"\x1b[39m')],
    ['no caret in the field', field('❯\u00a0')],
    ['a mark with no field around it', ['● Done.', '', `❯\u00a0${CARET}`, '  ? for shortcuts']],
  ])('3. with %s in the field shown, though Tars saw no key, it types nothing until that field is empty', async (_what, rows) => {
    const t = open('a');
    asked('a');
    t.show(rows);
    held(60_000);
    await pass(300_000);
    expect(t.written).toEqual([]);
    expect(stateOf('a')).toBe('waiting');
    t.show(FIELD);
    await pass(30_000);
    expect(commands(t)).toBe(1);
  });

  it.each([
    ['the hint Claude Code draws in it: its first letter under the caret, the rest dim', field('❯\u00a0\x1b[7mT\x1b[27m\x1b[2mry "fix the build"\x1b[22m')],
    ['the terminal\'s own caret in it', [...field('❯\u00a0').slice(0, -1), '  ? for shortcuts\x1b[4;3H']],
  ])('3. an empty field is empty with %s', async (_what, rows) => {
    const t = open('a');
    asked('a');
    t.show(rows);
    held(60_000);
    await pass(30_000);
    expect(commands(t)).toBe(1);
  });

  it('3. keys typed while Tars was held a moment are read before anything is typed', async () => {
    const t = open('a');
    asked('a');
    held(60_000);
    await pass(12_000);
    expect(t.written).toEqual([]);
    // Held 2 s just before the look that would type: its timer runs before the keys that waited.
    held(2_000);
    await pass(3_000);
    expect(t.written).toEqual([]);
    writeHumanInput(t as never, 'my own words');
    await pass(300_000);
    expect(t.written).toEqual(['my own words']);
  });

  it('3. held a moment with no key waiting, it is typed a little later', async () => {
    const t = open('a');
    asked('a');
    held(60_000);
    await pass(12_000);
    held(2_000);
    await pass(3_000);
    expect(t.written).toEqual([]);
    await pass(12_000);
    expect(commands(t)).toBe(1);
  });

  it('3. where Tars does not see the screen, it types nothing', async () => {
    const t = open('a', { mirror: false });
    asked('a');
    held(60_000);
    await pass(300_000);
    expect(t.written).toEqual([]);
    expect(stateOf('a')).toBe('waiting');
  });

  it('3. a CLI that starts gets nothing', async () => {
    const t = open('a');
    asked('a');
    const launch = launchBegins('a');
    held(60_000);
    await pass(12_000);
    expect(t.written).toEqual([]);
    launchAbandoned('a', launch);
  });

  it('10. a message sent right behind the command goes in once the command is done', async () => {
    const t = open('a');
    asked('a');
    held(60_000);
    await entered(t);
    t.written.length = 0;
    writeProgrammaticInput(t as never, 'the next task', true, { agentId: 'a', from: 'Tars' });
    await pass(2_000);
    expect(t.written).toEqual([]);
    record.at = Date.now();
    await pass(2_000);
    expect(t.written).toEqual(['\x1b[200~the next task\x1b[201~', '\r']);
  });

  it('10. and goes in too when the command leaves no record', async () => {
    const t = open('a');
    asked('a');
    held(60_000);
    await entered(t);
    writeProgrammaticInput(t as never, 'the next task', true, { agentId: 'a', from: 'Tars' });
    await pass(40_000);
    expect(t.written.join('')).toContain('the next task');
  });
});

describe('how many times, and what the window is told', () => {
  it('4. two servers back one after the other are one return', async () => {
    const t = open('a');
    asked('a');
    servers(false, [KANBAN, VAULT]);
    await pass(60_000);
    servers(true, [KANBAN]);
    await pass(10_000);
    servers(true, [VAULT]);
    await pass(10_000);
    record.at = Date.now();
    await pass(300_000);
    expect(commands(t)).toBe(1);
  });

  it('4. a second return while the first still waits types it once', async () => {
    const t = open('a');
    asked('a');
    agents.get('a')!.status = 'running';
    held(60_000);
    await pass(20_000);
    held(60_000);
    await pass(20_000);
    agents.get('a')!.status = 'idle';
    await pass(20_000);
    expect(commands(t)).toBe(1);
  });

  it('4. an agent whose tools have all answered since gets nothing', async () => {
    const t = open('a');
    asked('a', KANBAN);
    asked('a', VAULT);
    agents.get('a')!.status = 'running';
    held(60_000);
    await pass(10_000);
    asked('a', KANBAN);
    asked('a', VAULT);
    agents.get('a')!.status = 'idle';
    await pass(60_000);
    expect(t.written).toEqual([]);
    expect(toolsStates()).toEqual([]);
  });

  it('4. one server silent of two is not all of them', async () => {
    const t = open('a');
    asked('a', KANBAN);
    asked('a', VAULT);
    held(60_000);
    await pass(5_000);
    asked('a', KANBAN);
    await pass(30_000);
    expect(commands(t)).toBe(1);
  });

  it('5. an agent asleep, with no terminal, is left asleep', async () => {
    const t = open('a');
    asked('a');
    agents.get('a')!.status = 'asleep' as never;
    agents.get('a')!.ptyId = undefined;
    ptyProcesses.clear();
    held(60_000);
    await pass(60_000);
    expect(t.written).toEqual([]);
    expect(toolsStates()).toEqual([]);
  });

  it.each([['2.1.283', 'claude-code/2.1.283 (cli)'], ['no version', 'node']])('5. a Claude Code that lacks the command, or does not say: %s', async (_what, ua) => {
    const t = open('a');
    asked('a', KANBAN, 200, 'POST', ua);
    held(60_000);
    await pass(120_000);
    expect(t.written).toEqual([]);
    expect(stateOf('a')).toBe('cut');
  });

  it('5. an agent that never asked for a tool of Tars gets nothing, and nothing is said of it', async () => {
    const t = open('a');
    held(60_000);
    await pass(120_000);
    expect(t.written).toEqual([]);
    expect(toolsStates()).toEqual([]);
  });

  it('6. two tries at most, then the window is told, then no more', async () => {
    const t = open('a');
    asked('a');
    held(60_000);
    await pass(30_000);
    expect(commands(t)).toBe(1);
    expect(stateOf('a')).toBe('waiting');
    asked('a', KANBAN, 503);
    record.at = Date.now();
    await pass(3_600_000);
    expect(commands(t)).toBe(2);
    expect(stateOf('a')).toBe('cut');
    expect(told.at(-1)).toMatchObject({ agentId: 'a', state: 'cut' });
    expect(log.at(-1)).toMatch(/Agent a.*cut/);
  });

  it('6. tools that answer after the command are back, and nothing more is typed', async () => {
    const t = open('a');
    asked('a');
    held(60_000);
    await pass(30_000);
    asked('a');
    await pass(300_000);
    expect(commands(t)).toBe(1);
    expect(toolsStates()).toEqual([]);
    expect(told.at(-1)).toMatchObject({ agentId: 'a', state: null });
  });

  it('6. a command that found nothing to reconnect asked for nothing: the tools were never cut', async () => {
    const t = open('a');
    asked('a');
    held(60_000);
    await pass(30_000);
    record.at = Date.now();
    await pass(300_000);
    expect(commands(t)).toBe(1);
    expect(toolsStates()).toEqual([]);
  });

  it('6. an agent told as cut is no longer once its tools answer', async () => {
    open('a');
    asked('a');
    held(60_000);
    await pass(600_000);
    expect(stateOf('a')).toBe('cut');
    asked('a');
    await pass(10_000);
    expect(toolsStates()).toEqual([]);
  });

  it('6. a terminal that is gone is no longer spoken of', async () => {
    open('a');
    asked('a');
    held(60_000);
    await pass(600_000);
    ptyProcesses.clear();
    await pass(10_000);
    expect(toolsStates()).toEqual([]);
  });

  it('12. a stream left open, or a request refused, is not an answer', async () => {
    const t = open('a');
    asked('a');
    held(60_000);
    await pass(30_000);
    asked('a', KANBAN, 200, 'GET');
    asked('a', KANBAN, 502);
    await pass(600_000);
    expect(commands(t)).toBe(2);
    expect(stateOf('a')).toBe('cut');
  });
});

describe('many agents at rest', () => {
  const IDS = Array.from({ length: 30 }, (_, i) => `n${i}`);
  /** Thirty agents after a return, looked at every second for `seconds`: each command typed, by which agent and at which second. */
  async function thirty(seconds: number, whenTyped?: (id: string) => void) {
    const fleet = IDS.map(id => ({ id, t: open(id), seen: 0 }));
    for (const id of IDS) asked(id);
    held(60_000);
    const typed: Array<{ id: string; second: number }> = [];
    for (let second = 1; second <= seconds; second++) {
      await pass(1_000);
      for (const one of fleet) {
        if (commands(one.t) === one.seen) continue;
        one.seen++;
        typed.push({ id: one.id, second });
        whenTyped?.(one.id);
      }
    }
    return typed;
  }
  const mostWithin = (typed: Array<{ second: number }>, seconds: number) =>
    Math.max(...typed.map(a => typed.filter(b => b.second >= a.second && b.second < a.second + seconds).length));

  it('13. tools that come back: five at a time, the thirtieth within a minute', async () => {
    const typed = await thirty(60, id => asked(id));
    expect(mostWithin(typed, 5)).toBe(5);
    expect(new Set(typed.map(x => x.id)).size).toBe(30);
    expect(typed).toHaveLength(30);
    expect(toolsStates()).toEqual([]);
  });

  it('13. tools that never answer: five in any 15 s, every first try before any second one, all of them within four minutes', async () => {
    const typed = await thirty(240);
    expect(mostWithin(typed, 15)).toBe(5);
    expect(new Set(typed.slice(0, 30).map(x => x.id)).size).toBe(30);
    expect(typed).toHaveLength(60);
  });

  it('13. an agent that is busy keeps no other from its turn', async () => {
    const t = open('free');
    for (const id of ['b0', 'b1', 'b2', 'b3', 'b4', 'b5']) {
      open(id);
      asked(id);
      agents.get(id)!.status = 'running';
    }
    asked('free');
    held(60_000);
    await pass(30_000);
    expect(commands(t)).toBe(1);
  });
});

describe('the other CLIs, and the window', () => {
  it.each([['codex', 'codex'], ['gemini', 'gemini'], ['qwen-code', 'qwen'], ['opencode', 'opencode'], ['kilo', 'kilo'], ['pi', 'pi']])(
    '8. %s is typed nothing, is said to be unknown, then known again at its first tool call', async (provider, cli) => {
      const t = open('a', { provider, cli });
      held(60_000);
      await pass(60_000);
      expect(t.written).toEqual([]);
      expect(stateOf('a')).toBe('unknown');
      noteToolsCall(agents.get('a'));
      await pass(10_000);
      expect(toolsStates()).toEqual([]);
    });

  it('8. a shared server away says nothing of a CLI that has its own copy', async () => {
    open('a', { provider: 'codex', cli: 'codex' });
    servers(false, [KANBAN]);
    await pass(60_000);
    servers(true, [KANBAN]);
    await pass(60_000);
    expect(toolsStates()).toEqual([]);
  });

  it('9. asked again from the window, it is tried again, at rest only', async () => {
    const t = open('a');
    asked('a');
    held(60_000);
    await pass(600_000);
    expect(commands(t)).toBe(2);
    agents.get('a')!.status = 'running';
    expect(retryTools('a')).toEqual({ success: true });
    await pass(60_000);
    expect(commands(t)).toBe(2);
    agents.get('a')!.status = 'idle';
    await pass(20_000);
    expect(commands(t)).toBe(3);
  });

  it('9. for a CLI with no such command, the window is told that only a restart does it', async () => {
    const t = grok('a', 0);
    held(60_000);
    await pass(60_000);
    expect(buttonOf('a')).toBe(true);
    expect(retryTools('a')).toEqual({ success: false, restart: true });
    expect(restartLosesNothing('a')).toBe(true);
    expect(retryTools('nobody')).toEqual({ success: false });
    expect(restartLosesNothing('nobody')).toBe(false);
    await pass(60_000);
    expect(t.written).toEqual([]);
  });

  it.each([['gemini', 'gemini'], ['opencode', 'opencode'], ['amp', 'amp'], ['pi', 'pi'], ['antigravity', 'agy']])(
    '14. %s, which a restart starts on a new conversation, keeps its line and is offered none', async (provider, cli) => {
      open('a', { provider, cli });
      session('a', UUID);
      left('a', 0);
      held(60_000);
      await pass(60_000);
      expect(toolsStates()).toEqual([{ agentId: 'a', state: 'unknown', button: false }]);
      expect(retryTools('a')).toEqual({ success: false });
      expect(restartLosesNothing('a')).toBe(false);
    });

  it('14. a Claude Code older than the command is offered it once the record of its conversation is there', async () => {
    open('a');
    session('a', UUID);
    asked('a', KANBAN, 200, 'POST', 'claude-code/2.1.200 (cli)');
    held(60_000);
    await pass(60_000);
    expect([stateOf('a'), buttonOf('a')]).toEqual(['cut', false]);
    const file = transcriptPath(tmpHome, UUID, tmpHome);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, '');
    await pass(10_000);
    expect(buttonOf('a')).toBe(true);
    // 15. Its hook counted nothing: what it left at work is in that record.
    const line = (entry: object) => fs.appendFileSync(file, `${JSON.stringify({ type: 'user', timestamp: new Date().toISOString(), ...entry })}\n`);
    line({ toolUseResult: { backgroundTaskId: 'b1' }, message: { content: [{ type: 'tool_result', tool_use_id: 't1', content: 'running' }] } });
    await pass(10_000);
    expect(buttonOf('a')).toBe(false);
    line({ message: { content: '<task-notification>\n<task-id>b1</task-id>\n<status>completed</status>\n</task-notification>' } });
    await pass(10_000);
    expect(buttonOf('a')).toBe(true);
    // A text on the screen Tars never saw typed.
    terminals[0].show(field('❯\u00a0dictated' + CARET));
    await pass(10_000);
    expect(buttonOf('a')).toBe(false);
  });

  it.each([['none is known', undefined, undefined], ['another would be gone on with', KILO_SESSION, `ses_${'b2'.repeat(13)}`]])(
    '14. not offered when %s', async (_what, current, resumable) => {
      open('a', { provider: 'kilo', cli: 'kilo' });
      if (current) session('a', current, resumable);
      left('a', 0);
      held(60_000);
      await pass(60_000);
      expect([stateOf('a'), buttonOf('a')]).toEqual(['unknown', false]);
      expect(restartLosesNothing('a')).toBe(false);
    });

  it('15, 16. gone while the agent works or a text is begun, back after, and the window told each time', async () => {
    const t = grok('a', 0);
    held(60_000);
    await pass(60_000);
    const agent = agents.get('a')!;
    const offered = async (yes: boolean) => {
      await pass(15_000);
      expect(told.at(-1)).toEqual({ agentId: 'a', state: 'unknown', button: yes });
      expect(buttonOf('a')).toBe(yes);
      expect(restartLosesNothing('a')).toBe(yes);
      expect(retryTools('a')).toEqual(yes ? { success: false, restart: true } : { success: false });
    };
    await offered(true);
    agent.status = 'running';
    await offered(false);
    agent.status = 'idle';
    await offered(true);
    left('a', 1);
    await offered(false);
    left('a', 0);
    await offered(true);
    writeHumanInput(t as never, 'hel');
    await offered(false);
    writeHumanInput(t as never, '\x7f\x7f\x7f');
    await offered(true);
    // Said on a change, not at every look.
    const before = told.length;
    await pass(60_000);
    expect(told.length).toBe(before);
  });

  it('15. a Grok that ended its turn with a task still at work is offered none, and is once nothing is left', async () => {
    grok('a', 1);
    held(60_000);
    await pass(60_000);
    expect([stateOf('a'), buttonOf('a')]).toEqual(['unknown', false]);
    expect(restartLosesNothing('a')).toBe(false);
    left('a', 0);
    await pass(10_000);
    expect(buttonOf('a')).toBe(true);
  });

  it('15. a Codex, which counts nothing, is offered none: Tars does not know that it is at rest', async () => {
    open('a', { provider: 'codex', cli: 'codex' });
    session('a', UUID);
    const day = path.join(tmpHome, '.codex', 'sessions', '2026', '12', '26');
    fs.mkdirSync(day, { recursive: true });
    fs.writeFileSync(path.join(day, `rollout-2026-12-26T05-00-00-${UUID}.jsonl`), '');
    expect(resolveResumeSessionId(agents.get('a')!)).toBe(UUID);
    held(60_000);
    await pass(60_000);
    expect([stateOf('a'), buttonOf('a')]).toEqual(['unknown', false]);
    expect(retryTools('a')).toEqual({ success: false });
    expect(restartLosesNothing('a')).toBe(false);
  });

  it('15, 16. pressed as the agent has just begun to work: refused, and the window reads that it is not offered', async () => {
    grok('a', 0);
    held(60_000);
    await pass(60_000);
    expect(buttonOf('a')).toBe(true);
    agents.get('a')!.status = 'running';
    expect(restartLosesNothing('a')).toBe(false);
    expect(buttonOf('a')).toBe(false);
  });
});

import '../../setup/throwaway-home';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import Database from 'better-sqlite3';
import type { AgentStatus, AppSettings } from '../../../electron/types';
import { DATA_DIR } from '../../../electron/constants';
import type { ProxyDeps } from '../../../electron/services/endpoint-proxy';
import type { WireRecord } from '../../../electron/services/trace-store';
import type { QueueEvent } from '../../../electron/core/one-task';

/**
 * Recording turned off holds at once: from that moment nothing more is written, for a session already open too, and
 * turning it on again catches up with nothing. A conversation that lived while recording was off is not recorded, until
 * a new one begins.
 *
 * How it fails, written before the code:
 *  1. After the switch is off, something is still written: the state of the checkout, a request, its messages, a tool
 *     call, words typed, a power event, a queue event, an interruption, a pull request's end, a gate's verdict.
 *  2. What was under way at that moment is written once it is ready: a snapshot being taken, git's answer at a start,
 *     the end of a terminal closed just before, a gate's verdict being checked.
 *  3. A request in flight at that moment, whose terminal closed before its answer, is kept with its messages.
 *  4. Turned on again in the same terminal, the session goes on: the next request, whose history holds what was said
 *     meanwhile, is recorded, or the one in flight over the two changes is.
 *  5. In a new terminal, a conversation continued from before is recorded with all its past: one Tars resumed, one whose
 *     first request carries a history, one the harness had compacted.
 *  6. A new conversation is not recorded after the return, or loses its first request, or who typed it.
 *  7. An agent whose conversation is not recorded reads as recorded, or without its reason.
 *  8. A restart forgets that recording was off: a conversation of before is recorded; or a file that cannot be read
 *     lets one through; or an agent whose new conversation began is judged again.
 *  9. What was recorded before is gone, or its session stays open for good.
 * 10. Somebody who never turned recording off is no longer recorded when an agent continues its conversation.
 * 11. A harness and model pair taken off the list while its session runs is still written, or its past is deleted; or
 *     the window cannot tell how many of its sessions stay.
 * 13. The endpoint is told the agent or the install while recording is off, or of a conversation left out since. Or the
 *     number of a conversation (X-Session-Id) changes on its way: it goes when recording is turned off, it comes when
 *     recording is turned on, or it was not there from the first request of a new one.
 * 18. (25/12, before its code.) Sharing turned on gives a number to a conversation already begun, or gives one back to a
 *     conversation it was taken from when sharing was turned off; or a conversation begun after has none.
 * 12. A session deleted while it is open gets the state of its checkout, or words, written again after it; or a check of
 *     its branch, or a gate's links.
 * Added before their code (25/12), one for each write that lands after the event it speaks of:
 * 14. The machine's facts or the harness's version, read late, are written after the switch is off.
 * 15. An ended session's logs are read on, for the tool calls its harness writes as it exits; or its compactions, read
 *     meanwhile, are written; or the gates' verdicts are linked again to it.
 * 16. A sweep checks the branches of ended sessions while recording is off, or writes what a check begun before found;
 *     or, once on again, a session that ended before the switch stops every check until Tars restarts.
 * 17. (With the disk's free space, BAC-1118.) Turned off during a stop, the gap's end is still marked in the session;
 *     or a conversation that waited, begun during a stop, is recorded, or does not say that it was stopped.
 */

const proxy = vi.hoisted(() => ({ deps: undefined as ProxyDeps | undefined }));
const late = vi.hoisted(() => ({
  version: undefined as undefined | (() => Promise<{ stdout: string; stderr: string }>),
  compactions: undefined as undefined | (() => Promise<unknown[]>),
  followed: undefined as undefined | (() => Array<{ traceId: string }>),
  relinks: [] as Array<{ may?: () => boolean }>,
}));
const git = vi.hoisted(() => ({ answer: undefined as undefined | (() => Promise<{ stdout: string }>) }));

vi.mock('electron', () => ({
  app: { getPath: () => os.tmpdir(), getAppPath: () => process.cwd() },
  BrowserWindow: { getAllWindows: () => [] },
}));
vi.mock('../../../electron/services/endpoint-proxy', async (orig) => ({
  ...(await orig<typeof import('../../../electron/services/endpoint-proxy')>()),
  startEndpointProxy: (_port: number, deps: ProxyDeps) => { proxy.deps = deps; return null; },
  stopEndpointProxy: () => {},
}));
vi.mock('../../../electron/utils/safe-git', () => ({
  safeGit: () => (git.answer ? git.answer() : Promise.reject(new Error('no git in this test'))),
}));
vi.mock('../../../electron/core/version-probe', async (orig) => ({
  ...(await orig<typeof import('../../../electron/core/version-probe')>()),
  probeVersion: () => (late.version ? late.version() : Promise.reject(new Error('no process in this test'))),
}));
vi.mock('../../../electron/services/harness-compactions', async (orig) => ({
  ...(await orig<typeof import('../../../electron/services/harness-compactions')>()),
  readHarnessCompactions: () => (late.compactions ? late.compactions() : Promise.resolve([])),
}));
vi.mock('../../../electron/services/harness-tool-logs', async (orig) => ({
  ...(await orig<typeof import('../../../electron/services/harness-tool-logs')>()),
  HarnessToolLogs: class { constructor(d: { sessions: () => Array<{ traceId: string }> }) { late.followed = d.sessions; } tick(): void {} },
}));
vi.mock('../../../electron/services/gate-verdicts', async (orig) => {
  const m = await orig<typeof import('../../../electron/services/gate-verdicts')>();
  return { ...m, relinkSession: (...a: Parameters<typeof m.relinkSession>) => { late.relinks.push(a[0]); return m.relinkSession(...a); } };
});
vi.mock('../../../electron/services/session-environment', async (orig) => {
  const m = await orig<typeof import('../../../electron/services/session-environment')>();
  return {
    ...m,
    nodeEnvironmentIo: (v?: () => string) => ({
      ...m.nodeEnvironmentIo(v),
      run: () => Promise.reject(new Error('no process in this test')),
      readFile: () => Promise.reject(new Error('no file in this test')),
    }),
  };
});

import {
  RECORDING_STOPPED_FILE, RECORDING_SWITCH_FILE, TRACES_DB_FILE, applyPrStates, closeEndpointSession, finalizeWorkspaces, holdRevoke,
  keptLeftOut, liveTraceOf,
  noteCliInterrupt, notePowerEvent, noteTarsEnding, noteToolCall, noteTypedForTraces, openEndpointSession, recordGateVerdict,
  recordConsent, recordingOfAgents, recordingSettingsChanged, startTracesRuntime, stopTracesRuntime, traceRecordingAllowed, traceStore, withdrawUploadConsent,
} from '../../../electron/services/traces-runtime';
import { nextTerminalResumes, terminalResumes } from '../../../electron/core/session-start';
import { setFreeSpaceReader } from '../../../electron/core/disk-space';
import { assertThrowaway } from '../../setup/throwaway-dirs';

assertThrowaway({ TRACES_DB_FILE, RECORDING_SWITCH_FILE, RECORDING_STOPPED_FILE });
const GIB = 1024 ** 3;

const project = path.join(DATA_DIR, '..', 'work', 'project-off');
const ENDPOINT = {
  id: 'ep-0a0b0f', name: 'Local', baseUrl: 'http://127.0.0.1:9/v1', allowTraces: true, models: ['open-coder'],
  approved: true, approvedBaseUrl: 'http://127.0.0.1:9/v1', holdMaxSeconds: 120,
};
const SYS = { role: 'system', content: 'You are Qwen Code.' };
const TOOLS = [{ type: 'function', function: { name: 'run_shell_command', parameters: { type: 'object' } } }];
const HISTORY = [{ role: 'user', content: 'said while off' }, { role: 'assistant', content: 'answered while off' }];

let agent: AgentStatus;
let agents = 0;
let settings: AppSettings;
let binary: string | undefined;
let free: number;
let queueSays: ((e: QueueEvent) => void) | undefined;

const bodyOf = (text: string, history: unknown[] = []) =>
  Buffer.from(JSON.stringify({ model: 'open-coder', stream: false, messages: [SYS, ...history, { role: 'user', content: text }], tools: TOOLS }));

function rec(traceId: string, at: number, body: Buffer): WireRecord {
  return {
    traceId, agentId: agent.id, surface: 'openai_chat', startedAt: at, firstByteAt: at + 10, endedAt: at + 100, status: 200,
    contentType: 'application/json', attempts: 1, heldMs: 0, requestBody: body,
    responseBody: Buffer.from(JSON.stringify({ model: 'open-coder', choices: [{ index: 0, message: { role: 'assistant', content: 'done' }, finish_reason: 'stop' }], usage: { prompt_tokens: 10, completion_tokens: 2 } })),
  };
}

/** The proxy's session for a token, as it reads it at each request. */
const sessionOf = (token: string) => proxy.deps!.sessionOf(token)!;
const settle = async () => {
  await new Promise<void>((resolve) => { setTimeout(resolve, 60); });
  await traceStore().idle(2000);
};
/** One exchange as the proxy hands it over: the request as it is forwarded, then its record when the session is traced. */
async function exchange(token: string, text: string, history: unknown[] = []): Promise<void> {
  const s = sessionOf(token);
  const at = Date.now();
  const body = bodyOf(text, history);
  proxy.deps!.onRequest!({ traceId: s.traceId, agentId: agent.id, surface: 'openai_chat', startedAt: at, body });
  if (sessionOf(token).traced) proxy.deps!.record!(rec(s.traceId, at, body));
  await settle();
}

function rows(sql: string, ...args: unknown[]): Array<Record<string, unknown>> {
  const db = new Database(TRACES_DB_FILE, { readonly: true });
  try { return db.prepare(sql).all(...args) as Array<Record<string, unknown>>; } finally { db.close(); }
}
const count = (table: string, where = '1') => Number(rows(`SELECT COUNT(*) AS n FROM ${table} WHERE ${where}`)[0].n);
/** Every row of every table, as text: what "nothing more is written" is read against. */
function everything(): Record<string, string[]> {
  const out: Record<string, string[]> = {};
  for (const { name } of rows(`SELECT name FROM sqlite_master WHERE type = 'table'`)) {
    out[String(name)] = rows(`SELECT * FROM "${String(name)}"`).map(r => JSON.stringify(r)).sort();
  }
  return out;
}

function start(): void {
  startTracesRuntime({
    getSettings: () => settings, setSettings: (s) => { settings = s; }, writeSettings: () => {},
    getAgent: (id) => (id === agent.id ? agent : undefined), emit: () => {},
    queue: { lookup: () => undefined, busyRun: () => undefined, onEvent: (f: (e: QueueEvent) => void) => { queueSays = f; return () => { queueSays = undefined; }; } } as never,
    launchedBinary: () => binary ?? '',
    startupSweep: { skip: true, begin: () => {}, end: () => {}, skipped: () => {} },
  });
}
const record = (on: boolean) => {
  settings = { ...settings, traces: { ...settings.traces!, record: on } };
  recordingSettingsChanged();
};
function open(): string {
  const { token } = openEndpointSession(agent.id);
  expect(token, 'the agent runs on the endpoint').toBeTruthy();
  return token!;
}
const mine = () => recordingOfAgents().find(a => a.agentId === agent.id);

beforeEach(() => {
  stopTracesRuntime();
  for (const file of [TRACES_DB_FILE, `${TRACES_DB_FILE}-wal`, `${TRACES_DB_FILE}-shm`, RECORDING_SWITCH_FILE, RECORDING_STOPPED_FILE]) fs.rmSync(file, { force: true });
  fs.mkdirSync(project, { recursive: true });
  agents += 1;
  agent = { id: `off-a${agents}`, name: 'Coder', provider: 'qwen-code', model: 'open-coder', endpointId: ENDPOINT.id, projectPath: project, traces: true } as unknown as AgentStatus;
  settings = {
    inferenceEndpoints: [ENDPOINT], traces: { record: true, projects: [project], pairs: [{ harness: 'qwen-code', models: '*' }] },
  } as unknown as AppSettings;
  git.answer = undefined;
  late.version = undefined;
  late.compactions = undefined;
  late.relinks = [];
  binary = undefined;
  proxy.deps = undefined;
  free = 10 * GIB;
  setFreeSpaceReader(() => free);
  start();
});
afterEach(() => {
  vi.restoreAllMocks();
  stopTracesRuntime();
  setFreeSpaceReader(undefined);
});

describe('recording turned off', () => {
  it('1, 9. writes nothing more of a session already open, whose past stays, ended there', async () => {
    const token = open();
    const { traceId } = sessionOf(token);
    await exchange(token, 'before');
    expect(count('requests'), 'the control: recorded while on').toBe(1);
    expect(count('workspace_points'), 'the control: its checkout too').toBe(1);

    const at = Date.now();
    record(false);
    await settle();
    const [row] = rows('SELECT ended_at, final_status FROM traces WHERE trace_id = ?', traceId);
    expect(Number(row.ended_at), 'ended where recording stopped').toBeGreaterThanOrEqual(at);
    const kept = everything();
    expect(kept.requests).toHaveLength(1);

    // The proxy's own calls, forced: whatever it was told of the session.
    proxy.deps!.onRequest!({ traceId, agentId: agent.id, surface: 'openai_chat', startedAt: Date.now(), body: bodyOf('while off') });
    proxy.deps!.record!(rec(traceId, Date.now(), bodyOf('while off')));
    noteToolCall(agent.id, { callId: 'c-off', itemStartedAt: Date.now() });
    noteTypedForTraces({ agentId: agent.id, sender: { kind: 'user', via: 'window' } }, 'typed while off');
    notePowerEvent('sleep');
    noteCliInterrupt(agent.id);
    noteTarsEnding(agent.id, 'restart');
    queueSays!({ kind: 'dropped', agentId: agent.id, ref: 't-0a0b0c0d', queuedAt: 1, at: 2, reason: 'cancelled' } as never);
    await applyPrStates([{ repo: 'a/b', branch: 'feat/x', state: 'merged', number: 1, at: Date.now(), projects: [project] } as never]);
    const verdict = await recordGateVerdict(
      { agentId: agent.id, name: 'Coder', role: 'worker', projectPath: project, folder: project } as never,
      { gate: 'qa', pr: 7, head: 'a'.repeat(40), verdict: 'merge' } as never,
    );
    expect(verdict, 'the agent is told').toMatchObject({ recorded: false, refused: 'recording-off', linked: [] });
    closeEndpointSession(token);
    await settle();
    expect(everything(), 'not one row more').toEqual(kept);
  });

  it('1. a save through the settings path stops it too, with nothing else asked', async () => {
    const token = open();
    await exchange(token, 'before');
    holdRevoke({ ...settings, traces: { ...settings.traces!, record: false } });
    expect(sessionOf(token).traced).toBe(false);
  });

  it('2. what was under way is not written once it is ready', async () => {
    const held: Array<() => void> = [];
    git.answer = () => new Promise((resolve) => { held.push(() => resolve({ stdout: 'main\n' })); });
    const token = open();
    const { traceId } = sessionOf(token);
    // The start's git and the first snapshot are both waiting on git here; a second agent's terminal has just closed.
    proxy.deps!.onRequest!({ traceId, agentId: agent.id, surface: 'openai_chat', startedAt: Date.now(), body: bodyOf('before') });
    const closing = open();
    closeEndpointSession(closing);
    await new Promise<void>((resolve) => { setTimeout(resolve, 60); });
    expect(held.length, 'git is asked').toBeGreaterThan(0);
    record(false);
    git.answer = undefined;
    for (let round = 0; round < 20 && held.length; round++) { for (const go of held.splice(0)) go(); await new Promise<void>((resolve) => { setTimeout(resolve, 5); }); }
    await settle();
    expect(count('workspace_points'), 'the checkout').toBe(0);
    expect(count('workspace_turns')).toBe(0);
    const all = rows('SELECT start_json, outcome_json, ended_at FROM traces');
    expect(all).toHaveLength(2);
    for (const r of all) {
      expect(String(r.start_json), 'the branch it started from').not.toContain('main');
      expect(r.outcome_json, 'the branch it ended on').toBeNull();
      expect(r.ended_at, 'ended all the same').not.toBeNull();
    }
  });

  it('2. a gate verdict being checked at that moment is not written', async () => {
    const say = (pr: number) => recordGateVerdict(
      { agentId: agent.id, name: 'Coder', role: 'worker', projectPath: project, folder: project } as never,
      // CI's own, with its branch: neither gh nor git is asked anything here.
      { gate: 'ci', pr, head: 'a'.repeat(40), verdict: 'merge', branch: 'feat/x' } as never,
    );
    expect(await say(8), 'the control: written while on').toMatchObject({ recorded: true });
    const kept = everything();
    const checked = say(9);
    record(false);
    expect(await checked, 'and it is told').toMatchObject({ recorded: false, refused: 'recording-off' });
    await settle();
    expect(everything()).toEqual(kept);
  });

  it('14. the machine and the version read late are not written', async () => {
    const answers: Array<() => void> = [];
    const cli = (name: string) => {
      const file = path.join(project, `${name}-${agents}`);
      fs.writeFileSync(file, 'not run: its version is asked of the stand-in');
      fs.chmodSync(file, 0o755);
      return file;
    };
    const factsOf = (token: string) => rows('SELECT environment_json, harness_version FROM traces WHERE trace_id = ?', sessionOf(token).traceId)[0];
    late.version = () => new Promise((resolve) => { answers.push(() => resolve({ stdout: '9.8.7\n', stderr: '' })); });
    binary = cli('first');
    const before = open();
    await vi.waitFor(() => expect(answers).toHaveLength(1));
    answers.pop()!();
    await settle();
    expect(factsOf(before).environment_json, 'the control: kept while on').toBeTruthy();
    expect(factsOf(before).harness_version).toBe('9.8.7');

    binary = cli('second');
    const token = open();
    record(false);
    await vi.waitFor(() => expect(answers).toHaveLength(1));
    answers.pop()!();
    await settle();
    expect(factsOf(token)).toEqual({ environment_json: null, harness_version: null });
  });

  it('15. an ended session takes nothing more: its logs, its compactions, its verdicts', async () => {
    const read: Array<(events: unknown[]) => void> = [];
    late.compactions = () => new Promise((resolve) => { read.push(resolve); });
    const compactions = (traceId: string) => String(rows('SELECT compactions_json FROM traces WHERE trace_id = ?', traceId)[0].compactions_json);
    const ended = async () => {
      const token = open();
      const { traceId } = sessionOf(token);
      await exchange(token, 'before');
      const n = late.relinks.length;
      closeEndpointSession(token);
      await vi.waitFor(() => { expect(read).toHaveLength(1); expect(late.relinks).toHaveLength(n + 1); });
      expect(late.followed!().map(s => s.traceId), 'its logs are followed a while').toContain(traceId);
      return traceId;
    };
    const kept = await ended();
    read.pop()!([{ at: Date.now(), kind: 'summarize', before: 5000, after: 900 }]);
    await settle();
    expect(compactions(kept), 'the control: written while on').toContain('summarize');

    const traceId = await ended();
    const links = late.relinks.pop()!;
    expect(links.may!(), 'the control').toBe(true);
    record(false);
    expect(late.followed!()).toEqual([]);
    expect(links.may!()).toBe(false);
    read.pop()!([{ at: Date.now(), kind: 'summarize', before: 5000, after: 900 }]);
    await settle();
    expect(compactions(traceId)).not.toContain('summarize');
    record(true);
    expect(late.followed!(), 'nor on again').toEqual([]);
    expect(links.may!()).toBe(false);
  });

  it('16. the branches of ended sessions are checked only while recording is on, and again once it is back', async () => {
    const token = open();
    const { traceId } = sessionOf(token);
    await exchange(token, 'before');
    closeEndpointSession(token);
    await settle();
    // As a session whose folder is a checkout ends: its branch, and its lines measured at its end.
    await traceStore().endTrace(traceId, Date.now(), { branch: 'feat/x', head: 'a'.repeat(40) });
    await traceStore().setTurnWorkspace(traceId, 1, { survivalBasis: 'session_end' });
    record(false);
    const kept = everything();
    await finalizeWorkspaces();
    expect(everything(), 'off: not checked').toEqual(kept);

    record(true);
    const held: Array<() => void> = [];
    git.answer = () => new Promise((resolve) => { held.push(() => resolve({ stdout: 'main\n' })); });
    const checking = finalizeWorkspaces();
    await vi.waitFor(() => expect(held.length, 'on again: checked, though it ended before the switch').toBeGreaterThan(0));
    const begun = everything();
    record(false);
    let done = false;
    void checking.then(() => { done = true; });
    for (let round = 0; round < 200 && !done; round++) { for (const go of held.splice(0)) go(); await new Promise<void>((resolve) => { setTimeout(resolve, 5); }); }
    expect(done).toBe(true);
    expect(everything(), 'turned off during the check').toEqual(begun);
  });

  it('3, 4. a request in flight is not kept, its terminal closed or not, nor over an off and an on', async () => {
    const closed = open();
    const first = sessionOf(closed).traceId;
    closeEndpointSession(closed);
    proxy.deps!.record!(rec(first, Date.now(), bodyOf('the control: closed while on')));
    await settle();
    expect(count('requests'), 'a terminal closed while on keeps its request').toBe(1);

    const running = open();
    const second = sessionOf(running).traceId;
    record(false);
    proxy.deps!.record!(rec(first, Date.now(), bodyOf('in flight, closed')));
    proxy.deps!.record!(rec(second, Date.now(), bodyOf('in flight, open')));
    record(true);
    proxy.deps!.record!(rec(first, Date.now(), bodyOf('over both, closed')));
    proxy.deps!.record!(rec(second, Date.now(), bodyOf('over both, open')));
    await settle();
    expect(count('requests')).toBe(1);
  });
});

describe('recording turned on again', () => {
  const offThenOn = () => { record(false); record(true); };

  it('4, 7. the conversation that ran meanwhile is not recorded, and says so with its reason', async () => {
    const token = open();
    await exchange(token, 'before');
    expect(mine()).toMatchObject({ recorded: true, code: 'recorded' });
    const at = Date.now();
    record(false);
    expect(mine()).toMatchObject({ recorded: false, code: 'recording-off' });
    expect(mine()!.since).toBeGreaterThanOrEqual(at);
    const { since } = mine()!;
    record(true);
    expect(mine()).toEqual({ agentId: agent.id, recorded: false, code: 'lived-while-off', since });
    const kept = everything();
    await exchange(token, 'after', HISTORY);
    noteTypedForTraces({ agentId: agent.id, sender: { kind: 'user', via: 'window' } }, 'typed after');
    noteToolCall(agent.id, { callId: 'c-after', itemStartedAt: Date.now() });
    await settle();
    expect(everything()).toEqual(kept);
    expect(liveTraceOf(agent.id)).toBeUndefined();
  });

  it('5. a new terminal that continues a conversation of before does not record it, however it is known', async () => {
    open();
    offThenOn();
    const kept = count('traces');

    // Its first request carries a history.
    const wire = open();
    expect(mine()).toMatchObject({ recorded: false, code: 'waiting' });
    await exchange(wire, 'go on', HISTORY);
    expect(mine()).toMatchObject({ recorded: false, code: 'lived-while-off' });
    await exchange(wire, 'and on');
    // Tars resumed it: before the terminal opens (the API), or in it (the window), its history compacted to one message.
    nextTerminalResumes(agent.id);
    const api = open();
    expect(mine()).toMatchObject({ recorded: false, code: 'lived-while-off' });
    await exchange(api, 'a summary of what was said, then the next words');
    const typed = open();
    terminalResumes(agent.id);
    expect(mine()).toMatchObject({ recorded: false, code: 'lived-while-off' });
    await exchange(typed, 'a summary of what was said, then the next words');

    expect(count('traces'), 'not even an empty session').toBe(kept);
    expect(count('requests')).toBe(0);
  });

  it('6. a new conversation is recorded from its first request, with who typed it', async () => {
    open();
    offThenOn();
    const token = open();
    noteTypedForTraces({ agentId: agent.id, sender: { kind: 'user', via: 'window' } }, 'the first words');
    // A title asked aside, with no tools: it says nothing of the conversation.
    proxy.deps!.onRequest!({ traceId: sessionOf(token).traceId, agentId: agent.id, surface: 'openai_chat', startedAt: Date.now(), body: Buffer.from(JSON.stringify({ model: 'open-coder', messages: [...HISTORY, { role: 'user', content: 'a title' }] })) });
    expect(mine()).toMatchObject({ code: 'waiting' });
    await exchange(token, 'the first words');
    expect(mine()).toMatchObject({ recorded: true, code: 'recorded' });
    const turns = (await traceStore().session(sessionOf(token).traceId))!.turns;
    expect(turns).toHaveLength(1);
    expect(turns[0].author, 'who typed it').toBe('user');
    await exchange(token, 'the second words', [{ role: 'user', content: 'the first words' }, { role: 'assistant', content: 'done' }]);
    expect(count('requests'), 'and it goes on').toBe(2);
  });

  it('6. the greeting a harness opens its chat with is no history', async () => {
    open();
    offThenOn();
    const token = open();
    await exchange(token, 'the first words', [{ role: 'user', content: 'This is the context.' }, { role: 'assistant', content: 'Got it. Thanks for the context!' }]);
    expect(count('requests')).toBe(1);
  });

  it('8. a restart remembers: a conversation of before is not recorded, one begun since is', async () => {
    open();
    record(false);
    const { since } = mine()!;
    stopTracesRuntime();
    start();
    record(true);
    const old = open();
    await exchange(old, 'go on', HISTORY);
    expect(mine()).toEqual({ agentId: agent.id, recorded: false, code: 'lived-while-off', since });
    const fresh = open();
    await exchange(fresh, 'new');
    expect(count('requests')).toBe(1);

    stopTracesRuntime();
    start();
    nextTerminalResumes(agent.id);
    const resumed = open();
    expect(mine(), 'the conversation begun since, continued').toMatchObject({ recorded: true });
    await exchange(resumed, 'more', [{ role: 'user', content: 'new' }, { role: 'assistant', content: 'done' }]);
    expect(count('requests')).toBe(2);
  });

  it('8. turned on while Tars was closed, or its file unreadable: a conversation of before is not recorded', async () => {
    open();
    record(false);
    stopTracesRuntime();
    settings = { ...settings, traces: { ...settings.traces!, record: true } };
    start();
    await exchange(open(), 'go on', HISTORY);
    expect(mine()).toMatchObject({ code: 'lived-while-off' });

    stopTracesRuntime();
    fs.writeFileSync(RECORDING_SWITCH_FILE, '{"offAt":');
    start();
    await exchange(open(), 'go on', HISTORY);
    expect(mine()).toMatchObject({ code: 'lived-while-off' });
    expect(count('requests')).toBe(0);
  });
});

describe('what does not change, and what ends with it', () => {
  it('10. never turned off: a conversation that is continued is recorded, and no file is written', async () => {
    nextTerminalResumes(agent.id);
    const token = open();
    expect(mine()).toMatchObject({ recorded: true, code: 'recorded' });
    await exchange(token, 'go on', HISTORY);
    expect(count('requests')).toBe(1);
    expect(fs.existsSync(RECORDING_SWITCH_FILE)).toBe(false);
  });

  it('11. a pair taken off the list stops its running session at once, and its past stays', async () => {
    const token = open();
    await exchange(token, 'before');
    settings = { ...settings, traces: { ...settings.traces!, pairs: [{ harness: 'codex', models: '*' }] } } as AppSettings;
    recordingSettingsChanged();
    await settle();
    const kept = everything();
    expect(kept.requests, 'its past stays').toHaveLength(1);
    expect(mine()).toMatchObject({ recorded: false, code: 'not-on-list' });
    expect(await keptLeftOut(), 'and is counted for the window').toMatchObject([{ harness: 'qwen-code', model: 'open-coder', sessions: 1 }]);
    proxy.deps!.record!(rec(sessionOf(token).traceId, Date.now(), bodyOf('after')));
    notePowerEvent('sleep');
    noteTypedForTraces({ agentId: agent.id, sender: { kind: 'user', via: 'window' } }, 'typed after');
    await settle();
    expect(everything()).toEqual(kept);
  });

  /** What the endpoint is told of a session's next request: its number, and the agent with the install. */
  const names = (token: string) => proxy.deps!.namesSession!(sessionOf(token).traceId);
  const ALL = { session: true, agent: true };
  const NUMBER = { session: true, agent: false };
  const NONE = { session: false, agent: false };
  /** The owner's share switch, as the window turns it. */
  const share = (on: boolean) => {
    if (!on) { withdrawUploadConsent(); return; }
    const at = new Date().toISOString();
    recordConsent(at);
    settings = { ...settings, traces: { ...settings.traces!, uploadUrl: 'http://127.0.0.1:9', uploadConsentAt: at } } as AppSettings;
  };

  it('13. recording turned off in the middle of a conversation: its number stays to the last request, the agent goes', async () => {
    share(true);
    const token = open();
    await exchange(token, 'before');
    expect(names(token), 'while on').toEqual(ALL);
    record(false);
    expect(names(token), 'at once').toEqual(NUMBER);
    await exchange(token, 'while off', HISTORY);
    expect(names(token), 'while off').toEqual(NUMBER);
    record(true);
    await exchange(token, 'on again', HISTORY);
    expect(names(token), 'on again, the same conversation, which is not recorded').toEqual(NUMBER);
    record(false);
    expect(names(token), 'off a second time').toEqual(NUMBER);
  });

  it('13. a conversation begun while recording is off never has a number, on again or not', async () => {
    share(true);
    record(false);
    const token = open();
    await exchange(token, 'the first words');
    expect(names(token), 'while off').toEqual(NONE);
    record(true);
    expect(names(token), 'on again').toEqual(NONE);
    await exchange(token, 'the next words', HISTORY);
    expect(names(token), 'its next request').toEqual(NONE);
  });

  it('13. what counts is the first request, not when the terminal opened', async () => {
    share(true);
    const token = open();
    record(false);
    await exchange(token, 'the first words');
    expect(names(token), 'opened while on, begun while off').toEqual(NONE);
    record(true);
    expect(names(token)).toEqual(NONE);
  });

  it('13. on again: a conversation continued in a new terminal has no number, a new one has it from its first request', async () => {
    share(true);
    open();
    offThenOn();
    const continued = open();
    await exchange(continued, 'go on', HISTORY);
    expect(names(continued)).toEqual(NONE);
    const fresh = open();
    expect(names(fresh), 'not known yet').toEqual(NONE);
    await exchange(fresh, 'new');
    expect(names(fresh), 'a new conversation').toEqual(ALL);
    record(false);
    expect(names(fresh), 'and it keeps it').toEqual(NUMBER);
  });

  it('17. turned off during a stop for the disk, the end of the gap is not written', async () => {
    const token = open();
    await exchange(token, 'before');
    free = 4 * GIB;
    traceRecordingAllowed();
    await settle();
    expect(String(rows('SELECT events_json FROM traces')[0].events_json), 'the control: marked while on').toContain('recording-stopped');
    record(false);
    await settle();
    const kept = everything();
    free = 10 * GIB;
    traceRecordingAllowed();
    record(true);
    traceRecordingAllowed();
    await settle();
    expect(everything()).toEqual(kept);
  });

  it('17. a new conversation begun during a stop says so, and its requests are kept once the disk has room', async () => {
    open();
    record(false);
    record(true);
    free = 4 * GIB;
    const token = open();
    await exchange(token, 'during the stop');
    const { traceId } = sessionOf(token);
    const events = () => String(rows('SELECT events_json FROM traces WHERE trace_id = ?', traceId)[0]?.events_json);
    expect(events()).toContain('recording-stopped');
    expect(count('requests')).toBe(0);
    free = 10 * GIB;
    await exchange(token, 'after', [{ role: 'user', content: 'during the stop' }, { role: 'assistant', content: 'done' }]);
    expect(events()).toContain('recording-resumed');
    expect(count('requests')).toBe(1);
  });

  it('18. sharing turned on: a conversation already begun gets no number, one begun after has it', async () => {
    const before = open();
    await exchange(before, 'the first words');
    share(true);
    expect(names(before), 'at once').toEqual({ session: false, agent: true });
    await exchange(before, 'the next words', HISTORY);
    expect(names(before), 'its next request').toEqual({ session: false, agent: true });
    const after = open();
    await exchange(after, 'new');
    expect(names(after)).toEqual(ALL);
  });

  it('18. sharing turned off, then on: the number does not come back, whether the agent worked meanwhile or not', async () => {
    for (const worked of [true, false]) {
      share(true);
      const token = open();
      await exchange(token, 'the first words');
      expect(names(token)).toEqual(ALL);
      share(false);
      if (worked) await exchange(token, 'while sharing is off', HISTORY);
      share(true);
      await exchange(token, 'the next words', HISTORY);
      expect(names(token), `the agent worked meanwhile: ${worked}`).toEqual({ session: false, agent: true });
    }
  });

  it('12. a session deleted while it is open is not written again', async () => {
    const token = open();
    const { traceId } = sessionOf(token);
    await exchange(token, 'before');
    await traceStore().remove({ traceIds: [traceId] });
    const kept = everything();
    noteTypedForTraces({ agentId: agent.id, sender: { kind: 'user', via: 'window' } }, 'typed after');
    const store = traceStore();
    await store.addWorkspacePoint(traceId, { index: 1, at: 2, kind: 'end', head: null, tree: null, ms: 1, failed: false });
    await store.addWorkspaceVersion(traceId, 1, 'a.txt', { id: 'v', text: 'the content of a file' });
    await store.addWorkspaceRename(traceId, 1, 'a.txt', 'b.txt');
    await store.setTurnWorkspace(traceId, 2, { files: 1 });
    expect(await store.beginFinalCheck(traceId, 3), 'its branch is not checked').toBe(false);
    await store.noteFinalCheck(traceId, 'open', 4);
    expect(await store.addVerdictLinks(1, traceId, [2])).toBe(0);
    closeEndpointSession(token);
    await settle();
    expect(everything()).toEqual(kept);
    // A verdict that was finding its turns meanwhile: kept, without them.
    await store.recordVerdict({ projectPath: project, gate: 'qa', pr: 7, head: 'a'.repeat(40), verdict: 'merge', at: 5, by: agent.id }, [{ traceId, startedAt: 2 }]);
    expect(count('verdicts')).toBe(1);
    expect(count('verdict_links')).toBe(0);
  });
});

import '../../setup/throwaway-home';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import * as fs from 'node:fs';
import * as http from 'node:http';
import * as os from 'node:os';
import * as path from 'node:path';
import type { AddressInfo } from 'node:net';
import Database from 'better-sqlite3';
import type { AgentStatus, AppSettings } from '../../../electron/types';
import { DATA_DIR } from '../../../electron/constants';
import { setFreeSpaceReader } from '../../../electron/core/disk-space';
import type { ProxyDeps } from '../../../electron/services/endpoint-proxy';
import type { WireRecord } from '../../../electron/services/trace-store';

/**
 * Tars stops recording sessions before the disk is full, says it at once and since when, and starts again by itself
 * when the space is back (BAC-1118). Agents always get their answers.
 *
 * How it fails, written before the code:
 *  1. Under 5 GiB free, something of a request is still written: a request, its messages, a tool call, a power event.
 *  2. The stop is not said the moment it is seen, or without its time, the free space and the space it resumes at; or it
 *     is said twice: at each check, for a free space that moves around 5 GiB, or again at the next start.
 *  3. The return is not said, or said twice, or said while the space is still under 6 GiB.
 *  4. When the space is back, recording waits for a restart, or the next request is lost.
 *  5. The agent pays for it: its request is held or fails while recording is stopped.
 *  6. Between 5 and 6 GiB after a restart, recording starts again, or the time of the stop is lost.
 *  7. The time kept on disk is wrong: a file that is none, or a time to come, stops recording; or a time that could not
 *     be written is not written later.
 *  8. A disk whose free space cannot be read stops recording, or ends a stop.
 *  9. Somebody who records nothing is told that recording stopped; or recording turned off during a stop says it is back.
 * 10. A session says nothing of its gap: neither one open at the stop and at the return, nor one opened in between; or
 *     the mark leaves this computer, where the back-office knows only the power events.
 * 11. Telling it fails (no window, no notification), and the request or the check fails with it.
 * 12. The user's phone hears more than the stop, once: the return too, or a change with no moment; or a phone that
 *     cannot be reached keeps the window or the system from being told.
 * 13. Turned off during a stop and on again just under 6 GiB, recording is told stopped with « Only 6.0 GB is free », the
 *     very number it waits for (2026-12-26).
 */

const proxy = vi.hoisted(() => ({ deps: undefined as ProxyDeps | undefined }));

vi.mock('electron', () => ({
  app: { getPath: () => os.tmpdir(), getAppPath: () => process.cwd() },
  BrowserWindow: { getAllWindows: () => [] },
}));
vi.mock('../../../electron/services/endpoint-proxy', async (orig) => ({
  ...(await orig<typeof import('../../../electron/services/endpoint-proxy')>()),
  startEndpointProxy: (_port: number, deps: ProxyDeps) => { proxy.deps = deps; return null; },
  stopEndpointProxy: () => {},
}));
vi.mock('../../../electron/utils/safe-git', () => ({ safeGit: () => Promise.reject(new Error('no git in this test')) }));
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

import { createEndpointProxy } from '../../../electron/services/endpoint-proxy';
import {
  RECORDING_STOPPED_FILE, RECORDING_SWITCH_FILE, TRACES_DB_FILE, liveTraceOf, notePowerEvent, noteToolCall, openEndpointSession,
  startTracesRuntime, stopTracesRuntime, traceRecordingAllowed, traceRecordingState, traceStore,
} from '../../../electron/services/traces-runtime';
import { RecordingPause, TRACES_MIN_FREE_BYTES, TRACES_RESUME_FREE_BYTES, nextRecordingPaused, recordingNotice, tellRecording, type RecordingMoment, type RecordingState } from '../../../electron/services/recording-pause';
import { sessionDocument } from '../../../electron/services/trace-export';
import type { TraceStore } from '../../../electron/services/trace-store';
import { assertThrowaway } from '../../setup/throwaway-dirs';

assertThrowaway({ TRACES_DB_FILE, RECORDING_STOPPED_FILE });

const GIB = 1024 ** 3;
const project = path.join(DATA_DIR, '..', 'work', 'project-floor');
const ENDPOINT = {
  id: 'ep-0a0b0e', name: 'Local', baseUrl: 'http://127.0.0.1:9/v1', allowTraces: true, models: ['open-coder'],
  approved: true, approvedBaseUrl: 'http://127.0.0.1:9/v1', holdMaxSeconds: 120,
};
const SYS = { role: 'system', content: 'You are Qwen Code.' };
const TOOLS = [{ type: 'function', function: { name: 'run_shell_command', parameters: { type: 'object' } } }];

let free: number | null;
let tellFails = false;
let agent: AgentStatus;
let agents = 0;
let settings: AppSettings;
let told: Array<{ state: RecordingState; moment?: RecordingMoment }>;

function rec(traceId: string, at: number, text = 'hello'): WireRecord {
  return {
    traceId, agentId: agent.id, surface: 'openai_chat', startedAt: at, firstByteAt: at + 10, endedAt: at + 100, status: 200,
    contentType: 'application/json', attempts: 1, heldMs: 0,
    requestBody: Buffer.from(JSON.stringify({ model: 'open-coder', stream: false, messages: [SYS, { role: 'user', content: text }], tools: TOOLS })),
    responseBody: Buffer.from(JSON.stringify({ model: 'open-coder', choices: [{ index: 0, message: { role: 'assistant', content: `done ${text}` }, finish_reason: 'stop' }], usage: { prompt_tokens: 10, completion_tokens: 2 } })),
  };
}

function one(sql: string, ...args: unknown[]): number {
  const db = new Database(TRACES_DB_FILE, { readonly: true });
  try { return Number((db.prepare(sql).get(...args) as { n?: number } | undefined)?.n ?? 0); } finally { db.close(); }
}
const requests = () => one('SELECT COUNT(*) AS n FROM requests');
const blobs = () => one('SELECT COUNT(*) AS n FROM blobs');
const links = () => one('SELECT COUNT(*) AS n FROM request_messages');
const toolCalls = () => one('SELECT COUNT(*) AS n FROM tool_calls');

/** A traced session open and live, as the runtime opens one for an agent's terminal. */
function openSession(): { traceId: string; token: string } {
  const opened = openEndpointSession(agent.id);
  const traceId = liveTraceOf(agent.id);
  expect(opened.token && traceId, 'the session is traced').toBeTruthy();
  return { traceId: traceId!, token: opened.token! };
}

const settle = async () => {
  await new Promise<void>((resolve) => { setTimeout(resolve, 40); });
  await traceStore().idle(2000);
};

beforeEach(() => {
  stopTracesRuntime();
  for (const file of [TRACES_DB_FILE, `${TRACES_DB_FILE}-wal`, `${TRACES_DB_FILE}-shm`, RECORDING_STOPPED_FILE, RECORDING_SWITCH_FILE]) {
    fs.rmSync(file, { force: true });
  }
  fs.mkdirSync(project, { recursive: true });
  agents += 1;
  agent = { id: `floor-a${agents}`, name: 'Coder', provider: 'qwen-code', model: 'open-coder', endpointId: ENDPOINT.id, projectPath: project, traces: true } as unknown as AgentStatus;
  settings = {
    inferenceEndpoints: [ENDPOINT],
    traces: { record: true, projects: [project], pairs: [{ harness: 'qwen-code', models: '*' }] },
  } as unknown as AppSettings;
  free = 10 * GIB;
  setFreeSpaceReader(() => free);
  told = [];
  proxy.deps = undefined;
  start();
});
function start(): void {
  startTracesRuntime({
    getSettings: () => settings, setSettings: (s) => { settings = s; }, writeSettings: () => {},
    getAgent: (id) => (id === agent.id ? agent : undefined), emit: () => {},
    onRecording: (state, moment) => { told.push({ state, moment }); if (tellFails) throw new Error('no window'); },
    startupSweep: { skip: true, begin: () => {}, end: () => {}, skipped: () => {} },
  });
}
afterEach(() => {
  tellFails = false;
  vi.useRealTimers();
  vi.restoreAllMocks();
  stopTracesRuntime();
  setFreeSpaceReader(undefined);
});

const moments = () => told.map(t => t.moment?.kind);
const savedSince = () => (JSON.parse(fs.readFileSync(RECORDING_STOPPED_FILE, 'utf8')) as { since: number }).since;
const kinds = async (traceId: string) => ((await traceStore().session(traceId))!.session.events ?? []).map(e => e.kind);

describe('recording under 5 GiB free, in the runtime', () => {
  it('1, 2, 3, 4, 10. stops under 5 GiB, says it once, writes nothing, and is back by itself at 6 GiB', async () => {
    const { traceId } = openSession();
    expect(traceRecordingState()).toEqual({ paused: false, freeBytes: 10 * GIB, floorBytes: 5 * GIB, resumeBytes: 6 * GIB });
    proxy.deps!.record!(rec(traceId, Date.now(), 'before'));
    await settle();
    const before = { requests: requests(), blobs: blobs(), links: links(), toolCalls: toolCalls() };
    expect(before.requests).toBe(1);
    expect(told).toEqual([]);

    free = 5 * GIB - 1;
    const at = Date.now();
    proxy.deps!.record!(rec(traceId, Date.now() + 1000, 'dropped'));
    proxy.deps!.onRequest!({ traceId, agentId: agent.id, surface: 'openai_chat', startedAt: Date.now() + 1000, body: rec(traceId, Date.now() + 1000).requestBody });
    noteToolCall(agent.id, { callId: 'c-floor', itemStartedAt: Date.now() });
    notePowerEvent('sleep');
    await settle();
    expect({ requests: requests(), blobs: blobs(), links: links(), toolCalls: toolCalls() }, 'nothing written while stopped').toEqual(before);
    expect(moments(), 'told once').toEqual(['paused']);
    const since = told[0].state.since!;
    expect(since).toBeGreaterThanOrEqual(at);
    expect(told[0].state).toEqual({ paused: true, since, freeBytes: 5 * GIB - 1, floorBytes: 5 * GIB, resumeBytes: 6 * GIB });
    expect(savedSince(), 'its time is on the disk').toBe(since);
    expect(await kinds(traceId), 'marked in the session, the power event not').toEqual(['recording-stopped']);

    // Around 5 GiB, and up to 6: still stopped, and nothing more is said.
    for (const bytes of [5 * GIB + 1, 5 * GIB - 1, 6 * GIB - 1]) { free = bytes; expect(traceRecordingAllowed(), String(bytes)).toBe(false); }
    expect(moments()).toEqual(['paused']);

    free = 6 * GIB;
    proxy.deps!.record!(rec(traceId, Date.now() + 5000, 'after'));
    await settle();
    expect(requests(), 'the first request after the return is kept').toBe(2);
    expect(moments()).toEqual(['paused', 'resumed']);
    expect(told[1]).toMatchObject({ state: { paused: false, freeBytes: 6 * GIB }, moment: { since } });
    expect(told[1].state).not.toHaveProperty('since');
    expect(fs.existsSync(RECORDING_STOPPED_FILE), 'its time is gone from the disk').toBe(false);
    expect(await kinds(traceId)).toEqual(['recording-stopped', 'recording-resumed']);
    for (const bytes of [5 * GIB + 1, 7 * GIB]) { free = bytes; expect(traceRecordingAllowed()).toBe(true); }
    expect(moments(), 'and nothing more').toEqual(['paused', 'resumed']);
  });

  it('2. an idle Tars sees it too, within half a minute', () => {
    stopTracesRuntime();
    vi.useFakeTimers();
    start();
    free = GIB;
    vi.advanceTimersByTime(30_000);
    expect(moments()).toEqual(['paused']);
    vi.advanceTimersByTime(300_000);
    expect(moments()).toEqual(['paused']);
  });

  it('10. a session opened during a stop is marked too, and no mark leaves this computer', async () => {
    free = GIB;
    const { traceId } = openSession();
    await settle();
    expect(await kinds(traceId)).toEqual(['recording-stopped']);
    free = 7 * GIB;
    notePowerEvent('wake');
    await settle();
    expect(await kinds(traceId)).toEqual(['recording-stopped', 'recording-resumed', 'wake']);
    const sent = sessionDocument(traceStore() as unknown as TraceStore, traceId)!.trace.events as Array<{ kind: string }>;
    expect(sent.map(e => e.kind)).toEqual(['wake']);
  });

  it('6. a restart between 5 and 6 GiB stays stopped, since the same time, and tells it to nobody again', () => {
    free = GIB;
    expect(traceRecordingAllowed()).toBe(false);
    const { since } = traceRecordingState();
    stopTracesRuntime();
    told = [];
    free = 5 * GIB + 512 * 1024 ** 2;
    start();
    expect(traceRecordingState()).toMatchObject({ paused: true, since });
    expect(told).toEqual([]);
    // Closed while the space came back: the next start says so.
    stopTracesRuntime();
    free = 8 * GIB;
    start();
    expect(traceRecordingState().paused).toBe(false);
    expect(told.map(t => t.moment)).toMatchObject([{ kind: 'resumed', since }]);
  });

  it('9. told only to somebody who records', () => {
    settings = { ...settings, traces: { ...settings.traces!, record: false } };
    free = GIB;
    expect(traceRecordingAllowed(), 'the disk is as full').toBe(false);
    expect(traceRecordingState()).toMatchObject({ paused: false });
    expect(told).toEqual([]);
    settings = { ...settings, traces: { ...settings.traces!, record: true } };
    expect(traceRecordingState().paused).toBe(true);
    expect(moments(), 'turned on while the disk is full').toEqual(['paused']);
    settings = { ...settings, traces: { ...settings.traces!, record: false } };
    expect(traceRecordingState().paused).toBe(false);
    expect(moments(), 'the windows are told, with no word of a return').toEqual(['paused', undefined]);
  });

  it('11. a word that could not be said breaks nothing', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    tellFails = true;
    const { traceId } = openSession();
    free = GIB;
    expect(() => proxy.deps!.record!(rec(traceId, Date.now(), 'dropped'))).not.toThrow();
    free = 6 * GIB;
    proxy.deps!.record!(rec(traceId, Date.now() + 1000, 'kept'));
    await settle();
    expect(requests()).toBe(1);
  });

  it('5. a real request through the endpoint proxy gets its answer while recording is paused, and nothing of it is kept', async () => {
    const upstream = http.createServer((_req, res) => {
      res.writeHead(200, { 'Content-Type': 'application/json', 'X-Request-Id': 'req_floor' });
      res.end('{"ok":true}');
    });
    await new Promise<void>((resolve) => { upstream.listen(0, '127.0.0.1', () => resolve()); });
    const upBase = `http://127.0.0.1:${(upstream.address() as AddressInfo).port}/v1`;
    const { token } = openSession();
    free = GIB;
    expect(traceRecordingAllowed()).toBe(false);

    const live = createEndpointProxy({
      sessionOf: (t) => proxy.deps!.sessionOf(t),
      targetOf: () => ({ baseUrl: upBase, key: null, holdMaxSeconds: 600 }),
      record: (r) => proxy.deps!.record!(r),
      onRequest: (r) => proxy.deps!.onRequest!(r),
      maxBodyBytes: 1024 * 1024,
    });
    await new Promise<void>((resolve) => { live.listen(0, '127.0.0.1', () => resolve()); });
    try {
      const res = await fetch(`http://127.0.0.1:${(live.address() as AddressInfo).port}/v1/chat/completions`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
        body: JSON.stringify({ model: 'open-coder', stream: false, messages: [{ role: 'user', content: 'answer me' }] }),
      });
      expect(res.status, 'the agent gets the endpoint\'s answer').toBe(200);
      expect(await res.text()).toBe('{"ok":true}');
      await settle();
      expect(requests(), 'the answered request is not recorded while paused').toBe(0);
      expect(blobs()).toBe(0);
      expect(links()).toBe(0);
    } finally {
      await new Promise<void>((resolve) => { live.close(() => resolve()); });
      await new Promise<void>((resolve) => { upstream.close(() => resolve()); });
    }
  });

});

describe('the stop itself', () => {
  const file = path.join(DATA_DIR, 'traces', 'floor-unit.json');
  let said: Array<string | undefined>;
  const make = (now = Date.now) => new RecordingPause({ file, free: () => free, now, recording: () => true, told: (_s, m) => { said.push(m?.kind); } });
  beforeEach(() => { said = []; fs.mkdirSync(path.dirname(file), { recursive: true }); fs.rmSync(file, { recursive: true, force: true }); });

  it('2, 3. under 5 GiB it stops, at 6 it is back, and nothing changes in between', () => {
    expect([TRACES_MIN_FREE_BYTES, TRACES_RESUME_FREE_BYTES]).toEqual([5 * GIB, 6 * GIB]);
    expect(nextRecordingPaused(false, 5 * GIB)).toBe(false);
    expect(nextRecordingPaused(false, 5 * GIB - 1)).toBe(true);
    expect(nextRecordingPaused(true, 6 * GIB - 1)).toBe(true);
    expect(nextRecordingPaused(true, 6 * GIB)).toBe(false);
  });

  it('8. a disk that cannot be read changes nothing, either way', () => {
    const p = make();
    free = null;
    expect(p.allowed()).toBe(true);
    free = GIB;
    expect(p.allowed()).toBe(false);
    free = null;
    expect(p.allowed()).toBe(false);
    expect(said).toEqual(['paused']);
  });

  it('7. a file that holds no time, or one to come, stops nothing', () => {
    free = 5 * GIB + 1;
    for (const text of ['', 'not json {', '{}', '{"since":"now"}', 'null', JSON.stringify({ since: Date.now() + 86_400_000 })]) {
      fs.writeFileSync(file, text);
      expect(make().allowed(), text).toBe(true);
    }
  });

  it('7. a time that could not be written is written by a later check', () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    fs.mkdirSync(file);
    const p = make(() => 1000);
    free = GIB;
    expect(p.allowed()).toBe(false);
    fs.rmdirSync(file);
    expect(p.allowed()).toBe(false);
    expect(JSON.parse(fs.readFileSync(file, 'utf8'))).toEqual({ since: 1000 });
    expect(said).toEqual(['paused']);
  });

  it('12. the phone hears the stop and nothing else, and never holds the others back', () => {
    const heard: string[] = [];
    const to = (phone: (text: string) => void) => ({
      windows: (s: RecordingState) => { heard.push(`windows ${s.paused}`); },
      system: (title: string) => { heard.push(`system ${title}`); },
      phone,
    });
    const say = to((text) => { heard.push(`phone ${text}`); });
    const base = { freeBytes: 4 * GIB, floorBytes: 5 * GIB, resumeBytes: 6 * GIB };
    const stop = { kind: 'paused', since: 1000, at: 1000 } as const;
    tellRecording({ ...base, paused: true, since: 1000 }, stop, say);
    expect(heard).toEqual(['windows true', 'system Session recording stopped', expect.stringMatching(/^phone Session recording stopped\. Only 4\.0 GB is free/)]);
    heard.length = 0;
    tellRecording({ ...base, paused: false, freeBytes: 6 * GIB }, { kind: 'resumed', since: 1000, at: 2000 }, say);
    expect(heard).toEqual(['windows false', 'system Session recording is back']);
    heard.length = 0;
    tellRecording({ ...base, paused: false }, undefined, say);
    expect(heard, 'recording turned off during a stop').toEqual(['windows false']);
    heard.length = 0;
    try { tellRecording({ ...base, paused: true, since: 1000 }, stop, to(() => { throw new Error('no phone'); })); } catch { /* the caller logs it (11) */ }
    expect(heard).toEqual(['windows true', 'system Session recording stopped']);
  });

  it('13. turned on again just under 6 GiB, the stop never says that 6.0 GB is free', () => {
    let on = true;
    const words: string[] = [];
    const p = new RecordingPause({ file, free: () => free, recording: () => on, told: (s, m) => { if (m) words.push(recordingNotice(s, m).body); } });
    free = 4 * GIB;
    p.allowed();
    on = false;
    p.allowed();
    free = 5.97 * GIB;
    on = true;
    p.allowed();
    free = 6 * GIB;
    p.allowed();
    expect(words).toEqual([expect.stringMatching(/^Only 4\.0 GB is free/), expect.stringMatching(/^Only 5\.9 GB is free .* until 6\.0 GB is free\.$/), expect.stringMatching(/^6\.0 GB is free/)]);
  });

  it('2, 3. the words say how much is free, when it resumes, and how long it was stopped', () => {
    const since = new Date(2026, 11, 25, 14, 2).getTime();
    const at = new Date(2026, 11, 25, 15, 10).getTime();
    const state = { floorBytes: 5 * GIB, resumeBytes: 6 * GIB };
    const stopped = recordingNotice({ ...state, paused: true, since, freeBytes: 4 * GIB }, { kind: 'paused', since, at: since });
    expect(stopped).toEqual({ title: 'Session recording stopped', body: 'Only 4.0 GB is free on this disk. Your agents keep working, but their sessions are not recorded until 6.0 GB is free.' });
    const back = recordingNotice({ ...state, paused: false, freeBytes: 6.5 * GIB }, { kind: 'resumed', since, at });
    expect(back).toEqual({ title: 'Session recording is back', body: '6.5 GB is free on this disk. Sessions were not recorded from Dec 25, 14:02 to Dec 25, 15:10.' });
  });
});

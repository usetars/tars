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
import { recordingPausedOf } from '../../../src/lib/traces-format';

/**
 * BAC-1118: Tars stops recording the traces before the disk is full, says it in one plain line where the user looks,
 * and starts again by itself when the space is back. Agents always get their answers.
 *
 * How it fails, written before the code:
 *  1. Under the free-space floor a request is still recorded: a request row, blobs, links, a tool call or an event is
 *     written while recording is supposed to be paused.
 *  2. The state is not exposed, or the user is not told: `traceRecordingState()` does not say paused with the free
 *     space and the floor, `traces:changed` is not emitted, and the one line is missing or wrong.
 *  3. When the space comes back, recording stays paused until something is restarted, or the next request is lost.
 *  4. Pausing touches the agent's answer: a request through the real endpoint proxy is held or fails because the
 *     trace store is paused, instead of reaching the agent as before.
 *  5. A disk whose free space cannot be read pauses recording, or a paused line is shown when nothing is paused.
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
  TRACES_DB_FILE, TRACES_MIN_FREE_BYTES, TRACES_RESUME_FREE_BYTES, liveTraceOf, notePowerEvent, noteToolCall, openEndpointSession,
  startTracesRuntime, stopTracesRuntime, traceRecordingAllowed, traceRecordingState, traceStore,
} from '../../../electron/services/traces-runtime';
import { nextRecordingPaused, traceMigrationAllowed } from '../../../electron/services/trace-floor';
import { driveLinksMigration } from '../../../electron/services/trace-db-local';

const GIB = 1024 ** 3;
const project = path.join(DATA_DIR, '..', 'work', 'project-floor');
const ENDPOINT = {
  id: 'ep-0a0b0e', name: 'Local', baseUrl: 'http://127.0.0.1:9/v1', allowTraces: true, models: ['open-coder'],
  approved: true, approvedBaseUrl: 'http://127.0.0.1:9/v1', holdMaxSeconds: 120,
};
const SYS = { role: 'system', content: 'You are Qwen Code.' };
const TOOLS = [{ type: 'function', function: { name: 'run_shell_command', parameters: { type: 'object' } } }];

let free: number | null;
let agent: AgentStatus;
let agents = 0;
let settings: AppSettings;
let emitted: string[];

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
const links = () => one('SELECT COUNT(*) AS n FROM message_links');
const oldLinks = () => one('SELECT COUNT(*) AS n FROM request_messages');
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
  fs.mkdirSync(project, { recursive: true });
  agents += 1;
  agent = { id: `floor-a${agents}`, name: 'Coder', provider: 'qwen-code', model: 'open-coder', endpointId: ENDPOINT.id, projectPath: project, traces: true } as unknown as AgentStatus;
  settings = {
    inferenceEndpoints: [ENDPOINT],
    traces: { record: true, projects: [project], pairs: [{ harness: 'qwen-code', models: '*' }] },
  } as unknown as AppSettings;
  free = 10 * GIB;
  setFreeSpaceReader(() => free);
  emitted = [];
  proxy.deps = undefined;
  startTracesRuntime({
    getSettings: () => settings, setSettings: (s) => { settings = s; }, writeSettings: () => {},
    getAgent: (id) => (id === agent.id ? agent : undefined), emit: (channel) => { emitted.push(channel); },
    startupSweep: { skip: true, begin: () => {}, end: () => {}, skipped: () => {} },
  });
});
afterEach(() => {
  stopTracesRuntime();
  setFreeSpaceReader(undefined);
});

describe('recording under the free-space floor', () => {
  it('1: above the floor a request is recorded and the state says recording is not paused', async () => {
    const { traceId } = openSession();
    expect(traceRecordingState()).toEqual({ recordingPaused: false, freeBytes: 10 * GIB, floorBytes: TRACES_MIN_FREE_BYTES, resumeBytes: TRACES_RESUME_FREE_BYTES });
    expect(TRACES_MIN_FREE_BYTES, 'the pause floor is 5 GiB').toBe(5 * GIB);
    expect(TRACES_RESUME_FREE_BYTES, 'recording resumes at 6 GiB').toBe(6 * GIB);
    proxy.deps!.record!(rec(traceId, Date.now(), 'kept'));
    await settle();
    expect(requests(), 'a request above the floor is recorded').toBe(1);
    expect(links(), 'its links are kept once in message_links').toBeGreaterThan(0);
    expect(oldLinks(), 'no old request_messages rows for a new request').toBe(0);
    expect(recordingPausedOf(traceRecordingState())).toBeNull();
  });

  it('2: under the floor nothing of a request or a tool call is written, and the change is said once', async () => {
    const { traceId } = openSession();
    proxy.deps!.record!(rec(traceId, Date.now(), 'baseline'));
    await settle();
    const before = { requests: requests(), blobs: blobs(), links: links(), toolCalls: toolCalls() };
    expect(before.requests).toBe(1);

    free = GIB;
    emitted.length = 0;
    expect(traceRecordingAllowed(), 'recording is paused under the floor').toBe(false);
    expect(emitted, 'the window is told once').toEqual(['traces:changed']);
    expect(traceRecordingState()).toEqual({ recordingPaused: true, freeBytes: GIB, floorBytes: TRACES_MIN_FREE_BYTES, resumeBytes: TRACES_RESUME_FREE_BYTES });

    emitted.length = 0;
    proxy.deps!.record!(rec(traceId, Date.now() + 1000, 'dropped'));
    proxy.deps!.onRequest!({ traceId, agentId: agent.id, surface: 'openai_chat', startedAt: Date.now() + 1000, body: rec(traceId, Date.now() + 1000).requestBody });
    noteToolCall(agent.id, { callId: 'c-floor', itemStartedAt: Date.now() });
    notePowerEvent('sleep');
    await settle();
    expect({ requests: requests(), blobs: blobs(), links: links(), toolCalls: toolCalls() }, 'nothing was written while paused').toEqual(before);
    expect(emitted, 'no new change while the state and free space stay the same').toEqual([]);
    expect(recordingPausedOf(traceRecordingState()), 'the user gets one plain line').toBe(
      'Recording paused: only 1.0 GB free on this disk. Tars resumes when 6.0 GB is free.',
    );
  });

  it('3: when the space comes back, the next request resumes recording by itself and is kept in full', async () => {
    const { traceId } = openSession();
    free = GIB;
    expect(traceRecordingAllowed()).toBe(false);
    emitted.length = 0;

    free = 6 * GIB;
    proxy.deps!.record!(rec(traceId, Date.now() + 5000, 'after'));
    await settle();
    expect(requests(), 'the next request after the floor is back is recorded').toBe(1);
    expect(traceRecordingState()).toEqual({ recordingPaused: false, freeBytes: 6 * GIB, floorBytes: TRACES_MIN_FREE_BYTES, resumeBytes: TRACES_RESUME_FREE_BYTES });
    expect(emitted, 'the window is told recording resumed').toContain('traces:changed');
    expect(recordingPausedOf(traceRecordingState()), 'the paused line is gone').toBeNull();
    const session = await traceStore().session(traceId);
    const id = session!.turns.flatMap(t => t.requests)[0].requestId;
    const read = await traceStore().requestMessages(id);
    expect(read!.raw.input).toEqual([{ role: 'user', content: 'after' }]);
  });

  it('4: a real request through the endpoint proxy gets its answer while recording is paused, and nothing of it is kept', async () => {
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

  it('5: the paused line is absent when nothing is paused or the disk cannot be read, and has no dash', () => {
    expect(recordingPausedOf({ recordingPaused: false, freeBytes: GIB, resumeBytes: TRACES_RESUME_FREE_BYTES })).toBeNull();
    expect(recordingPausedOf({ recordingPaused: true, freeBytes: null, resumeBytes: TRACES_RESUME_FREE_BYTES })).toBeNull();
    const line = recordingPausedOf({ recordingPaused: true, freeBytes: 512 * 1024 ** 2, resumeBytes: TRACES_RESUME_FREE_BYTES });
    expect(line).toBe('Recording paused: only 512 MB free on this disk. Tars resumes when 6.0 GB is free.');
    expect(line).not.toMatch(/[\u2013\u2014]/);

    free = null;
    expect(traceRecordingState().recordingPaused, 'an unreadable disk pauses nothing').toBe(false);
  });

  it('6: recording does not switch back and forth between 5 and 6 GiB: paused under 5, resumed at 6', async () => {
    const { traceId } = openSession();
    free = 5 * GIB + 1;
    expect(traceRecordingAllowed(), 'just above the pause floor, recording stays on').toBe(true);

    free = 5 * GIB - 1;
    expect(traceRecordingAllowed(), 'under 5 GiB recording pauses').toBe(false);
    emitted.length = 0;
    free = 5 * GIB + 512 * 1024 ** 2;
    expect(traceRecordingAllowed(), '5.5 GiB is not enough to resume').toBe(false);
    expect(emitted, 'staying paused emits nothing').toEqual([]);
    proxy.deps!.record!(rec(traceId, Date.now() + 1000, 'still paused'));
    await settle();
    expect(requests(), 'no request is recorded at 5.5 GiB while paused').toBe(0);

    free = 6 * GIB;
    expect(traceRecordingAllowed(), 'at 6 GiB recording resumes').toBe(true);
    expect(emitted, 'the window is told recording resumed').toEqual(['traces:changed']);
    proxy.deps!.record!(rec(traceId, Date.now() + 2000, 'resumed'));
    await settle();
    expect(requests(), 'the next request is recorded once resumed').toBe(1);

    expect(nextRecordingPaused(false, 5 * GIB + 1), 'above 5 GiB, recording stays on').toBe(false);
    expect(nextRecordingPaused(true, 6 * GIB - 1), 'paused stays paused below 6 GiB').toBe(true);
    expect(nextRecordingPaused(true, 6 * GIB), 'paused resumes at 6 GiB').toBe(false);
    expect(nextRecordingPaused(true, null), 'an unreadable disk pauses nothing').toBe(false);
  });

  it('7: the links conversion waits under the 5 GiB floor and goes on from where it stopped when the space is back', async () => {
    expect(traceMigrationAllowed(5 * GIB), 'at the floor the conversion may run').toBe(true);
    expect(traceMigrationAllowed(5 * GIB - 1), 'under the floor it waits').toBe(false);
    expect(traceMigrationAllowed(null), 'an unreadable disk refuses nothing').toBe(true);

    let free: number | null = 6 * GIB;
    let pieces = 0;
    const piecesGenerator = (function* () {
      for (let i = 0; i < 4; i++) { pieces++; yield undefined; }
      return { converted: 4 };
    })();
    let waits = 0;
    const opts = {
      pieces: piecesGenerator,
      allowed: () => traceMigrationAllowed(free),
      closing: () => false,
      wait: async () => { waits++; if (waits === 1) free = 4 * GIB; },
      lockWaitMs: 1,
    };
    expect(await driveLinksMigration(opts), 'the floor dropped after one piece').toBe('waiting');
    expect(pieces, 'no piece ran while under the floor').toBe(1);

    free = 5 * GIB + 512 * 1024 ** 2;
    expect(await driveLinksMigration(opts), 'still under 5 GiB, it waits again').toBe('waiting');
    expect(pieces, 'still no piece under the floor').toBe(1);

    free = 5 * GIB;
    expect(await driveLinksMigration(opts), 'at 5 GiB it goes on to the end').toBe('done');
    expect(pieces, 'each piece ran once, none twice').toBe(4);
  });
});

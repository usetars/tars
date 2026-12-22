import '../../setup/throwaway-home';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import * as fs from 'fs';
import * as path from 'path';
import type { AgentStatus, AppSettings } from '../../../electron/types';
import { DATA_DIR } from '../../../electron/constants';
import { TraceStore, type WireRecord } from '../../../electron/services/trace-store';
import type { ProxyDeps } from '../../../electron/services/endpoint-proxy';

/**
 * A request still in flight when the runtime stops (the Audit's M1 on #984). Written before the fix. How it can fail:
 *
 * M1a. The proxy's record callback, called after stopTracesRuntime (the setImmediate a request cut by the stop's
 *      closeAllConnections leaves behind), calls traceStore() with no store open: the store the stop closed is opened
 *      again and the request is written into it.
 * M1b. The proxy's onRequest callback, its turn check scheduled on the next tick before the stop, calls traceStore()
 *      after the stop: the store is opened again to read the turn.
 * M1c. Typed words noted after the stop reach traceStore() through noteTypedForTraces: the store is opened again.
 *
 * The control: the same callbacks while the runtime runs write the request and its turn (the path is reached).
 *
 * Only what would leave the process is stood in for: the endpoint proxy (its deps kept, no port bound), git and the
 * machine's probes (no process).
 */

const proxy = vi.hoisted(() => ({ deps: undefined as ProxyDeps | undefined, starts: 0 }));

vi.mock('../../../electron/services/endpoint-proxy', async (orig) => ({
  ...(await orig<typeof import('../../../electron/services/endpoint-proxy')>()),
  startEndpointProxy: (_port: number, deps: ProxyDeps) => { proxy.starts++; proxy.deps = deps; return null; },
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

import {
  TRACES_DB_FILE, liveTraceOf, noteTypedForTraces, openEndpointSession, startTracesRuntime, stopTracesRuntime, traceStore,
} from '../../../electron/services/traces-runtime';

const project = path.join(DATA_DIR, '..', 'work', 'project-a');
const ENDPOINT = {
  id: 'ep-0a0b0c', name: 'Local', baseUrl: 'http://127.0.0.1:9/v1', allowTraces: true, models: ['open-coder'],
  approved: true, approvedBaseUrl: 'http://127.0.0.1:9/v1', holdMaxSeconds: 120,
};
const agent = { id: 'a1', name: 'Coder', provider: 'qwen-code', model: 'open-coder', endpointId: ENDPOINT.id, projectPath: project, traces: true } as unknown as AgentStatus;
let settings: AppSettings;

const wal = () => fs.existsSync(`${TRACES_DB_FILE}-wal`) || fs.existsSync(`${TRACES_DB_FILE}-shm`);
const settle = () => new Promise<void>((resolve) => { setTimeout(resolve, 50); });
const body = () => Buffer.from(JSON.stringify({
  model: 'open-coder', stream: false, tools: [{ type: 'function', function: { name: 'sh', parameters: {} } }],
  messages: [{ role: 'user', content: 'hello' }],
}));

/** A traced Qwen Code session opened and still live, as it is while one of its requests is in flight. */
function openSession(): string {
  const { token } = openEndpointSession(agent.id);
  const traceId = liveTraceOf(agent.id);
  expect(token && traceId, 'the session is traced').toBeTruthy();
  return traceId!;
}

function onRequest(traceId: string, startedAt: number): void {
  proxy.deps!.onRequest!({ traceId, agentId: agent.id, surface: 'openai_chat', startedAt, body: body() });
}

function cutRequest(traceId: string, startedAt: number): WireRecord {
  return {
    traceId, agentId: agent.id, surface: 'openai_chat', startedAt, endedAt: startedAt + 10, status: 499,
    contentType: 'application/json', requestBody: body(), responseBody: Buffer.alloc(0), attempts: 1, heldMs: 0,
    cancel: { by: 'tars', cause: 'quit', at: startedAt + 5, deliveredBytes: 0 },
  };
}

const requestsOf = (traceId: string) => traceStore().session(traceId)!.turns.flatMap(t => t.requests);

beforeEach(() => {
  fs.mkdirSync(project, { recursive: true });
  proxy.deps = undefined;
  proxy.starts = 0;
  settings = {
    inferenceEndpoints: [ENDPOINT], traces: { record: true, projects: [project], pairs: [{ harness: 'qwen-code', models: '*' }] },
  } as unknown as AppSettings;
  startTracesRuntime({
    getSettings: () => settings, setSettings: (s) => { settings = s; }, writeSettings: () => {},
    getAgent: (id) => (id === agent.id ? agent : undefined), emit: () => {},
  });
});
afterEach(() => {
  stopTracesRuntime();
});

describe('a request in flight when the runtime stops', () => {
  it('the control: the same callbacks while the runtime runs write the request and its turn', async () => {
    const traceId = openSession();
    expect(proxy.starts, 'the proxy started with the traced session').toBe(1);
    const startedAt = Date.now();
    onRequest(traceId, startedAt);
    proxy.deps!.record!(cutRequest(traceId, startedAt));
    await vi.waitFor(() => expect(requestsOf(traceId), 'the request is written while the runtime runs').toHaveLength(1));
  });

  it('M1a: its record landing after the stop never reopens the store', async () => {
    const traceId = openSession();
    expect(wal(), 'the store is open while the runtime runs').toBe(true);
    stopTracesRuntime();
    expect(wal(), 'the stop closed the store').toBe(false);

    proxy.deps!.record!(cutRequest(traceId, Date.now()));
    await settle();
    expect(wal(), 'the store was opened again past the stop').toBe(false);

    const after = new TraceStore(TRACES_DB_FILE);
    try {
      expect(after.session(traceId)!.turns.flatMap(t => t.requests), 'written past the stop').toEqual([]);
    } finally {
      after.close();
    }
  });

  it('M1b: its turn check landing after the stop never reopens the store', async () => {
    const traceId = openSession();
    onRequest(traceId, Date.now());
    stopTracesRuntime();
    expect(wal(), 'the stop closed the store').toBe(false);

    await settle();
    expect(wal(), 'the store was opened again past the stop').toBe(false);
  });

  it('M1c: typed words noted after the stop never reopen the store', async () => {
    openSession();
    stopTracesRuntime();
    expect(wal(), 'the stop closed the store').toBe(false);

    noteTypedForTraces({ agentId: agent.id, sender: { kind: 'user', via: 'window' } }, 'hello');
    await settle();
    expect(wal(), 'the store was opened again past the stop').toBe(false);
  });
});

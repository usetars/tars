import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

/**
 * No endpoint agent starts while the endpoint proxy is not listening on its port.
 *
 * A harness on an endpoint is given http://127.0.0.1:<API_PORT + 2>/v1 and a token of its terminal's. When the proxy
 * could not bind that port, whatever holds it received the token and the prompts. The refusal sits in agent-pty.ts
 * beside the full-disk refusal, before the terminal token is minted or the endpoint session opened.
 *
 * How it can fail, written before the code:
 *  1. An endpoint agent starts while the proxy is not listening, or its terminal token is minted before the refusal.
 *  2. A non-endpoint agent is refused too.
 *  3. Once the proxy listens, the endpoint agent is still refused or starts without the proxy address and token.
 *  4. The refusal does not name the agent, does not say what to do, or shows the user a port (the drawn words, S2sGq).
 *  5. The window shows the error's class name before the words: Electron hands it the error as text, name first, and the
 *     window takes away "Error: " alone (seen in e2e/endpoint-proxy-port-held.spec.ts, relais995-6).
 */

const hoisted = vi.hoisted(() => ({
  listening: { value: false },
  minted: [] as string[],
  spawned: [] as Array<{ env: Record<string, string> }>,
}));

vi.mock('node-pty', () => ({
  spawn: vi.fn((_shell: string, _args: string[], opts: { env: Record<string, string> }) => {
    hoisted.spawned.push({ env: opts.env });
    return { onData: vi.fn(), onExit: vi.fn(), kill: vi.fn(), write: vi.fn(), pid: 1, resize: vi.fn() };
  }),
}));
vi.mock('uuid', () => ({ v4: vi.fn(() => 'test-uuid') }));
vi.mock('electron', () => ({
  app: { getPath: () => os.tmpdir() },
  BrowserWindow: vi.fn(),
  Notification: vi.fn(),
}));
vi.mock('../../../electron/utils/broadcast', () => ({ broadcastToAllWindows: vi.fn() }));
vi.mock('../../../electron/utils/agents-tick', () => ({ scheduleTick: vi.fn() }));
vi.mock('../../../electron/services/agent-events', () => ({ emitAgentStatus: vi.fn() }));
vi.mock('../../../electron/services/tasmania-client', () => ({
  getTasmaniaStatus: vi.fn(async () => ({ status: 'stopped' })),
}));
vi.mock('../../../electron/utils/path-builder', () => ({ buildFullPath: vi.fn(() => '/usr/bin') }));
vi.mock('../../../electron/services/endpoint-proxy', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../electron/services/endpoint-proxy')>();
  return {
    ...actual,
    startEndpointProxy: vi.fn(),
    stopEndpointProxy: vi.fn(),
    isEndpointProxyListening: () => hoisted.listening.value,
  };
});
vi.mock('../../../electron/core/agent-tokens', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../electron/core/agent-tokens')>();
  return {
    ...actual,
    mintAgentToken: vi.fn((id: string) => {
      hoisted.minted.push(id);
      return actual.mintAgentToken(id);
    }),
  };
});

import { spawnAgentPty } from '../../../electron/core/agent-pty';
import { configureTraces, endpointLaunchForAgent } from '../../../electron/services/traces-runtime';
import { ENDPOINT_PROXY_PORT } from '../../../electron/constants';
import { ipcReason } from '../../../src/lib/ipc-error';
import type { AgentStatus, AppSettings } from '../../../electron/types';
import { moveTestHome } from '../../setup/test-home';

const EP = 'ep-refusal';
const home = fs.mkdtempSync(path.join(os.tmpdir(), 'tars-proxy-refusal-home-'));
const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'tars-proxy-refusal-cwd-'));
const fleet = new Map<string, AgentStatus>();
let settings: AppSettings;
let restoreHome: () => void;

function endpointAgent(id: string): AgentStatus {
  const agent = {
    id, name: 'Q', status: 'idle', provider: 'qwen-code', model: 'm', endpointId: EP,
    projectPath: cwd, skills: [], output: [], lastActivity: '',
  } as unknown as AgentStatus;
  fleet.set(id, agent);
  return agent;
}

function plainAgent(id: string): AgentStatus {
  const agent = {
    id, name: 'C', status: 'idle', provider: 'claude',
    projectPath: cwd, skills: [], output: [], lastActivity: '',
  } as unknown as AgentStatus;
  fleet.set(id, agent);
  return agent;
}

function spawn(id: string): void {
  const agent = fleet.get(id);
  // The provider puts the endpoint's address into the terminal's env (providers/qwen-code-provider.ts); spawnAgentPty
  // adds the terminal's proxy token.
  const launchEnv = agent?.provider === 'qwen-code' ? endpointLaunchForAgent(id, 'qwen-code')?.env ?? {} : {};
  spawnAgentPty({ binaryName: 'qwen', shell: '/bin/bash', args: ['-l'], runsCommand: false, cwd, cols: 80, rows: 24, env: { CLAUDE_AGENT_ID: id, ...launchEnv } });
}

beforeEach(() => {
  hoisted.listening.value = false;
  hoisted.minted.length = 0;
  hoisted.spawned.length = 0;
  fleet.clear();
  settings = {
    inferenceEndpoints: [{
      id: EP, name: 'Remote host', baseUrl: 'http://127.0.0.1:9/v1', models: ['m'], approved: true,
      approvedBaseUrl: 'http://127.0.0.1:9/v1', holdMaxSeconds: 30, extraHeaders: {}, approvedExtraHeaders: {},
    }],
  } as unknown as AppSettings;
  configureTraces({
    getSettings: () => settings,
    setSettings: (next) => { settings = next; },
    writeSettings: () => {},
    getAgent: (id) => fleet.get(id),
    emit: () => {},
  });
  restoreHome = moveTestHome(home);
});

afterEach(() => {
  restoreHome();
});

describe('an endpoint agent while the proxy is not listening', () => {
  it('1. is refused before its terminal token is minted, in the words drawn for it', () => {
    endpointAgent('q');
    expect(() => spawn('q')).toThrow(/^Q was not started: your model servers are not ready yet\. Try again in a minute\.$/);
    expect(hoisted.minted).toEqual([]);
    expect(hoisted.spawned).toEqual([]);
  });

  it('5. reads in the window as the drawn words alone, once Electron carried it there', () => {
    endpointAgent('q');
    let refused: unknown;
    try { spawn('q'); } catch (err) { refused = err; }
    expect(ipcReason(new Error(`Error invoking remote method 'agent:start': ${String(refused)}`), 'no reason'))
      .toBe('Q was not started: your model servers are not ready yet. Try again in a minute.');
  });

  it('2. leaves a non-endpoint agent free to start', () => {
    plainAgent('c');
    spawn('c');
    expect(hoisted.spawned).toHaveLength(1);
    expect(hoisted.minted).toEqual(['c']);
  });

  it('3. starts with the proxy address and a terminal endpoint token once the proxy listens', () => {
    hoisted.listening.value = true;
    endpointAgent('q');
    spawn('q');
    expect(hoisted.spawned).toHaveLength(1);
    const env = hoisted.spawned[0].env;
    expect(env.OPENAI_BASE_URL).toBe(`http://127.0.0.1:${ENDPOINT_PROXY_PORT}/v1`);
    expect(env.OPENAI_API_KEY).toMatch(/^tep_/);
    expect(hoisted.minted).toEqual(['q']);
  });
});

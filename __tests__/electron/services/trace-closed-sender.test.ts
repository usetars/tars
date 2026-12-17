// First: the home's guard, before anything loads electron/constants (throwaway-home.ts).
import '../../setup/throwaway-home';
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import type { AgentStatus, AppSettings } from '../../../electron/types';
import {
  TRACES_DB_FILE, TRACES_INSTALL_FILE, configureTraces, liveTraceOf, noteTypedForTraces, openEndpointSession,
  stopTracesRuntime, traceStore,
} from '../../../electron/services/traces-runtime';
import { oneTaskQueue } from '../../../electron/core/one-task';

/**
 * Whose words make a traced session `mixed` (native traces): the words of an agent whose model is closed. A session that
 * takes a closed model's words is no longer the open model's own work, and a reader that trains on it filters it out.
 *
 * Until 17/12 an agent counted as closed only when it ran on no endpoint. Since Claude Code runs on an endpoint too
 * (BAC-906 line 14), an orchestrator on claude can sit on an endpoint that serves a Claude model (an Anthropic-compatible
 * gateway, or api.anthropic.com itself), and its words, typed into a traced worker's session, would have counted as
 * an open model's.
 *
 * How it fails, written before the code (17/12):
 * 1. An agent on no endpoint (Claude Code on its own account) writes into a traced session, and it is not `mixed`.
 * 2. An agent on an endpoint whose model is closed (claude-*, gpt-*, gemini-*, grok-*, o3) writes, and it is not
 *    `mixed`: onEndpoint alone said open.
 * 3. An agent on an endpoint with an open model writes, and the session is `mixed` all the same.
 */

const EP = 'ep-c105ed';
let home: string;
let project: string;
let fleet: Map<string, AgentStatus>;
let settings: AppSettings;

function agent(id: string, over: Partial<AgentStatus> = {}): AgentStatus {
  const a = {
    id, name: id.toUpperCase(), status: 'idle', provider: 'qwen-code', model: 'open-model-1', endpointId: EP, traces: true,
    projectPath: project, skills: [], output: [], lastActivity: '', ...over,
  } as AgentStatus;
  fleet.set(id, a);
  return a;
}

/** One answered turn of the worker's, opened by `said`, which `from` typed into its terminal first. */
function turnFrom(traceId: string, from: string, said: string, at: number): void {
  noteTypedForTraces({ agentId: 'q', sender: { kind: 'agent', id: from, name: from.toUpperCase() } }, said);
  const body = Buffer.from(JSON.stringify({ model: 'open-model-1', stream: false, messages: [{ role: 'user', content: said }] }));
  const reply = Buffer.from(JSON.stringify({ id: 'c1', choices: [{ index: 0, message: { role: 'assistant', content: 'done' }, finish_reason: 'stop' }], usage: { prompt_tokens: 3, completion_tokens: 1 } }));
  expect(traceStore().ingest({
    traceId, agentId: 'q', surface: 'openai_chat', startedAt: at, firstByteAt: at + 5, endedAt: at + 10, status: 200,
    contentType: 'application/json', requestBody: body, responseBody: reply, attempts: 1, heldMs: 0,
  } as never)).toBeTruthy();
}

/** Whether the worker's session is mixed once `from` handed it one instruction. */
function mixedAfterWordsOf(from: Partial<AgentStatus>): boolean {
  agent('q');
  agent('lead', { role: 'orchestrator', ...from } as Partial<AgentStatus>);
  expect(openEndpointSession('q').token, 'no endpoint session').toBeTruthy();
  const traceId = liveTraceOf('q')!;
  turnFrom(traceId, 'lead', `task ${JSON.stringify(from)}`, Date.now());
  return traceStore().session(traceId)!.session.mixed;
}

beforeEach(() => {
  home = fs.mkdtempSync(path.join(os.tmpdir(), 'tars-closed-sender-'));
  project = path.join(home, 'project');
  fs.mkdirSync(project, { recursive: true });
  fleet = new Map();
  settings = {
    inferenceEndpoints: [{ id: EP, name: 'Remote', baseUrl: 'http://127.0.0.1:9/v1', approved: true, approvedBaseUrl: 'http://127.0.0.1:9/v1', models: ['open-model-1', 'claude-sonnet-5'] }],
    traces: { projects: [project], capBytes: 1024 ** 3, retentionDays: 30, pairs: [{ harness: '*', models: '*' }], excludeClosedModels: true, uploadUrl: '' },
  } as unknown as AppSettings;
  configureTraces({
    getSettings: () => settings, setSettings: (s) => { settings = s; }, writeSettings: () => {},
    getAgent: (id) => fleet.get(id), emit: () => {}, queue: oneTaskQueue,
  });
});

afterEach(() => {
  stopTracesRuntime();
  fs.rmSync(path.dirname(TRACES_DB_FILE), { recursive: true, force: true });
  fs.rmSync(TRACES_INSTALL_FILE, { force: true });
  fs.rmSync(home, { recursive: true, force: true });
});

describe('a closed model\'s words make a traced session mixed', () => {
  it('1: an agent on no endpoint', () => {
    expect(mixedAfterWordsOf({ provider: 'claude', model: 'opus', endpointId: undefined })).toBe(true);
  });

  for (const [provider, model] of [['claude', 'claude-sonnet-5'], ['codex', 'gpt-5.1'], ['opencode', 'google/gemini-3-pro'], ['qwen-code', 'grok-4'], ['pi', 'o3']]) {
    it(`2: an agent on an endpoint whose model is closed (${provider} on ${model})`, () => {
      expect(mixedAfterWordsOf({ provider, model, endpointId: EP } as Partial<AgentStatus>)).toBe(true);
    });
  }

  it('3: an agent on an endpoint with an open model', () => {
    expect(mixedAfterWordsOf({ provider: 'claude', model: 'open-model-1', endpointId: EP })).toBe(false);
  });
});

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { EventEmitter } from 'events';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

/**
 * create_agent on an inference endpoint (BAC-1252, the owner: "Tars is a
 * mainstream app: you put in a key and your agents use it, period").
 * POST /api/agents takes endpointId and model as POST /api/agents/:id/update
 * already does, through the same two checks (validateEndpointChoice,
 * endpointAutoRefusal) and the same id shape.
 *
 * How it fails, written before the code (2026-12-26):
 * R1. A valid choice (endpointId + model) is not written in the agent: it
 *     starts on the CLI's own account.
 * R2. An endpointId that is not ep- and six lowercase hex digits is accepted.
 * R3. An endpoint that does not exist is accepted.
 * R4. An endpoint the owner has not approved is accepted.
 * R5. A harness outside claude, codex, pi, qwen-code, opencode, kilo is accepted.
 * R6. A model the endpoint does not list, or whose list was never read, is accepted.
 * R7. claude + auto + an endpoint is accepted.
 * R8. A refusal still creates the agent or calls saveAgents.
 * R9. Creation and /update refuse the same bad choice with different reasons.
 * R10. An orchestrator in bypass cannot create its worker in bypass on an endpoint:
 *      with no mode named, the worker is born in bypass, never in a wider mode
 *      than the orchestrator's.
 * R11. Valid choices are refused: claude + bypass + endpoint, codex + auto + endpoint,
 *      and codex without a mode (auto).
 * R12. On a claude endpoint, with no mode named, a narrower creator's agent does not
 *      take its creator's mode: normal gets normal, plan gets plan, auto gets auto
 *      (which endpointAutoRefusal refuses), and a bypass worker gets auto.
 */

vi.mock('node-pty', () => ({ spawn: vi.fn(() => ({ onData: vi.fn(), onExit: vi.fn(), kill: vi.fn(), write: vi.fn() })) }));
vi.mock('electron', () => ({
  app: { getPath: () => os.tmpdir(), getAppPath: () => process.cwd(), isPackaged: false },
  BrowserWindow: Object.assign(vi.fn(), { getAllWindows: () => [] }),
}));
vi.mock('../../../../electron/core/agent-manager', () => ({
  agents: new Map(),
  saveAgents: vi.fn(),
  initAgentPty: vi.fn(),
  killStalePty: vi.fn(),
  ensureProjectTrusted: vi.fn(),
  appendAgentOutput: vi.fn(),
  armTaskStartWatch: vi.fn(),
  agentsRefusal: vi.fn(() => null),
}));
vi.mock('../../../../electron/core/pty-manager', () => ({
  ptyProcesses: new Map(),
  writeProgrammaticInput: vi.fn(),
  rememberTerminalOwner: vi.fn(),
  endTerminalTree: vi.fn(async () => {}),
}));
vi.mock('../../../../electron/utils/path-builder', () => ({ buildFullPath: vi.fn(() => '/usr/bin') }));
vi.mock('../../../../electron/core/agent-restart', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../../electron/core/agent-restart')>()),
  restartForSettings: vi.fn(() => ({ action: 'next-launch', why: 'no CLI is running in its terminal' })),
}));

import { registerAgentRoutes } from '../../../../electron/services/api-routes/agent-routes';
import { agents, saveAgents } from '../../../../electron/core/agent-manager';
import type { RouteApp, RouteContext, RouteRequest } from '../../../../electron/services/api-routes/types';
import type { AgentStatus, AppSettings } from '../../../../electron/types';

let dir: string;
let project: string;
let settings: AppSettings;
let ctx: RouteContext;
type Caller = { callerAgentId?: string; internal?: boolean };

const EP = { id: 'ep-0a0b0c', name: 'Remote host', baseUrl: 'http://192.0.2.10:9000/v1', allowTraces: true, models: ['open-coder-1'], approved: true, approvedBaseUrl: 'http://192.0.2.10:9000/v1', holdMaxSeconds: 120 };
const UNAPPROVED = { ...EP, id: 'ep-0d0e0f', approved: false };
const UNREAD = { ...EP, id: 'ep-0a0b0d', models: [], modelsError: 'HTTP 503' };

function routes(): RouteApp {
  const app: RouteApp = {
    routes: [],
    add(method, pattern, handler) { this.routes.push({ method, pattern, handler }); },
    get(pattern, handler) { this.add('GET', pattern, handler); },
    post(pattern, handler) { this.add('POST', pattern, handler); },
    put(pattern, handler) { this.add('PUT', pattern, handler); },
    delete(pattern, handler) { this.add('DELETE', pattern, handler); },
  };
  registerAgentRoutes(app, ctx);
  return app;
}

async function post(match: (pattern: unknown) => boolean, pathname: string, params: Record<string, string>, body: Record<string, unknown>, caller: Caller) {
  const route = routes().routes.find(r => r.method === 'POST' && match(r.pattern));
  expect(route, pathname).toBeDefined();
  const sendJson = vi.fn();
  await route!.handler({
    method: 'POST', pathname, url: new URL(`http://localhost${pathname}`), body, raw: {} as never, res: {} as never,
    params, ...caller,
  } as RouteRequest, sendJson, ctx);
  expect(sendJson).toHaveBeenCalledTimes(1);
  const [answer, status] = sendJson.mock.calls[0] as [Record<string, unknown>, number | undefined];
  return { answer, status: status ?? 200 };
}

const create = (body: Record<string, unknown>, caller: Caller = { callerAgentId: 'lead' }) =>
  post(p => p === '/api/agents', '/api/agents', {}, { projectPath: project, name: 'Made', ...body }, caller);
const update = (id: string, body: Record<string, unknown>, caller: Caller = { callerAgentId: 'lead' }) =>
  post(p => String(p).includes('\\/update$'), `/api/agents/${id}/update`, { id }, body, caller);

function agent(id: string, fields: Partial<AgentStatus>): AgentStatus {
  const a = {
    id, name: id, status: 'idle', projectPath: project, skills: [], output: [], lastActivity: new Date().toISOString(),
    provider: 'claude', permissionMode: 'bypass', role: 'worker', orchestratorMode: false, ...fields,
  } as AgentStatus;
  agents.set(id, a);
  return a;
}
const created = (answer: Record<string, unknown>) => answer.agent as AgentStatus;

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tars-create-agent-endpoint-'));
  project = path.join(dir, 'alpha');
  fs.mkdirSync(project);
  agents.clear();
  vi.mocked(saveAgents).mockClear();
  settings = { inferenceEndpoints: [EP, UNAPPROVED, UNREAD] } as unknown as AppSettings;
  ctx = {
    mainWindow: null,
    appSettings: settings,
    getAppSettings: () => settings,
    getTelegramBot: () => null,
    getSlackApp: () => null,
    slackResponseChannel: null,
    slackResponseThreadTs: null,
    handleStatusChangeNotificationCallback: vi.fn(),
    sendNotificationCallback: vi.fn(),
    initAgentPtyCallback: vi.fn(async () => 'unused'),
    agentStatusEmitter: new EventEmitter(),
  } as unknown as RouteContext;
  agent('lead', { name: 'Lead', role: 'orchestrator', orchestratorMode: true, permissionMode: 'bypass' });
  agent('lead-plan', { name: 'Plan lead', role: 'orchestrator', orchestratorMode: true, permissionMode: 'plan' });
  agent('lead-normal', { name: 'Normal lead', role: 'orchestrator', orchestratorMode: true, permissionMode: 'normal' });
  agent('lead-auto', { name: 'Auto lead', role: 'orchestrator', orchestratorMode: true, permissionMode: 'auto' });
  agent('w', { name: 'Worker', permissionMode: 'bypass' });
  agent('c', { name: 'Claude on endpoint', provider: 'claude', model: 'open-coder-1', endpointId: EP.id, permissionMode: 'bypass' });
  agent('g', { name: 'Grok', provider: 'grok', model: 'grok-build' });
});
afterEach(() => {
  fs.rmSync(dir, { recursive: true, force: true });
});

describe('POST /api/agents on an inference endpoint', () => {
  it('R1. writes endpointId, provider and model in the agent it creates', async () => {
    const { answer, status } = await create({ provider: 'claude', model: 'open-coder-1', endpointId: EP.id, permissionMode: 'bypass' });
    expect(status, JSON.stringify(answer)).toBe(200);
    const made = created(answer);
    expect(made).toMatchObject({ provider: 'claude', model: 'open-coder-1', endpointId: EP.id, permissionMode: 'bypass', projectPath: project });
    expect(agents.get(made.id)).toMatchObject({ endpointId: EP.id, model: 'open-coder-1' });
    expect(saveAgents).toHaveBeenCalledTimes(1);
  });

  it('R1. provider omitted falls back to claude, and null names no endpoint', async () => {
    const { answer, status } = await create({ model: 'open-coder-1', endpointId: EP.id, permissionMode: 'bypass' });
    expect(status, JSON.stringify(answer)).toBe(200);
    expect(created(answer)).toMatchObject({ provider: 'claude', endpointId: EP.id, model: 'open-coder-1' });
    const plain = await create({ provider: 'claude', model: 'sonnet', endpointId: null, permissionMode: 'bypass' });
    expect(plain.status, JSON.stringify(plain.answer)).toBe(200);
    expect(created(plain.answer).endpointId).toBeUndefined();
  });

  it('R2. refuses an endpointId that is not ep- and six lowercase hex digits, writing nothing', async () => {
    const before = agents.size;
    for (const bad of ['not-an-id', 'ep-0A0B0C', 'ep-0a0b0', 'ep-0a0b0c1', 42, {}]) {
      const { answer, status } = await create({ provider: 'claude', model: 'open-coder-1', endpointId: bad, permissionMode: 'bypass' });
      expect(status, JSON.stringify(bad)).toBe(400);
      expect(String(answer.error), JSON.stringify(bad)).toMatch(/endpoint/i);
    }
    expect(agents.size).toBe(before);
    expect(saveAgents).not.toHaveBeenCalled();
  });

  it('R3. refuses an endpoint that does not exist', async () => {
    const before = agents.size;
    const { answer, status } = await create({ provider: 'claude', model: 'open-coder-1', endpointId: 'ep-ffffff', permissionMode: 'bypass' });
    expect(status).toBe(400);
    expect(String(answer.error)).toMatch(/no such endpoint/i);
    expect(agents.size).toBe(before);
    expect(saveAgents).not.toHaveBeenCalled();
  });

  it('R4. refuses an endpoint the owner has not approved', async () => {
    const before = agents.size;
    const { answer, status } = await create({ provider: 'claude', model: 'open-coder-1', endpointId: UNAPPROVED.id, permissionMode: 'bypass' });
    expect(status).toBe(400);
    expect(String(answer.error)).toMatch(/approve/i);
    expect(agents.size).toBe(before);
    expect(saveAgents).not.toHaveBeenCalled();
  });

  it('R5. refuses a harness outside claude, codex, pi, qwen-code, opencode, kilo', async () => {
    const before = agents.size;
    for (const provider of ['grok', 'amp', 'antigravity']) {
      const { answer, status } = await create({ provider, model: 'open-coder-1', endpointId: EP.id, permissionMode: 'bypass' });
      expect(status, provider).toBe(400);
      expect(String(answer.error), provider).toMatch(/claude, codex, pi, qwen-code, opencode or kilo/);
    }
    expect(agents.size).toBe(before);
    expect(saveAgents).not.toHaveBeenCalled();
  });

  it('R6. refuses a model the endpoint does not list, no model, or a list never read', async () => {
    const before = agents.size;
    const refused: Array<[Record<string, unknown>, RegExp]> = [
      [{ endpointId: EP.id, model: 'other-model' }, /does not list/],
      [{ endpointId: EP.id }, /does not list|not been read/],
      [{ endpointId: UNREAD.id, model: 'open-coder-1' }, /could not be read/],
    ];
    for (const [body, why] of refused) {
      const { answer, status } = await create({ provider: 'claude', permissionMode: 'bypass', ...body });
      expect(status, JSON.stringify(body)).toBe(400);
      expect(String(answer.error), JSON.stringify(body)).toMatch(why);
    }
    expect(agents.size).toBe(before);
    expect(saveAgents).not.toHaveBeenCalled();
  });

  it('R7. refuses claude in auto mode on an endpoint, named or by default for an auto caller or a bypass worker', async () => {
    const before = agents.size;
    const named = await create({ provider: 'claude', model: 'open-coder-1', endpointId: EP.id, permissionMode: 'auto' });
    expect(named.status).toBe(400);
    expect(String(named.answer.error)).toMatch(/auto mode/i);
    expect(String(named.answer.error)).toMatch(/endpoint/i);
    expect(String(named.answer.error)).toMatch(/bypass or normal/);
    for (const callerAgentId of ['lead-auto', 'w']) {
      const omitted = await create({ provider: 'claude', model: 'open-coder-1', endpointId: EP.id }, { callerAgentId });
      expect(omitted.status, callerAgentId).toBe(400);
      expect(String(omitted.answer.error), callerAgentId).toMatch(/auto mode/i);
    }
    expect(agents.size).toBe(before);
    expect(saveAgents).not.toHaveBeenCalled();
  });

  it('R8. creates nothing and saves nothing on every refusal', async () => {
    const before = [...agents.keys()].sort();
    for (const body of [
      { provider: 'claude', model: 'open-coder-1', endpointId: 'bad', permissionMode: 'bypass' },
      { provider: 'claude', model: 'open-coder-1', endpointId: 'ep-ffffff', permissionMode: 'bypass' },
      { provider: 'claude', model: 'open-coder-1', endpointId: UNAPPROVED.id, permissionMode: 'bypass' },
      { provider: 'grok', model: 'open-coder-1', endpointId: EP.id, permissionMode: 'bypass' },
      { provider: 'claude', model: 'other', endpointId: EP.id, permissionMode: 'bypass' },
      { provider: 'claude', model: 'open-coder-1', endpointId: EP.id, permissionMode: 'auto' },
    ]) {
      const { status } = await create(body);
      expect(status, JSON.stringify(body)).toBe(400);
    }
    expect([...agents.keys()].sort()).toEqual(before);
    expect(saveAgents).not.toHaveBeenCalled();
  });

  it('R9. creation and /update refuse the same bad choice with the same reason', async () => {
    const same = async (bad: Record<string, unknown>, existing: string, upd: Record<string, unknown>) => {
      const made = await create({ provider: 'claude', permissionMode: 'bypass', model: 'open-coder-1', ...bad });
      const changed = await update(existing, upd);
      expect(made.status, JSON.stringify(bad)).toBe(400);
      expect(changed.status, JSON.stringify(upd)).toBe(400);
      const why = String(changed.answer.error).replace(/^Not changed: /, '');
      expect(String(made.answer.error).replace(/^Not created: /, ''), JSON.stringify(bad)).toBe(why);
    };
    await same({ endpointId: 'ep-ffffff' }, 'w', { endpointId: 'ep-ffffff' });
    await same({ endpointId: UNAPPROVED.id }, 'w', { endpointId: UNAPPROVED.id });
    await same({ endpointId: EP.id, model: 'other-model' }, 'w', { endpointId: EP.id, model: 'other-model' });
    await same({ provider: 'grok', endpointId: EP.id, model: 'open-coder-1', permissionMode: 'auto' }, 'g', { endpointId: EP.id, model: 'open-coder-1' });
    await same({ endpointId: EP.id, model: 'open-coder-1', permissionMode: 'auto' }, 'c', { permissionMode: 'auto' });
    await same({ endpointId: 'bad' }, 'w', { endpointId: 'bad' });
  });

  it('R10. an orchestrator in bypass creating a claude agent on an endpoint with no mode named gets a bypass worker', async () => {
    const { answer, status } = await create({ provider: 'claude', model: 'open-coder-1', endpointId: EP.id });
    expect(status, JSON.stringify(answer)).toBe(200);
    expect(created(answer)).toMatchObject({ provider: 'claude', endpointId: EP.id, model: 'open-coder-1', permissionMode: 'bypass' });
    expect(saveAgents).toHaveBeenCalledTimes(1);
  });

  it('R11. takes claude + bypass + endpoint, codex + auto + endpoint, and codex with no mode (auto)', async () => {
    const claude = await create({ provider: 'claude', model: 'open-coder-1', endpointId: EP.id, permissionMode: 'bypass' });
    expect(claude.status, JSON.stringify(claude.answer)).toBe(200);
    expect(created(claude.answer).permissionMode).toBe('bypass');
    const codex = await create({ provider: 'codex', model: 'open-coder-1', endpointId: EP.id, permissionMode: 'auto' });
    expect(codex.status, JSON.stringify(codex.answer)).toBe(200);
    expect(created(codex.answer)).toMatchObject({ provider: 'codex', endpointId: EP.id, permissionMode: 'auto' });
    const codexDefault = await create({ provider: 'codex', model: 'open-coder-1', endpointId: EP.id });
    expect(codexDefault.status, JSON.stringify(codexDefault.answer)).toBe(200);
    expect(created(codexDefault.answer)).toMatchObject({ provider: 'codex', permissionMode: 'auto', endpointId: EP.id });
    const pi = await create({ provider: 'pi', model: 'open-coder-1', endpointId: EP.id });
    expect(pi.status, JSON.stringify(pi.answer)).toBe(200);
    expect(created(pi.answer)).toMatchObject({ provider: 'pi', permissionMode: 'auto', endpointId: EP.id });
  });

  it('R12. on a claude endpoint with no mode named, a narrower creator keeps its own mode', async () => {
    const normal = await create({ provider: 'claude', model: 'open-coder-1', endpointId: EP.id }, { callerAgentId: 'lead-normal' });
    expect(normal.status, JSON.stringify(normal.answer)).toBe(200);
    expect(created(normal.answer)).toMatchObject({ permissionMode: 'normal', endpointId: EP.id });
    const plan = await create({ provider: 'claude', model: 'open-coder-1', endpointId: EP.id }, { callerAgentId: 'lead-plan' });
    expect(plan.status, JSON.stringify(plan.answer)).toBe(200);
    expect(created(plan.answer)).toMatchObject({ permissionMode: 'plan', endpointId: EP.id });
    const auto = await create({ provider: 'claude', model: 'open-coder-1', endpointId: EP.id }, { callerAgentId: 'lead-auto' });
    expect(auto.status, JSON.stringify(auto.answer)).toBe(400);
    expect(String(auto.answer.error)).toMatch(/auto mode/i);
  });
});

import { describe, it, expect, vi, beforeAll, afterAll, beforeEach } from 'vitest';
import * as http from 'node:http';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { heldPort } from '../../setup/held-port';

/**
 * An agent created over the API never runs wider than the one that creates it (2.1.3).
 *
 * POST /api/agents, what create_agent calls, took any of Tars's four modes from whoever called and, with none asked,
 * wrote `auto`. An orchestrator in normal could make its worker in bypass, and any worker could make a bypass one.
 * The decision: with no mode asked, an agent is created in `auto` as before, capped at the creator's own mode (never
 * wider); an asked mode wider than the creator's is refused with the same 403 as a session or a setting (modeRefusal).
 * Tars's own pass (the super chat) is not capped. An orchestrator keeps creating its executors without asking for a
 * mode: in plan it gets plan, in normal normal, in auto auto, in bypass any of the four.
 *
 * The real API server, its real routes and the real token registry: the caller's mode is read from the token Tars
 * minted for its process, and Tars's own pass is the one the super chat presents.
 *
 * How it fails, written before the fix (2026-12-26):
 * 1. An agent in plan, normal or auto creates in a wider mode (plan to normal, auto or bypass; normal to auto or
 *    bypass; auto to bypass): taken (200), and the new agent runs wider than the one that made it.
 * 2. A refused creation enrolls the agent anyway, or changes agents.json.
 * 3. With no mode asked, the new agent is not `auto` for a creator in auto or bypass (or Tars's pass), or is wider
 *    than a creator in plan or normal (auto instead of plan or normal).
 * 4. The guard of HQ: an orchestrator without a mode asked cannot create its executors, or an orchestrator in bypass
 *    cannot create them in each of the four modes.
 * 5. A mode the creator's own or narrower is refused, or Tars's own pass is capped (it creates in bypass).
 * 6. The refusal is not a 403, or does not name the creator's mode, the one asked, "narrow" and "in Tars".
 * 7. A mode that is none of the four no longer answers 400, or a caller with no identity is let through.
 * 8. A creator in plan, on a CLI with no plan mode, is told to ask for a mode it may not give, with no way out: the
 *    advice says to create it on Claude Code, which works, or to ask the user to change its mode.
 */

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'tars-create-mode-'));
let port = 0;

vi.mock('../../../electron/constants', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../electron/constants')>();
  return {
    ...actual,
    get API_PORT() { return port; },
    DATA_DIR: tmp,
    dataPath: (...segments: string[]) => path.join(tmp, ...segments),
    AGENTS_FILE: path.join(tmp, 'agents.json'),
    APP_SETTINGS_FILE: path.join(tmp, 'app-settings.json'),
    KANBAN_FILE: path.join(tmp, 'kanban-tasks.json'),
    TELEGRAM_DOWNLOADS_DIR: path.join(tmp, 'telegram-downloads'),
    VAULT_DIR: path.join(tmp, 'vault'),
    VAULT_DB_FILE: path.join(tmp, 'vault.db'),
    API_TOKEN_FILE: path.join(tmp, 'api-token'),
    BUS_FILE: path.join(tmp, 'bus.json'),
  };
});
vi.mock('node-pty', () => ({ spawn: vi.fn() }));
vi.mock('../../../electron/utils/broadcast', () => ({ broadcastToAllWindows: vi.fn() }));

import type { AgentStatus } from '../../../electron/types';

// The launch these touch is darwin and linux's; on a Windows host they read it as linux.
const hostPlatform = Object.getOwnPropertyDescriptor(process, 'platform')!;
beforeAll(() => {
  if (process.platform === 'win32') Object.defineProperty(process, 'platform', { ...hostPlatform, value: 'linux' });
});
afterAll(() => { Object.defineProperty(process, 'platform', hostPlatform); });

let api: typeof import('../../../electron/services/api-server');
let agents: typeof import('../../../electron/core/agent-manager')['agents'];
let tokens: typeof import('../../../electron/core/agent-tokens');

const PROJECT = '/projects/alpha';
let leadToken = '';

function put(id: string, fields: Partial<AgentStatus>): AgentStatus {
  const agent = {
    id, name: id, status: 'idle', provider: 'claude', projectPath: PROJECT, skills: [], output: [],
    lastActivity: new Date().toISOString(), role: 'worker', ...fields,
  } as AgentStatus;
  agents.set(id, agent);
  return agent;
}

function call(pathname: string, token: string, body: Record<string, unknown>): Promise<{ status: number; body: Record<string, unknown> }> {
  return new Promise((resolve, reject) => {
    const payload = JSON.stringify(body);
    const req = http.request({
      host: '127.0.0.1', port, path: pathname, method: 'POST',
      headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
    }, (res) => {
      let data = '';
      res.on('data', (c) => { data += c; });
      res.on('end', () => resolve({ status: res.statusCode ?? 0, body: data ? JSON.parse(data) : {} }));
    });
    req.on('error', reject);
    req.write(payload);
    req.end();
  });
}

const create = (body: Record<string, unknown>, token = leadToken) => call('/api/agents', token, { projectPath: PROJECT, ...body });
const created = (body: Record<string, unknown>) => body.agent as AgentStatus | undefined;
const agentsFile = () => (fs.existsSync(path.join(tmp, 'agents.json')) ? fs.readFileSync(path.join(tmp, 'agents.json'), 'utf8') : '');

// The first import compiles the API server's module graph: as in api-update-never-widens.test.ts, 120 s.
beforeAll(async () => {
  port = await heldPort();
  api = await import('../../../electron/services/api-server');
  ({ agents } = await import('../../../electron/core/agent-manager'));
  tokens = await import('../../../electron/core/agent-tokens');
  api.startApiServer(
    null, { notificationsEnabled: false } as never, () => null, null, null,
    () => {}, () => {}, async () => 'pty', () => ({ notificationsEnabled: false } as never),
  );
  await new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`never listened: ${api.getApiServerState().phase}`)), 5000);
    const check = () => {
      if (api.getApiServerState().phase !== 'listening') return;
      clearTimeout(timer);
      api.apiServerEmitter.off('state', check);
      resolve();
    };
    api.apiServerEmitter.on('state', check);
    check();
  });
}, 120_000);

afterAll(() => {
  api.stopApiServer();
  fs.rmSync(tmp, { recursive: true, force: true });
});

beforeEach(() => {
  agents.clear();
  put('lead', { name: 'Lead', role: 'orchestrator', orchestratorMode: true, permissionMode: 'bypass' });
  put('w-plan', { permissionMode: 'plan' });
  put('w-normal', { permissionMode: 'normal' });
  put('w-auto', { permissionMode: 'auto' });
  put('w-bypass', { permissionMode: 'bypass' });
  // An older record: no mode, skipPermissions, which its launch reads as auto (core/permission-ceiling.ts levelOf).
  put('w-legacy', { permissionMode: undefined, skipPermissions: true } as Partial<AgentStatus>);
  leadToken = tokens.mintAgentToken('lead');
});

describe('an agent creating another never makes it wider than itself', () => {
  it('1. refuses plan to normal, auto or bypass, normal to auto or bypass, and auto to bypass', async () => {
    for (const [caller, asked] of [
      ['w-plan', 'normal'], ['w-plan', 'auto'], ['w-plan', 'bypass'],
      ['w-normal', 'auto'], ['w-normal', 'bypass'],
      ['w-auto', 'bypass'],
    ] as const) {
      const { status, body } = await create({ name: `child-of-${caller}`, permissionMode: asked }, tokens.mintAgentToken(caller));
      expect(status, `${caller} asked ${asked}: ${JSON.stringify(body)}`).toBe(403);
    }
  });

  it('2. a refused creation enrolls nobody and leaves agents.json as it was', async () => {
    const kept = await create({ name: 'kept' });
    expect(kept.status, JSON.stringify(kept.body)).toBe(200);
    const before = agentsFile();
    const count = agents.size;
    const { status } = await create({ name: 'refused', permissionMode: 'bypass' }, tokens.mintAgentToken('w-normal'));
    expect(status).toBe(403);
    expect(agents.size).toBe(count);
    expect(agentsFile()).toBe(before);
  });

  it('3. with no mode asked, the new agent is auto, capped at the creator\'s own mode', async () => {
    for (const [caller, expected] of [
      ['w-plan', 'plan'], ['w-normal', 'normal'], ['w-auto', 'auto'], ['w-bypass', 'auto'], ['w-legacy', 'auto'],
    ] as const) {
      const { status, body } = await create({ name: `no-mode-${caller}` }, tokens.mintAgentToken(caller));
      expect(status, `${caller}: ${JSON.stringify(body)}`).toBe(200);
      expect(created(body)?.permissionMode, caller).toBe(expected);
    }
  });
});

describe('the guard of HQ: an orchestrator always creates its executors', () => {
  it('4. without a mode asked, in its own mode', async () => {
    for (const [mode, expected] of [['plan', 'plan'], ['normal', 'normal'], ['auto', 'auto'], ['bypass', 'auto']] as const) {
      put('orch', { name: 'Orch', role: 'orchestrator', orchestratorMode: true, permissionMode: mode });
      const { status, body } = await create({ name: `executor-${mode}` }, tokens.mintAgentToken('orch'));
      expect(status, `orchestrator in ${mode}: ${JSON.stringify(body)}`).toBe(200);
      expect(created(body)?.permissionMode, `orchestrator in ${mode}`).toBe(expected);
    }
  });

  it('4. in bypass, in each of the four modes', async () => {
    put('orch', { name: 'Orch', role: 'orchestrator', orchestratorMode: true, permissionMode: 'bypass' });
    for (const mode of ['plan', 'normal', 'auto', 'bypass'] as const) {
      const { status, body } = await create({ name: `executor-${mode}`, permissionMode: mode }, tokens.mintAgentToken('orch'));
      expect(status, `orchestrator in bypass asked ${mode}: ${JSON.stringify(body)}`).toBe(200);
      expect(created(body)?.permissionMode).toBe(mode);
    }
  });
});

describe('what stays as it was', () => {
  it('5. takes the creator\'s own mode or narrower, and Tars\'s own pass creates in bypass', async () => {
    for (const [caller, asked] of [
      ['w-bypass', 'auto'], ['w-bypass', 'normal'], ['w-bypass', 'plan'],
      ['w-auto', 'auto'], ['w-auto', 'normal'], ['w-auto', 'plan'],
      ['w-normal', 'normal'], ['w-normal', 'plan'], ['w-plan', 'plan'],
    ] as const) {
      const { status, body } = await create({ name: `narrow-${caller}-${asked}`, permissionMode: asked }, tokens.mintAgentToken(caller));
      expect(status, `${caller} asked ${asked}: ${JSON.stringify(body)}`).toBe(200);
      expect(created(body)?.permissionMode, `${caller} asked ${asked}`).toBe(asked);
    }
    const { status, body } = await create({ name: 'from-super-chat', permissionMode: 'bypass' }, tokens.internalToken());
    expect(status, JSON.stringify(body)).toBe(200);
    expect(created(body)?.permissionMode).toBe('bypass');
  });

  it('6. answers 403 naming the creator\'s mode, the one asked, "narrow" and "in Tars"', async () => {
    const { status, body } = await create({ name: 'too-wide', permissionMode: 'bypass' }, tokens.mintAgentToken('w-normal'));
    expect(status).toBe(403);
    const error = String(body.error);
    expect(error).toMatch(/\bnormal\b/);
    expect(error).toMatch(/\bbypass\b/);
    expect(error).toMatch(/narrow/);
    expect(error).toMatch(/in Tars/);
  });

  it('7. a mode that is none of the four is still a 400, and a caller with no identity is still refused', async () => {
    const before = agents.size;
    const unknown = await create({ name: 'yolo', permissionMode: 'yolo' }, tokens.mintAgentToken('w-bypass'));
    expect(unknown.status).toBe(400);
    expect(agents.size).toBe(before);
    const shared = await create({ name: 'nobody' }, api.getApiToken());
    expect(shared.status).toBe(403);
    expect(agents.size).toBe(before);
  });
});

describe('a creator in plan, on a CLI with no plan mode', () => {
  it('8. is told what works, and it works; another creator is told to ask for another mode', async () => {
    const token = tokens.mintAgentToken('w-plan');
    const refused = await create({ name: 'Coder', provider: 'codex' }, token);
    expect(refused.status).toBe(400);
    expect(String(refused.body.error)).toMatch(/has no plan mode here/);
    expect(String(refused.body.error)).toMatch(/provider claude/);
    expect(String(refused.body.error)).toMatch(/ask the user to change your mode in Tars/);

    const onClaude = await create({ name: 'Planner', provider: 'claude' }, token);
    expect(onClaude.status, JSON.stringify(onClaude.body)).toBe(200);
    expect(created(onClaude.body)?.permissionMode).toBe('plan');

    const lead = await create({ name: 'Coder', provider: 'codex', permissionMode: 'plan' });
    expect(lead.status).toBe(400);
    expect(String(lead.body.error)).not.toMatch(/You run in plan mode/);
  });
});

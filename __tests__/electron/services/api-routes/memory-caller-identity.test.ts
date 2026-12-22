import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

/**
 * The project and the agent of a memory request come from the caller's own identity, never from what the request
 * says about itself (BAC-989, BAC-991, BAC-893).
 *
 * The four memory routes answer for the caller the token names: an agent of project A that names project B, or
 * another agent, gets its own project and its own name, or a plain refusal. Tars's own window and the super chat
 * (the internal pass) keep naming the project they act on. A shared memory takes no write from an agent.
 *
 * How it fails, written before the code (22/12):
 * 1. GET /api/memory/context: an agent of project A names project B and reads B's memory.
 * 2. GET /api/memory/context: an agent of project A names another agent and that agent's project, and reads B's
 *    memory.
 * 3. GET /api/memory/context: an agent names no project and is answered nothing instead of its own project's memory.
 * 4. GET /api/memory/search: an agent of project A names project B and searches B's memory.
 * 5. GET /api/memory/search: an agent of project A names another agent and that agent's project, and searches B's
 *    memory.
 * 6. GET /api/memory/search: an agent names no project and searches nowhere instead of its own project's memory.
 * 7. POST /api/memory/remember: an agent of project A names project B, or another agent, and the observation lands
 *    in B's ledger or under another agent's name.
 * 8. POST /api/memory/write: an agent of project A names project B and the note lands in B's memory, or a shared
 *    memory takes a write from an agent.
 * 9. Over-correction: Tars's own window and the super chat (internal) can no longer read or write where they name;
 *    or an agent can no longer read or write its own project.
 *
 * The route and the memory hub are the real ones, on this run's throwaway HOME; the fleet is a fake, and the
 * Hermes gateway is not reached.
 */

vi.mock('electron', () => ({ ipcMain: { handle: () => undefined } }));
const { fleet, hermesWrites } = vi.hoisted(() => ({
  fleet: new Map<string, Record<string, unknown>>(),
  hermesWrites: [] as unknown[],
}));
vi.mock('../../../../electron/core/agent-manager', () => ({ agents: fleet }));
vi.mock('../../../../electron/services/hermes-config', async importOriginal => ({
  ...(await importOriginal<typeof import('../../../../electron/services/hermes-config')>()),
  usableHermesConnection: () => null,
}));
vi.mock('../../../../electron/services/hermes-client', async importOriginal => ({
  ...(await importOriginal<typeof import('../../../../electron/services/hermes-client')>()),
  appendHermesMemory: async (...args: unknown[]) => { hermesWrites.push(args); return { success: true, path: '/hermes/MEMORY.md' }; },
}));
vi.mock('../../../../electron/services/traces-runtime', () => ({ noteHookInjection: () => undefined }));

import { registerMemoryRoutes } from '../../../../electron/services/api-routes/memory-routes';
import { writeProjectMemory } from '../../../../electron/services/memory-hub';

type Answer = { body: Record<string, unknown>; status: number };
type Caller = { callerAgentId?: string; internal?: boolean };

function routes() {
  const found = new Map<string, (req: unknown, send: (b: unknown, s?: number) => void) => unknown>();
  const app = {
    get: (p: string, h: never) => { found.set(`GET ${p}`, h); },
    post: (p: string, h: never) => { found.set(`POST ${p}`, h); },
  };
  registerMemoryRoutes(app as never, { getAppSettings: () => ({}) } as never);
  return found;
}

async function call(route: string, query: Record<string, string>, body: Record<string, unknown>, caller: Caller): Promise<Answer> {
  const handler = routes().get(route)!;
  const url = new URL(`http://localhost${route.slice(route.indexOf(' '))}`);
  for (const [k, v] of Object.entries(query)) url.searchParams.set(k, v);
  let answer: Answer = { body: {}, status: 0 };
  await handler({ body, params: {}, headers: {}, url, ...caller }, (b, s) => { answer = { body: b as Record<string, unknown>, status: s ?? 200 }; });
  return answer;
}

const context = (query: Record<string, string>, caller: Caller) => call('GET /api/memory/context', query, {}, caller);
const search = (query: Record<string, string>, caller: Caller) => call('GET /api/memory/search', query, {}, caller);
const write = (body: Record<string, unknown>, caller: Caller) => call('POST /api/memory/write', {}, body, caller);
const remember = (body: Record<string, unknown>, caller: Caller) => call('POST /api/memory/remember', {}, body, caller);

let root: string;
let mine: string;
let theirs: string;

function makeAgent(id: string, name: string, projectPath: string) {
  return {
    id, name, status: 'idle', provider: 'claude', role: 'worker', projectPath,
    skills: [], output: [], permissionMode: 'bypass',
  };
}

/** Every file under the throwaway ~/.claude/projects and the observations ledger, with its text. */
function written(): Record<string, string> {
  const out: Record<string, string> = {};
  const walk = (dir: string) => {
    if (!fs.existsSync(dir)) return;
    for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
      const p = path.join(dir, e.name);
      if (e.isDirectory()) walk(p);
      else out[p] = fs.readFileSync(p, 'utf8');
    }
  };
  walk(path.join(os.homedir(), '.claude', 'projects'));
  walk(path.join(os.homedir(), '.tars', 'observations'));
  return out;
}
const anyFileHas = (text: string) => Object.values(written()).some(t => t.includes(text));
/** The memory files written under a project's own folder name (its path as given or its real path, each other character a dash). */
const memoryOf = (project: string) => {
  const names = [project, fs.realpathSync(project)].map(p => `${path.sep}${p.replace(/[^a-zA-Z0-9]/g, '-')}${path.sep}memory${path.sep}`);
  return Object.entries(written()).filter(([p]) => names.some(n => p.includes(n))).map(([, t]) => t).join('\n');
};
/** The observations recorded under a project's ledger. */
const observationsOf = (project: string) => {
  const names = [project, fs.realpathSync(project)].map(p => `${p.replace(/[^a-zA-Z0-9]/g, '-')}.jsonl`);
  return Object.entries(written())
    .filter(([p]) => p.includes(`${path.sep}observations${path.sep}`) && names.some(n => p.endsWith(`${path.sep}${n}`)))
    .flatMap(([, t]) => t.trim().split('\n').filter(Boolean).map(l => JSON.parse(l) as { agentId: string; content: string }));
};

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'mem-identity-'));
  mine = path.join(root, 'harbor');
  theirs = path.join(root, 'lighthouse');
  fs.mkdirSync(mine);
  fs.mkdirSync(theirs);
  fleet.clear();
  hermesWrites.length = 0;
  fleet.set('w', makeAgent('w', 'Harbor Worker', mine));
  fleet.set('x', makeAgent('x', 'Lighthouse Worker', theirs));
  writeProjectMemory(mine, 'NOTE-MINE-INDEX: the harbor tide');
  writeProjectMemory(mine, 'NOTE-MINE-TOPIC: the harbor tide', 'topic.md');
  writeProjectMemory(theirs, 'NOTE-THEIRS-INDEX: the lighthouse lamp');
  writeProjectMemory(theirs, 'NOTE-THEIRS-TOPIC: the lighthouse lamp', 'topic.md');
});
afterEach(() => {
  fs.rmSync(path.join(os.homedir(), '.claude', 'projects'), { recursive: true, force: true });
  fs.rmSync(path.join(os.homedir(), '.tars', 'observations'), { recursive: true, force: true });
  fs.rmSync(root, { recursive: true, force: true });
});

describe('GET /api/memory/context', () => {
  it('1. an agent naming another project reads its own project\'s memory', async () => {
    const r = await context({ project_path: theirs, agent_id: 'w' }, { callerAgentId: 'w' });
    expect(String(r.body.context)).toContain('NOTE-MINE');
    expect(String(r.body.context)).not.toContain('NOTE-THEIRS');
  });

  it('2. an agent naming another agent and that agent\'s project still reads its own', async () => {
    const r = await context({ project_path: theirs, agent_id: 'x' }, { callerAgentId: 'w' });
    expect(String(r.body.context)).toContain('NOTE-MINE');
    expect(String(r.body.context)).not.toContain('NOTE-THEIRS');
  });

  it('3. an agent naming no project reads its own project\'s memory', async () => {
    const r = await context({ agent_id: 'w' }, { callerAgentId: 'w' });
    expect(String(r.body.context)).toContain('NOTE-MINE');
    expect(String(r.body.context)).not.toContain('NOTE-THEIRS');
  });

  it('9a. Tars\'s own window and the super chat keep reading the project they name', async () => {
    const r = await context({ project_path: theirs }, { internal: true });
    expect(String(r.body.context)).toContain('NOTE-THEIRS');
  });
});

describe('GET /api/memory/search', () => {
  const hitsOf = (r: Answer) => (r.body.hits as Array<{ content: string }> | undefined) ?? [];

  it('4. an agent naming another project searches its own project only', async () => {
    const r = await search({ q: 'NOTE', project_path: theirs, sources: 'project' }, { callerAgentId: 'w' });
    expect(hitsOf(r).length).toBeGreaterThan(0);
    expect(hitsOf(r).every(h => h.content.includes('NOTE-MINE'))).toBe(true);
    expect(hitsOf(r).some(h => h.content.includes('NOTE-THEIRS'))).toBe(false);
  });

  it('5. an agent naming another agent and that agent\'s project searches its own project only', async () => {
    const r = await search({ q: 'NOTE', project_path: theirs, agent_id: 'x', sources: 'project' }, { callerAgentId: 'w' });
    expect(hitsOf(r).length).toBeGreaterThan(0);
    expect(hitsOf(r).every(h => h.content.includes('NOTE-MINE'))).toBe(true);
    expect(hitsOf(r).some(h => h.content.includes('NOTE-THEIRS'))).toBe(false);
  });

  it('6. an agent naming no project searches its own project', async () => {
    const r = await search({ q: 'NOTE', agent_id: 'w', sources: 'project' }, { callerAgentId: 'w' });
    expect(hitsOf(r).length).toBeGreaterThan(0);
    expect(hitsOf(r).every(h => h.content.includes('NOTE-MINE'))).toBe(true);
  });

  it('9b. Tars\'s own window and the super chat keep searching the project they name', async () => {
    const r = await search({ q: 'NOTE', project_path: theirs, sources: 'project' }, { internal: true });
    expect(hitsOf(r).length).toBeGreaterThan(0);
    expect(hitsOf(r).every(h => h.content.includes('NOTE-THEIRS'))).toBe(true);
  });
});

describe('POST /api/memory/remember', () => {
  it('7a. an agent naming another project or another agent is refused, and nothing is recorded', async () => {
    const r = await remember({ project_path: theirs, agent_id: 'x', content: 'OBS-CROSS' }, { callerAgentId: 'w' });
    expect(r.status).toBe(403);
    expect(String(r.body.error)).toMatch(/own project/);
    expect(String(r.body.error)).not.toContain(theirs);
    expect(anyFileHas('OBS-CROSS')).toBe(false);
  });

  it('7b. an agent\'s observation is recorded under its own project and its own name', async () => {
    const r = await remember({ project_path: mine, agent_id: 'x', content: 'OBS-OWN' }, { callerAgentId: 'w' });
    expect(r).toMatchObject({ status: 200, body: { success: true } });
    expect(observationsOf(mine).map(o => [o.agentId, o.content])).toContainEqual(['w', 'OBS-OWN']);
    expect(observationsOf(theirs)).toEqual([]);
  });

  it('9c. Tars itself records where it names, under the agent it names', async () => {
    const r = await remember({ project_path: theirs, agent_id: 'x', content: 'OBS-TARS' }, { internal: true });
    expect(r).toMatchObject({ status: 200, body: { success: true } });
    expect(observationsOf(theirs).map(o => [o.agentId, o.content])).toContainEqual(['x', 'OBS-TARS']);
  });
});

describe('POST /api/memory/write', () => {
  it('8a. an agent naming another project is refused, and nothing is written', async () => {
    const r = await write({ project_path: theirs, content: 'NOTE-CROSS' }, { callerAgentId: 'w' });
    expect(r.status).toBe(403);
    expect(String(r.body.error)).toMatch(/own project/);
    expect(String(r.body.error)).not.toContain(theirs);
    expect(anyFileHas('NOTE-CROSS')).toBe(false);
  });

  it('8b. a shared memory takes no write from an agent', async () => {
    for (const to of [['hermes'], ['gbrain'], ['honcho'], ['project', 'hermes']]) {
      const r = await write({ content: `NOTE-SHARED-${to.join('-')}`, to }, { callerAgentId: 'w' });
      expect(r.status, to.join(',')).toBe(403);
      expect(String(r.body.error), to.join(',')).toMatch(/shared/);
      expect(anyFileHas(`NOTE-SHARED-${to.join('-')}`), to.join(',')).toBe(false);
    }
    expect(hermesWrites).toEqual([]);
  });

  it('9d. an agent still writes its own project, and Tars itself still writes where it names', async () => {
    const own = await write({ content: 'NOTE-OWN' }, { callerAgentId: 'w' });
    expect(own).toMatchObject({ status: 200, body: { success: true } });
    expect(memoryOf(mine)).toContain('NOTE-OWN');
    const tars = await write({ project_path: theirs, content: 'NOTE-TARS' }, { internal: true });
    expect(tars).toMatchObject({ status: 200, body: { success: true } });
    expect(memoryOf(theirs)).toContain('NOTE-TARS');
  });
});

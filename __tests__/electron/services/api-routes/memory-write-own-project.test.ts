import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

/**
 * An agent writes memory in its own project only (BAC-893, row 8 of the 2.1.0 matrix, BAC-906).
 *
 * The project is the agent's, as its token names it, whatever the call says; the shared memories (Hermes, gbrain,
 * Honcho, the Obsidian vault) are the owner's, written from the window, and closed to an agent.
 *
 * How it fails, written before the code (17/12):
 * 1. A write that names another project than the caller's lands in that project's memory.
 * 2. A write that names no project lands anywhere but the caller's own project memory.
 * 3. A write to a shared memory (hermes, gbrain, honcho, obsidian) is made for an agent, alone or beside its project.
 * 4. A call with no agent behind it (no agent's own token) writes.
 * 5. Over-correction: the caller's own project, named in another spelling (with a trailing separator, or through a
 *    link to it), is refused; or a refusal does not say why, so the agent cannot correct its call.
 * 6. An observation (/api/memory/remember, the post-tool hooks') is recorded in another project's ledger, which that
 *    project's digest reads back, or by a caller with no agent behind it.
 * 7. Tars itself (the internal pass) can no longer write where it names.
 *
 * The route and the memory hub are the real ones, on this run's throwaway HOME; the fleet is a fake, and so is the
 * Hermes gateway, which must never be reached.
 */

vi.mock('electron', () => ({ ipcMain: { handle: () => undefined } }));
const { fleet, hermesWrites } = vi.hoisted(() => ({
  fleet: new Map<string, Record<string, unknown>>(),
  hermesWrites: [] as unknown[],
}));
vi.mock('../../../../electron/core/agent-manager', () => ({ agents: fleet }));
vi.mock('../../../../electron/services/hermes-config', async importOriginal => ({
  ...(await importOriginal<typeof import('../../../../electron/services/hermes-config')>()),
  usableHermesConnection: () => ({ mode: 'remote', url: 'http://127.0.0.1:1' }),
}));
vi.mock('../../../../electron/services/hermes-client', async importOriginal => ({
  ...(await importOriginal<typeof import('../../../../electron/services/hermes-client')>()),
  appendHermesMemory: async (...args: unknown[]) => { hermesWrites.push(args); return { success: true, path: '/hermes/MEMORY.md' }; },
}));
vi.mock('../../../../electron/services/traces-runtime', () => ({ noteHookInjection: () => undefined }));

import { registerMemoryRoutes } from '../../../../electron/services/api-routes/memory-routes';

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

async function call(route: string, body: Record<string, unknown>, caller: Caller): Promise<Answer> {
  const handler = routes().get(route)!;
  let answer: Answer = { body: {}, status: 0 };
  await handler({ body, params: {}, headers: {}, url: new URL('http://localhost/'), ...caller }, (b, s) => { answer = { body: b as Record<string, unknown>, status: s ?? 200 }; });
  return answer;
}
const write = (body: Record<string, unknown>, caller: Caller) => call('POST /api/memory/write', body, caller);
const remember = (body: Record<string, unknown>, caller: Caller) => call('POST /api/memory/remember', body, caller);

let root: string;
let mine: string;
let theirs: string;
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

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'mem-own-'));
  mine = path.join(root, 'harbor');
  theirs = path.join(root, 'lighthouse');
  fs.mkdirSync(mine);
  fs.mkdirSync(theirs);
  fleet.clear();
  hermesWrites.length = 0;
  fleet.set('w', { id: 'w', name: 'Harbor Worker', projectPath: mine });
});
afterEach(() => {
  fs.rmSync(path.join(os.homedir(), '.claude', 'projects'), { recursive: true, force: true });
  fs.rmSync(path.join(os.homedir(), '.tars', 'observations'), { recursive: true, force: true });
  fs.rmSync(root, { recursive: true, force: true });
});

describe('an agent writes memory in its own project only', () => {
  it('1. a write naming another project is refused, and nothing is written anywhere', async () => {
    const r = await write({ project_path: theirs, content: 'NOTE-OTHER' }, { callerAgentId: 'w' });
    expect(r.status).toBe(403);
    expect(String(r.body.error)).toMatch(/own project/);
    expect(anyFileHas('NOTE-OTHER')).toBe(false);
  });

  it('2. a write naming no project goes to the caller\'s own project memory', async () => {
    const r = await write({ content: 'NOTE-MINE' }, { callerAgentId: 'w' });
    expect(r).toMatchObject({ status: 200, body: { success: true } });
    expect(memoryOf(mine)).toContain('NOTE-MINE');
    expect(memoryOf(theirs)).not.toContain('NOTE-MINE');
  });

  it('3. a shared memory is refused to an agent, alone or beside its project, and nothing is written', async () => {
    for (const to of [['hermes'], ['gbrain'], ['honcho'], ['project', 'hermes']]) {
      const r = await write({ content: `NOTE-SHARED-${to.join('-')}`, to }, { callerAgentId: 'w' });
      expect(r.status, to.join(',')).toBe(403);
      expect(String(r.body.error), to.join(',')).toMatch(/shared/);
      expect(anyFileHas(`NOTE-SHARED-${to.join('-')}`), to.join(',')).toBe(false);
    }
    expect(hermesWrites).toEqual([]);
    // The Obsidian vault is not a target this route takes at all.
    const vault = await write({ content: 'NOTE-SHARED-obsidian', to: ['obsidian'] }, { callerAgentId: 'w' });
    expect(vault.status).toBeGreaterThanOrEqual(400);
    expect(anyFileHas('NOTE-SHARED-obsidian')).toBe(false);
  });

  it('4. a call with no agent behind it writes nothing', async () => {
    const r = await write({ project_path: mine, content: 'NOTE-NOBODY' }, {});
    expect(r.status).toBe(403);
    expect(anyFileHas('NOTE-NOBODY')).toBe(false);
  });

  it('5. its own project in another spelling is its own: a trailing separator, a link to it', async () => {
    const link = path.join(root, 'harbor-link');
    fs.symlinkSync(mine, link);
    for (const [i, spelling] of [`${mine}${path.sep}`, link].entries()) {
      const r = await write({ project_path: spelling, content: `NOTE-SPELLING-${i}` }, { callerAgentId: 'w' });
      expect(r, spelling).toMatchObject({ status: 200, body: { success: true } });
      expect(memoryOf(mine), spelling).toContain(`NOTE-SPELLING-${i}`);
    }
  });

  it('6. an observation is recorded in the caller\'s own project only, and only for an agent', async () => {
    const other = await remember({ agent_id: 'w', project_path: theirs, content: 'OBS-OTHER' }, { callerAgentId: 'w' });
    expect(other.status).toBe(403);
    const nobody = await remember({ agent_id: 'w', project_path: mine, content: 'OBS-NOBODY' }, {});
    expect(nobody.status).toBe(403);
    expect(anyFileHas('OBS-OTHER') || anyFileHas('OBS-NOBODY')).toBe(false);
    const own = await remember({ agent_id: 'someone-else', project_path: mine, content: 'OBS-MINE' }, { callerAgentId: 'w' });
    expect(own).toMatchObject({ status: 200, body: { success: true } });
    const ledger = Object.entries(written()).find(([p]) => p.includes('observations') && written()[p].includes('OBS-MINE'));
    expect(ledger, 'recorded').toBeDefined();
    expect(JSON.parse(ledger![1].trim().split('\n').pop()!).agentId, 'under the token\'s agent').toBe('w');
  });

  it('7. Tars itself still writes where it names', async () => {
    const r = await write({ project_path: theirs, content: 'NOTE-TARS' }, { internal: true });
    expect(r).toMatchObject({ status: 200, body: { success: true } });
    expect(memoryOf(theirs)).toContain('NOTE-TARS');
  });
});

import { describe, it, expect, beforeEach, vi } from 'vitest';
import * as fs from 'node:fs';
import * as path from 'node:path';

/**
 * What a Claude Code session is told at its start reaches it whole (BAC-1048).
 *
 * Claude Code caps a hook's additionalContext at 10,000 characters: past it, the text goes to a file, and the model gets
 * the file's path and the first 2,000 characters (code.claude.com/docs/en/hooks, read on 20/12). Tars's SessionStart hook
 * hands it the bootstrap and then the project's memory, every note of it: 20 KB to 2.7 MB in nine projects of nine on
 * 20/12, so each agent read its name and the start of its team's list, and one of nine the "How Tars works" section.
 *
 * The ways it fails, written before the code:
 *  H1. The bootstrap and the memory together, as the hook joins them, pass the cap: a memory of 1,100 notes, a long
 *      MEMORY.md, long Hermes files, for a worker or an orchestrator.
 *  H2. The role, the rules or "How Tars works" come after the team: what cuts the text takes them first.
 *  H3. A large team (40 agents) pushes the bootstrap past the cap, or its agents go with nothing to say how many and
 *      where to read them; or the orchestrator is among those left out, whom a worker answers.
 *  H4. A long role (30,000 characters) takes the rules and the team out, or is cut with nothing to say so.
 *  H5. The rules speak of the team "above" them once it is below.
 *  H6. The memory's notes left out go with nothing to say how many, and in which folder; or MEMORY.md, which Claude Code
 *      loads itself, takes the room of what it does not load (the recent activity, Hermes's files).
 *  H7. memory_read, an agent's own question, is cut: it names no agent_id, and goes on answering everything.
 *  H8. A small team and a small memory lose anything.
 *  H9. A session Tars did not start (agent_id is its session's) gets a memory past the cap.
 *  H10. A CLI with no such hook reads other words than the bootstrap's, or in another order.
 *  H11. An orchestrator with all the lessons its section may hold (4 KB), a role and a team goes past the cap.
 * Found on 22/12 in the first version of this fix (8a965a02f), where each is red:
 *  H12. Lessons left out for want of room go with nothing to say so.
 *  H13. A team given by its names alone does not say that its CLIs and statuses were left out.
 *  H14. A teammate's status changes between the hook's two questions, the bootstrap then the memory: the memory takes the
 *       room of a bootstrap that was never sent, and the two pass the cap by a few characters, so all of it goes to a file.
 *  H15. The delivery rules are not whole, or differ, on a CLI that reads no file of Tars's own (codex, Qwen Code): this
 *       text is all it has of them.
 *  H16. (the Audit's P2 on #1014) a team given by its names alone sends the reader to list_agents for the CLIs, which
 *       list_agents does not say.
 * On the real app, with the hook itself: e2e/start-text-within-the-hook.spec.ts.
 */

const h = vi.hoisted(() => {
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const { mkdtempSync } = require('node:fs') as typeof import('node:fs');
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const { join } = require('node:path') as typeof import('node:path');
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const { tmpdir } = require('node:os') as typeof import('node:os');
  return { home: mkdtempSync(join(tmpdir(), 'tars-start-text-')), hermesChars: 0 };
});
vi.mock('os', async (original) => {
  const actual = await original<typeof import('os')>();
  return { ...actual, default: { ...actual, homedir: () => h.home }, homedir: () => h.home };
});
vi.mock('node-pty', () => ({ spawn: vi.fn() }));
vi.mock('electron', () => ({ app: { getPath: () => h.home, getAppPath: () => process.cwd(), getVersion: () => '0' }, BrowserWindow: { getAllWindows: () => [] } }));
vi.mock('../../../../electron/services/hermes-config', async (original) => ({
  ...(await original<typeof import('../../../../electron/services/hermes-config')>()),
  usableHermesConnection: () => (h.hermesChars ? { mode: 'remote', url: 'http://gateway.local:9119' } : null),
}));
vi.mock('../../../../electron/services/hermes-client', async (original) => ({
  ...(await original<typeof import('../../../../electron/services/hermes-client')>()),
  fetchHermesMemoryFile: async (_c: unknown, name: string) => ({ success: true, file: { name, content: `HERMES-${name} `.padEnd(h.hermesChars, 'h') } }),
}));

const { agents } = await import('../../../../electron/core/agent-manager');
const { bootstrapForHook, bootstrapText, guideForPrompt, HOOK_TEXT_MAX_CHARS } = await import('../../../../electron/services/agent-guide');
const { registerMemoryRoutes } = await import('../../../../electron/services/api-routes/memory-routes');
const { projectAgent } = await import('../../../../electron/services/api-routes/agent-routes');
const { resetLessonsStore } = await import('../../../../electron/services/lessons-runtime');
const { createLessons } = await import('../../../../electron/services/lessons');
const { getProvider } = await import('../../../../electron/providers');

const CAP = 10_000;
const PROJECT = path.join(h.home, 'projects', 'big');
const memoryDir = path.join(h.home, '.claude', 'projects', PROJECT.replace(/[^a-zA-Z0-9]/g, '-'), 'memory');
const note = (name: string, text: string) => fs.writeFileSync(path.join(memoryDir, name), text);

type Handler = (req: unknown, sendJson: (body: unknown) => void) => Promise<void> | void;
const routes = new Map<string, Handler>();
const add = (method: string) => (at: string | RegExp, handler: Handler) => { routes.set(`${method} ${at}`, handler); };
registerMemoryRoutes({ get: add('GET'), post: add('POST'), put: add('PUT'), delete: add('DELETE') } as never, { getAppSettings: () => ({}) } as never);

/** What GET /api/memory/context answers: to the hook, which names its agent, or to memory_read, which does not. */
async function memory(agentId: string | null): Promise<string> {
  const url = new URL(`http://x/api/memory/context?project_path=${encodeURIComponent(PROJECT)}${agentId ? `&agent_id=${agentId}` : ''}`);
  let body: { context?: string } = {};
  await routes.get('GET /api/memory/context')!({ url, body: {}, callerAgentId: agentId && agents.has(agentId) ? agentId : undefined }, b => { body = b as typeof body; });
  return body.context ?? '';
}

/** As hooks/session-start.sh and hooks/tars-hook.mjs join the two. */
async function hookText(agentId: string, between = () => {}): Promise<string> {
  const boot = bootstrapForHook(agents.get(agentId)!);
  between();
  const mem = await memory(agentId);
  return mem ? `${boot}\n\n${mem}` : boot;
}

function put(id: string, name: string, more: Record<string, unknown> = {}) {
  agents.set(id, { id, name, status: 'idle', provider: 'claude', role: 'worker', projectPath: PROJECT, skills: [], output: [], permissionMode: 'bypass', ...more } as never);
}

beforeEach(() => {
  agents.clear();
  h.hermesChars = 0;
  resetLessonsStore();
  fs.rmSync(path.join(h.home, '.claude'), { recursive: true, force: true });
  fs.mkdirSync(memoryDir, { recursive: true });
  fs.mkdirSync(PROJECT, { recursive: true });
  put('lead', 'Lead', { role: 'orchestrator' });
  put('w', 'Writer', { savedPrompt: 'You keep the parser.' });
});

const bigTeam = () => { for (let i = 0; i < 40; i++) put(`0000${i}-aaaa-4bbb-8ccc-ddddeeeeffff`, `Teammate number ${i}`, { branchName: `feat/some-long-branch-name-${i}`, skills: ['react-best-practices', 'security-review'] }); };
const bigMemory = () => { note('MEMORY.md', 'INDEX-LINE '.repeat(2000)); for (let i = 0; i < 1100; i++) note(`note_${String(i).padStart(4, '0')}.md`, `NOTE-${i} `.padEnd(4000, 'x')); h.hermesChars = 4000; };

describe('what a Claude Code session is told at its start', () => {
  it('the cap is the one Claude Code documents', () => { expect(HOOK_TEXT_MAX_CHARS).toBeLessThanOrEqual(CAP); });

  it.each(['w', 'lead'])('H1 to H3. %s: all of it within the cap, its role and rules before its team, in a large project', async (id) => {
    bigTeam();
    bigMemory();
    const text = await hookText(id);
    expect(text.length).toBeLessThanOrEqual(CAP);
    const at = (words: string) => { expect(text, words).toContain(words); return text.indexOf(words); };
    const team = at('## Your team');
    expect(at(id === 'lead' ? '## Orchestration rules' : '## Working rules')).toBeLessThan(team);
    expect(at('## How Tars works')).toBeLessThan(team);
    expect(at('tars_guide gives the details')).toBeLessThan(team);
    if (id === 'w') {
      expect(at('You keep the parser.')).toBeLessThan(at('## Working rules'));
      expect(at('"Lead" (id: lead): orchestrator')).toBeGreaterThan(team);
    }
    const listed = (text.match(/^- "Teammate number /gm) ?? []).length;
    expect(listed).toBeGreaterThan(5);
    if (listed < 40) expect(text).toContain(`and ${40 - listed} more: list_agents names them all`);
  });

  it('H4. a role of 30,000 characters is cut, says so, and leaves the rules and the team', async () => {
    agents.get('w')!.savedPrompt = 'ROLE-START '.padEnd(30_000, 'r');
    const text = await hookText('w');
    expect(text.length).toBeLessThanOrEqual(CAP);
    expect(text).toContain('ROLE-START');
    expect(text).toMatch(/your role is cut here.*get_agent/i);
    expect(text).toContain('## Working rules');
    expect(text).toContain('## How Tars works');
    expect(text).toContain('"Lead" (id: lead): orchestrator');
  });

  it('H5. the rules say where the team is', () => {
    for (const id of ['w', 'lead']) expect(bootstrapText(agents.get(id)!)).not.toMatch(/team above|listed above/i);
  });

  it('H6. the notes left out are counted, with their folder, and the index Claude Code loads itself takes no room', async () => {
    bigMemory();
    h.hermesChars = 300;
    const text = await hookText('w');
    const kept = (text.match(/## Project memory: note_/g) ?? []).length;
    expect(text).toContain(`## Project memory: ${1100 - kept} more files not included here`);
    expect(text).toContain(memoryDir);
    expect(text).toContain('HERMES-USER.md');
    expect(text).not.toContain('INDEX-LINE');
  });

  it('H7. memory_read, which names no agent, still answers every note', async () => {
    bigMemory();
    expect(((await memory(null)).match(/## Project memory: note_/g) ?? []).length).toBe(1100);
  });

  it('H8. a small team and a small memory are given whole', async () => {
    note('MEMORY.md', 'INDEX');
    note('one.md', 'NOTE-ONE');
    const text = await hookText('w');
    expect(text).toContain('NOTE-ONE');
    expect(text).not.toMatch(/more files not included|cut here|list_agents names them all/);
  });

  it('H9. a session Tars did not start gets a memory within the cap', async () => {
    bigMemory();
    const text = await memory('3f2b-a-session-id');
    expect(text.length).toBeGreaterThan(0);
    expect(text.length).toBeLessThanOrEqual(CAP);
  });

  it('H11. an orchestrator with its lessons full, a long role and a large team still holds in it', async () => {
    const folder = fs.mkdtempSync(path.join(h.home, 'lessons-'));
    let at = Date.parse('2026-11-01T08:00:00Z');
    const store = createLessons({ file: path.join(folder, 'lessons.json'), correctorsFile: path.join(folder, 'c.json'), now: () => at, tripwireKey: () => Buffer.alloc(32, 7), names: () => ({ privateNames: [], fleetNames: [] }), writeDelayMs: 0 });
    const word = (n: number) => 'bdfgklmnpr'[n % 10] + 'aeiou'[Math.floor(n / 10) % 5] + 'lmnprstvxz'[Math.floor(n / 50) % 10] + 'aeiou'[Math.floor(n / 500) % 5];
    // Each lesson with words of its own: one that shares four fifths of another's is the same (lesson-text.ts, sameLesson).
    for (let i = 0; i < 30; i++) {
      at += 24 * 3_600_000;
      const made = store.record({
        text: `Rule for ${Array.from({ length: 40 }, (_, w) => word(i * 40 + w)).join(' ')}.`, projectPath: PROJECT, source: 'reviewer',
        learnedBy: { agentId: `r${i}`, agentName: `R${i}`, role: 'worker' }, correctedBy: { kind: 'agent', agentId: 'audit', agentName: 'Audit', via: 'message' },
        correction: { ref: `in-${i}-x`, quote: 'Check the branch first.', deliveredAt: new Date(at).toISOString() },
      });
      expect(made.ok).toBe(true);
    }
    resetLessonsStore(store);
    bigTeam();
    agents.get('lead')!.savedPrompt = 'ROLE-START '.padEnd(5000, 'r');
    const text = bootstrapText(agents.get('lead')!);
    expect(text.length).toBeLessThanOrEqual(CAP);
    expect(text, 'H12').toMatch(/^\(\d+ more lessons are left out here, for want of room\.\)$/m);
    for (const words of ['ROLE-START', '## Orchestration rules', 'tars_guide gives the details', 'lesson_record', '## Your team', 'list_agents names them all']) expect(text, words).toContain(words);
    // Nothing to fit, nothing cut: the same agent's section has every lesson line its own limit allows.
    expect(store.sectionFor({ id: 'lead', projectPath: PROJECT }).split('\n- (').length).toBeGreaterThan(8);
  });

  it('H13, H16. a team given by its names alone says what it leaves out, and where to read it', () => {
    for (let i = 0; i < 40; i++) put(`t${i}`, `Teammate number ${i}`, { branchName: `feat/some-long-branch-name-${i}`, skills: ['react-best-practices', 'security-review'] });
    const text = bootstrapText(agents.get('lead')!);
    expect(text.match(/^- "Teammate number /gm)).toHaveLength(40);
    expect(text).not.toContain('feat/some-long-branch-name-1');
    // list_agents says no agent's CLI (GET /api/agents): get_agent does.
    expect(text).toContain('(shortened: get_agent gives the CLI of each, list_agents the status)');
    expect(projectAgent(agents.get('t1')!)).toMatchObject({ provider: 'claude' });
  });

  it('H14. a teammate that changes between the two questions does not push the two past the cap', async () => {
    for (let i = 0; i < 6; i++) put(`t${i}`, `Teammate ${i}`, { status: 'completed' });
    // A digest that fills its budget to the character: cut at it.
    h.hermesChars = 20_000;
    const text = await hookText('w', () => { for (let i = 0; i < 6; i++) agents.get(`t${i}`)!.status = 'idle'; });
    expect(text.length).toBeLessThanOrEqual(CAP);
    expect(text).toContain('cut here to fit');
  });

  it.each(['claude', 'codex', 'qwen-code'] as const)('H15. %s: the delivery rules are whole, for a worker and for an orchestrator', (provider) => {
    const said = (id: string) => {
      const a = agents.get(id)!;
      a.provider = provider;
      return provider === 'claude' ? bootstrapText(a) : guideForPrompt(a, getProvider(provider).configDir);
    };
    const worker = said('w');
    for (const rule of ['on its own branch, in its own worktree (worktree_new), as a pull request into the default branch', 'you never merge it, and never commit or push to the default branch', 'QA, then the Audit, gate it before it is merged, CI green too', 'its worktree goes (worktree_remove)', 'With no git remote, the same on local branches', 'a verdict first (MERGE or FIX FIRST), in the reports folder, never over an earlier one, and you report defects, never patch them']) expect(worker, rule).toContain(rule);
    const lead = said('lead');
    for (const rule of ['each piece on its own branch, the worker delivers a pull request and never merges it', 'QA\'s verdict, then the Audit\'s, CI green', 'A red gate goes back to the worker', 'its worktree goes (worktree_remove)', 'With no git remote, the same on local branches']) expect(lead, rule).toContain(rule);
  });

  it('H10. a CLI with no such hook reads the same words in the same order', () => {
    const w = agents.get('w')!;
    const from = (text: string) => text.slice(text.indexOf('## Your role'));
    const boot = from(bootstrapText(w));
    w.provider = 'opencode';
    const typed = from(guideForPrompt(w, getProvider('opencode').configDir));
    expect(typed.indexOf('## Working rules')).toBeLessThan(typed.indexOf('## Your team'));
    expect(typed.slice(typed.indexOf('## Your team'))).toBe(boot.slice(boot.indexOf('## Your team')));
    expect(typed.slice(0, typed.indexOf('## How Tars works'))).toBe(boot.slice(0, boot.indexOf('## How Tars works')));
  });
});

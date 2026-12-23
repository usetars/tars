import { test, expect, _electron as electron } from '@playwright/test';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { DatabaseSync } from 'node:sqlite';
import { launchSandboxed, recordValues, removeHome } from './fixture.mjs';
import { DEV_URL, apiPort } from './ports.mjs';
import { writeFakeClis } from './fake-clis.mjs';

/**
 * A Grok and an OpenCode agent at rest are put to sleep, and woken on their own conversation, in the real app, as
 * agent-sleep-every-cli.spec.ts proves it for Qwen Code and pi (3.0.0). Before this, neither ever slept
 * (`not-resumable` at every pass). Kilo has no stand-in: its plugin and its database are proven by the unit tests, and
 * the real CLI by the trial in the pull request's plan.
 *
 * Two workers on the stand-ins of e2e/fake-clis.mjs, each started on a task (`ECHO first`), then told to have rested 40
 * minutes. Asserted:
 * 1. while a session under the OpenCode agent's own has not ended (its subagent's, written in its database), the pass
 *    keeps it awake, for `pending`, and its CLI runs on; ended, both agents are asleep;
 * 2. woken by the wake call, each CLI starts on its own conversation: grok with `--resume <its session>`, opencode with
 *    `--session <its session>`, and neither with a fork;
 * 3. a task after the wake (`ECHO second`) goes on in it: OpenCode's database still has one session for the agent, with
 *    both answers, and each agent is back on the session it had.
 * The artefact: values.json (the pass's outcomes, the records, every launch), fake-cli.jsonl.
 */

type Agent = { id: string; status: string; cliRunning?: boolean; currentSessionId?: string };
type Api = { electronAPI: { agent: {
  start(p: { id: string; prompt: string }): Promise<unknown>;
  get(id: string): Promise<Agent>;
  wake(id: string): Promise<{ success: boolean; error?: string }>;
  sendInput(p: { id: string; input: string }): Promise<{ success: boolean }>;
} } };
type Launch = { agent: string; argv: string[]; launch?: boolean };
type Outcome = { agentId: string; slept: boolean; why?: string };

const lines = <T>(file: string): T[] => (fs.existsSync(file) ? fs.readFileSync(file, 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l)) : []);
const IDS = ['gk', 'oc'] as const;

test.skip(process.platform === 'win32', 'the sleep pass reads the process table through ps, which Windows has none of: there no agent is put to sleep (agent-sleep.ts)');

test('a Grok and an OpenCode agent at rest are put to sleep and woken on their own conversation', async () => {
  test.setTimeout(300_000);
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'dorothy-e2e-sleep-grok-opencode-'));
  const project = path.join(home, 'projects', 'demo');
  const dir = path.join(home, '.tars');
  for (const d of [project, dir]) fs.mkdirSync(d, { recursive: true });
  const clis = writeFakeClis(home, ['grok', 'opencode']);
  const agent = (id: string, name: string, provider: string, cliPath: string) => ({
    id, name, character: 'robot', provider, status: 'idle', role: 'worker', permissionMode: 'bypass',
    projectPath: project, skills: [], cliPath, createdAt: '2026-12-17T08:00:00.000Z', lastActivity: '2026-12-17T08:00:00.000Z',
  });
  fs.writeFileSync(path.join(dir, 'agents.json'), JSON.stringify([
    agent('gk', 'Grok Worker', 'grok', clis.grok), agent('oc', 'OpenCode Worker', 'opencode', clis.opencode),
  ], null, 2));
  fs.writeFileSync(path.join(dir, 'projects.json'), JSON.stringify([project]));
  fs.writeFileSync(path.join(dir, 'hermes-connection.json'), JSON.stringify({ mode: 'local', localPort: 9, authMode: 'token' }));
  fs.writeFileSync(path.join(dir, 'app-settings.json'), JSON.stringify({ autoStartAgentsOnLaunch: false, ollamaBaseUrl: 'http://127.0.0.1:9' }));
  const log = path.join(home, 'fake-cli.jsonl');
  const launches = (id: string) => lines<Launch>(log).filter((l) => l.launch && l.agent === id && !l.argv.includes('--version'));
  const dist = path.resolve('electron', 'dist');
  const database = path.join(home, '.local', 'share', 'opencode', 'opencode.db');
  const sql = <T>(query: string, ...values: string[]): T[] => {
    const db = new DatabaseSync(database);
    try {
      db.exec('PRAGMA busy_timeout = 5000');
      return db.prepare(query).all(...values) as T[];
    } finally { db.close(); }
  };

  const app = await launchSandboxed(electron, home, {
    env: { NODE_ENV: 'development', DOROTHY_DEV_URL: DEV_URL, DOROTHY_API_PORT: apiPort(32071), DOROTHY_E2E: '1' },
  });
  try {
    const page = await app.firstWindow();
    await page.goto(`${DEV_URL}/agents`, { waitUntil: 'domcontentloaded' });
    await page.waitForFunction(() => !!(window as unknown as Partial<Api>).electronAPI);
    const get = (id: string) => page.evaluate((i) => (window as unknown as Api).electronAPI.agent.get(i), id);
    const both = async () => ({ gk: await get('gk'), oc: await get('oc') });
    const atRest = async (id: string) => {
      const a = await get(id);
      return `${a.status} ${a.cliRunning} ${!!a.currentSessionId}`;
    };

    for (const id of IDS) await page.evaluate((i) => (window as unknown as Api).electronAPI.agent.start({ id: i, prompt: 'ECHO first' }), id);
    for (const id of IDS) await expect.poll(() => atRest(id), { timeout: 90_000, message: `${id} ended its first turn` }).toMatch(/^(idle|completed|waiting) true true$/);
    const first = await both();
    const sessions = () => sql<{ id: string }>('SELECT id FROM session WHERE parent_id IS NULL').map((r) => r.id);
    const [session] = sessions();

    /** Every agent rested 40 minutes, then the pass that runs every minute, once. */
    const restAndCheck = () => app.evaluate(async (_e, { dist }) => {
      const req = process.mainModule!.require;
      const { agents } = req(`${dist}/core/agent-manager.js`);
      const fortyMinutesAgo = new Date(Date.now() - 40 * 60_000).toISOString();
      for (const a of agents.values()) {
        a.statusSince = a.restSince = fortyMinutesAgo;
        a.lastTurnStartedAt = undefined;
        a.workHandedAt = undefined;
      }
      return req(`${dist}/services/agent-sleep.js`).checkSleep() as Promise<Outcome[]>;
    }, { dist });

    // ── A subagent of OpenCode's works on: it stays awake, and Grok sleeps ──
    const child = 'ses_childofthespecchildofthes';
    sql(`INSERT INTO session (id, parent_id, project_id, slug, directory, title, version, time_created, time_updated)
      VALUES (?, ?, 'tars-endpoint', 'child', ?, 'child', '1.19.6', 1, 1) RETURNING id`, child, session, project);
    sql("INSERT INTO message VALUES ('msg_child', ?, 1, 1, ?) RETURNING id", child, JSON.stringify({ role: 'assistant', time: { created: 1 } }));
    const held: Outcome[][] = [];
    await expect.poll(async () => {
      held.push(await restAndCheck());
      return `${(await get('gk')).status} ${held.at(-1)!.find((o) => o.agentId === 'oc')?.why}`;
    }, { timeout: 45_000, intervals: [1_000], message: 'Grok sleeps and OpenCode is held for its subagent' }).toBe('asleep pending');
    const whileHeld = await get('oc');

    // ── It ends: OpenCode sleeps too ──
    sql("UPDATE message SET data = ? WHERE id = 'msg_child' RETURNING id", JSON.stringify({ role: 'assistant', time: { created: 1, completed: 2 }, finish: 'stop' }));
    const after: Outcome[][] = [];
    await expect.poll(async () => {
      after.push(await restAndCheck());
      return (await get('oc')).status;
    }, { timeout: 45_000, intervals: [1_000], message: 'OpenCode sleeps' }).toBe('asleep');
    const slept = await both();

    // ── Woken by the wake call, then a task, each in its own conversation ──
    const woke = [];
    for (const id of IDS) woke.push(await page.evaluate((i) => (window as unknown as Api).electronAPI.agent.wake(i), id));
    for (const id of IDS) await expect.poll(() => launches(id).length, { timeout: 30_000 }).toBe(2);
    for (const id of IDS) await expect.poll(async () => `${(await get(id)).status} ${(await get(id)).cliRunning}`, { timeout: 60_000, message: `${id} is up again` }).toMatch(/^(idle|completed|waiting) true$/);
    for (const id of IDS) await page.evaluate((i) => (window as unknown as Api).electronAPI.agent.sendInput({ id: i, input: 'ECHO second\r' }), id);
    const texts = () => sql<{ data: string }>('SELECT data FROM part WHERE session_id = ? ORDER BY time_created', session).map((r) => JSON.parse(r.data).text as string);
    await expect.poll(() => texts().includes('echo second'), { timeout: 60_000, message: 'OpenCode went on in its session' }).toBe(true);
    for (const id of IDS) await expect.poll(async () => (await get(id)).currentSessionId, { timeout: 30_000, message: `${id} is back on its session` }).toBe(first[id].currentSessionId);

    const values = {
      session, held: held.slice(-3), after: after.slice(-3), whileHeld: `${whileHeld.status} ${whileHeld.cliRunning}`,
      first: { gk: first.gk.currentSessionId, oc: first.oc.currentSessionId }, slept: { gk: slept.gk.status, oc: slept.oc.status }, woke,
      launches: { gk: launches('gk').map((l) => l.argv), oc: launches('oc').map((l) => l.argv) }, sessions: sessions(), texts: texts(),
    };
    recordValues(values);
    fs.copyFileSync(log, test.info().outputPath('fake-cli.jsonl'));

    // 1. Held while its subagent worked, its CLI running on; then both asleep.
    expect(whileHeld.status).not.toBe('asleep');
    expect(whileHeld.cliRunning).toBe(true);
    expect(held.flat().filter((o) => o.agentId === 'oc' && o.slept)).toEqual([]);
    expect(values.slept).toEqual({ gk: 'asleep', oc: 'asleep' });
    // 2. Woken on their own conversation, not a copy of it.
    expect(woke).toEqual([{ success: true }, { success: true }]);
    const [gkWake, ocWake] = [launches('gk')[1].argv, launches('oc')[1].argv];
    expect(gkWake[gkWake.indexOf('--resume') + 1]).toBe(first.gk.currentSessionId);
    expect(gkWake).not.toContain('--fork-session');
    expect(ocWake[ocWake.indexOf('--session') + 1]).toBe(session);
    expect(ocWake).not.toContain('--fork');
    // 3. One conversation, with both answers.
    expect(values.sessions).toEqual([session]);
    expect(values.texts).toEqual(expect.arrayContaining(['echo first', 'echo second']));
  } finally {
    await app.close().catch(() => { /* gone */ });
    await removeHome(home);
  }
});

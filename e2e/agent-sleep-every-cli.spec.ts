import { test, expect, _electron as electron } from '@playwright/test';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { launchSandboxed, recordValues, removeHome } from './fixture.mjs';
import { DEV_URL, apiPort } from './ports.mjs';
import { writeFakeClis } from './fake-clis.mjs';

/**
 * A Qwen Code agent and a pi agent at rest are put to sleep, and woken on their own conversation (BAC-906 line 10),
 * in the real app, as agent-sleep.spec.ts proves it for Claude Code. Before this, the pass looked for Qwen Code's CLI
 * as claude's (`no-process-table` at every pass, BAC-887), and a pi agent was never resumable (`not-resumable`): its
 * session file, in the agent's own folder, was looked for under ~/.claude, and its launch named no session.
 *
 * Two workers on the stand-ins of e2e/fake-clis.mjs (qwen 0.25.2's options and transcript; pi's session file in the
 * folder Tars hands it, and pi 1.10.0's `--session <path|id>`, measured on the VM on 17/12), each started on a task
 * (`ECHO first`), so each has a conversation on disk. Both are told to have rested 40 minutes, and the pass that runs
 * every minute is run until it puts both to sleep. Asserted:
 * 1. both asleep, their CLIs gone, and the pass held neither for `no-process-table` or `not-resumable`;
 * 2. woken by the wake call, each CLI starts on its own conversation: qwen with `--resume <its session>`, pi with
 *    `--session <its session file>`, the same id each, and the agent comes back on that session;
 * 3. a task after the wake (`ECHO second`) goes on in that same conversation: pi writes it into the same file.
 * The artefact: values.json (the pass's outcomes, the records, every launch), fake-cli.jsonl.
 */

type Agent = { id: string; status: string; cliRunning?: boolean; currentSessionId?: string; sleepHeld?: { why: string } };
type Api = { electronAPI: { agent: {
  start(p: { id: string; prompt: string }): Promise<unknown>;
  get(id: string): Promise<Agent>;
  wake(id: string): Promise<{ success: boolean; error?: string }>;
  sendInput(p: { id: string; input: string }): Promise<{ success: boolean }>;
} } };
type Launch = { agent: string; argv: string[]; sid: string; launch?: boolean; kind: string };

const lines = <T>(file: string): T[] => (fs.existsSync(file) ? fs.readFileSync(file, 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l)) : []);

test.skip(process.platform === 'win32', 'the sleep pass reads the process table through ps, which Windows has none of: there no agent is put to sleep (agent-sleep.ts)');

test('a Qwen Code and a pi agent at rest are put to sleep and woken on their own conversation', async () => {
  test.setTimeout(300_000);
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'dorothy-e2e-sleep-every-cli-'));
  const project = path.join(home, 'projects', 'demo');
  const dir = path.join(home, '.tars');
  for (const d of [project, dir]) fs.mkdirSync(d, { recursive: true });
  const clis = writeFakeClis(home, ['qwen-code', 'pi']);
  const agent = (id: string, name: string, provider: string, cliPath: string) => ({
    id, name, character: 'robot', provider, status: 'idle', role: 'worker', permissionMode: 'bypass',
    projectPath: project, skills: [], cliPath, createdAt: '2026-12-17T08:00:00.000Z', lastActivity: '2026-12-17T08:00:00.000Z',
  });
  fs.writeFileSync(path.join(dir, 'agents.json'), JSON.stringify([
    agent('qw', 'Qwen Worker', 'qwen-code', clis['qwen-code']), agent('pw', 'Pi Worker', 'pi', clis.pi),
  ], null, 2));
  fs.writeFileSync(path.join(dir, 'projects.json'), JSON.stringify([project]));
  fs.writeFileSync(path.join(dir, 'hermes-connection.json'), JSON.stringify({ mode: 'local', localPort: 9, authMode: 'token' }));
  fs.writeFileSync(path.join(dir, 'app-settings.json'), JSON.stringify({ autoStartAgentsOnLaunch: false, ollamaBaseUrl: 'http://127.0.0.1:9' }));
  const log = path.join(home, 'fake-cli.jsonl');
  const launches = (id: string) => lines<Launch>(log).filter((l) => l.launch && l.agent === id && !l.argv.includes('--version'));
  const port = apiPort(31374);
  const dist = path.resolve('electron', 'dist');

  const app = await launchSandboxed(electron, home, {
    env: { NODE_ENV: 'development', DOROTHY_DEV_URL: DEV_URL, DOROTHY_API_PORT: port, DOROTHY_E2E: '1' },
  });
  try {
    const page = await app.firstWindow();
    await page.goto(`${DEV_URL}/agents`, { waitUntil: 'domcontentloaded' });
    await page.waitForFunction(() => !!(window as unknown as Partial<Api>).electronAPI);
    const get = (id: string) => page.evaluate((i) => (window as unknown as Api).electronAPI.agent.get(i), id);
    const atRest = async (id: string) => {
      const a = await get(id);
      return `${a.status} ${a.cliRunning} ${!!a.currentSessionId}`;
    };

    // Each on a task, so each has a conversation on disk.
    for (const id of ['qw', 'pw']) await page.evaluate((i) => (window as unknown as Api).electronAPI.agent.start({ id: i, prompt: 'ECHO first' }), id);
    for (const id of ['qw', 'pw']) await expect.poll(() => atRest(id), { timeout: 90_000, message: `${id} ended its first turn` }).toMatch(/^(idle|completed|waiting) true true$/);
    const first = { qw: await get('qw'), pw: await get('pw') };
    const piFile = path.join(dir, 'pi', 'sessions', 'pw', fs.readdirSync(path.join(dir, 'pi', 'sessions', 'pw')).find((n) => n.endsWith('.jsonl'))!);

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
      return req(`${dist}/services/agent-sleep.js`).checkSleep() as Promise<Array<{ agentId: string; slept: boolean; why?: string }>>;
    }, { dist });
    const outcomes: Array<Array<{ agentId: string; slept: boolean; why?: string }>> = [];
    const asleep = new Set<string>();
    await expect.poll(async () => {
      const o = await restAndCheck();
      outcomes.push(o);
      for (const x of o) if (x.slept) asleep.add(x.agentId);
      return [...asleep].sort().join(',');
    }, { timeout: 45_000, intervals: [1_000], message: 'the pass puts both to sleep' }).toBe('pw,qw');
    const slept = { qw: await get('qw'), pw: await get('pw') };

    // ── Woken by the wake call, each on its own conversation ──
    const woke = {
      qw: await page.evaluate(() => (window as unknown as Api).electronAPI.agent.wake('qw')),
      pw: await page.evaluate(() => (window as unknown as Api).electronAPI.agent.wake('pw')),
    };
    for (const id of ['qw', 'pw']) await expect.poll(() => launches(id).length, { timeout: 30_000 }).toBe(2);
    await expect.poll(() => atRest('qw'), { timeout: 60_000, message: 'qw is up again' }).toMatch(/^(idle|completed|waiting) true true$/);
    // pi says which session it is in only once it writes to it, at its next message (pi-sessions.ts), as agy does.
    await expect.poll(async () => `${(await get('pw')).status} ${(await get('pw')).cliRunning}`, { timeout: 60_000, message: 'pw is up again' }).toMatch(/^(idle|completed|waiting) true$/);

    // ── A task after the wake goes on in that conversation ──
    await page.evaluate(() => (window as unknown as Api).electronAPI.agent.sendInput({ id: 'pw', input: 'ECHO second\r' }));
    await expect.poll(() => fs.readFileSync(piFile, 'utf8').includes('echo second'), { timeout: 60_000, message: 'pi went on in its session file' }).toBe(true);
    await expect.poll(async () => (await get('pw')).currentSessionId, { timeout: 30_000, message: 'pi registered the session it went on in' }).toBe(first.pw.currentSessionId);
    const awake = { qw: await get('qw'), pw: await get('pw') };
    const piFiles = fs.readdirSync(path.dirname(piFile)).filter((n) => n.endsWith('.jsonl'));

    const values = {
      outcomes: outcomes.slice(-3), first: { qw: first.qw.currentSessionId, pw: first.pw.currentSessionId },
      slept: { qw: slept.qw.status, pw: slept.pw.status }, woke, awake: { qw: awake.qw.currentSessionId, pw: awake.pw.currentSessionId },
      launches: { qw: launches('qw').map((l) => ({ argv: l.argv, sid: l.sid })), pw: launches('pw').map((l) => ({ argv: l.argv, sid: l.sid })) },
      piFile: path.basename(piFile), piFiles,
    };
    recordValues(values);
    fs.copyFileSync(log, test.info().outputPath('fake-cli.jsonl'));

    // 1. Both asleep, neither held for its CLI or its conversation.
    expect(slept.qw.status).toBe('asleep');
    expect(slept.pw.status).toBe('asleep');
    for (const o of outcomes.flat()) expect(['no-process-table', 'not-resumable'], `${o.agentId}: ${o.why}`).not.toContain(o.why);
    // 2. Woken on their own conversation, the same id.
    expect(woke).toEqual({ qw: { success: true }, pw: { success: true } });
    const qwWake = launches('qw')[1].argv;
    expect(qwWake[qwWake.indexOf('--resume') + 1]).toBe(first.qw.currentSessionId);
    const pwWake = launches('pw')[1].argv;
    expect(pwWake[pwWake.indexOf('--session') + 1]).toBe(piFile);
    expect(launches('pw')[1].sid).toBe(first.pw.currentSessionId);
    expect(awake.qw.currentSessionId).toBe(first.qw.currentSessionId);
    expect(awake.pw.currentSessionId).toBe(first.pw.currentSessionId);
    // 3. One session file for pi: the task after the wake went on in it.
    expect(piFiles).toHaveLength(1);
  } finally {
    await app.close().catch(() => { /* gone */ });
    await removeHome(home);
  }
});

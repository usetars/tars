import { test, expect, _electron as electron } from '@playwright/test';
import * as fs from 'fs';
import * as http from 'http';
import * as os from 'os';
import * as path from 'path';
import type { AddressInfo } from 'net';
import { launchSandboxed, listenForErrors, recordValues, removeHome } from './fixture.mjs';
import { DEV_URL, apiPort } from './ports.mjs';
import { writeFakeClis } from './fake-clis.mjs';

/**
 * Tars's own schedules in the real app (services/schedules.ts, 3.0.0), driven through the window's own calls: there is no
 * screen yet. The CLIs are stand-ins (e2e/fake-clis.mjs), Hermes a small server that keeps every request it is sent, and
 * the hours are looked at every half second (DOROTHY_SCHEDULES_EVERY_MS).
 *
 * 1. A task whose hour went by while Tars was closed is caught up once as it opens: one start, the last hour's, its agent
 *    told it is late and how many were missed. The look goes on, and starts no second one.
 * 2. A task started by hand reaches an agent on each CLI, in its own terminal, and ends done; Amp's ends given.
 * 3. A second start while the first works is refused, and a task of an agent at work waits for its turn.
 * 4. A task of Hermes that runs there is taken over paused. Read stopped there, it is active at once when the window asks,
 *    and starts. Started again in Hermes, it does not start here, and is paused. Hermes was asked for its list, and
 *    nothing else: nothing there was changed.
 * 5. The file is this account's alone, and nothing of it is in the folder the agents are handed.
 * Red on the version before: the window has no schedules.
 * Kilo has no stand-in: its turn is in __tests__/electron/services/schedules-every-cli.test.ts, and one trial per real
 * CLI is in the plan. The artefact: values.json (the tasks as the window reads them, what each stand-in was given, and
 * every request Hermes was sent).
 */

type Run = { n: number; plannedAt: number; outcome: string; why?: string; missed?: number; endedAt: number | null };
type Entry = { id: string; name: string; agentId: string; paused: { code: string; why: string } | null; nextAt: number | null; runs: Run[] };
type Answer = { success: boolean; id?: string; error?: string };
type Api = { electronAPI: {
  schedules: Record<string, (...args: unknown[]) => Promise<unknown>>;
  agent: { get(id: string): Promise<{ status: string } | null> };
} };
const HOUR = 3_600_000;

const AGENTS = [
  { id: 'claude', provider: 'claude', fake: 'claude' }, { id: 'codex', provider: 'codex', fake: 'codex' },
  { id: 'qwen', provider: 'qwen-code', fake: 'qwen-code' }, { id: 'gemini', provider: 'gemini', fake: 'gemini' },
  { id: 'opencode', provider: 'opencode', fake: 'opencode' }, { id: 'pi', provider: 'pi', fake: 'pi' },
  { id: 'grok', provider: 'grok', fake: 'grok' }, { id: 'amp', provider: 'amp', fake: 'amp' },
  { id: 'openrouter', provider: 'openrouter', fake: 'claude' }, { id: 'late', provider: 'claude', fake: 'claude' },
];

test('a scheduled task reaches its agent once, on every CLI, late or not, and never beside Hermes', async () => {
  test.setTimeout(15 * 60_000);
  const requests: string[] = [];
  let job: Record<string, unknown> = { id: 'j1', name: 'Daily brief', prompt: 'ECHO FROMHERMES', schedule: { kind: 'cron', expr: '0 9 * * *' }, enabled: true, state: 'scheduled' };
  const hermes = http.createServer((req, res) => {
    requests.push(`${req.method} ${req.url}`);
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(String(req.url).startsWith('/api/cron/jobs') ? [job] : { version: '0.21.5' }));
  });
  await new Promise<void>((r) => hermes.listen(0, '127.0.0.1', r));

  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'dorothy-e2e-schedules-'));
  const project = path.join(home, 'projects', 'demo');
  const dir = path.join(home, '.tars');
  const secret = path.join(home, '.tars-private');
  for (const d of [project, dir]) fs.mkdirSync(d, { recursive: true });
  fs.mkdirSync(secret, { recursive: true, mode: 0o700 });
  const fakes = writeFakeClis(home) as Record<string, string>;
  fs.writeFileSync(path.join(dir, 'agents.json'), JSON.stringify(AGENTS.map((a) => ({
    id: a.id, name: `${a.id} agent`, character: 'robot', provider: a.provider, status: 'idle', role: 'worker', projectPath: project, skills: [],
    permissionMode: 'bypass', cliPath: fakes[a.fake], createdAt: '2026-12-01T08:00:00.000Z', lastActivity: '2026-12-01T08:00:00.000Z',
  })), null, 2));
  fs.writeFileSync(path.join(dir, 'projects.json'), JSON.stringify([project]));
  fs.writeFileSync(path.join(dir, 'hermes-connection.json'), JSON.stringify({ mode: 'local', localPort: (hermes.address() as AddressInfo).port, authMode: 'token' }));
  fs.writeFileSync(path.join(dir, 'app-settings.json'), JSON.stringify({
    autoStartAgentsOnLaunch: false, ollamaBaseUrl: 'http://127.0.0.1:9', openRouterApiKey: 'sk-or-e2e-schedules-0000', openRouterEnabled: true,
    cliPaths: { claude: fakes.claude, codex: fakes.codex, gemini: fakes.gemini, opencode: fakes.opencode, pi: fakes.pi, amp: fakes.amp, grok: fakes.grok, qwencode: fakes['qwen-code'], additionalPaths: [path.join(home, 'bin')] },
    codexEnabled: true, geminiEnabled: true, opencodeEnabled: true, piEnabled: true, ampEnabled: true, grokEnabled: true, qwenEnabled: true,
  }));
  // Every hour, the last three gone by while Tars was closed.
  const since = Date.now() - 3 * HOUR - 60_000;
  const file = path.join(secret, 'schedules.json');
  fs.writeFileSync(file, JSON.stringify({ version: 1, schedules: [{
    id: 's-00000001', name: 'Hourly', text: 'ECHO LATE', agentId: 'late', rule: { kind: 'every', minutes: 60 }, timeZone: 'UTC', machine: 'this-computer',
    paused: null, nextAt: since + HOUR, since, nextRun: 4, failures: 0, createdAt: since, runs: [],
  }] }), { mode: 0o600 });

  const values: Record<string, unknown> = { home };
  const keep = (more: Record<string, unknown>) => { Object.assign(values, more); recordValues(values); };
  const errors: string[] = [];
  const app = await launchSandboxed(electron, home, {
    env: { NODE_ENV: 'development', DOROTHY_DEV_URL: DEV_URL, DOROTHY_API_PORT: apiPort(32081), DOROTHY_E2E: '1', DOROTHY_SCHEDULES_EVERY_MS: '500' },
  });
  try {
    const page = await app.firstWindow();
    listenForErrors(page, errors);
    await page.goto(`${DEV_URL}/agents`, { waitUntil: 'domcontentloaded' });
    await page.waitForFunction(() => !!(window as unknown as Partial<Api>).electronAPI);
    const call = <T,>(name: string, ...args: unknown[]) => page.evaluate(([n, a]) => (window as unknown as Api).electronAPI.schedules[n as string](...(a as unknown[])), [name, args] as const) as Promise<T>;
    const list = async () => (await call<{ schedules: Entry[]; problem?: string }>('list')).schedules;
    const entry = async (id: string) => (await list()).find((s) => s.id === id)!;
    const lines = (name: string) => (fs.existsSync(path.join(home, name)) ? fs.readFileSync(path.join(home, name), 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l) as Record<string, unknown>) : []);
    /** What the stand-ins were given, whichever agent, that holds a word. */
    const turns = (word: string) => [...lines('fake-cli.jsonl'), ...lines('fake-codex.jsonl')].filter((r) => r.turn && String(r.text).includes(word));
    const ended = (id: string, runs = 1) => expect.poll(async () => { const s = await entry(id); return s.runs.length >= runs && s.runs.at(-1)!.endedAt !== null; }, { timeout: 90_000, message: `${id} ended` }).toBe(true);

    // 1. Caught up once, the last hour's.
    await ended('s-00000001');
    await page.waitForTimeout(3_000);
    const late = await entry('s-00000001');
    keep({ late, lateTurns: turns('ECHO LATE') });
    expect(late.runs).toMatchObject([{ n: 4, plannedAt: since + 3 * HOUR, missed: 2, outcome: 'done' }]);
    expect(late.nextAt).toBe(since + 4 * HOUR);
    expect(turns('ECHO LATE')).toHaveLength(1);
    expect(`${turns('ECHO LATE')[0].head}${turns('ECHO LATE')[0].text}`).toMatch(/2 earlier runs went by/);

    // 2. Each CLI, one after the other: a machine of a test run starts them slowly enough.
    const daily = { rule: { kind: 'cron', expr: '0 9 * * *' }, timeZone: 'UTC' };
    const outcomes: Record<string, unknown> = {};
    for (const { id } of AGENTS.slice(0, -1)) {
      const word = `SCHEDULED${id.toUpperCase()}`;
      const made = await call<Answer>('create', { name: `For ${id}`, text: `ECHO ${word}`, agentId: id, ...daily });
      expect(made, id).toMatchObject({ success: true });
      expect(await call<Answer>('runNow', made.id), id).toMatchObject({ success: true });
      await ended(made.id!);
      const run = (await entry(made.id!)).runs[0];
      outcomes[id] = { run, turns: turns(word).length };
      keep({ outcomes });
      expect.soft(run.outcome, `${id}: ${run.why ?? ''}`).toBe(id === 'amp' ? 'given' : 'done');
      if (id !== 'amp') expect.soft(turns(word).length, `${id} was given it once`).toBe(1);
    }

    // 3. One at a time.
    const holds = await call<Answer>('create', { name: 'Holds', text: 'HOLD one', agentId: 'claude', ...daily });
    const behind = await call<Answer>('create', { name: 'Behind', text: 'ECHO BEHIND', agentId: 'claude', ...daily });
    await call('runNow', holds.id);
    await expect.poll(async () => (await entry(holds.id!)).runs[0]?.outcome, { timeout: 60_000 }).toBe('running');
    expect(await call<Answer>('runNow', holds.id)).toMatchObject({ success: false, error: 'The run before it has not ended.' });
    await call('runNow', behind.id);
    await page.waitForTimeout(2_000);
    expect((await entry(behind.id!)).runs[0].outcome).toBe('waiting');
    expect(turns('ECHO BEHIND')).toHaveLength(0);
    fs.writeFileSync(path.join(home, 'hold-release-one'), '');
    await ended(holds.id!);
    await ended(behind.id!);
    expect(turns('ECHO BEHIND')).toHaveLength(1);

    // 4. Hermes.
    const taken = await call<Answer>('takeOver', { jobId: 'j1', agentId: 'claude', timeZone: 'UTC' });
    expect(taken).toMatchObject({ success: true });
    expect((await entry(taken.id!)).paused?.code).toBe('hermes-running');
    expect(await call<Answer>('resume', taken.id)).toMatchObject({ success: false });
    job = { ...job, enabled: false, state: 'paused' };
    expect(await call<Answer>('resume', taken.id)).toMatchObject({ success: true });
    await call('runNow', taken.id);
    await ended(taken.id!);
    expect((await entry(taken.id!)).runs[0].outcome).toBe('done');
    job = { ...job, enabled: true, state: 'scheduled' };
    await call('runNow', taken.id);
    await ended(taken.id!, 2);
    const back = await entry(taken.id!);
    const asked = [...new Set(requests.filter((r) => r.includes('/api/cron')))];
    keep({ taken: back, asked, requests });
    expect(back.runs[1].outcome).toBe('not-started');
    expect(back.paused?.code).toBe('hermes-running');
    expect(turns('ECHO FROMHERMES')).toHaveLength(1);
    expect(asked).toEqual(['GET /api/cron/jobs?profile=all']);

    // 5. Kept from the agents.
    if (process.platform !== 'win32') expect(fs.statSync(file).mode & 0o777).toBe(0o600);
    expect(fs.existsSync(path.join(dir, 'schedules.json'))).toBe(false);
    expect(errors).toEqual([]);
  } finally {
    keep({ requests, errors });
    await app.close().catch(() => undefined);
    hermes.close();
    removeHome(home);
  }
});

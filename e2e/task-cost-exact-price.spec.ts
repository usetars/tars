import { test, expect, _electron as electron } from '@playwright/test';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { randomBytes } from 'crypto';
import { execFileSync } from 'child_process';
import { LATEST_RELEASE, WHATS_NEW_STORAGE_KEY } from '@/data/changelog';
import { launchSandboxed, listenForErrors, markWhatsNewSeen, recordValues, removeHome, stepShot, writeNodeCli } from './fixture.mjs';
import { startStandIn } from './stand-in-openai-endpoint.mjs';
import { DEV_URL, apiPort } from './ports.mjs';

/**
 * A cost is the exact model's, or it is unknown (BAC-1059), in the Usage page of the real app. The sandbox's catalogue,
 * marked fresh so that no fetch replaces it, prices `deepseek-v4-flash` at $1 a million tokens in, and
 * `claude-haiku-4-5` at $1.
 *
 * Three tasks are seeded with their transcripts: one on `deepseek-v4-flash-lite`, which nobody lists and whose close
 * neighbour is priced; one on `deepseek-v4-flash` itself; one on `claude-haiku-4-5-20251001`, a dated id. The fourth is
 * run here: Hosted, a Claude Code agent on an inference endpoint of the user's own that serves a model under the same
 * public name, does one turn. Its Claude Code is a stand-in that runs Tars's own hooks and writes the reply's usage
 * where Claude Code writes it; its endpoint is e2e/stand-in-openai-endpoint.mjs, on loopback.
 *
 * How it can fail, written before the code (on the base: 1 and 2 read $1.00 and $3.00, and 4 counts them):
 * 1. The unlisted model reads its neighbour's price, or $0.00.
 * 2. The task run on the endpoint reads the public price of the model's name; or the ledger does not say it ran on one.
 * 3. The exact model or the dated one loses its price.
 * 4. The page's own totals, read from the transcripts, count either cost, or do not say the model has no known price.
 * 5. An uncaught error in the page.
 *
 * The artefact: a screenshot, and values.json with the rows, the report, the ledger's line and the totals.
 */

const EP = 'ep-0b1059';
const MODEL = 'deepseek-v4-flash';
const HOOKS = path.resolve('hooks');
const H = 3_600_000;
type Api = { electronAPI: Record<string, Record<string, (...a: unknown[]) => Promise<unknown>>> };

/** Claude Code around one turn, and nothing else: Tars's hooks with the JSON it gives them, and the reply's usage. */
const STAND_IN = String.raw`
const fs = require('fs'), path = require('path'), crypto = require('crypto');
const { spawnSync } = require('child_process');
if (process.argv.includes('--version') || !process.stdin.isTTY) { process.stdout.write('2.1.280 (Claude Code)\n'); process.exit(0); }
const sid = crypto.randomUUID();
const dir = path.join(process.env.HOME, '.claude', 'projects', process.cwd().replace(/[^a-zA-Z0-9]/g, '-'));
fs.mkdirSync(dir, { recursive: true });
const transcript = path.join(dir, sid + '.jsonl');
const log = (line) => fs.appendFileSync(path.join(process.env.HOME, 'stand-in.log'), line + '\n');
const hookCommand = (name) => (process.platform === 'win32'
  ? [process.execPath, [path.join(HOOKS, 'tars-hook.mjs'), name]]
  : ['/bin/bash', [path.join(HOOKS, name + '.sh')]]);
const hook = (name, payload) => {
  const out = spawnSync(...hookCommand(name), {
    input: JSON.stringify({ session_id: sid, cwd: process.cwd(), transcript_path: transcript, ...payload }),
    env: process.env, timeout: 20000, encoding: 'utf8',
  });
  log(name + ' exit ' + out.status);
};
let turns = 0;
function turn(prompt) {
  turns += 1;
  log('turn ' + JSON.stringify(prompt));
  hook('user-prompt-submit', { hook_event_name: 'UserPromptSubmit', prompt });
  fs.appendFileSync(transcript, JSON.stringify({
    type: 'assistant', requestId: 'req_hosted_' + turns, timestamp: new Date().toISOString(),
    message: { id: 'msg_hosted_' + turns, model: MODEL, usage: { input_tokens: 3000000, output_tokens: 0 } },
  }) + '\n');
  hook('on-stop', { hook_event_name: 'Stop', stop_hook_active: false, last_assistant_message: 'done' });
}
process.stdin.setRawMode(true);
hook('session-start', { hook_event_name: 'SessionStart', source: 'startup' });
process.stdout.write('stand-in ready\n');
const dashes = process.argv.indexOf('--');
const task = dashes === -1 ? '' : process.argv.slice(dashes + 1).join(' ').trim();
if (task) turn(task);
let typed = '';
process.stdin.on('data', (data) => {
  typed += data.toString();
  if (!/[\r\n]$/.test(typed)) return;
  const line = typed.replace(/\x1b\[20[01]~/g, '').trim();
  typed = '';
  if (line) turn(line);
});
process.stdin.resume();
`;

test('a model nobody lists and a model on the user\'s own endpoint read unknown beside a priced neighbour; the exact model and a dated id keep their price', async () => {
  test.setTimeout(5 * 60_000);
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'dorothy-e2e-exact-price-'));
  const dir = path.join(home, '.tars');
  const project = path.join(home, 'projects', 'project-a');
  const bin = path.join(home, 'bin');
  for (const folder of [dir, project, bin]) fs.mkdirSync(folder, { recursive: true });
  execFileSync('git', ['init', '-q', project]);
  const cli = writeNodeCli(path.join(bin, process.platform === 'win32' ? 'claude.cjs' : 'claude'), `const HOOKS = ${JSON.stringify(HOOKS)}, MODEL = ${JSON.stringify(MODEL)};\n${STAND_IN}`);
  const key = `e2e-endpoint-key-${randomBytes(6).toString('hex')}`;
  const standin = await startStandIn({ key });

  const agent = (id: string, name: string, provider: string, over: Record<string, unknown> = {}) => ({
    id, name, character: 'robot', provider, status: 'idle', role: 'worker', projectPath: project, skills: [],
    createdAt: '2026-12-01T08:00:00.000Z', lastActivity: '2026-12-01T08:00:00.000Z', ...over,
  });
  fs.writeFileSync(path.join(dir, 'agents.json'), JSON.stringify([
    agent('lite', 'Lite', 'deepseek'), agent('flash', 'Flash', 'deepseek'), agent('dated', 'Dated', 'claude'),
    agent('hosted', 'Hosted', 'claude', { permissionMode: 'bypass', model: MODEL, endpointId: EP, cliPath: cli }),
  ], null, 2));
  fs.writeFileSync(path.join(dir, 'projects.json'), JSON.stringify([project]));
  fs.writeFileSync(path.join(dir, 'hermes-connection.json'), JSON.stringify({ mode: 'local', localPort: 9, authMode: 'token' }));
  fs.writeFileSync(path.join(dir, 'app-settings.json'), JSON.stringify({
    autoStartAgentsOnLaunch: false, ollamaBaseUrl: 'http://127.0.0.1:9', cliPaths: { claude: cli },
    inferenceEndpoints: [{ id: EP, name: 'Remote host', baseUrl: standin.baseUrl, models: [MODEL], approved: true, approvedBaseUrl: standin.baseUrl, holdMaxSeconds: 30, extraHeaders: {}, approvedExtraHeaders: {} }],
  }, null, 2));
  const priced = (id: string, input: number, output: number) => ({ [id]: { id, name: id, cost: { input, output } } });
  fs.writeFileSync(path.join(dir, 'model-catalog.json'), JSON.stringify({
    anthropic: { models: priced('claude-haiku-4-5', 1, 5) },
    deepseek: { models: priced(MODEL, 1, 2) },
  }));
  fs.writeFileSync(path.join(dir, 'model-catalog.meta.json'), JSON.stringify({ fetchedAt: Date.now() }));

  const now = Date.now();
  const transcripts = path.join(home, '.claude', 'projects', project.replace(/[^a-zA-Z0-9]/g, '-'));
  fs.mkdirSync(transcripts, { recursive: true });
  const seeded = [
    { id: 'lite', provider: 'deepseek', model: `${MODEL}-lite`, tokens: 1_000_000, at: now - 3 * H },
    { id: 'flash', provider: 'deepseek', model: MODEL, tokens: 2_000_000, at: now - 2 * H },
    { id: 'dated', provider: 'claude', model: 'claude-haiku-4-5-20251001', tokens: 1_000_000, at: now - H },
  ];
  fs.writeFileSync(path.join(dir, 'task-ledger.jsonl'), seeded.map((s) => JSON.stringify({ t: 'task', task: {
    id: `task-${s.id}`, agentId: s.id, projectPath: project, worktreePath: null, provider: s.provider, model: s.model, accountId: null,
    source: 'terminal', requesterAgentId: null, parentTaskId: null, text: `the task of ${s.id}`,
    startedAt: s.at, endedAt: s.at + 600_000, lastAt: s.at + 600_000, outcome: 'completed', turns: 1, sessionIds: [`sess-${s.id}`],
  } })).join('\n') + '\n');
  for (const s of seeded) {
    fs.writeFileSync(path.join(transcripts, `sess-${s.id}.jsonl`), JSON.stringify({
      type: 'assistant', requestId: `req_${s.id}`, timestamp: new Date(s.at + 60_000).toISOString(),
      message: { id: `msg_${s.id}`, model: s.model, usage: { input_tokens: s.tokens, output_tokens: 0 } },
    }) + '\n');
  }

  const values: Record<string, unknown> = {};
  const keep = (more: Record<string, unknown>) => { Object.assign(values, more); recordValues(values); };
  const errors: string[] = [];
  let app: Awaited<ReturnType<typeof launchSandboxed>> | undefined;
  try {
    app = await launchSandboxed(electron, home, {
      env: { NODE_ENV: 'development', DOROTHY_DEV_URL: DEV_URL, DOROTHY_API_PORT: apiPort(31994), DOROTHY_E2E: '1' },
    });
    const appLog = test.info().outputPath('app.log');
    app.process().stdout?.on('data', (d: Buffer) => fs.appendFileSync(appLog, d));
    app.process().stderr?.on('data', (d: Buffer) => fs.appendFileSync(appLog, d));
    const page = await app.firstWindow();
    listenForErrors(page, errors);
    await markWhatsNewSeen(page, WHATS_NEW_STORAGE_KEY, String(LATEST_RELEASE.id));
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.goto(`${DEV_URL}/usage`, { waitUntil: 'domcontentloaded' });
    await page.waitForFunction(() => !!(window as unknown as Partial<Api>).electronAPI);
    const api = <T>(group: string, name: string, ...args: unknown[]) =>
      page.evaluate(({ group, name, args }) => (window as unknown as Api).electronAPI[group][name](...args), { group, name, args }) as Promise<T>;

    // Hosted does its turn on the endpoint: its task opens and ends through Tars's own hooks.
    expect((await api<{ ok: boolean }>('endpoints', 'setKey', EP, key)).ok, 'the endpoint\'s key set').toBe(true);
    const started = await api<{ success: boolean; error?: string }>('agent', 'start', { id: 'hosted', prompt: 'sort the imports' });
    keep({ started });
    expect(started.success, started.error ?? '').toBe(true);
    type Task = { agentId: string; outcome: string; costUSD: number | null; endpointId?: string };
    const hosted = async () => (await api<{ tasks: Task[] }>('usage', 'tasks', { sinceDays: 14 })).tasks.find((t) => t.agentId === 'hosted');
    await expect.poll(async () => (await hosted())?.outcome, { timeout: 90_000, intervals: [1000] }).toBe('completed');
    const ledger = fs.readFileSync(path.join(dir, 'task-ledger.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l));
    const line = ledger.find((l) => l.t === 'task' && l.task.agentId === 'hosted')?.task;
    keep({ hosted: await hosted(), line, standIn: fs.readFileSync(path.join(home, 'stand-in.log'), 'utf8').split('\n') });

    // The page's own words, each task's.
    await page.reload({ waitUntil: 'domcontentloaded' });
    const panel = page.locator('[data-tasks-panel]');
    await expect(panel.locator('[data-task-row]')).toHaveCount(4, { timeout: 90_000 });
    const rows = await panel.locator('[data-task-row]').evaluateAll((els) => Object.fromEntries(els.map((el) => {
      const cell = (name: string) => (el.querySelector(`[data-cell="${name}"]`)?.textContent ?? '').trim();
      return [cell('agent'), { model: cell('model'), tokens: cell('tokens'), own: cell('own') }];
    })));
    keep({ rows });
    await panel.scrollIntoViewIfNeeded();
    await stepShot(page, '1-exact-or-unknown');

    // The totals above, from the transcripts: the two costs known, and the two models said to have none.
    type Stats = { unpricedModels?: string[]; modelUsage?: Record<string, { costUSD?: number }> };
    const stats = async () => (await api<{ stats: Stats | null }>('claude', 'getData')).stats;
    const total = (s: Stats | null) => Object.values(s?.modelUsage ?? {}).reduce((sum, m) => sum + (m.costUSD ?? 0), 0);
    await expect.poll(async () => Object.keys((await stats())?.modelUsage ?? {}).length, { timeout: 90_000 }).toBe(3);
    // Added up at launch, and again once a minute at most: Hosted's reply comes with the second.
    const settled = async () => ((await stats())?.unpricedModels ?? []).length;
    await expect.poll(settled, { timeout: 100_000, intervals: [2000] }).toBe(2).catch(() => { /* said below */ });
    const last = await stats();
    keep({ unpricedModels: last?.unpricedModels, modelUsage: last?.modelUsage, total: total(last), errors });

    expect.soft(rows.Lite, '1: a model nobody lists').toEqual({ model: `${MODEL}-lite`, tokens: '1.0M', own: 'unknown' });
    expect.soft(rows.Hosted, '2: a model on the user\'s own endpoint').toEqual({ model: MODEL, tokens: '3.0M', own: 'unknown' });
    expect.soft(line?.endpointId, '2: the ledger says it ran on the endpoint').toBe(EP);
    expect.soft(rows.Flash, '3: the exact model').toEqual({ model: MODEL, tokens: '2.0M', own: '$2.00' });
    expect.soft(rows.Dated?.own, '3: the dated id').toBe('$1.00');
    expect.soft(last?.unpricedModels, '4: said to have no known price').toEqual([MODEL, `${MODEL}-lite`]);
    expect.soft(total(last), '4: the known costs only').toBeCloseTo(3, 6);
    expect.soft(errors, '5: no page error').toEqual([]);
  } finally {
    await app?.close().catch(() => { /* gone */ });
    await standin.close();
    await removeHome(home);
  }
});

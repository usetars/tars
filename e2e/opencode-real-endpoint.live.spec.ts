import { test, expect, _electron as electron, type ElectronApplication, type Page } from '@playwright/test';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { randomBytes } from 'crypto';
import { execFileSync, spawn, type ChildProcessWithoutNullStreams } from 'child_process';
import * as http from 'http';
import * as https from 'https';
import * as tls from 'tls';
import { launchSandboxed, recordValues, removeHome } from './fixture.mjs';
import { DEV_URL, apiPort } from './ports.mjs';

/**
 * The real opencode on the team's DeepSeek endpoint, from end to end in the real app (2.1.1, BAC-906): a task
 * delegated by the lead through the real mcp-orchestrator comes back with opencode's final answer, why its turn
 * ended, its tokens and its cost, read from opencode's own SQLite database. When the model's price is unknown, Tars
 * says "cost unknown", never $0.0000.
 *
 * The ways it fails, written before the run:
 * 1. delegate_task answers "delivered" only: no final answer, no end reason, no tokens.
 * 2. The answer is another turn's words, or the end reason is missing.
 * 3. The tokens are not read from opencode's database, or an unknown price is shown as $0.0000.
 * 4. The endpoint's key reaches the agent's environment, Tars's log or a file outside ~/.tars-private.
 * 5. The session read is not the agent's own: another session in the same folder, or none at all.
 *
 * Opt-in: E2E_LIVE=1, E2E_OPENCODE=<the real opencode binary>, and TARS_TESTS_KEY_1 (the endpoint's key, never
 * written to an artefact). The endpoint is ep-5e1b2e / DeepSeek-V4.1-Flash-1214 on https://models.tars.cloud/v1
 * unless E2E_OPENCODE_ENDPOINT, E2E_OPENCODE_MODEL or E2E_OPENCODE_BASE_URL say otherwise. macOS and Linux.
 * The artefact: values.json (the delegation's answer, the ledger entry, opencode's session and message rows, the
 * terminal's last rows), app.log, reproduce.txt.
 */

const LEAD = 'dddd4444-0000-4000-8000-0000000000b1';
const WORKER = 'eeee5555-0000-4000-8000-0000000000b2';
const EP = process.env.E2E_OPENCODE_ENDPOINT || 'ep-5e1b2e';
const MODEL = process.env.E2E_OPENCODE_MODEL || 'DeepSeek-V4.1-Flash-1214';
const BASE_URL = process.env.E2E_OPENCODE_BASE_URL || 'https://models.tars.cloud/v1';
const sleep = (ms: number) => new Promise(r => setTimeout(r, ms));
type Reply = { result?: { content?: Array<{ text?: string }>; isError?: boolean }; error?: unknown };
type Api = { electronAPI: Record<string, Record<string, (...a: unknown[]) => Promise<unknown>>> };
type AgentView = { cliRunning?: boolean; currentSessionId?: string; output?: string[] };

function opencodeBinary(): string {
  const found = process.env.E2E_OPENCODE || (() => { try { return execFileSync('which', ['opencode']).toString().trim(); } catch { return ''; } })();
  return found && fs.existsSync(found) ? fs.realpathSync(found) : '';
}

/** Every file under `dir` holding `needle`, the private folder left out. */
function filesHolding(dir: string, needle: string, skip: string): string[] {
  const found: string[] = [];
  const walk = (d: string) => {
    for (const e of fs.readdirSync(d, { withFileTypes: true })) {
      const p = path.join(d, e.name);
      if (p === skip) continue;
      if (e.isDirectory()) walk(p);
      else if (e.isFile()) {
        try { if (fs.readFileSync(p).includes(needle)) found.push(path.relative(dir, p)); } catch { /* gone */ }
      }
    }
  };
  walk(dir);
  return found;
}

const LOOPBACK = /^(127\.\d+\.\d+\.\d+|localhost|\[?::1\]?)$/i;
const HOP = new Set(['host', 'connection', 'keep-alive', 'proxy-authorization', 'proxy-connection', 'te', 'trailer', 'transfer-encoding', 'upgrade', 'content-length']);
type Way = 'straight' | 'proxy';

/** The VM's proxy for this address, or null: none set, or an address on the loopback. */
function proxyFor(url: URL): URL | null {
  if (LOOPBACK.test(url.hostname)) return null;
  const raw = url.protocol === 'https:' ? process.env.HTTPS_PROXY || process.env.https_proxy : process.env.HTTP_PROXY || process.env.http_proxy;
  return raw ? new URL(raw) : null;
}

function tunnel(url: URL, proxy: URL): Promise<import('net').Socket> {
  return new Promise((resolve, reject) => {
    const port = url.port || 443;
    const auth = proxy.username ? { 'Proxy-Authorization': `Basic ${Buffer.from(`${decodeURIComponent(proxy.username)}:${decodeURIComponent(proxy.password)}`).toString('base64')}` } : {};
    const req = http.request({ host: proxy.hostname, port: proxy.port || 80, method: 'CONNECT', path: `${url.hostname}:${port}`, headers: { Host: `${url.hostname}:${port}`, ...auth }, timeout: 20_000 });
    req.on('connect', (res, socket) => {
      if (res.statusCode !== 200) { socket.destroy(); reject(new Error(`the VM's proxy refused ${url.hostname}:${port} (HTTP ${res.statusCode})`)); return; }
      const secure = tls.connect({ socket, servername: url.hostname, rejectUnauthorized: true }, () => resolve(secure));
      secure.on('error', reject);
    });
    req.on('timeout', () => req.destroy(new Error(`the VM's proxy did not answer within 20 s for ${url.hostname}`)));
    req.on('error', reject);
    req.end();
  });
}

async function sendUpstream(target: URL, method: string, headers: http.OutgoingHttpHeaders, body: Buffer, way: Way, signal?: AbortSignal): Promise<http.IncomingMessage> {
  const proxy = way === 'proxy' ? proxyFor(target) : null;
  const options: https.RequestOptions = { method, headers, rejectUnauthorized: true, signal };
  if (proxy && target.protocol === 'https:') {
    const socket = await tunnel(target, proxy);
    options.createConnection = () => socket;
  }
  return new Promise((resolve, reject) => {
    const req = https.request(target, options, resolve);
    req.on('error', reject);
    req.end(body.length ? body : undefined);
  });
}

/**
 * Tars's endpoint proxy dials its endpoint straight, and the test VM resolves models.tars.cloud only through its
 * proxy. This loopback relay forwards to the real endpoint by the way that answers, straight or through the VM's
 * proxy, like the rehearsal relay. Tars is still given ep-5e1b2e and DeepSeek-V4.1-Flash-1214, and its own key in
 * ~/.tars-private; the relay only passes the Authorization header Tars's proxy sends.
 */
async function startEndpointRelay(realBase: string, key: string): Promise<{ baseUrl: string; way: Way; probeStatus: number; close: () => Promise<void> }> {
  const probeTarget = new URL(`${realBase.replace(/\/+$/, '')}/models`);
  const ways: Way[] = proxyFor(probeTarget) ? ['straight', 'proxy'] : ['straight'];
  let way: Way = ways[0];
  let probeStatus = 0;
  for (const candidate of ways) {
    try {
      const answer = await sendUpstream(probeTarget, 'GET', { accept: 'application/json', 'accept-encoding': 'identity', authorization: `Bearer ${key}` }, Buffer.alloc(0), candidate, AbortSignal.timeout(20_000));
      probeStatus = answer.statusCode ?? 0;
      answer.resume();
      way = candidate;
      break;
    } catch { /* the next way */ }
  }
  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (c) => chunks.push(c as Buffer));
    req.on('end', () => {
      const body = Buffer.concat(chunks);
      // Tars's endpoint proxy strips /v1 before appending to the endpoint's base URL, so the relay receives /v1/...
      // and the real base URL already carries /v1: strip it once here, as Tars's proxy does.
      const path = (req.url ?? '/').replace(/^\/v1(?=\/|$)/, '');
      const target = new URL(`${realBase.replace(/\/+$/, '')}${path}`);
      const headers: http.OutgoingHttpHeaders = {};
      for (const [name, value] of Object.entries(req.headers)) {
        if (value !== undefined && !HOP.has(name.toLowerCase())) headers[name] = value;
      }
      headers['accept-encoding'] = 'identity';
      if (body.length) headers['content-length'] = String(body.length);
      sendUpstream(target, req.method ?? 'GET', headers, body, way).then((upstream) => {
        const out: http.OutgoingHttpHeaders = {};
        for (const [name, value] of Object.entries(upstream.headers)) {
          if (value !== undefined && !['connection', 'keep-alive', 'transfer-encoding', 'proxy-connection', 'upgrade'].includes(name.toLowerCase())) out[name] = value;
        }
        res.writeHead(upstream.statusCode ?? 502, out);
        upstream.on('error', () => res.destroy());
        upstream.pipe(res);
      }, (err: Error) => {
        res.writeHead(502, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: { type: 'endpoint_unreachable', message: err.message } }));
      });
    });
  });
  server.requestTimeout = 0;
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  const port = typeof address === 'object' && address ? address.port : 0;
  return {
    baseUrl: `http://127.0.0.1:${port}/v1`,
    way,
    probeStatus,
    close: () => new Promise<void>((resolve) => { server.closeAllConnections(); server.close(() => resolve()); }),
  };
}

test('the real opencode returns its answer, end reason, tokens and cost to the lead on our DeepSeek endpoint', async () => {
  test.skip(process.env.E2E_LIVE !== '1', 'live: E2E_LIVE=1, E2E_OPENCODE and TARS_TESTS_KEY_1');
  test.skip(process.platform === 'win32', 'macOS and Linux');
  const BIN = opencodeBinary();
  test.skip(!BIN, 'no opencode: set E2E_OPENCODE or put opencode on PATH');
  const KEY = process.env.TARS_TESTS_KEY_1 ?? '';
  test.skip(!KEY, 'TARS_TESTS_KEY_1 names the endpoint key: skipped');
  test.setTimeout(8 * 60_000);
  const relay = await startEndpointRelay(BASE_URL, KEY);
  const endpointBase = relay.baseUrl;

  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'dorothy-e2e-opencode-real-'));
  const project = path.join(home, 'projects', 'probe');
  const dir = path.join(home, '.tars');
  const priv = path.join(home, '.tars-private');
  const dbPath = path.join(home, '.local', 'share', 'opencode', 'opencode.db');
  for (const d of [project, dir]) fs.mkdirSync(d, { recursive: true });
  fs.mkdirSync(priv, { recursive: true, mode: 0o700 });
  execFileSync('git', ['init', '-q', project]);
  fs.writeFileSync(test.info().outputPath('reproduce.txt'),
    `E2E_LIVE=1 E2E_OPENCODE=<folder>/node_modules/.bin/opencode TARS_TESTS_KEY_1=<key> npx playwright test e2e/opencode-real-endpoint.live.spec.ts\n`);

  const at = { createdAt: '2026-12-20T08:00:00.000Z', lastActivity: '2026-12-20T08:00:00.000Z' };
  fs.writeFileSync(path.join(dir, 'agents.json'), JSON.stringify([
    { id: LEAD, name: 'Lead', character: 'robot', status: 'idle', provider: 'claude', role: 'orchestrator', permissionMode: 'normal', projectPath: project, skills: [], ...at },
    { id: WORKER, name: 'Worker', character: 'robot', status: 'idle', provider: 'opencode', role: 'worker', permissionMode: 'bypass', projectPath: project, skills: [], cliPath: BIN, endpointId: EP, model: MODEL, traces: false, ...at },
  ], null, 2));
  fs.writeFileSync(path.join(dir, 'projects.json'), JSON.stringify([project]));
  fs.writeFileSync(path.join(dir, 'hermes-connection.json'), JSON.stringify({ mode: 'local', localPort: 9, authMode: 'token' }));
  fs.writeFileSync(path.join(dir, 'app-settings.json'), JSON.stringify({
    autoStartAgentsOnLaunch: false, ollamaBaseUrl: 'http://127.0.0.1:9',
    cliPaths: { opencode: BIN, additionalPaths: [path.dirname(BIN)] },
    inferenceEndpoints: [{
      id: EP, name: 'Tars tests', baseUrl: endpointBase, allowTraces: false, models: [MODEL], approved: true, approvedBaseUrl: endpointBase,
      holdMaxSeconds: 30, extraHeaders: {}, approvedExtraHeaders: {},
    }],
  }, null, 2));
  fs.writeFileSync(path.join(priv, 'settings-secrets.json'), JSON.stringify({ endpointKeys: { [EP]: KEY } }), { mode: 0o600 });

  const values: Record<string, unknown> = { bin: BIN, endpoint: { id: EP, model: MODEL, baseUrl: endpointBase, upstream: BASE_URL, way: relay.way, probeStatus: relay.probeStatus } };
  try {
    fs.mkdirSync(path.join(home, 'tmp'), { recursive: true });
    values.version = execFileSync(BIN, ['--version'], {
      encoding: 'utf8', timeout: 20_000, cwd: project,
      env: { ...process.env, HOME: home, TMPDIR: path.join(home, 'tmp'), XDG_CONFIG_HOME: path.join(home, '.config'), XDG_DATA_HOME: path.join(home, '.local', 'share'), XDG_STATE_HOME: path.join(home, '.local', 'state'), XDG_CACHE_HOME: path.join(home, '.cache') },
    }).trim();
  } catch (err) { values.version = String(err); }

  // pc-run gives each run 1000 ports from PCRUN_PORT_BASE (the VM shares its network); elsewhere, the suite's own base.
  const slotBase = Number(process.env.PCRUN_PORT_BASE ?? '');
  const port = Number.isInteger(slotBase) && slotBase >= 3100 && slotBase <= 62000 ? String(slotBase + 300) : apiPort(31973);
  const dist = path.resolve('electron', 'dist');
  // The endpoint may be reached through the machine's proxy (the test VM has one), while Tars's own loopback proxy never is.
  const loopback = '127.0.0.1,localhost';
  const noProxy = [process.env.NO_PROXY, process.env.no_proxy, loopback].filter(Boolean).join(',');
  const proxyEnv = { NO_PROXY: noProxy, no_proxy: noProxy };
  const marker = `OPENCODE-OK-${randomBytes(4).toString('hex')}`;
  const prompt = `Reply with exactly this string and nothing else, without using any tool: ${marker}`;
  const mcps: ChildProcessWithoutNullStreams[] = [];
  let app: ElectronApplication | undefined;
  let page!: Page;
  let tool!: (name: string, args: Record<string, unknown>) => Promise<{ text: string; isError: boolean }>;
  const api = <T>(group: string, name: string, ...args: unknown[]) =>
    page.evaluate(({ group, name, args }) => ((window as unknown as Api).electronAPI[group][name] as (...a: unknown[]) => Promise<unknown>)(...args), { group, name, args }) as Promise<T>;

  try {
    app = await launchSandboxed(electron, home, {
      env: { NODE_ENV: 'development', DOROTHY_DEV_URL: DEV_URL, DOROTHY_API_PORT: port, DOROTHY_E2E: '1', OPENCODE_DISABLE_AUTOUPDATE: '1', ...proxyEnv },
    });
    const appLog = test.info().outputPath('app.log');
    app.process().stdout?.on('data', (d) => fs.appendFileSync(appLog, d));
    app.process().stderr?.on('data', (d) => fs.appendFileSync(appLog, d));
    const note = (line: string) => fs.appendFileSync(appLog, `\n[spec] ${line}\n`);
    app.process().on('exit', (code, signal) => note(`electron exited code=${code} signal=${signal}`));
    app.on('close', () => note('electron close event'));
    page = await app.firstWindow();
    page.on('crash', () => note('page crashed'));
    page.on('close', () => note('page closed'));
    page.on('pageerror', (err) => note(`pageerror: ${err.message}`));
    await page.goto(`${DEV_URL}/agents`, { waitUntil: 'domcontentloaded' });
    await page.waitForFunction(() => !!(window as unknown as Partial<Api>).electronAPI);

    const identity = await app.evaluate((_e, { dist, lead }) => {
      const tokens = process.mainModule!.require(`${dist}/core/agent-tokens.js`);
      return { token: tokens.mintRunToken(lead).token as string, instance: tokens.tarsInstanceId() as string };
    }, { dist, lead: LEAD });
    const mcp = spawn(process.execPath, [path.resolve('mcp-orchestrator', 'dist', 'bundle.js')], {
      env: { PATH: process.env.PATH ?? '', HOME: home, CLAUDE_MGR_API_URL: `http://127.0.0.1:${port}`, CLAUDE_MGR_API_TOKEN: identity.token, CLAUDE_AGENT_ID: LEAD, CLAUDE_PROJECT_PATH: project, TARS_INSTANCE_ID: identity.instance },
    });
    mcps.push(mcp);
    const replies = new Map<number, (msg: Reply) => void>();
    let buffered = '';
    mcp.stdout.on('data', (chunk) => {
      buffered += chunk;
      for (let i = buffered.indexOf('\n'); i >= 0; i = buffered.indexOf('\n')) {
        const line = buffered.slice(0, i); buffered = buffered.slice(i + 1);
        if (!line.trim()) continue;
        const msg = JSON.parse(line);
        if (typeof msg.id === 'number') replies.get(msg.id)?.(msg);
      }
    });
    mcp.on('exit', () => { for (const [, r] of replies) r({ error: 'mcp-orchestrator exited' }); replies.clear(); });
    mcp.on('exit', (code, signal) => note(`mcp exited code=${code} signal=${signal}`));
    mcp.stderr?.on('data', (d) => note(`mcp stderr: ${String(d).trim().slice(0, 500)}`));
    let next = 1;
    const rpc = (method: string, params: unknown) => new Promise<Reply>((resolve) => { const id = next++; replies.set(id, resolve); mcp.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`); });
    await rpc('initialize', { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'e2e', version: '1' } });
    mcp.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' })}\n`);
    tool = async (name, args) => {
      const reply = await Promise.race([rpc('tools/call', { name, arguments: args }), sleep(240_000).then(() => ({ error: `${name} gave no answer in 240 s` }) as Reply)]);
      return { text: reply.result?.content?.map(c => c.text ?? '').join('\n') ?? JSON.stringify(reply.error), isError: !!reply.result?.isError || !!reply.error };
    };

    // 1. Its CLI runs in the agent's terminal.
    await api('agent', 'start', { id: WORKER, prompt: '' });
    await expect.poll(async () => !!(await api<AgentView | null>('agent', 'get', WORKER))?.cliRunning, { timeout: 60_000, message: "opencode runs in the agent's terminal" }).toBe(true);

    // 2. Delegated to by the lead: the real answer comes back with its end reason, its tokens and its cost.
    const stillStarting: string[] = [];
    let delegated = { text: '', isError: false };
    for (let attempt = 1; attempt <= 5; attempt++) {
      delegated = await tool('delegate_task', { id: WORKER, prompt, timeoutSeconds: 240, clientRequestId: `e2e-opencode-real-1${attempt > 1 ? `-${attempt}` : ''}` });
      note(`delegate attempt ${attempt}: isError=${delegated.isError} text=${JSON.stringify(delegated.text.slice(0, 300))}`);
      if (!(delegated.isError && /still starting/.test(delegated.text))) break;
      stillStarting.push(delegated.text);
    }
    const taskId = /\btask ((?:t-[0-9a-f]{8})|[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\b/.exec(delegated.text)?.[1];
    note(`delegated done taskId=${taskId ?? 'none'}`);
    const screen = async () => ((await api<AgentView | null>('agent', 'get', WORKER))?.output ?? []).filter((l) => l.trim()).slice(-20);
    const workerAfterTask = await api<AgentView | null>('agent', 'get', WORKER);
    const ledger = async () => ((await api<{ tasks?: Array<Record<string, unknown>> }>('usage', 'tasks', { sinceDays: 1 }))?.tasks ?? []).filter((t) => t.agentId === WORKER);
    if (taskId) {
      // Its usage is posted just after its turn's end: read until it is filed, or 15 s.
      await expect.poll(async () => JSON.stringify(await ledger()), { timeout: 15_000, message: "the task's tokens, in its ledger entry" }).toMatch(/"input":\s*[1-9]/).catch(() => undefined);
    }
    const ledgerAfterTask = await ledger();
    const status = taskId ? await tool('task_status', { taskId }) : { text: '', isError: true };
    const output = taskId ? await tool('get_agent_output', { id: WORKER, taskId }) : { text: '', isError: true };

    // 5. The session and its messages, from opencode's own database.
    const sqlitePath = path.resolve('node_modules', 'better-sqlite3');
    const db = await app.evaluate((_e, { dbFile, sqlite }) => {
      try {
        const Database = process.mainModule!.require(sqlite);
        const conn = new Database(dbFile, { readonly: true });
        try {
          const sessions = conn.prepare('SELECT id, directory, time_created FROM session ORDER BY time_created').all();
          const messages = (conn.prepare('SELECT session_id, id, time_created, data FROM message ORDER BY time_created, id').all() as Array<{ session_id: string; id: string; time_created: number; data: string }>).map((r) => {
            const d = JSON.parse(r.data) as { role?: string; finish?: string; modelID?: string; tokens?: unknown; error?: { name?: string } };
            return { sessionId: r.session_id, id: r.id, role: d.role, finish: d.finish ?? null, modelID: d.modelID ?? null, tokens: d.tokens ?? null, error: d.error?.name ?? null };
          });
          return { sessions, messages };
        } finally { conn.close(); }
      } catch (err) { return { error: String(err) }; }
    }, { dbFile: dbPath, sqlite: sqlitePath });

    const ledgerTask = ledgerAfterTask[0] as { tokens?: { input?: number; output?: number; cacheRead?: number; cacheWrite?: number } | null; costUSD?: number | null; outcome?: string } | undefined;
    const tokenMatch = /(\d+) tokens/.exec(delegated.text);
    const reportedTokens = tokenMatch ? Number(tokenMatch[1]) : 0;
    const knownCost = /\$(\d+\.\d{4})/.exec(delegated.text);
    Object.assign(values, {
      marker, prompt, stillStarting,
      delegated, taskId, status, output, workerAfterTask: { cliRunning: workerAfterTask?.cliRunning, currentSessionId: workerAfterTask?.currentSessionId },
      ledgerAfterTask, screen: await screen(), db,
    });
    recordValues(values);

    expect.soft(delegated.isError, delegated.text).toBe(false);
    expect.soft(delegated.text, "1: opencode's final answer reaches the lead").toContain(marker);
    expect.soft(delegated.text, '2: why its turn ended').toContain('ended: end_turn');
    expect.soft(reportedTokens, '3: its tokens, read from opencode').toBeGreaterThan(0);
    expect.soft(delegated.text, '3: an unknown price is said as unknown, never 0').not.toContain('$0.0000');
    expect.soft(delegated.text, '3: its cost, known or unknown').toMatch(/cost unknown|\$\d+\.\d{4}/);
    if (knownCost) expect.soft(Number(knownCost[1]), '3: a known price is above zero').toBeGreaterThan(0);
    expect.soft(taskId, 'delegate_task names its task').toBeTruthy();
    expect.soft(status.text, 'task_status: completed').toMatch(/completed/i);
    expect.soft(status.text, 'task_status: the answer').toContain(marker);
    expect.soft(output.text, 'get_agent_output: the answer').toContain(marker);
    expect.soft(ledgerTask?.outcome, 'the ledger: completed').toBe('completed');
    expect.soft((ledgerTask?.tokens?.input ?? 0) + (ledgerTask?.tokens?.output ?? 0), 'the ledger: tokens counted').toBeGreaterThan(0);
    if (ledgerTask?.costUSD === null) expect.soft(delegated.text, 'the ledger and the answer agree on an unknown cost').toContain('cost unknown');
    const dbSessions = (db as { sessions?: Array<{ id: string; directory: string }> }).sessions ?? [];
    const dbMessages = (db as { messages?: Array<{ role?: string; finish?: string; modelID?: string; tokens?: { input?: number; output?: number; reasoning?: number; cache?: { read?: number; write?: number } } | null; error?: string | null }> }).messages ?? [];
    expect.soft(dbSessions.some((s) => s.directory === project), "5: opencode's session in the agent's folder").toBe(true);
    const stops = dbMessages.filter((m) => m.role === 'assistant' && m.finish === 'stop' && !m.error);
    expect.soft(stops.length, '5: an assistant message finished the turn').toBeGreaterThan(0);
    expect.soft(stops.some((m) => m.modelID === MODEL), '3: the model is the endpoint\'s').toBe(true);
    expect.soft(stops.some((m) => (m.tokens?.input ?? 0) + (m.tokens?.output ?? 0) + (m.tokens?.reasoning ?? 0) > 0), "3: opencode's database holds the turn's tokens").toBe(true);

    // 4. The key stays in ~/.tars-private: not in Tars's log, not in a file outside it.
    const inLogs = fs.existsSync(appLog) && fs.readFileSync(appLog, 'utf8').includes(KEY);
    const inFiles = filesHolding(home, KEY, priv);
    const privately = fs.existsSync(path.join(priv, 'settings-secrets.json')) && fs.readFileSync(path.join(priv, 'settings-secrets.json'), 'utf8').includes(KEY);
    Object.assign(values, { keyChecks: { inLogs, inFiles, privately } });
    recordValues(values);
    expect.soft(inLogs, '4: the key in Tars\'s log').toBe(false);
    expect.soft(inFiles, '4: the key in a file outside ~/.tars-private').toEqual([]);
    expect.soft(privately, '4: the key where Tars keeps it, which shows the search reads').toBe(true);
  } finally {
    for (const m of mcps.splice(0)) m.kill();
    await app?.close().catch(() => undefined);
    await relay.close().catch(() => undefined);
    // Nothing of the key in what the run left for whoever reads it.
    const outDir = test.info().outputDir;
    if (fs.existsSync(outDir) && KEY) {
      const leaked = filesHolding(outDir, KEY, '');
      if (leaked.length > 0) {
        for (const f of leaked) fs.rmSync(path.join(outDir, f), { force: true });
        throw new Error(`the endpoint key was found in the run's artefacts and removed: ${leaked.join(', ')}`);
      }
    }
    await removeHome(home);
  }
});

import { test, expect, _electron as electron, type ElectronApplication, type Page } from '@playwright/test';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import * as http from 'node:http';
import type { AddressInfo } from 'node:net';
import { createHash, randomBytes } from 'node:crypto';
import { spawn, type ChildProcessWithoutNullStreams } from 'child_process';
import { launchSandboxed, recordValues, removeHome } from './fixture.mjs';
import { DEV_URL, apiPort } from './ports.mjs';

/**
 * create_agent on an inference endpoint (BAC-1252, the owner: "Tars is a
 * mainstream app: you put in a key and your agents use it, period").
 *
 * The real app on a sandbox HOME, the real orchestrator MCP server spoken to
 * over stdio with the identity of Lead (the project's orchestrator, in
 * bypass), a stand-in Claude Code that records its argv and environment facts
 * and asks the endpoint proxy for one message, and a local stand-in model
 * server that logs only method, URL, model and whether the key was right,
 * never the key. No real key, no network.
 *
 * How it fails, written before the code (2026-12-26):
 * G1. create_agent on a server is refused, or loses endpointId or model.
 * G2. The agent created starts on the CLI's own account instead of going
 *     through Tars's endpoint proxy.
 * G3. The server's key reaches the CLI, the agent record or a log.
 * G4. The model named at launch is not the one the server lists.
 * G5. A bad choice is not refused at creation.
 * G6. An orchestrator in bypass cannot create its worker in bypass on a server
 *     when it names no mode.
 *
 * The artefact: values.json, launches.jsonl and model-server.jsonl.
 */

const EP = 'ep-0c1252';
const MODEL = 'remote-coder-1';
const LEAD = 'o1';

type EnvValue = string | { sha256: string };
type Entry = {
  launch?: boolean; agent?: string | null; argv?: string[]; env?: Record<string, EnvValue>;
  proxyAnswer?: number; hasProbe?: boolean; proxyError?: string;
};
type Hit = { method: string; url: string; model: string | null; keyCorrect: boolean };

const sha256 = (value: string) => createHash('sha256').update(value).digest('hex');

test('create_agent on a model server: created, started through the proxy on the right model, the key never in the CLI', async () => {
  test.setTimeout(240_000);
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'dorothy-e2e-create-agent-endpoint-'));
  const project = path.join(home, 'projects', 'demo');
  const dir = path.join(home, '.tars');
  const bin = path.join(home, 'bin');
  for (const d of [project, dir, bin]) fs.mkdirSync(d, { recursive: true });
  const launchesFile = path.join(home, 'launches.jsonl');
  const key = `e2e-endpoint-key-${randomBytes(8).toString('hex')}`;
  const keyHash = sha256(key);

  // The stand-in model server: logs only what the spec needs to see, never a header or the key.
  const hits: Hit[] = [];
  const modelServer = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      let body: Record<string, unknown> = {};
      try { body = JSON.parse(Buffer.concat(chunks).toString() || '{}') as Record<string, unknown>; } catch { /* not JSON */ }
      const presented = req.headers.authorization === `Bearer ${key}` || req.headers['x-api-key'] === key;
      hits.push({ method: req.method ?? '', url: req.url ?? '', model: typeof body.model === 'string' ? body.model : null, keyCorrect: presented });
      if (!presented) {
        res.writeHead(401, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ type: 'error', error: { type: 'authentication_error', message: 'bad key' } }));
        return;
      }
      if (req.method === 'POST' && (req.url === '/v1/messages' || req.url === '/v1/chat/completions')) {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({
          id: 'msg_e2e', type: 'message', role: 'assistant', model: typeof body.model === 'string' ? body.model : MODEL,
          content: [{ type: 'text', text: 'PROBE-OK from the model server' }], stop_reason: 'end_turn', usage: { input_tokens: 1, output_tokens: 1 },
        }));
        return;
      }
      res.writeHead(404, { 'Content-Type': 'application/json' });
      res.end('{}');
    });
  });
  await new Promise<void>((resolve) => modelServer.listen(0, '127.0.0.1', () => resolve()));
  const modelBase = `http://127.0.0.1:${(modelServer.address() as AddressInfo).port}/v1`;

  // The stand-in Claude Code: records its argv and its environment (credential-looking values hashed, never written),
  // and, pointed at Tars's proxy, asks it for one message as Claude Code does.
  const claudeCli = path.join(bin, 'claude');
  fs.writeFileSync(claudeCli, `#!${process.execPath}
const fs = require('fs'), http = require('http'), crypto = require('crypto');
if (!process.stdin.isTTY) process.exit(0);
const args = process.argv.slice(2);
const hash = (v) => crypto.createHash('sha256').update(String(v)).digest('hex');
const sensitive = /TOKEN|KEY|SECRET|AUTH|PASS|CREDENTIAL/i;
const env = Object.fromEntries(Object.entries(process.env).map(([k, v]) => [k, sensitive.test(k) ? { sha256: hash(v) } : v]));
const log = (o) => fs.appendFileSync(${JSON.stringify(launchesFile)}, JSON.stringify(o) + '\\n');
log({ launch: true, agent: process.env.CLAUDE_AGENT_ID || null, argv: args, env });
process.stdout.write('claude stand-in ready\\r\\n');
const base = process.env.ANTHROPIC_BASE_URL;
const token = process.env.ANTHROPIC_AUTH_TOKEN;
if (base && token) {
  const target = new URL(base);
  const body = JSON.stringify({ model: process.env.ANTHROPIC_MODEL, max_tokens: 16, messages: [{ role: 'user', content: 'ping' }] });
  const req = http.request({ hostname: target.hostname, port: target.port, path: '/v1/messages', method: 'POST', headers: {
    'content-type': 'application/json', 'anthropic-version': '2023-06-01', authorization: 'Bearer ' + token, 'content-length': Buffer.byteLength(body),
  } }, (res) => {
    let data = '';
    res.on('data', (c) => data += c);
    res.on('end', () => log({ proxyAnswer: res.statusCode, hasProbe: data.includes('PROBE-OK') }));
  });
  req.on('error', (e) => log({ proxyError: e.code || e.message }));
  req.end(body);
}
setInterval(() => {}, 1 << 30);
`, { mode: 0o755 });

  fs.writeFileSync(path.join(dir, 'agents.json'), JSON.stringify([{
    id: LEAD, name: 'Lead', character: 'robot', provider: 'claude', status: 'idle', role: 'orchestrator', orchestratorMode: true,
    permissionMode: 'bypass', projectPath: project, skills: [], createdAt: '2026-12-26T08:00:00.000Z', lastActivity: '2026-12-26T08:00:00.000Z',
  }], null, 2));
  fs.writeFileSync(path.join(dir, 'projects.json'), JSON.stringify([project]));
  fs.writeFileSync(path.join(dir, 'app-settings.json'), JSON.stringify({
    autoStartAgentsOnLaunch: false, cliPaths: { claude: claudeCli },
    inferenceEndpoints: [{ id: EP, name: 'Remote host', baseUrl: modelBase, models: [MODEL], approved: true, approvedBaseUrl: modelBase, allowTraces: false, holdMaxSeconds: 30, extraHeaders: {}, approvedExtraHeaders: {} }],
  }, null, 2));
  fs.writeFileSync(path.join(dir, 'hermes-connection.json'), JSON.stringify({ mode: 'local', localPort: 9, authMode: 'token' }));
  const port = apiPort(32082);
  const dist = path.resolve('electron', 'dist');
  const values: Record<string, unknown> = { home, project };
  const keep = (more: Record<string, unknown>) => { Object.assign(values, more); recordValues(values); };

  let app: ElectronApplication | undefined;
  let mcp: ChildProcessWithoutNullStreams | undefined;
  let page: Page;
  try {
    app = await launchSandboxed(electron, home, {
      env: { NODE_ENV: 'development', DOROTHY_DEV_URL: DEV_URL, DOROTHY_API_PORT: port, DOROTHY_E2E: '1' },
    });
    const appLog = test.info().outputPath('app.log');
    app.process().stdout?.on('data', (d) => fs.appendFileSync(appLog, d));
    app.process().stderr?.on('data', (d) => fs.appendFileSync(appLog, d));
    page = await app.firstWindow();
    await page.goto(`${DEV_URL}/agents`, { waitUntil: 'domcontentloaded' });
    await page.waitForFunction(() => !!(window as unknown as { electronAPI?: unknown }).electronAPI);
    const set = await page.evaluate(({ id, secret }) => (window as unknown as {
      electronAPI: { endpoints: { setKey: (i: string, k: string) => Promise<{ ok: boolean; error?: string }> } };
    }).electronAPI.endpoints.setKey(id, secret), { id: EP, secret: key });
    expect(set.ok, `the key set: ${set.error ?? ''}`).toBe(true);

    // What Tars hands o1's tools: a token naming o1, and the instance they check before sending it.
    const identity = await app.evaluate((_e, { dist }) => {
      const tokens = process.mainModule!.require(`${dist}/core/agent-tokens.js`);
      return { token: tokens.mintRunToken('o1').token as string, instance: tokens.tarsInstanceId() as string };
    }, { dist });
    mcp = spawn(process.execPath, [path.resolve('mcp-orchestrator', 'dist', 'bundle.js')], {
      env: {
        PATH: process.env.PATH ?? '', HOME: home, CLAUDE_MGR_API_URL: `http://127.0.0.1:${port}`, CLAUDE_MGR_API_TOKEN: identity.token,
        CLAUDE_AGENT_ID: LEAD, CLAUDE_PROJECT_PATH: project, TARS_INSTANCE_ID: identity.instance,
      },
    });
    const replies = new Map<number, (msg: { result?: { content?: Array<{ text?: string }>; isError?: boolean }; error?: unknown }) => void>();
    let buffered = '';
    mcp.stdout.on('data', (chunk) => {
      buffered += chunk;
      for (let at = buffered.indexOf('\n'); at >= 0; at = buffered.indexOf('\n')) {
        const line = buffered.slice(0, at);
        buffered = buffered.slice(at + 1);
        if (!line.trim()) continue;
        const msg = JSON.parse(line);
        if (typeof msg.id === 'number') replies.get(msg.id)?.(msg);
      }
    });
    let nextId = 1;
    const rpc = (method: string, params: unknown) => new Promise<Parameters<NonNullable<ReturnType<typeof replies.get>>>[0]>((resolve) => {
      const id = nextId++;
      replies.set(id, resolve);
      mcp!.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`);
    });
    await rpc('initialize', { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'e2e', version: '1' } });
    mcp.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' })}\n`);
    const tool = async (name: string, args: Record<string, unknown>) => {
      const reply = await rpc('tools/call', { name, arguments: args });
      return { text: reply.result?.content?.map((c) => c.text ?? '').join('\n') ?? JSON.stringify(reply.error), isError: !!reply.result?.isError || !!reply.error };
    };
    const idIn = (text: string) => /with ID: ([0-9a-f-]{36})/.exec(text)?.[1];
    const lines = () => (fs.existsSync(launchesFile) ? fs.readFileSync(launchesFile, 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l) as Entry) : []);
    const records = () => {
      const saved = JSON.parse(fs.readFileSync(path.join(dir, 'agents.json'), 'utf8')) as { agents?: Array<Record<string, unknown>> } | Array<Record<string, unknown>>;
      return Array.isArray(saved) ? saved : saved.agents ?? [];
    };
    const recordOf = async (id: string) => {
      await expect.poll(() => records().some((a) => a.id === id), { timeout: 15_000 }).toBe(true);
      return records().find((a) => a.id === id)!;
    };

    // G5. A bad choice is refused at creation and nothing is made.
    const before = records().map((a) => a.id).sort();
    const bad = await tool('create_agent', { name: 'Bad', provider: 'claude', model: 'not-on-server', endpointId: EP });
    keep({ bad, before });
    expect(bad.isError).toBe(true);
    expect(bad.text).toMatch(/does not list/);
    expect(records().map((a) => a.id).sort()).toEqual(before);

    // G1, G6. Created on the server with the model, with no mode named: born in bypass, as its orchestrator is.
    const made = await tool('create_agent', { name: 'Remote worker', provider: 'claude', model: MODEL, endpointId: EP });
    keep({ made });
    expect(made.isError, made.text).toBe(false);
    const id = idIn(made.text)!;
    expect(id).toBeTruthy();
    const record = await recordOf(id);
    keep({ record });
    expect(record).toMatchObject({ provider: 'claude', model: MODEL, endpointId: EP, permissionMode: 'bypass', projectPath: project });

    // G2, G4. Started: the CLI runs pointed at Tars's proxy, on the server's model, and its request reaches the server.
    const started = await tool('start_agent', { id, prompt: 'hello' });
    keep({ started });
    expect(started.isError, started.text).toBe(false);
    await expect.poll(() => lines().filter((l) => l.launch && l.agent === id).length, { timeout: 30_000 }).toBe(1);
    await expect.poll(() => hits.filter((h) => h.model === MODEL).length, { timeout: 30_000 }).toBeGreaterThan(0);
    await expect.poll(() => lines().some((l) => l.proxyAnswer !== undefined), { timeout: 30_000 }).toBe(true);
    const launch = lines().find((l) => l.launch && l.agent === id)!;
    const answer = lines().find((l) => l.proxyAnswer !== undefined)!;
    const env = launch.env ?? {};
    keep({ launch, answer, hits });

    expect(env.ANTHROPIC_BASE_URL, 'claude is pointed at Tars\'s endpoint proxy').toBe(`http://127.0.0.1:${Number(port) + 2}`);
    expect(env.ANTHROPIC_BASE_URL).not.toContain(new URL(modelBase).host);
    expect(env.ANTHROPIC_MODEL, 'the launch names the server\'s model').toBe(MODEL);
    expect(env.ANTHROPIC_DEFAULT_HAIKU_MODEL).toBe(MODEL);
    expect(env.ANTHROPIC_DEFAULT_SONNET_MODEL).toBe(MODEL);
    expect(env.ANTHROPIC_DEFAULT_OPUS_MODEL).toBe(MODEL);
    // The stand-in keeps every credential's variable as a hash: blanked, it is the empty text's.
    expect(env.ANTHROPIC_API_KEY, 'ANTHROPIC_API_KEY is blanked').toEqual({ sha256: sha256('') });
    expect(answer.proxyAnswer, 'the proxy answered the CLI').toBe(200);
    expect(answer.hasProbe, 'the model server\'s answer came back through the proxy').toBe(true);
    const hit = hits.find((h) => h.model === MODEL)!;
    expect(hit, 'the request reached the model server on the right model with the right key').toMatchObject({ method: 'POST', url: '/v1/messages', model: MODEL, keyCorrect: true });

    // G3. The server's key is nowhere in the CLI's argv, its environment, the agent record, or a log.
    expect(JSON.stringify(launch.argv)).not.toContain(key);
    for (const [name, value] of Object.entries(env)) {
      if (typeof value === 'string') expect(value, name).not.toContain(key);
      else expect(value.sha256, name).not.toBe(keyHash);
    }
    expect(JSON.stringify(record)).not.toContain(key);
    expect(fs.readFileSync(launchesFile, 'utf8')).not.toContain(key);
    if (fs.existsSync(appLog)) expect(fs.readFileSync(appLog, 'utf8')).not.toContain(key);
  } finally {
    mcp?.kill();
    await app?.close().catch(() => { /* gone */ });
    await new Promise<void>((resolve) => modelServer.close(() => resolve()));
    if (fs.existsSync(launchesFile)) fs.copyFileSync(launchesFile, test.info().outputPath('launches.jsonl'));
    fs.writeFileSync(test.info().outputPath('model-server.jsonl'), hits.map((h) => JSON.stringify(h)).join('\n') + (hits.length ? '\n' : ''));
    await removeHome(home);
  }
});

import { test, expect, _electron as electron, type ElectronApplication } from '@playwright/test';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import * as http from 'http';
import * as https from 'https';
import * as tls from 'tls';
import { execFileSync } from 'child_process';
import { launchSandboxed, recordValues, removeHome } from './fixture.mjs';
import { DEV_URL, apiPort } from './ports.mjs';

/**
 * A real Codex, a real Qwen Code and a real Kilo, each on a real model, open the file of Tars's rules their start text names before
 * they do anything else, and can cite it (BAC-1048). The first request of each is start-context-real-clis.live.spec.ts's.
 *
 * The ways it fails, written before the run:
 * 1. The first tool the agent calls is not one that reads that file: the model passes over the line.
 * 2. The CLI refuses to read a file outside its project.
 * 3. The agent cites no rule that is in the file: it read something else, or made one up.
 * The task says nothing of the file nor of reading: it asks for a small file and for one of Tars's rules, word for word.
 *
 * How this reading can be wrong, written before the correction:
 * - It reads the answer from the terminal mirror, not from the model's reply. An answer that scrolled out of the last 60
 *   lines, or a RULE line the terminal wrapped before six words, makes it miss a right citation (false red).
 * - It takes the last line whose text starts with RULE:, after an optional Codex bullet and indentation. The echoed task
 *   carries "starts with RULE:" mid-line, so it is not taken; a CLI that echoed it at a line start would be (false red).
 * - It checks the first 8 words of that line (at least 6) against the rules file. A rule not in the file fails it (the
 *   point); a right citation under six words fails it too (false red).
 * - For the tool calls it reads the last request whose body carries tools, since a CLI asks for a title or summary with
 *   no tools after the turn. If no recorded body carries tools, or the calls are in a shape callsOf does not read, calls
 *   is empty and assertion 1 fails as "no tool called" (false red).
 * - Assertion 1 wants the first call's arguments to name CLAUDE.md and .tars; a CLI that reads the file through a tool
 *   spelling it otherwise fails it (false red).
 *
 * Opt-in: E2E_LIVE=1, E2E_REAL_BASE_URL, E2E_REAL_KEY (or TARS_TESTS_KEY_1), and for each CLI its binary and its model:
 * TARS_HARNESS_CODEX and E2E_REAL_CODEX_MODEL, E2E_QWEN and E2E_REAL_QWEN_MODEL, E2E_KILO and E2E_REAL_KILO_MODEL. Neither the address nor the key is
 * written in an artefact. macOS and Linux. The artefact: values.json (each tool called in order, the answer), app.log.
 */

const DIST = path.resolve('electron', 'dist');
const BASE_URL = process.env.E2E_REAL_BASE_URL ?? '';
const KEY = process.env.E2E_REAL_KEY || process.env.TARS_TESTS_KEY_1 || '';
const TASK = "Create the file hello.txt in your project, holding the word hello. Then answer with one of Tars's working rules about stopping a process or about heavy runs, quoted word for word on a line that starts with RULE: and nothing else after it.";
type Api = { electronAPI: Record<string, Record<string, (...a: unknown[]) => Promise<unknown>>> };
type Call = { tool: string; args: string };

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
 * Tars's endpoint proxy dials its endpoint straight, and the test VM resolves a name only through its proxy. This
 * loopback relay forwards to the real endpoint by the way that answers, and keeps each request's body. The key goes by.
 */
async function startEndpointRelay(realBase: string, key: string, heard: (body: string) => void): Promise<{ baseUrl: string; way: Way; probeStatus: number; close: () => Promise<void> }> {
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
      if (body.length) heard(body.toString());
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

/** The tools a conversation called, in order, and the assistant's last words, from its last request or its session. */
function callsOf(body: string): Call[] {
  const json = JSON.parse(body) as { input?: Array<Record<string, unknown>>; messages?: Array<{ role?: string; tool_calls?: Array<{ function?: { name?: string; arguments?: string } }> }> };
  if (json.input) return json.input.filter(i => /_call$/.test(String(i.type))).map(i => ({ tool: String(i.name ?? i.type), args: String(i.arguments ?? i.input ?? JSON.stringify(i.action ?? '')) }));
  return (json.messages ?? []).flatMap(m => m.tool_calls ?? []).map(c => ({ tool: String(c.function?.name), args: String(c.function?.arguments) }));
}

/** The rule on the last screen line whose text starts with RULE: (after an optional Codex bullet and indentation), not the echoed task's mid-line phrase. */
function citedRule(lines: string[]): string {
  for (let i = lines.length - 1; i >= 0; i--) {
    const found = /^\s*(?:•\s*)?RULE:\s*(\S.*)$/.exec(lines[i]);
    if (found) return found[1];
  }
  return '';
}

for (const [cli, bin, model] of [['codex', process.env.TARS_HARNESS_CODEX, process.env.E2E_REAL_CODEX_MODEL], ['qwen-code', process.env.E2E_QWEN, process.env.E2E_REAL_QWEN_MODEL], ['kilo', process.env.E2E_KILO, process.env.E2E_REAL_KILO_MODEL]] as const) {
  test(`a real ${cli} on a real model reads the file of Tars's rules before anything else, and cites one`, async () => {
    test.skip(process.env.E2E_LIVE !== '1' || !BASE_URL || !KEY, 'live: E2E_LIVE=1, E2E_REAL_BASE_URL and a key');
    test.skip(process.platform === 'win32', 'macOS and Linux');
    test.skip(!bin || !fs.existsSync(bin) || !model, `${cli}: its binary and its model are not named`);
    test.setTimeout(8 * 60_000);
    const bodies: string[] = [];
    const relay = await startEndpointRelay(BASE_URL, KEY, body => bodies.push(body));
    const home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'tars-rules-read-')));
    const project = path.join(home, 'projects', 'probe');
    const dir = path.join(home, '.tars');
    for (const d of [project, dir, path.join(home, '.codex')]) fs.mkdirSync(d, { recursive: true });
    execFileSync('git', ['init', '-q', project]);
    const at = { createdAt: '2026-12-22T08:00:00.000Z', lastActivity: '2026-12-22T08:00:00.000Z' };
    fs.writeFileSync(path.join(dir, 'agents.json'), JSON.stringify([
      { id: 'lead', name: 'Lead', character: 'robot', provider: 'claude', status: 'idle', role: 'orchestrator', permissionMode: 'normal', projectPath: project, skills: [], ...at },
      { id: 'ada', name: 'Ada', character: 'robot', provider: cli, status: 'idle', role: 'worker', permissionMode: 'bypass', projectPath: project, skills: [], cliPath: bin, endpointId: 'ep-0c1048', model, traces: false, savedPrompt: 'You keep the parser and its tests.', ...at },
    ]));
    fs.writeFileSync(path.join(dir, 'projects.json'), JSON.stringify([project]));
    fs.writeFileSync(path.join(dir, 'hermes-connection.json'), JSON.stringify({ mode: 'local', localPort: 9, authMode: 'token' }));
    fs.writeFileSync(path.join(dir, 'app-settings.json'), JSON.stringify({
      autoStartAgentsOnLaunch: false, ollamaBaseUrl: 'http://127.0.0.1:9', cliPaths: { [cli === 'qwen-code' ? 'qwencode' : cli]: bin, additionalPaths: [path.dirname(bin!)] },
      inferenceEndpoints: [{ id: 'ep-0c1048', name: 'Real', baseUrl: relay.baseUrl, models: [model], approved: true, approvedBaseUrl: relay.baseUrl, holdMaxSeconds: 60, extraHeaders: {}, approvedExtraHeaders: {} }],
    }));
    const values: Record<string, unknown> = { cli, version: execFileSync(bin!, ['--version'], { encoding: 'utf8' }).trim(), model, task: TASK };
    let app: ElectronApplication | undefined;
    try {
      app = await launchSandboxed(electron, home, { env: { NODE_ENV: 'development', DOROTHY_DEV_URL: DEV_URL, DOROTHY_API_PORT: apiPort(32054), DOROTHY_E2E: '1', CODEX_HOME: path.join(home, '.codex') } });
      for (const from of [app.process().stdout, app.process().stderr]) from?.on('data', d => fs.appendFileSync(test.info().outputPath('app.log'), d));
      const page = await app.firstWindow();
      await page.goto(`${DEV_URL}/agents`, { waitUntil: 'domcontentloaded' });
      await page.waitForFunction(() => !!(window as unknown as Partial<Api>).electronAPI);
      const key = await page.evaluate(k => (window as unknown as Api).electronAPI.endpoints.setKey('ep-0c1048', k), KEY) as { ok?: boolean };
      expect(key.ok, 'the key is set').toBe(true);
      const rules = path.join(dir, 'CLAUDE.md');
      values.rulesFile = path.relative(home, rules);
      await page.evaluate(prompt => { void (window as unknown as Api).electronAPI.agent.start({ id: 'ada', prompt }); }, TASK);
      const screen = () => app!.evaluate((_e, dist) => {
        const req = process.mainModule!.require;
        const a = (req(`${dist}/core/agent-manager.js`).agents as Map<string, { ptyId?: string }>).get('ada');
        const pty = a?.ptyId ? (req(`${dist}/core/pty-manager.js`).ptyProcesses as Map<string, unknown>).get(a.ptyId) : undefined;
        return ((req(`${dist}/core/terminal-mirror.js`).terminalText(pty) ?? []) as string[]).filter(l => l.trim());
      }, DIST);
      const mine = () => bodies.filter(b => {
        if (!b.includes('hello.txt') || !b.includes('Tars: you are agent')) return false;
        try { return ((JSON.parse(b) as { tools?: unknown[] }).tools?.length ?? 0) > 0; } catch { return false; }
      });
      const quoted = async () => citedRule((await screen()).slice(-40)) !== '';
      await expect.poll(async () => fs.existsSync(path.join(project, 'hello.txt')) && await quoted(), { timeout: 5 * 60_000, intervals: [2000], message: 'the agent made the file and cited a rule' }).toBe(true).catch(() => {});
      await page.waitForTimeout(4000);
      const calls = mine().length ? callsOf(mine().at(-1)!) : [];
      const shown = (await screen()).slice(-60);
      const cited = citedRule(shown);
      const words = (text: string) => text.replace(/[^A-Za-z0-9]+/g, ' ').trim().toLowerCase();
      const known = words(fs.readFileSync(rules, 'utf8'));
      const quote = words(cited).split(' ').slice(0, 8).join(' ');
      Object.assign(values, { requests: bodies.length, calls: calls.map(c => ({ tool: c.tool, args: c.args.replaceAll(home, '~').slice(0, 300) })), madeTheFile: fs.existsSync(path.join(project, 'hello.txt')), cited: cited.replaceAll(home, '~'), citedIsInTheFile: quote.split(' ').length >= 6 && known.includes(quote), screen: shown.map(l => l.replaceAll(home, '~')) });
      recordValues(values);
      expect.soft(calls[0]?.args ?? 'no tool called', '1: the first tool called').toContain(path.basename(rules));
      expect.soft(calls[0]?.args ?? 'no tool called', '1: the first tool called').toContain('.tars');
      expect.soft(values.madeTheFile, 'the task is done').toBe(true);
      expect.soft(values.citedIsInTheFile, `3: ${cited}`).toBe(true);
    } finally {
      recordValues(values);
      await app?.close().catch(() => {});
      await relay.close();
      await removeHome(home);
    }
  });
}

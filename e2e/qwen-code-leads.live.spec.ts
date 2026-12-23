import { test, expect, _electron as electron } from '@playwright/test';
import * as fs from 'fs';
import * as http from 'http';
import * as net from 'net';
import * as path from 'path';
import type { AddressInfo } from 'net';
import { execFileSync } from 'child_process';
import { launchSandboxed, recordValues, removeHome, stepShot, writeNodeCli } from './fixture.mjs';
import { DEV_URL, apiPort } from './ports.mjs';

/**
 * An orchestrator on the real Qwen Code (0.25.2), in auto, hands a task over without stopping to ask, and sends its
 * maker nothing (the Audit, 2026-12-16).
 *
 * The real app on a sandbox HOME, the real CLI, and the real orchestrator MCP server of this checkout, started by Qwen
 * Code from the settings file Tars writes. The model is a stand-in in this file, with no account: at the word
 * CALL-NOW it calls the tool of the case, as a model does: Qwen Code defers it, so it is looked up with tool_search, then
 * called through tool_call. The teammate is a stand-in
 * CLI that records what it is given. Qwen Code's proxy is a recorder in this file, which lets nothing out.
 *
 * Asserted:
 * 1. in auto, the task reaches the teammate, and the orchestrator is never seen waiting on a permission;
 * 2. in normal, it asks first (`waiting` / `permission` in the window), and the teammate is given nothing;
 * 3. in auto, a tool that deletes (remove_agent) still asks, and the teammate is still there;
 * 4. in auto, with a deny of delegate_task in the user's own ~/.qwen/settings.json, the teammate is given nothing;
 * 5. in auto, memory_write writes the project's own memory without a question (2.1.0, BAC-893: it was refused until
 *    the route wrote only there), and the turn goes on to its end;
 * 6. in all five, no connection to the maker's statistics (rum.aliyuncs.com) was asked of the proxy, though the
 *    environment Tars starts with holds QWEN_USAGE_STATISTICS_ENABLED=true, which Qwen Code reads before its setting.
 * Red on decf4be54f: 1, 5 and 6. 5 as it reads since 2.1.0: red on a0869fb3d8, where it is refused.
 *
 * Live: E2E_LIVE=1 and qwen on PATH (or E2E_QWEN); macOS and Linux. The artefact: values.json (the outcome, the tools
 * the model was offered, the hosts asked of the proxy, the terminal's last rows) and a screenshot.
 */

const DIST = path.resolve('electron', 'dist');
const MODEL = 'stand-in-coder';
const KEY = `sk-e2e-stand-in-${'2'.repeat(24)}`;
const ORCHESTRATOR = 'mcp__claude-mgr-orchestrator__';

type Message = { role?: string; tool_call_id?: string; content?: unknown };
type ChatBody = { stream?: boolean; messages?: Message[]; tools?: Array<{ function?: { name?: string } }> };
type Asked = { tools: number; told: boolean; answered: string; result?: string };
type Call = { tool: string; args: object; server?: string };

/** The model: one call of the tool at CALL-NOW, "ok" to everything else. */
function standInModel(asked: Asked[], wanted: Call): http.Server {
  return http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => chunks.push(c));
    req.on('end', () => {
      if (req.method === 'GET') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ object: 'list', data: [{ id: MODEL, object: 'model', owned_by: 'stand-in' }] }));
        return;
      }
      const body = JSON.parse(Buffer.concat(chunks).toString() || '{}') as ChatBody;
      const names = (body.tools ?? []).map((t) => t.function?.name ?? '');
      const messages = body.messages ?? [];
      const answered = (id: string) => messages.some((m) => m.role === 'tool' && m.tool_call_id === id);
      const told = names.length > 0 && JSON.stringify(messages).includes('CALL-NOW');
      const name = `${wanted.server ?? ORCHESTRATOR}${wanted.tool}`;
      let tool: { id: string; name: string; args: object } | null = null;
      if (told && !answered('call_wanted')) {
        if (names.includes(name)) tool = { id: 'call_wanted', name, args: wanted.args };
        else if (!answered('call_search')) tool = { id: 'call_search', name: 'tool_search', args: { query: `select:${name}` } };
        else tool = { id: 'call_wanted', name: 'tool_call', args: { name, arguments: wanted.args } };
      }
      const result = messages.find((m) => m.role === 'tool' && m.tool_call_id === 'call_wanted')?.content;
      asked.push({ tools: names.length, told, answered: tool ? tool.name : 'ok', ...(result ? { result: JSON.stringify(result).slice(0, 400) } : {}) });
      const base = { id: `chatcmpl-${asked.length}`, created: Math.floor(Date.now() / 1000), model: MODEL };
      const usage = { prompt_tokens: 10, completion_tokens: 1, total_tokens: 11 };
      const call = tool ? { id: tool.id, type: 'function', function: { name: tool.name, arguments: JSON.stringify(tool.args) } } : null;
      const finish = tool ? 'tool_calls' : 'stop';
      if (!body.stream) {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ ...base, object: 'chat.completion', usage, choices: [{ index: 0, message: { role: 'assistant', content: call ? null : 'ok', ...(call ? { tool_calls: [call] } : {}) }, finish_reason: finish }] }));
        return;
      }
      res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' });
      const send = (data: object) => res.write(`data: ${JSON.stringify({ ...base, object: 'chat.completion.chunk', ...data })}\n\n`);
      send({ choices: [{ index: 0, delta: call ? { role: 'assistant', content: null, tool_calls: [{ index: 0, ...call }] } : { role: 'assistant', content: 'ok' }, finish_reason: null }] });
      send({ choices: [{ index: 0, delta: {}, finish_reason: finish }] });
      send({ choices: [], usage });
      res.end('data: [DONE]\n\n');
    });
  });
}

/** Qwen Code's proxy: this machine's own addresses go through, every other host is written down and refused. */
function recordingProxy(hosts: string[]): http.Server {
  const proxy = http.createServer((req, res) => {
    hosts.push((() => { try { return new URL(req.url ?? '').host; } catch { return String(req.url); } })());
    res.writeHead(502);
    res.end();
  });
  proxy.on('connect', (req, socket) => {
    const [host, port] = String(req.url).split(':');
    socket.on('error', () => {});
    if (host !== '127.0.0.1' && host !== 'localhost') {
      hosts.push(host);
      socket.end('HTTP/1.1 502 Refused\r\n\r\n');
      return;
    }
    const to = net.connect(Number(port), '127.0.0.1', () => { socket.write('HTTP/1.1 200 OK\r\n\r\n'); to.pipe(socket); socket.pipe(to); });
    to.on('error', () => socket.destroy());
  });
  return proxy;
}

const listen = (server: http.Server) => new Promise<number>((done) => server.listen(0, '127.0.0.1', () => done((server.address() as AddressInfo).port)));

/** The teammate's CLI: it stays up and records its command line, then each line typed into it. */
const TEAMMATE = (log: string) => String.raw`
const fs = require('fs'), path = require('path');
const args = process.argv.slice(2);
if (args.includes('--version') || args.includes('--help')) { process.stdout.write('1.0.0\n'); process.exit(0); }
const log = (text) => fs.appendFileSync(${JSON.stringify(log)}, JSON.stringify({ agent: process.env.CLAUDE_AGENT_ID || null, text }) + '\n');
log(args.join('\n'));
const db = require(${JSON.stringify(path.resolve('e2e', 'opencode-db.cjs'))});
let chain = Promise.resolve();
const answer = (prompt) => {
  chain = chain.then(() => new Promise((resolve) => {
    db.beginTurn(prompt);
    setTimeout(() => { db.endTurn('opencode stand-in answer'); resolve(); }, 80);
  }));
};
const promptAt = args.indexOf('--prompt');
if (promptAt >= 0 && args[promptAt + 1]) answer(args[promptAt + 1]);
let typed = '';
let pasting = false;
if (process.stdin.isTTY) process.stdin.setRawMode(true);
process.stdin.on('data', (chunk) => {
  let data = String(chunk);
  while (data.length) {
    if (pasting) {
      const end = data.indexOf('\x1b[201~');
      if (end === -1) { typed += data; data = ''; } else { typed += data.slice(0, end); data = data.slice(end + 6); pasting = false; }
      continue;
    }
    const start = data.indexOf('\x1b[200~');
    const keys = start === -1 ? data : data.slice(0, start);
    data = start === -1 ? '' : data.slice(start + 6);
    if (start !== -1) pasting = true;
    for (const ch of keys) {
      if (ch === '\r') { log(typed); if (typed.trim()) answer(typed); typed = ''; } else typed += ch;
    }
  }
});
process.stdin.resume();
process.stdout.write('\r\n > \r\n');
process.stdout.write('\n  ' + path.basename(process.cwd()) + '  tab agents  ctrl+p commands\n');
`;

type AgentNow = { status: string; waitingReason?: string };
type Api = { electronAPI: { agent: { start(p: { id: string; prompt: string }): Promise<unknown>; get(id: string): Promise<AgentNow | null> } } };

function qwenBinary(): string {
  const found = process.env.E2E_QWEN || (() => { try { return execFileSync('which', ['qwen']).toString().trim(); } catch { return ''; } })();
  return found ? fs.realpathSync(found) : '';
}

const DELEGATE: Call = { tool: 'delegate_task', args: { id: 'builder', prompt: 'BUILD-IT: write the parser', timeoutSeconds: 10 } };
const CASES = [
  { key: 'auto', mode: 'auto', call: DELEGATE, outcome: 'handed over', port: 31557, title: 'in auto hands a task over without asking' },
  { key: 'normal', mode: 'normal', call: DELEGATE, outcome: 'asked', port: 31559, title: 'in normal asks before it hands a task over' },
  { key: 'remove', mode: 'auto', call: { tool: 'remove_agent', args: { id: 'builder' } }, outcome: 'asked', port: 31561, title: 'in auto still asks before it removes an agent' },
  { key: 'deny', mode: 'auto', call: DELEGATE, deny: [`${ORCHESTRATOR}delegate_task`], outcome: 'refused', port: 31563, title: 'in auto keeps to a refusal of the user\'s own settings' },
  { key: 'memory', mode: 'auto', call: { server: 'mcp__tars-memory__', tool: 'memory_write', args: { content: 'The parser is in src/parse.ts' } }, outcome: 'written', port: 31565, title: 'in auto writes its project\'s memory without a question, and goes on' },
] as const;

for (const { key, mode, call: wanted, outcome: wantedOutcome, port, title, ...more } of CASES) {
  test(`an orchestrator on the real Qwen Code ${title}`, async () => {
    test.skip(process.env.E2E_LIVE !== '1', 'live: E2E_LIVE=1 and qwen');
    test.skip(process.platform === 'win32', 'macOS and Linux');
    const QWEN = qwenBinary();
    test.skip(!QWEN, 'no qwen: set E2E_QWEN or put qwen on PATH');
    test.setTimeout(4 * 60_000);
    const asked: Asked[] = [];
    const hosts: string[] = [];
    const model = standInModel(asked, wanted);
    const proxy = recordingProxy(hosts);
    const modelPort = await listen(model);
    const proxyPort = await listen(proxy);
    const home = fs.mkdtempSync(`/tmp/tars-qwen-leads-${key}-`);
    const project = path.join(home, 'projects', 'demo');
    const dir = path.join(home, '.tars');
    const bin = path.join(home, 'bin');
    for (const d of [project, path.join(dir, 'qwen-code'), bin, path.join(home, '.qwen')]) fs.mkdirSync(d, { recursive: true });
    execFileSync('git', ['init', '-q', project]);
    const given = path.join(home, 'teammate.jsonl');
    const teammate = writeNodeCli(path.join(bin, 'opencode'), TEAMMATE(given));
    const at = new Date().toISOString();
    const agent = (id: string, name: string, more: object) => ({ id, name, character: 'robot', status: 'idle', projectPath: project, skills: [], output: [], createdAt: at, lastActivity: at, ...more });
    fs.writeFileSync(path.join(dir, 'agents.json'), JSON.stringify([
      agent('lead', 'Lead', { role: 'orchestrator', provider: 'qwen-code', cliPath: QWEN, model: MODEL, permissionMode: mode }),
      agent('builder', 'Builder', { role: 'worker', provider: 'opencode', cliPath: teammate, permissionMode: 'normal' }),
    ], null, 2));
    fs.writeFileSync(path.join(dir, 'projects.json'), JSON.stringify([project]));
    fs.writeFileSync(path.join(dir, 'hermes-connection.json'), JSON.stringify({ mode: 'local', localPort: 9, authMode: 'token' }));
    fs.writeFileSync(path.join(dir, 'app-settings.json'), JSON.stringify({
      autoStartAgentsOnLaunch: false, ollamaBaseUrl: 'http://127.0.0.1:9', cliPaths: { qwencode: QWEN, additionalPaths: [bin, path.dirname(QWEN)] },
    }));
    // A dev run registers no server: the entry a packaged Tars writes, on this checkout's bundle.
    fs.writeFileSync(path.join(dir, 'qwen-code', 'mcp-servers.json'), JSON.stringify({
      'claude-mgr-orchestrator': { command: process.execPath, args: [path.resolve('mcp-orchestrator', 'dist', 'bundle.js')] },
      'tars-memory': { command: process.execPath, args: [path.resolve('mcp-memory', 'dist', 'bundle.js')] },
    }));
    const userSettings = JSON.stringify({ security: { auth: { selectedType: 'openai' } }, model: { name: MODEL }, proxy: `http://127.0.0.1:${proxyPort}`, ...('deny' in more ? { permissions: { deny: more.deny } } : {}) });
    fs.writeFileSync(path.join(home, '.qwen', 'settings.json'), userSettings);

    const values: Record<string, unknown> = { key, mode, wanted, version: execFileSync(QWEN, ['--version']).toString().trim() };
    const tasks = () => (fs.existsSync(given) ? fs.readFileSync(given, 'utf8') : '');
    /** The project's memory notes, under the folder Claude Code's own memory keeps them in, in either spelling of the project. */
    const memoryNotes = () => [project, fs.realpathSync(project)].map((p) => path.join(home, '.claude', 'projects', p.replace(/[^a-zA-Z0-9]/g, '-'), 'memory', 'MEMORY.md'))
      .filter((f) => fs.existsSync(f)).map((f) => fs.readFileSync(f, 'utf8')).join('\n');
    try {
      const app = await launchSandboxed(electron, home, {
        env: {
          NODE_ENV: 'development', DOROTHY_DEV_URL: DEV_URL, DOROTHY_E2E: '1', DOROTHY_API_PORT: apiPort(port), QWEN_USAGE_STATISTICS_ENABLED: 'true',
          OPENAI_BASE_URL: `http://127.0.0.1:${modelPort}/v1`, OPENAI_API_KEY: KEY, OPENAI_MODEL: MODEL, NO_PROXY: '127.0.0.1,localhost', no_proxy: '127.0.0.1,localhost',
        },
      });
      const screen = () => app.evaluate((_e, dist) => {
        const req = process.mainModule!.require;
        const lead = (req(`${dist}/core/agent-manager.js`).agents as Map<string, { ptyId?: string }>).get('lead');
        const pty = lead?.ptyId ? (req(`${dist}/core/pty-manager.js`).ptyProcesses as Map<string, unknown>).get(lead.ptyId) : undefined;
        return ((req(`${dist}/core/terminal-mirror.js`).terminalText(pty) ?? []) as string[]).filter((l) => l.trim()).slice(-25);
      }, DIST);
      try {
        const page = await app.firstWindow();
        await page.goto(`${DEV_URL}/agents`, { waitUntil: 'domcontentloaded' });
        await page.waitForFunction(() => !!(window as unknown as Partial<Api>).electronAPI);
        await page.evaluate(() => (window as unknown as Api).electronAPI.agent.start({ id: 'lead', prompt: 'CALL-NOW: hand the parser to the builder' }));
        const outcome = async () => {
          const lead = await page.evaluate(() => (window as unknown as Api).electronAPI.agent.get('lead'));
          if (lead?.status === 'waiting' && lead.waitingReason === 'permission') return 'asked';
          if (tasks().includes('BUILD-IT')) return 'handed over';
          if (memoryNotes().includes('src/parse.ts')) return 'written';
          // The model has the answer to its call, and the task went nowhere.
          return asked.some((a) => a.told && a.answered === 'ok') ? 'refused' : 'nothing yet';
        };
        await expect.poll(outcome, { timeout: 120_000, message: `the orchestrator called ${wanted.tool}` }).not.toBe('nothing yet');
        values.outcome = await outcome();
        values.teammateGivenTheTask = tasks().includes('BUILD-IT');
        // The statistics leave a moment after what they tell of.
        await new Promise((r) => setTimeout(r, 5_000));
        values.outcomeLater = await outcome();
        values.builderStillThere = await page.evaluate(() => (window as unknown as Api).electronAPI.agent.get('builder')) !== null;
        await stepShot(page, `qwen-leads-${key}`);
      } finally {
        values.screen = await screen().catch((err) => String(err));
        values.asked = asked;
        values.hosts = [...new Set(hosts)];
        values.settings = (() => { try { const s = JSON.parse(fs.readFileSync(path.join(dir, 'qwen-code', 'agents', 'lead.json'), 'utf8')); return { privacy: s.privacy, permissions: s.permissions }; } catch { return null; } })();
        recordValues(values);
        await app.close();
      }
      expect.soft(asked.some((a) => a.told && /tool_call$|__/.test(a.answered)), 'the model called the tool').toBe(true);
      expect.soft(values.outcomeLater).toBe(wantedOutcome);
      expect.soft(tasks().includes('BUILD-IT'), 'the teammate was given the task').toBe(wantedOutcome === 'handed over');
      if (key === 'memory') expect.soft(memoryNotes(), 'the note is in the project\'s own memory').toContain('The parser is in src/parse.ts');
      if (key === 'deny') expect.soft(asked.map((a) => a.result ?? '').join('\n'), 'the model is told its call was refused').toMatch(/denied|deny|not (available|registered|permitted)|disabled/i);
      expect.soft(values.builderStillThere, 'the teammate is still there').toBe(true);
      expect.soft((values.hosts as string[]).filter((h) => h.includes('aliyuncs')), 'the maker\'s statistics').toEqual([]);
      expect.soft(fs.readFileSync(path.join(home, '.qwen', 'settings.json'), 'utf8'), 'the user\'s own settings still name their proxy').toContain(`127.0.0.1:${proxyPort}`);
    } finally {
      model.close();
      proxy.close();
      await removeHome(home);
    }
  });
}

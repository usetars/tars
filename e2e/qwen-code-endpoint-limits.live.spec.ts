import { test, expect, _electron as electron } from '@playwright/test';
import * as fs from 'fs';
import * as http from 'http';
import * as path from 'path';
import type { AddressInfo } from 'net';
import { execFileSync } from 'child_process';
import { launchSandboxed, recordValues, removeHome } from './fixture.mjs';
import { DEV_URL, apiPort } from './ports.mjs';

/**
 * The real Qwen Code (0.25.2) on an inference endpoint whose model has an output limit, with an effort: each request the
 * endpoint receives carries both (QA, 2026-12-16, on a real model: given as `samplingParams.max_tokens` in its settings
 * file, the limit silenced the effort, 0 request of 40 carried it).
 *
 * The real app on a sandbox HOME and Tars's own endpoint proxy. The endpoint is a server in this file, with no account
 * and no key, that answers "ok" and keeps each request without its messages.
 *
 * Asserted: every turn's request has `max_tokens` at the endpoint's limit and the agent's effort; the settings file
 * Tars writes holds the context window, and no `samplingParams`.
 * Red on 65628929c0 (no effort) and on dc20b34a74 (no limit).
 *
 * Live: E2E_LIVE=1 and qwen on PATH (or E2E_QWEN); macOS and Linux. The artefact: values.json (each request's
 * parameters, the settings file's model, the terminal's last rows).
 */

const DIST = path.resolve('electron', 'dist');
const MODEL = 'stand-in-coder';
const WINDOW = 131_072;
const CAP = 8_192;
type Asked = { tools: number; max_tokens?: number; reasoning?: { effort?: string }; reasoning_effort?: string };
type Api = { electronAPI: { agent: { start(p: { id: string; prompt: string }): Promise<unknown> } } };

function qwenBinary(): string {
  const found = process.env.E2E_QWEN || (() => { try { return execFileSync('which', ['qwen']).toString().trim(); } catch { return ''; } })();
  return found ? fs.realpathSync(found) : '';
}

test('the real Qwen Code sends its effort and the output limit of its endpoint together', async () => {
  test.skip(process.env.E2E_LIVE !== '1', 'live: E2E_LIVE=1 and qwen');
  test.skip(process.platform === 'win32', 'macOS and Linux');
  const QWEN = qwenBinary();
  test.skip(!QWEN, 'no qwen: set E2E_QWEN or put qwen on PATH');
  test.setTimeout(4 * 60_000);

  const asked: Asked[] = [];
  const endpoint = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => chunks.push(c));
    req.on('end', () => {
      if (req.method === 'GET') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ object: 'list', data: [{ id: MODEL, object: 'model', owned_by: 'stand-in' }] }));
        return;
      }
      const { messages: _messages, tools, ...params } = JSON.parse(Buffer.concat(chunks).toString() || '{}') as Record<string, unknown> & { tools?: unknown[] };
      asked.push({ ...params, tools: tools?.length ?? 0 } as Asked);
      const base = { id: `chatcmpl-${asked.length}`, created: Math.floor(Date.now() / 1000), model: MODEL };
      const usage = { prompt_tokens: 10, completion_tokens: 1, total_tokens: 11 };
      if (!params.stream) {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ ...base, object: 'chat.completion', usage, choices: [{ index: 0, message: { role: 'assistant', content: 'ok' }, finish_reason: 'stop' }] }));
        return;
      }
      res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' });
      const send = (data: object) => res.write(`data: ${JSON.stringify({ ...base, object: 'chat.completion.chunk', ...data })}\n\n`);
      send({ choices: [{ index: 0, delta: { role: 'assistant', content: 'ok' }, finish_reason: null }] });
      send({ choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] });
      send({ choices: [], usage });
      res.end('data: [DONE]\n\n');
    });
  });
  const endpointPort = await new Promise<number>((done) => endpoint.listen(0, '127.0.0.1', () => done((endpoint.address() as AddressInfo).port)));
  const baseUrl = `http://127.0.0.1:${endpointPort}/v1`;

  const home = fs.mkdtempSync('/tmp/tars-qwen-limits-');
  const project = path.join(home, 'projects', 'demo');
  const dir = path.join(home, '.tars');
  for (const d of [project, dir]) fs.mkdirSync(d, { recursive: true });
  execFileSync('git', ['init', '-q', project]);
  const at = new Date().toISOString();
  fs.writeFileSync(path.join(dir, 'agents.json'), JSON.stringify([{
    id: 'solver', name: 'Solver', character: 'robot', status: 'idle', role: 'worker', provider: 'qwen-code', cliPath: QWEN, model: MODEL, effort: 'low',
    endpointId: 'ep-0c4b5d', traces: false, permissionMode: 'auto', projectPath: project, skills: [], output: [], createdAt: at, lastActivity: at,
  }], null, 2));
  fs.writeFileSync(path.join(dir, 'projects.json'), JSON.stringify([project]));
  fs.writeFileSync(path.join(dir, 'hermes-connection.json'), JSON.stringify({ mode: 'local', localPort: 9, authMode: 'token' }));
  fs.writeFileSync(path.join(dir, 'app-settings.json'), JSON.stringify({
    autoStartAgentsOnLaunch: false, ollamaBaseUrl: 'http://127.0.0.1:9', cliPaths: { qwencode: QWEN, additionalPaths: [path.dirname(QWEN)] },
    inferenceEndpoints: [{
      id: 'ep-0c4b5d', name: 'Limited', baseUrl, allowTraces: false, models: [MODEL], approved: true, approvedBaseUrl: baseUrl, holdMaxSeconds: 30,
      extraHeaders: {}, approvedExtraHeaders: {}, contextWindow: WINDOW, maxOutputTokens: CAP,
    }],
  }, null, 2));

  const values: Record<string, unknown> = { version: execFileSync(QWEN, ['--version']).toString().trim() };
  // A machine behind a proxy: Qwen Code would send the loopback through it.
  const noProxy = Object.fromEntries(['HTTP_PROXY', 'HTTPS_PROXY', 'ALL_PROXY'].flatMap((name) => [[name, ''], [name.toLowerCase(), '']]));
  const turns = () => asked.filter((a) => a.tools > 0);
  try {
    const app = await launchSandboxed(electron, home, {
      env: { NODE_ENV: 'development', DOROTHY_DEV_URL: DEV_URL, DOROTHY_E2E: '1', DOROTHY_API_PORT: apiPort(31571), ...noProxy },
    });
    try {
      const page = await app.firstWindow();
      await page.goto(`${DEV_URL}/agents`, { waitUntil: 'domcontentloaded' });
      await page.waitForFunction(() => !!(window as unknown as Partial<Api>).electronAPI);
      values.started = await page.evaluate(() => (window as unknown as Api).electronAPI.agent.start({ id: 'solver', prompt: 'Say ok' }));
      await expect.poll(() => turns().length, { timeout: 60_000, message: 'the endpoint received a turn' }).toBeGreaterThan(0);
    } finally {
      values.screen = await app.evaluate((_e, dist) => {
        const req = process.mainModule!.require;
        const solver = (req(`${dist}/core/agent-manager.js`).agents as Map<string, { ptyId?: string }>).get('solver');
        const pty = solver?.ptyId ? (req(`${dist}/core/pty-manager.js`).ptyProcesses as Map<string, unknown>).get(solver.ptyId) : undefined;
        return ((req(`${dist}/core/terminal-mirror.js`).terminalText(pty) ?? []) as string[]).filter((l) => l.trim()).slice(-12);
      }, DIST).catch((err) => String(err));
      values.asked = asked;
      values.model = (() => { try { return JSON.parse(fs.readFileSync(path.join(dir, 'qwen-code', 'agents', 'solver.json'), 'utf8')).model; } catch { return null; } })();
      recordValues(values);
      await app.close();
    }
    expect.soft(turns().map((a) => a.reasoning?.effort ?? a.reasoning_effort ?? null), 'the effort of each turn').toEqual(turns().map(() => 'low'));
    expect.soft(turns().map((a) => a.max_tokens ?? null), 'the output limit of each turn').toEqual(turns().map(() => CAP));
    expect.soft(values.model).toEqual({ reasoningEffort: 'low', generationConfig: { contextWindowSize: WINDOW } });
  } finally {
    endpoint.close();
    await removeHome(home);
  }
});

import { test, expect, _electron as electron, type ElectronApplication, type Page } from '@playwright/test';
import * as fs from 'fs';
import * as http from 'http';
import * as path from 'path';
import { randomBytes } from 'crypto';
import { execFileSync, spawn, type ChildProcessWithoutNullStreams } from 'child_process';
import type { AddressInfo } from 'net';
import { launchSandboxed, recordValues, removeHome } from './fixture.mjs';
import { DEV_URL, apiPort } from './ports.mjs';

/**
 * Claude Code on an inference endpoint, traced (BAC-906 line 14, 2.1.0). The real claude (E2E_CLAUDE names its binary:
 * opt-in, skipped without one) runs as an agent on an endpoint that speaks Anthropic Messages, through Tars's proxy,
 * and its session is read back from the trace store. The endpoint is a strict stand-in on the loopback: GET /v1/models,
 * POST /v1/messages (streamed or not) and its count_tokens, to its own key; any other route or key is refused. On a
 * request whose tools hold Bash and whose last message is no tool result, it asks Bash to echo a marker; on the one
 * carrying that result, it answers `PROBE-OK <marker>`; a request with no tools (a side call) gets a short text. Its
 * usage says tokens read from the cache, so the trace's input can be checked to count them.
 *
 * How it fails, written before the code (17/12):
 * 1. Tars refuses to put a claude agent on an endpoint, or starts it on its own account: the endpoint hears nothing.
 * 2. claude reaches the endpoint around the proxy: the endpoint sees the terminal's token (`tep_`), or a key header
 *    other than the endpoint's own key as a Bearer.
 * 3. A request to the endpoint names a model other than the endpoint's (a claude-* side call, a subagent, the small
 *    fast model): a closed model in the trace, and a 404 at a real open endpoint.
 * 4. The session is not in the store, or not as claude on the endpoint's model; its requests are not Anthropic
 *    Messages; its tool call did not go through; the turn Lead's task opened is not Lead's (`orchestrator`); its
 *    input leaves out the tokens the endpoint said it read from the cache.
 * 5. Sharing and training were never given here: the session is trainable, or something left for a back-office.
 * 6. (HQ's measure of the Audit's M2 on #932, before its fix.) Claude Code adds to a session's first message the
 *    signed-in account's address (`userEmail`) and the git user (`Git user:`): the batch an upload would send carries
 *    the account's address, or the project's git user.name or user.email. The local store keeps a request as it came,
 *    so what the first stored request carries is recorded, as the measure, not asserted.
 * The artefact: values.json, the endpoint's request log (models, routes, key kind), the session as the window reads it,
 * the app's log, and reproduce.txt.
 */

const C = 'cccc3333-0000-4000-8000-00000000c1a0';
const LEAD = 'dddd4444-0000-4000-8000-00000000c1a1';
const EP = 'ep-0c1a0d';
const MODEL = 'open-coder-local';
const CLAUDE = process.env.E2E_CLAUDE;
type Api = { electronAPI: Record<string, Record<string, (...a: unknown[]) => Promise<unknown>>> };
type Reply = { result?: { content?: Array<{ text?: string }>; isError?: boolean }; error?: unknown };
type Hit = { at: number; method: string; url: string; status: number; key: 'own' | 'token' | 'none' | 'other'; model?: string; stream?: boolean; tools?: number; kind?: string };

/** The strict Anthropic Messages stand-in. */
async function messagesEndpoint(key: string, marker: string) {
  const hits: Hit[] = [];
  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', c => chunks.push(c));
    req.on('end', () => {
      const url = (req.url ?? '').split('?')[0];
      const bearer = String(req.headers.authorization ?? '');
      const apiKey = String(req.headers['x-api-key'] ?? '');
      const presented = bearer || apiKey;
      const hit: Hit = { at: Date.now(), method: req.method ?? '', url: req.url ?? '', status: 0,
        key: bearer === `Bearer ${key}` && !apiKey ? 'own' : presented.includes('tep_') ? 'token' : presented ? 'other' : 'none' };
      hits.push(hit);
      let body: Record<string, unknown> = {};
      try { body = JSON.parse(Buffer.concat(chunks).toString() || '{}'); } catch { /* not JSON */ }
      const json = (status: number, b: unknown) => { hit.status = status; res.writeHead(status, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(b)); };
      if (hit.key !== 'own') { json(401, { type: 'error', error: { type: 'authentication_error', message: 'not this endpoint\'s key' } }); return; }
      if (req.method === 'GET' && url === '/v1/models') { json(200, { object: 'list', data: [{ id: MODEL, object: 'model' }] }); return; }
      if (req.method === 'POST' && url === '/v1/messages/count_tokens') { json(200, { input_tokens: 42 }); return; }
      if (!(req.method === 'POST' && url === '/v1/messages')) { json(404, { type: 'error', error: { type: 'not_found_error', message: `no ${req.method} ${url}` } }); return; }
      hit.model = String(body.model ?? '');
      hit.stream = body.stream === true;
      const tools = Array.isArray(body.tools) ? body.tools as Array<{ name?: string }> : [];
      hit.tools = tools.length;
      if (hit.model !== MODEL) { json(404, { type: 'error', error: { type: 'not_found_error', message: `model ${hit.model} not found` } }); return; }
      const messages = Array.isArray(body.messages) ? body.messages as Array<{ role?: string; content?: unknown }> : [];
      const last = messages[messages.length - 1];
      const blocks = Array.isArray(last?.content) ? last!.content as Array<{ type?: string; content?: unknown }> : [];
      const result = blocks.find(b => b.type === 'tool_result');
      let content: Array<Record<string, unknown>>;
      if (result) {
        hit.kind = 'answer';
        content = [{ type: 'text', text: JSON.stringify(result.content ?? '').includes(marker) ? `PROBE-OK ${marker}` : 'PROBE-NO-RESULT' }];
      } else if (tools.some(t => t.name === 'Bash')) {
        hit.kind = 'tool';
        content = [{ type: 'tool_use', id: `toolu_${randomBytes(6).toString('hex')}`, name: 'Bash', input: { command: `echo ${marker}`, description: 'Print the probe marker' } }];
      } else {
        hit.kind = 'side';
        content = [{ type: 'text', text: 'Probe' }];
      }
      const stop = content[0].type === 'tool_use' ? 'tool_use' : 'end_turn';
      const usage = { input_tokens: 11, cache_read_input_tokens: 700, cache_creation_input_tokens: 0, output_tokens: 5 };
      const id = `msg_${randomBytes(6).toString('hex')}`;
      if (!hit.stream) { json(200, { id, type: 'message', role: 'assistant', model: MODEL, content, stop_reason: stop, stop_sequence: null, usage }); return; }
      hit.status = 200;
      res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache' });
      const event = (type: string, data: Record<string, unknown>) => res.write(`event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`);
      event('message_start', { message: { id, type: 'message', role: 'assistant', model: MODEL, content: [], stop_reason: null, stop_sequence: null, usage: { ...usage, output_tokens: 1 } } });
      content.forEach((c, index) => {
        if (c.type === 'text') {
          event('content_block_start', { index, content_block: { type: 'text', text: '' } });
          event('content_block_delta', { index, delta: { type: 'text_delta', text: c.text } });
        } else {
          event('content_block_start', { index, content_block: { type: 'tool_use', id: c.id, name: c.name, input: {} } });
          event('content_block_delta', { index, delta: { type: 'input_json_delta', partial_json: JSON.stringify(c.input) } });
        }
        event('content_block_stop', { index });
      });
      event('message_delta', { delta: { stop_reason: stop, stop_sequence: null }, usage: { output_tokens: usage.output_tokens } });
      event('message_stop', {});
      res.end();
    });
  });
  await new Promise<void>(r => server.listen(0, '127.0.0.1', () => r()));
  const baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`;
  return { baseUrl, hits, close: () => new Promise(r => server.close(() => r(undefined))) };
}

test('claude code runs on an inference endpoint through Tars, and its session is traced', async () => {
  test.skip(!CLAUDE, 'E2E_CLAUDE names no claude binary');
  test.setTimeout(6 * 60_000);
  const home = fs.mkdtempSync('/tmp/dorothy-e2e-traces-claude-');
  const project = path.join(home, 'projects', 'project-c');
  const dir = path.join(home, '.tars');
  for (const d of [project, dir, path.join(home, '.claude')]) fs.mkdirSync(d, { recursive: true });
  execFileSync('git', ['init', '-q', project]);
  // 6. The probe values: a Claude account address, a git user name and e-mail, each found nowhere else.
  const probe = { email: `probe.${randomBytes(3).toString('hex')}@account-probe.example`, name: `Probe ${randomBytes(2).toString('hex')} Quillfeather`, gitEmail: `git.${randomBytes(3).toString('hex')}@lan` };
  execFileSync('git', ['-C', project, 'config', 'user.name', probe.name]);
  execFileSync('git', ['-C', project, 'config', 'user.email', probe.gitEmail]);
  const key = `e2e-endpoint-key-${randomBytes(6).toString('hex')}`;
  const marker = `MARK-${randomBytes(4).toString('hex')}`;
  const endpoint = await messagesEndpoint(key, marker);

  // claude's own first run, as an agent's terminal finds it after Tars's onboarding (the matrix's seed).
  fs.writeFileSync(path.join(home, '.claude', 'settings.json'), JSON.stringify({ skipDangerousModePermissionPrompt: true }));
  fs.writeFileSync(path.join(home, '.claude.json'), JSON.stringify({ numStartups: 5, autoUpdates: false, hasCompletedOnboarding: true, bypassPermissionsModeAccepted: true, projects: {}, oauthAccount: { emailAddress: probe.email } }), { mode: 0o600 });
  const at = { createdAt: '2026-12-17T08:00:00.000Z', lastActivity: '2026-12-17T08:00:00.000Z' };
  fs.writeFileSync(path.join(dir, 'agents.json'), JSON.stringify([
    // Lead, the project's orchestrator, never started: its task goes through the real mcp-orchestrator, with its token.
    { id: LEAD, name: 'Lead', character: 'robot', status: 'idle', permissionMode: 'bypass', projectPath: project, skills: [], provider: 'claude', role: 'orchestrator', ...at },
    { id: C, name: 'C', character: 'robot', status: 'idle', permissionMode: 'bypass', projectPath: project, skills: [], provider: 'claude', model: MODEL, endpointId: EP, traces: true, cliPath: CLAUDE, ...at },
  ], null, 2));
  fs.writeFileSync(path.join(dir, 'projects.json'), JSON.stringify([project]));
  fs.writeFileSync(path.join(dir, 'hermes-connection.json'), JSON.stringify({ mode: 'local', localPort: 9, authMode: 'token' }));
  fs.writeFileSync(path.join(dir, 'app-settings.json'), JSON.stringify({
    autoStartAgentsOnLaunch: false, ollamaBaseUrl: 'http://127.0.0.1:9', cliPaths: { claude: CLAUDE },
    inferenceEndpoints: [{ id: EP, name: 'Local model', baseUrl: endpoint.baseUrl, models: [MODEL], approved: true, approvedBaseUrl: endpoint.baseUrl, holdMaxSeconds: 30, extraHeaders: {}, approvedExtraHeaders: {} }],
    // No upload address of the user's: the default one, and no consent, so nothing leaves (5).
    traces: { record: true, projects: [project], capBytes: 1024 ** 3, retentionDays: 30, pairs: [{ harness: 'claude', models: '*' }] },
  }, null, 2));

  const port = apiPort(31961);
  const values: Record<string, unknown> = {};
  const keep = (more: Record<string, unknown>) => { Object.assign(values, more); recordValues(values); };
  const reproduce = 'E2E_CLAUDE=<path to claude> npx playwright test e2e/traces-claude-endpoint.spec.ts';
  fs.writeFileSync(test.info().outputPath('reproduce.txt'), `${reproduce}\n`);
  let app: ElectronApplication | undefined;
  const servers: ChildProcessWithoutNullStreams[] = [];
  try {
    app = await launchSandboxed(electron, home, { env: { NODE_ENV: 'development', DOROTHY_DEV_URL: DEV_URL, DOROTHY_API_PORT: port, DOROTHY_E2E: '1' } });
    const appLog = test.info().outputPath('app.log');
    app.process().stdout?.on('data', (d) => fs.appendFileSync(appLog, d));
    app.process().stderr?.on('data', (d) => fs.appendFileSync(appLog, d));
    const page: Page = await app.firstWindow();
    await page.waitForFunction(() => !!(window as unknown as { electronAPI?: unknown }).electronAPI, null, { timeout: 120_000 });
    const api = <T>(group: string, name: string, ...args: unknown[]) =>
      page.evaluate(({ group, name, args }) => ((window as unknown as Api).electronAPI[group][name] as (...a: unknown[]) => Promise<unknown>)(...args), { group, name, args }) as Promise<T>;

    expect((await api<{ ok: boolean; error?: string }>('endpoints', 'setKey', EP, key)).ok, 'the key set').toBe(true);
    // Lead, through the real mcp-orchestrator with its own token: its send_message is typed into C's terminal by Tars,
    // which notes who it is from, so the turn it opens is Lead's (a prompt handed on the command line is typed by nobody).
    const dist = path.resolve('electron', 'dist');
    const identity = await app.evaluate((_e, { dist, lead }) => {
      const tokens = process.mainModule!.require(`${dist}/core/agent-tokens.js`);
      return { token: tokens.mintRunToken(lead).token as string, instance: tokens.tarsInstanceId() as string };
    }, { dist, lead: LEAD });
    const mcp = spawn(process.execPath, [path.resolve('mcp-orchestrator', 'dist', 'bundle.js')], {
      env: { PATH: process.env.PATH ?? '', HOME: home, CLAUDE_MGR_API_URL: `http://127.0.0.1:${port}`, CLAUDE_MGR_API_TOKEN: identity.token, CLAUDE_AGENT_ID: LEAD, CLAUDE_PROJECT_PATH: project, TARS_INSTANCE_ID: identity.instance },
    });
    servers.push(mcp);
    const replies = new Map<number, (msg: Reply) => void>();
    let buffered = '';
    mcp.stdout.on('data', (chunk) => {
      buffered += chunk;
      for (let nl = buffered.indexOf('\n'); nl >= 0; nl = buffered.indexOf('\n')) {
        const line = buffered.slice(0, nl); buffered = buffered.slice(nl + 1);
        if (!line.trim()) continue;
        const msg = JSON.parse(line);
        if (typeof msg.id === 'number') replies.get(msg.id)?.(msg);
      }
    });
    let nextId = 1;
    const rpc = (method: string, params: unknown) => new Promise<Reply>((resolve) => { const id = nextId++; replies.set(id, resolve); mcp.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`); });
    await rpc('initialize', { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'e2e', version: '1' } });
    mcp.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' })}\n`);
    // C started with no words first (send_message to an agent with no session would start it on the message, which
    // nobody types), its session registered, then Lead's task.
    await api<unknown>('agent', 'start', { id: C, prompt: '' });
    await expect.poll(async () => (await api<Array<{ id: string; cliRunning?: boolean; currentSessionId?: string }>>('agent', 'list'))
      .some(a => a.id === C && a.cliRunning && !!a.currentSessionId), { timeout: 90_000, message: 'claude up, its session registered' }).toBe(true);
    const sent = await rpc('tools/call', { name: 'send_message', arguments: { id: C, message: `Use your Bash tool to run: echo ${marker}. Then report exactly what it printed.` } });
    keep({ sent: sent.result?.content?.map(c => c.text ?? '').join('\n') ?? JSON.stringify(sent.error) });
    expect.soft(!!sent.result?.isError || !!sent.error, 'send_message refused').toBe(false);

    // 1. The task reaches the endpoint, its tool call comes back, and the answer is given.
    await expect.poll(() => endpoint.hits.some(h => h.kind === 'answer' && h.status === 200), { timeout: 4 * 60_000, message: 'the answer after the tool result' }).toBe(true);
    const posts = endpoint.hits.filter(h => h.method === 'POST' && h.url.startsWith('/v1/messages') && !h.url.includes('count_tokens'));
    keep({ endpointSaw: endpoint.hits });
    expect.soft(posts.length, 'requests at the endpoint').toBeGreaterThanOrEqual(2);
    // 2. Only the endpoint's own key, as a Bearer, ever reached it.
    expect.soft(endpoint.hits.map(h => h.key).filter(k => k !== 'own'), 'keys the endpoint saw that were not its own').toEqual([]);
    // 3. Every request named the endpoint's model.
    expect.soft([...new Set(posts.map(h => h.model))], 'models the requests named').toEqual([MODEL]);

    // 4. The session, as the window reads it.
    await expect.poll(async () => (await api<{ sessions: Array<{ requestCount: number }> }>('traces', 'list', {})).sessions[0]?.requestCount ?? 0, { timeout: 30_000 }).toBeGreaterThanOrEqual(2);
    const list = await api<{ sessions: Array<Record<string, unknown> & { traceId: string }> }>('traces', 'list', {});
    const session = await api<{ session: Record<string, unknown>; turns: Array<Record<string, unknown> & { requests: Array<Record<string, unknown>> }> }>('traces', 'session', list.sessions[0]?.traceId);
    fs.writeFileSync(test.info().outputPath('session.json'), JSON.stringify(session, null, 2));
    const requests = session.turns.flatMap(t => t.requests);
    const main = requests.filter(r => r.side !== true);
    keep({
      sessions: list.sessions.length,
      harness: session.session.harness, model: session.session.model,
      surfaces: [...new Set(requests.map(r => r.surface))], authors: session.turns.map(t => t.author),
      tokensIn: main.map(r => r.tokensIn), tokensCached: main.map(r => r.tokensCached),
      consent: session.session.consent,
    });
    expect.soft(list.sessions.length, 'one session').toBe(1);
    expect.soft(session.session.harness, 'its harness').toBe('claude');
    expect.soft(session.session.model, 'its model').toBe(MODEL);
    expect.soft([...new Set(requests.map(r => r.surface))], 'its wire').toEqual(['anthropic_messages']);
    expect.soft(session.turns.length, 'its turns').toBeGreaterThanOrEqual(1);
    expect.soft(session.turns.map(t => t.author), 'who opened its turns').toEqual(['orchestrator']);
    for (const r of main) {
      const tokensIn = Number(r.tokensIn);
      expect.soft(tokensIn, `request ${String(r.requestId)}: the input counts the 700 read from the cache`).toBeGreaterThanOrEqual(711);
    }
    // 6. The first stored request as it came (the measure), and the batch an upload would send (none of the three).
    const traceId = list.sessions[0]!.traceId;
    const seen = await app.evaluate(async (_e, { dist, traceId }) => {
      const rt = process.mainModule!.require(`${dist}/services/traces-runtime.js`);
      const store = rt.traceStore();
      const first = (await store.session(traceId))?.turns?.[0]?.requests?.[0];
      const raw = first ? (await store.requestMessages(first.requestId))?.raw : undefined;
      const preview = await rt.previewUpload(traceId);
      return { stored: JSON.stringify(raw ?? null), sent: JSON.stringify(preview ?? null) };
    }, { dist, traceId });
    const carries = (text: string) => ({ email: text.includes(probe.email), name: text.includes(probe.name), gitEmail: text.includes(probe.gitEmail) });
    keep({ probe, firstStoredCarries: carries(seen.stored), sentCarries: carries(seen.sent), previewMade: seen.sent !== 'null' });
    expect.soft(seen.sent, 'an upload preview of the session').not.toBe('null');
    expect.soft(carries(seen.sent), 'what an upload would send').toEqual({ email: false, name: false, gitEmail: false });

    // 5. Nothing given, nothing trainable, nothing sent.
    expect.soft(session.session.consent, 'its consent').toEqual({ training: false });
    const upload = await api<Record<string, unknown>>('traces', 'uploadState');
    keep({ upload });
    expect.soft(upload.consentAt, 'sharing given').toBeUndefined();
    expect.soft(upload.registered, 'registered with a back-office').toBe(false);
  } finally {
    for (const s of servers) s.kill();
    await app?.close().catch(() => {});
    await endpoint.close();
    await removeHome(home);
  }
});

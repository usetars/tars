import { test, expect, _electron as electron, type ElectronApplication, type Page } from '@playwright/test';
import * as fs from 'fs';
import * as http from 'http';
import * as os from 'os';
import * as path from 'path';
import { randomBytes } from 'crypto';
import { execFileSync, spawn, type ChildProcessWithoutNullStreams } from 'child_process';
import { launchSandboxed, recordValues, removeHome, stepShot } from './fixture.mjs';
import { DEV_URL, apiPort } from './ports.mjs';

/**
 * The real codex on an address, a key and a model of its own, from end to end in the real app (2.1.0).
 *
 * The specs of the inference endpoints run a stand-in codex. Here the binary is the real one (TARS_HARNESS_CODEX:
 * opt-in, skipped without one), at the version its run pins, and the endpoints are two strict servers on the loopback:
 * each answers GET /v1/models and POST /v1/responses to its own key, and refuses every other route and every other key.
 * No account, no network, no real key. Lead, the project's orchestrator, hands its tasks through the real
 * mcp-orchestrator, with its own identity.
 *
 * The ways it fails, written before the run:
 * 1. codex asks for a route the endpoint does not have (chat completions, a compaction route, a model's own page), and
 *    the task fails, or goes on over refusals nobody sees: the endpoint's, and those of Tars's proxy, which refuses a
 *    route it does not forward before the endpoint hears of it.
 * 2. A task's end or its answer is not read: delegate_task says delivered, or gives another turn's words.
 * 3. A second task starts a second codex, or loses the conversation; a resume after Tars restarts begins anew.
 * 4. A stop in the middle of a turn leaves codex, its command or its server running, or its output still goes out. The
 *    two stopped, a worker and an orchestrator, started after Anna on the same CODEX_HOME, so that a server they shared
 *    would be hers; she goes on working.
 * 5. Codex agents at once, each on its own endpoint: one's request, or its key, goes to another's address, or two share
 *    one token of the proxy's. An orchestrator above all (the Audit on #913): codex reads that token from its
 *    environment, so an orchestrator whose turns ran in another agent's server would ask with that agent's token, and
 *    its commands would carry that agent's id. Olga is one, started beside Anna and Ben, who run.
 * 6. A key is in codex's environment, its command line, its command's environment, Tars's log or a file outside
 *    ~/.tars-private.
 * 7. The shared config.toml is changed by an endpoint agent: a provider, a model or anything else that an agent on the
 *    user's own provider does not leave there too. That one, Dora, works first, and the file she leaves is what the
 *    others must leave: the folder's trust, which Tars writes, then what codex 0.163.0 writes there itself, whoever
 *    starts it: [tui] screen_reader_detection_done, and [tui.model_availability_nux], how often it showed the notice
 *    of a new model, a count that goes up at each start.
 * 8. An endpoint with no /v1/models: no model can be chosen, and Tars does not say why, in Settings, in Edit agent or
 *    where an agent is moved to it.
 * A process's environment is read on Linux alone (/proc): elsewhere 6 reads the command lines, what codex's commands
 * were handed and the files.
 * The artefact: values.json, each server's requests, codex's own session logs, the app's logs, the endpoints page's picture, reproduce.txt.
 */

const LEAD = 'dddd4444-0000-4000-8000-000000000871';
const ANNA = 'eeee5555-0000-4000-8000-00000000871a';
const BEN = 'eeee5555-0000-4000-8000-00000000871b';
const CLEO = 'eeee5555-0000-4000-8000-00000000871c';
const DORA = 'eeee5555-0000-4000-8000-00000000871d';
const OLGA = 'eeee5555-0000-4000-8000-00000000871e';
const NAMES: Record<string, string> = { [ANNA]: 'Anna', [BEN]: 'Ben', [DORA]: 'Dora', [OLGA]: 'Olga' };
const sleep = (ms: number) => new Promise(r => setTimeout(r, ms));
type Reply = { result?: { content?: Array<{ text?: string }>; isError?: boolean }; error?: unknown };
type Api = { electronAPI: Record<string, Record<string, (...a: unknown[]) => Promise<unknown>>> };
type Hit = { at: number; doneAt?: number; method: string; url: string; status: number; key: 'own' | 'none' | 'other'; body?: { model?: string; input?: unknown[]; tools?: Array<{ name?: string }> } };
type Item = { type?: string; role?: string; content?: Array<{ text?: string }>; output?: unknown };

const SHELL = /^(exec_command|shell|local_shell|shell_command)$/;

/**
 * A strict endpoint. A task is told by its last marker: `RUN-<n>` runs a command and answers with its output,
 * `SLOW-<n>` runs one that sleeps 6 s, `LONG-<n>` one that sleeps 30 s, each leaving its environment as it starts and a
 * mark as it ends, `RECALL-<n>` answers with every marker of the
 * conversation. `models` null: no /v1/models. `key` null: none is asked for, and none must come.
 */
async function strictEndpoint(name: string, key: string | null, models: string[] | null, envDir: string) {
  const hits: Hit[] = [];
  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', c => chunks.push(c));
    req.on('end', () => {
      const url = (req.url ?? '').split('?')[0];
      const auth = req.headers.authorization ?? '';
      const hit: Hit = { at: Date.now(), method: req.method ?? '', url: req.url ?? '', status: 0, key: auth === (key === null ? '' : `Bearer ${key}`) ? 'own' : auth ? 'other' : 'none' };
      try { hit.body = JSON.parse(Buffer.concat(chunks).toString() || 'null') ?? undefined; } catch { /* not JSON */ }
      hits.push(hit);
      const json = (status: number, body: unknown) => { hit.status = status; hit.doneAt = Date.now(); res.writeHead(status, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(body)); };
      const known = (req.method === 'GET' && url === '/v1/models' && models) || (req.method === 'POST' && url === '/v1/responses');
      if (!known) { json(404, { error: { message: `${name} has no ${req.method} ${url}`, type: 'invalid_request_error' } }); return; }
      if (hit.key !== 'own') { json(401, { error: { message: 'Wrong key.', type: 'invalid_request_error' } }); return; }
      if (url === '/v1/models') { json(200, { object: 'list', data: models!.map(id => ({ id, object: 'model', owned_by: name })) }); return; }
      const input = (hit.body?.input ?? []) as Item[];
      const textOf = (i: Item) => (i.content ?? []).map(c => c.text ?? '').join('\n');
      const marks = input.filter(i => i.role === 'user').flatMap(i => textOf(i).match(/(RUN|SLOW|LONG|RECALL)-[0-9a-f]{8}/g) ?? []);
      const mark = marks.at(-1) ?? '';
      const last = input.at(-1);
      const shell = hit.body?.tools?.find(t => SHELL.test(String(t.name ?? ''))) as { name: string; parameters?: { properties?: Record<string, { type?: string }> } } | undefined;
      const secs = mark.startsWith('SLOW') ? 6 : mark.startsWith('LONG') ? 30 : 0;
      const runs = !!shell && /^(RUN|SLOW|LONG)/.test(mark) && last?.role === 'user' && textOf(last).includes(mark);
      const line = `env > '${envDir}/env-${mark}.txt'; ${secs ? `sleep ${secs}; ` : ''}touch '${envDir}/end-${mark}'; echo out-${mark}`;
      const props = shell?.parameters?.properties ?? {};
      const args = props.cmd ? { cmd: line, ...(props.yield_time_ms ? { yield_time_ms: 60_000 } : {}) } : props.command?.type === 'array' ? { command: ['sh', '-c', line] } : { command: line };
      const said = mark.startsWith('RECALL') ? `${name} recalls ${[...new Set(marks)].join(' ')}`
        : last?.type === 'function_call_output' ? `${name} answers ${mark}: ${JSON.stringify(last.output).includes(`out-${mark}`) ? `out-${mark}` : 'no output'}` : `${name} has nothing to say`;
      const id = `resp_${randomBytes(6).toString('hex')}`;
      const item = runs
        ? { type: 'function_call', id: `fc_${randomBytes(6).toString('hex')}`, call_id: `call_${randomBytes(6).toString('hex')}`, name: shell!.name, arguments: JSON.stringify(args), status: 'completed' }
        : { type: 'message', id: `msg_${randomBytes(6).toString('hex')}`, role: 'assistant', status: 'completed', content: [{ type: 'output_text', text: said, annotations: [] }] };
      const usage = { input_tokens: 1000, output_tokens: 20, total_tokens: 1020, input_tokens_details: { cached_tokens: 800 }, output_tokens_details: { reasoning_tokens: 5 } };
      const response = { id, object: 'response', created_at: Math.floor(Date.now() / 1000), model: hit.body?.model, status: 'completed', output: [item], usage };
      const send = (event: string, data: object) => res.write(`event: ${event}\ndata: ${JSON.stringify({ type: event, ...data })}\n\n`);
      hit.status = 200;
      res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache' });
      send('response.created', { response: { ...response, status: 'in_progress', output: [] } });
      send('response.output_item.added', { output_index: 0, item: { ...item, status: 'in_progress' } });
      if (runs) send('response.function_call_arguments.delta', { output_index: 0, item_id: item.id, delta: JSON.stringify(args) });
      else send('response.output_text.delta', { output_index: 0, item_id: item.id, content_index: 0, delta: said });
      send('response.output_item.done', { output_index: 0, item });
      send('response.completed', { response });
      res.end();
      hit.doneAt = Date.now();
    });
  });
  await new Promise<void>(r => server.listen(0, '127.0.0.1', () => r()));
  const { port } = server.address() as { port: number };
  return { name, key, hits, baseUrl: `http://127.0.0.1:${port}/v1`, close: () => new Promise<void>(r => { server.closeAllConnections(); server.close(() => r()); }) };
}

/** A process of these agents: its command line and (on Linux) its whole environment, found by its agent's tag. */
function processesOf(home: string, agents: string[]): Array<{ pid: number; agent: string | null; command: string; environ: string }> {
  return execFileSync('ps', ['-axo', 'pid=,command='], { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 }).split('\n').map(l => l.trim()).filter(Boolean).map(l => {
    const pid = Number(l.split(/\s+/)[0]);
    let environ = '';
    try { environ = fs.readFileSync(`/proc/${pid}/environ`, 'utf8'); } catch { /* gone, another user's, or not Linux */ }
    const agent = environ.split('\0').find(e => e.startsWith('CLAUDE_AGENT_ID='))?.slice('CLAUDE_AGENT_ID='.length) ?? null;
    return { pid, agent, command: l.replace(/^\d+\s+/, ''), environ };
  }).filter(p => !p.command.includes(`${path.sep}node_modules${path.sep}electron${path.sep}dist${path.sep}`))
    .filter(p => (p.agent !== null && agents.includes(p.agent)) || (p.command.includes(home) && /codex/.test(p.command)));
}

/** Every file under `dir` holding one of `needles`, the private folder left out. */
function filesHolding(dir: string, needles: string[], skip: string): string[] {
  const found: string[] = [];
  const walk = (d: string) => {
    for (const e of fs.readdirSync(d, { withFileTypes: true })) {
      const p = path.join(d, e.name);
      if (p === skip) continue;
      if (e.isDirectory()) walk(p);
      else if (e.isFile()) {
        try { const data = fs.readFileSync(p); if (needles.some(n => data.includes(n))) found.push(path.relative(dir, p)); } catch { /* gone */ }
      }
    }
  };
  walk(dir);
  return found;
}

test('the real codex works on its own address and key: tasks, a resume, a stop, and several agents at once', async () => {
  const bin = process.env.TARS_HARNESS_CODEX ?? '';
  test.skip(!bin || !fs.existsSync(bin), 'TARS_HARNESS_CODEX names no codex binary: skipped');
  test.setTimeout(12 * 60_000);

  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'dorothy-e2e-codex-endpoint-'));
  const project = path.join(home, 'projects', 'probe');
  const besides = path.join(home, 'projects', 'probe-b');
  const dir = path.join(home, '.tars');
  const codexHome = path.join(home, '.codex');
  const envDir = path.join(home, 'probe-env');
  for (const d of [project, besides, dir, codexHome, envDir]) fs.mkdirSync(d, { recursive: true });
  for (const d of [project, besides]) execFileSync('git', ['init', '-q', d]);
  fs.writeFileSync(test.info().outputPath('reproduce.txt'),
    `npm i --prefix <folder> @openai/codex@0.163.0\nnpx tsc -p electron/tsconfig.json\nTARS_HARNESS_CODEX=<folder>/node_modules/.bin/codex npx playwright test e2e/codex-real-endpoint.spec.ts\n`);

  const nonce = () => randomBytes(4).toString('hex');
  const key = (who: string) => `e2e-${who}-key-${randomBytes(12).toString('hex')}`;
  const A = await strictEndpoint('endpoint-a', key('a'), ['model-a'], envDir);
  const B = await strictEndpoint('endpoint-b', key('b'), ['model-b'], envDir);
  const C = await strictEndpoint('endpoint-c', key('c'), null, envDir);
  const E = await strictEndpoint('endpoint-e', key('e'), ['model-e'], envDir);
  const D = await strictEndpoint('endpoint-d', null, ['the-users-own-model'], envDir);
  const keys = [A.key, B.key, C.key, E.key].map(String);

  // The config every codex of this home shares: a user's own, which names another model and provider.
  const config = ['# kept as it is', 'model = "the-users-own-model"', 'model_provider = "mine"', 'check_for_update_on_startup = true', '',
    '[model_providers.mine]', 'name = "Mine"', `base_url = "${D.baseUrl}"`, 'wire_api = "responses"', '', '[mcp_servers.mine]', `command = ${JSON.stringify(process.execPath)}`, 'args = ["-e", "process.stdin.resume()"]', 'enabled = false', ''].join('\n');
  const configFile = path.join(codexHome, 'config.toml');
  fs.writeFileSync(configFile, config);
  const at = { createdAt: '2026-12-16T08:00:00.000Z', lastActivity: '2026-12-16T08:00:00.000Z' };
  const codexAgent = (id: string, name: string, endpointId: string, model: string) => ({
    id, name, character: 'robot', status: 'idle', provider: 'codex', role: 'worker', permissionMode: 'bypass', projectPath: project, skills: [], cliPath: bin, endpointId, model, traces: false, ...at,
  });
  fs.writeFileSync(path.join(dir, 'agents.json'), JSON.stringify([
    { id: LEAD, name: 'Lead', character: 'robot', provider: 'claude', status: 'idle', role: 'orchestrator', permissionMode: 'normal', projectPath: project, skills: [], ...at },
    codexAgent(ANNA, 'Anna', 'ep-0a0871', 'model-a'), codexAgent(BEN, 'Ben', 'ep-0b0871', 'model-b'),
    { ...codexAgent(CLEO, 'Cleo', 'ep-0c0871', 'model-a'), model: undefined },
    { ...codexAgent(DORA, 'Dora', '', ''), endpointId: undefined, model: undefined },
    { ...codexAgent(OLGA, 'Olga', 'ep-0e0871', 'model-e'), role: 'orchestrator', projectPath: besides },
  ], null, 2));
  fs.writeFileSync(path.join(dir, 'projects.json'), JSON.stringify([project, besides]));
  fs.writeFileSync(path.join(dir, 'hermes-connection.json'), JSON.stringify({ mode: 'local', localPort: 9, authMode: 'token' }));
  const endpoint = (id: string, e: typeof A) => ({ id, name: e.name, baseUrl: e.baseUrl, models: [], approved: true, approvedBaseUrl: e.baseUrl, holdMaxSeconds: 10, extraHeaders: {}, approvedExtraHeaders: {} });
  fs.writeFileSync(path.join(dir, 'app-settings.json'), JSON.stringify({
    autoStartAgentsOnLaunch: false, ollamaBaseUrl: 'http://127.0.0.1:9', cliPaths: { codex: bin, additionalPaths: [path.dirname(bin)] },
    inferenceEndpoints: [endpoint('ep-0a0871', A), endpoint('ep-0b0871', B), endpoint('ep-0c0871', C), endpoint('ep-0e0871', E)],
  }, null, 2));

  const port = apiPort(31971);
  const dist = path.resolve('electron', 'dist');
  const values: Record<string, unknown> = { bin, version: execFileSync(bin, ['--version'], { encoding: 'utf8', timeout: 20_000 }).trim() };
  const brief = (hits: Hit[]) => hits.map(h => ({ at: h.at, method: h.method, url: h.url, status: h.status, key: h.key, model: h.body?.model, items: h.body?.input?.length }));
  const keep = (more: Record<string, unknown>) => { Object.assign(values, more, { hits: { a: brief(A.hits), b: brief(B.hits), c: brief(C.hits), d: brief(D.hits), e: brief(E.hits) } }); recordValues(values); };
  const mcps: ChildProcessWithoutNullStreams[] = [];
  let app: ElectronApplication | undefined;
  let page!: Page;
  let tool!: (name: string, args: Record<string, unknown>) => Promise<{ text: string; isError: boolean }>;
  const api = <T>(group: string, name: string, ...args: unknown[]) =>
    page.evaluate(({ group, name, args }) => ((window as unknown as Api).electronAPI[group][name] as (...a: unknown[]) => Promise<unknown>)(...args), { group, name, args }) as Promise<T>;

  /** Tars on this home, and Lead's tools through the real mcp-orchestrator, with Lead's own identity. */
  const startTars = async (run: number) => {
    app = await launchSandboxed(electron, home, { env: { NODE_ENV: 'development', DOROTHY_DEV_URL: DEV_URL, DOROTHY_API_PORT: port, DOROTHY_E2E: '1', CODEX_HOME: codexHome } });
    const appLog = test.info().outputPath(`app-${run}.log`);
    app.process().stdout?.on('data', (d) => fs.appendFileSync(appLog, d));
    app.process().stderr?.on('data', (d) => fs.appendFileSync(appLog, d));
    // What Tars's proxy refuses on its own port never reaches an endpoint: kept here as it answers.
    await app.evaluate((_e, proxyPort) => {
      const http = process.mainModule!.require('http') as typeof import('http');
      const kept = ((globalThis as unknown as { refusedByProxy: string[] }).refusedByProxy = [] as string[]);
      const original = http.ServerResponse.prototype.writeHead;
      http.ServerResponse.prototype.writeHead = function (this: import('http').ServerResponse, status: number, ...rest: unknown[]) {
        if (this.req?.socket?.localPort === proxyPort && status >= 400) kept.push(`${this.req.method} ${this.req.url} ${status}`);
        return (original as (...a: unknown[]) => import('http').ServerResponse).call(this, status, ...rest);
      } as typeof original;
    }, Number(port) + 2);
    page = await app.firstWindow();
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
    let next = 1;
    const rpc = (method: string, params: unknown) => new Promise<Reply>((resolve) => { const id = next++; replies.set(id, resolve); mcp.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`); });
    await rpc('initialize', { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'e2e', version: '1' } });
    mcp.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' })}\n`);
    tool = async (name, args) => {
      const reply = await Promise.race([rpc('tools/call', { name, arguments: args }), sleep(150_000).then(() => ({ error: `${name} gave no answer in 150 s` }) as Reply)]);
      return { text: reply.result?.content?.map(c => c.text ?? '').join('\n') ?? JSON.stringify(reply.error), isError: !!reply.result?.isError || !!reply.error };
    };
  };
  const delegate = (id: string, prompt: string) => tool('delegate_task', { id, prompt, timeoutSeconds: 120 });
  const sessionOf = (id: string) => app!.evaluate((_e, { dist, id }) => process.mainModule!.require(`${dist}/core/agent-manager.js`).agents.get(id)?.resumableSessionId as string | undefined, { dist, id });
  const leaks: Array<{ when: string; where: string; pid: number }> = [];
  const tokens: Record<string, Set<string>> = {};
  /** Looks for each key in what runs for the agents on an endpoint (6). */
  const lookForKeys = (when: string) => {
    const seen = processesOf(home, [ANNA, BEN, OLGA]);
    for (const p of seen) for (const [where, text] of [['environment', p.environ], ['command line', p.command]] as const) if (keys.some(k => text.includes(k))) leaks.push({ when, where, pid: p.pid });
    for (const p of seen) {
      const token = /(?:^|\0)TARS_ENDPOINT_TOKEN=([^\0]*)/.exec(p.environ)?.[1];
      if (p.agent && token) (tokens[p.agent] ??= new Set()).add(token);
    }
    return seen.map(p => ({ agent: p.agent ? NAMES[p.agent] : null, command: p.command.slice(0, 160), environment: p.environ.length > 0 }));
  };
  const proxyRefusals: string[] = [];
  const readProxyRefusals = async () => { proxyRefusals.push(...await app!.evaluate(() => (globalThis as unknown as { refusedByProxy: string[] }).refusedByProxy.splice(0))); };
  const carries = (h: Hit, words: string) => JSON.stringify(h.body?.input ?? '').includes(words);

  try {
    await startTars(1);

    // The keys, and each endpoint's own models; the one without /v1/models says why (8).
    for (const [id, e] of [['ep-0a0871', A], ['ep-0b0871', B], ['ep-0c0871', C], ['ep-0e0871', E]] as const) expect((await api<{ ok: boolean }>('endpoints', 'setKey', id, e.key)).ok, `${e.name}'s key set`).toBe(true);
    const models = { a: await api('endpoints', 'refreshModels', 'ep-0a0871'), b: await api('endpoints', 'refreshModels', 'ep-0b0871'), c: await api<{ ok: boolean; error?: string }>('endpoints', 'refreshModels', 'ep-0c0871'), e: await api('endpoints', 'refreshModels', 'ep-0e0871') };
    const views = await api<Array<{ id: string; models: string[]; modelsError?: string }>>('endpoints', 'list');
    const moved = await api<{ success: boolean; error?: string }>('agent', 'update', { id: CLEO, endpointId: 'ep-0c0871', model: 'model-a' });
    await page.goto(`${DEV_URL}/settings?section=inference-endpoints`, { waitUntil: 'domcontentloaded' });
    const row = page.locator('[data-endpoint="endpoint-c"]');
    await expect(row).toBeVisible({ timeout: 30_000 });
    // Series 2 (one label per row; QA's port of 18/12): the row says "0 models", and why is that count's title.
    const why = row.locator('[title^="models not read"]');
    const shown = `${(await row.innerText()).replace(/\s+/g, ' ')} | ${(await why.count()) ? await why.first().getAttribute('title') : ''}`;
    await stepShot(page, 'endpoint-without-models');
    keep({ models, views: views.map(v => ({ id: v.id, models: v.models, modelsError: v.modelsError })), withoutModels: { refresh: models.c, moved, shown } });
    expect.soft(views.find(v => v.id === 'ep-0a0871')?.models, 'endpoint-a\'s models').toEqual(['model-a']);
    expect.soft(models.c.ok, '8: the refresh').toBe(false);
    expect.soft(shown, '8: the window says why').toMatch(/models not read: HTTP 404/);
    expect.soft(moved, '8: an agent moved to it').toMatchObject({ success: false });
    expect.soft(moved.error ?? '', '8: the refusal says why').toContain('The models of endpoint-c could not be read (HTTP 404).');
    await page.goto(`${DEV_URL}/agents`, { waitUntil: 'domcontentloaded' });
    await page.waitForFunction(() => !!(window as unknown as Partial<Api>).electronAPI);
    await page.locator(`[data-agent-card="${CLEO}"]`).getByRole('button', { name: /^Actions for / }).click({ timeout: 60_000 });
    await page.getByRole('menu', { name: /^Actions for / }).getByRole('menuitem', { name: 'Edit', exact: true }).click();
    const dialog = page.getByRole('dialog').filter({ has: page.getByRole('heading', { name: 'Edit agent', exact: true }) });
    // Series 2 (#961, #974, frame 2.10; QA's port of 18/12): the model server's model is picked in the Model list, and
    // why a save would be refused is the one line under it ([data-endpoint-blocked]), "Runs on" and "Model server" gone.
    // Once the form holds the endpoints it asked main for: its line says another thing before that.
    const runsOn = dialog.locator('[data-endpoint-blocked]');
    await expect(runsOn).toContainText('endpoint-c', { timeout: 30_000 });
    const inEdit = (await runsOn.innerText()).replace(/\s+/g, ' ');
    await stepShot(page, 'edit-agent-without-models');
    keep({ withoutModels: { refresh: models.c, moved, shown, inEdit } });
    expect.soft(inEdit, '8: Edit agent says why no model can be chosen').toContain('The models of endpoint-c could not be read (HTTP 404). Check it in Settings, AI providers.');
    await page.keyboard.press('Escape');

    // 7. Dora, on the user's own provider: what every codex agent leaves in the shared config.
    const own = `RUN-${nonce()}`;
    const dora = await delegate(DORA, `${own} run the probe`);
    await api('agent', 'stop', DORA);
    await expect.poll(() => processesOf(home, [DORA]).filter(p => p.agent === DORA).length, { timeout: 30_000 }).toBe(0);
    const configOfAll = fs.readFileSync(configFile, 'utf8');
    const heardByD = D.hits.length;
    keep({ dora, configOfAll });
    expect.soft(dora.text, '7: the agent on the user\'s own provider').toContain(`endpoint-d answers ${own}: out-${own}`);

    // 2. A task runs a command and is answered.
    const run = `RUN-${nonce()}`;
    const first = await delegate(ANNA, `${run} run the probe`);
    const ranFirst = lookForKeys('after the first task');
    const session = await sessionOf(ANNA);
    keep({ first, session, ranFirst });
    expect.soft(first.isError, first.text).toBe(false);
    expect.soft(first.text, '2: the command\'s output, in its answer').toContain(`endpoint-a answers ${run}: out-${run}`);
    expect.soft(first.text, '2: its end').toContain('ended: end_turn');
    expect.soft(session, '2: its session').toMatch(/^[0-9a-f-]{36}$/);

    // 3. A second task, in the same conversation; then Tars restarts, and codex resumes it.
    const recall = `RECALL-${nonce()}`;
    const second = await delegate(ANNA, `${recall} what came before`);
    const codexes = processesOf(home, [ANNA]).filter(p => / -c model_provider=/.test(p.command)).length;
    keep({ second, codexes });
    expect.soft(second.text, '3: the same conversation').toContain(`endpoint-a recalls ${run} ${recall}`);
    await readProxyRefusals();
    for (const m of mcps.splice(0)) m.kill();
    await app!.close();
    app = undefined;
    keep({ leftAfterQuit: processesOf(home, Object.keys(NAMES)).map(p => p.command.slice(0, 160)) });
    expect.soft(values.leftAfterQuit, 'what Tars left behind as it quit').toEqual([]);
    await startTars(2);
    const again = `RECALL-${nonce()}`;
    const resumed = await delegate(ANNA, `${again} what came before the restart`);
    const resumeLine = processesOf(home, [ANNA]).map(p => p.command).find(c => / resume /.test(c));
    keep({ resumed, resumeLine: resumeLine?.slice(0, 2000) });
    expect.soft(resumed.text, '3: the conversation before the restart').toContain(`endpoint-a recalls ${run} ${recall} ${again}`);
    expect.soft(resumeLine ?? '', '3: codex resumed').toContain(String(session));

    // 5. Two at once, each on its own address.
    const [slowA, slowB] = [`SLOW-${nonce()}`, `SLOW-${nonce()}`];
    const from = Date.now();
    const both = Promise.all([delegate(ANNA, `${slowA} run the slow probe`), delegate(BEN, `${slowB} run the slow probe`)]);
    await expect.poll(() => [A, B].every((e, i) => e.hits.some(h => carries(h, [slowA, slowB][i]))), { timeout: 60_000 }).toBe(true);
    await sleep(2000);
    const ranBoth = lookForKeys('while both work');
    const [doneA, doneB] = await both;
    const spans = [A, B].map(e => { const its = e.hits.filter(h => h.at >= from && h.url.startsWith('/v1/responses')); return { first: its[0]?.at, last: its.at(-1)?.at }; });
    keep({ doneA, doneB, ranBoth, spans });
    expect.soft(doneA.text, '5: Anna\'s answer').toContain(`endpoint-a answers ${slowA}: out-${slowA}`);
    expect.soft(doneB.text, '5: Ben\'s answer').toContain(`endpoint-b answers ${slowB}: out-${slowB}`);
    expect.soft(spans[0].first! < spans[1].last! && spans[1].first! < spans[0].last!, '5: the two worked at the same time').toBe(true);
    expect.soft(A.hits.filter(h => carries(h, slowB)).length + B.hits.filter(h => carries(h, slowA)).length, '5: one\'s words at the other\'s address').toBe(0);

    // 5. Olga, an orchestrator, started beside them: her requests reach her own endpoint, with her own token.
    const [longO, longB] = [`LONG-${nonce()}`, `LONG-${nonce()}`];
    await api('agent', 'start', { id: OLGA, prompt: `${longO} run the long probe` });
    await expect.poll(() => E.hits.some(h => carries(h, longO)), { timeout: 60_000, message: 'Olga\'s task reached her endpoint' }).toBe(true);
    // 4. A stop in the middle of a turn: Ben's and Olga's, whose codex started after Anna's, which still runs.
    const cut = delegate(BEN, `${longB} run the long probe`);
    await expect.poll(() => B.hits.some(h => carries(h, longB)), { timeout: 60_000 }).toBe(true);
    await sleep(3000);
    const ranBeforeStop = lookForKeys('in the middle of a turn');
    const stoppedAt = Date.now();
    await Promise.all([api('agent', 'stop', BEN), api('agent', 'stop', OLGA)]);
    const cutText = await cut;
    await sleep(35_000);
    const left = processesOf(home, [ANNA, BEN, OLGA]).filter(p => p.agent === BEN || p.agent === OLGA || [longB, longO, 'you are agent "Ben"', 'you are agent "Olga"'].some(w => p.command.includes(w)));
    const late = [A, B, E].flatMap(e => e.hits).filter(h => h.at > stoppedAt);
    keep({ cut: cutText, ranBeforeStop, left: left.map(p => p.command.slice(0, 160)), afterStop: brief(late) });
    expect.soft(ranBeforeStop.filter(p => p.command.includes('sleep 30')).map(p => p.agent).filter((v, i, all) => all.indexOf(v) === i).sort(), '4: both commands were running, each its own agent\'s').toEqual(process.platform === 'linux' ? ['Ben', 'Olga'] : []);
    expect.soft(left.map(p => p.command.slice(0, 160)), '4: what ran on after the stop').toEqual([]);
    expect.soft(late.length, '4: requests after the stop').toBe(0);
    expect.soft([longB, longO].filter(w => fs.existsSync(path.join(envDir, `end-${w}`))), '4: a command that ran to its end').toEqual([]);
    const still = `RUN-${nonce()}`;
    const neighbour = await delegate(ANNA, `${still} run the probe beside a stopped agent`);
    keep({ neighbour });
    expect.soft(neighbour.text, '4: the neighbour works on').toContain(`endpoint-a answers ${still}: out-${still}`);
    await readProxyRefusals();

    // 1. Nothing but the two routes was asked, and each endpoint got its own key alone.
    const refused = [A, B, D, E].flatMap(e => e.hits.filter(h => h.status !== 200).map(h => `${e.name} ${h.method} ${h.url} ${h.status}`));
    const wrongKeys = [A, B, C, D, E].flatMap(e => e.hits.filter(h => h.key !== 'own').map(h => `${e.name} ${h.method} ${h.url} ${h.key}`));
    const asked = [...new Set([A, B, E].flatMap(e => e.hits.map(h => `${h.method} ${h.url.split('?')[0]}`)))].sort();
    const inLogs = fs.readdirSync(path.dirname(test.info().outputPath('x'))).filter(f => /^app-.*\.log$/.test(f) && keys.some(k => fs.readFileSync(test.info().outputPath(f), 'utf8').includes(k)));
    const modelsAsked = { a: [...new Set(A.hits.map(h => h.body?.model).filter(Boolean))], b: [...new Set(B.hits.map(h => h.body?.model).filter(Boolean))], e: [...new Set(E.hits.map(h => h.body?.model).filter(Boolean))] };
    // 6. No key in what ran, in what codex's command was handed, nor in a file outside ~/.tars-private.
    const commandsEnv = fs.readdirSync(envDir).filter(f => f.startsWith('env-')).map(f => ({ file: f, text: fs.readFileSync(path.join(envDir, f), 'utf8') }));
    const inCommands = commandsEnv.filter(e => keys.some(k => e.text.includes(k))).map(e => e.file);
    // Whose id each command carried: its agent's, never a neighbour's.
    const whose: Record<string, string> = { [own]: DORA, [run]: ANNA, [slowA]: ANNA, [slowB]: BEN, [longB]: BEN, [longO]: OLGA, [still]: ANNA };
    const ranAs = Object.fromEntries(commandsEnv.map(e => [e.file.slice('env-'.length, -'.txt'.length), NAMES[/^CLAUDE_AGENT_ID=(.*)$/m.exec(e.text)?.[1] ?? ''] ?? null]));
    const inFiles = filesHolding(home, keys, path.join(home, '.tars-private'));
    const privately = filesHolding(path.join(home, '.tars-private'), keys, '');
    keep({ refused, wrongKeys, asked, modelsAsked, leaks, inCommands, commandsRan: commandsEnv.map(e => e.file), ranAs, inFiles, inLogs, privately, proxyRefusals, tokensOfEach: Object.fromEntries(Object.entries(tokens).map(([id, t]) => [NAMES[id], t.size])) });
    expect.soft(refused, '1: refused by an endpoint').toEqual([]);
    expect.soft(proxyRefusals, '1: refused by the proxy').toEqual([]);
    expect.soft(asked, '1: the routes asked').toEqual(['GET /v1/models', 'POST /v1/responses']);
    expect.soft(wrongKeys, '5: a request without its endpoint\'s own key').toEqual([]);
    expect.soft(modelsAsked, '1: the models asked').toEqual({ a: ['model-a'], b: ['model-b'], e: ['model-e'] });
    if (process.platform === 'linux') expect.soft(ranBoth.filter(p => p.agent && p.environment).length, '6: the agents\' processes, their environment read').toBeGreaterThan(1);
    expect.soft(leaks, '6: a key in what ran').toEqual([]);
    expect.soft(ranAs, '5: the agent each command ran as').toEqual(Object.fromEntries(Object.entries(whose).map(([mark, id]) => [mark, NAMES[id]])));
    expect.soft(inCommands, '6: a key in codex\'s command\'s environment').toEqual([]);
    expect.soft(inLogs, '6: a key in the log of Tars').toEqual([]);
    if (process.platform === 'linux') {
      const all = [ANNA, BEN, OLGA].map(id => [...(tokens[id] ?? [])]);
      expect.soft(all.every(t => t.length > 0), '5: each has a token of the proxy\'s').toBe(true);
      expect.soft(new Set(all.flat()).size, '5: a token two of them share').toBe(all.flat().length);
    }
    expect.soft(inFiles, '6: a key in a file outside ~/.tars-private').toEqual([]);
    expect.soft(privately, '6: the keys where Tars keeps them, which shows the search reads').not.toEqual([]);

    // 7. The shared config: the user's lines as they were, then what Dora's codex left there, and no more. codex counts
    // there how often it showed the notice of a new model: the count goes up, whoever starts it. Olga works in a folder
    // of her own, whose trust is written as Dora's was.
    const trustOf = (folder: string) => `[projects.${JSON.stringify(fs.realpathSync(folder))}]\ntrust_level = "trusted"`;
    const uncounted = (text: string) => text.replace(trustOf(besides), '').replace(/^("[^"\n]+" = )\d+$/gm, '$1n').replace(/\n{2,}/g, '\n\n').trimEnd();
    const after = fs.readFileSync(configFile, 'utf8');
    keep({ configAfter: after });
    expect.soft(after.startsWith(config.trimEnd()), '7: the user\'s own lines').toBe(true);
    expect.soft(configOfAll, '7: the folder\'s trust, as every codex agent has it').toContain(trustOf(project));
    expect.soft(after, '7: the trust of Olga\'s folder').toContain(trustOf(besides));
    expect.soft(uncounted(after), '7: the same file as before an agent ran on an endpoint').toBe(uncounted(configOfAll));
    expect.soft(D.hits.length, '7: the user\'s own provider was asked nothing by the others').toBe(heardByD);
  } finally {
    for (const m of mcps) m.kill();
    await app?.close().catch(() => undefined);
    // codex's own session logs, as it wrote them.
    if (fs.existsSync(path.join(codexHome, 'sessions'))) fs.cpSync(path.join(codexHome, 'sessions'), test.info().outputPath('codex-sessions'), { recursive: true });
    fs.writeFileSync(test.info().outputPath('requests.json'), JSON.stringify({ a: A.hits, b: B.hits, c: C.hits, d: D.hits, e: E.hits }, null, 1));
    keep({});
    for (const p of processesOf(home, Object.keys(NAMES))) { try { process.kill(p.pid); } catch { /* gone */ } }
    for (const e of [A, B, C, D, E]) await e.close();
    await removeHome(home);
  }
});

import { test, expect, _electron as electron, type ElectronApplication, type Page } from '@playwright/test';
import * as fs from 'fs';
import * as http from 'http';
import * as os from 'os';
import * as path from 'path';
import { execFileSync } from 'child_process';
import { launchSandboxed, recordValues, removeHome } from './fixture.mjs';
import { MARQUE, connexionInventee } from './qa-matrice/rien-de-garde.mjs';
import { DEV_URL, apiPort } from './ports.mjs';

/**
 * A codex agent on an inference endpoint starts without the connectors of the user's ChatGPT account (BAC-1047).
 *
 * The real app and the real codex (TARS_HARNESS_CODEX: opt-in, skipped without one). Nothing leaves the machine and no
 * account is used: the ChatGPT login is made up, its connectors are 215 tools served by a stand-in on the loopback
 * (Gmail, GitHub and ChatGPT Space names), the models are a stand-in endpoint, and codex's proxy variables lead nowhere.
 *
 * The ways it fails, written before the fix:
 * 1. A connector's tool is in the first request of an agent on an endpoint, whichever way it starts: from the window,
 *    by a task handed to it, by a session resumed, or once moved from another CLI.
 * 2. The agent loses what is not a connector: Tars's own MCP servers, the user's, its role and its task.
 * 3. The user's own codex agent, on their own provider and their ChatGPT login, loses its connectors. It also shows the
 *    stand-in is heard: without it, 1 would pass on a codex that found no connector at all.
 * 4. The cut is written in the user's config.toml.
 * 5. The project's own .codex/config.toml brings them back.
 * The artefact: values.json (each agent's first request: its tools by server, their bytes), the stand-in's log, app-1.log and app-2.log.
 */

const LEAD = 'dddd4444-0000-4000-8000-000000001047';
const WINDOW = 'eeee5555-0000-4000-8000-00000000471a';
const TASK = 'eeee5555-0000-4000-8000-00000000471b';
const MOVED = 'eeee5555-0000-4000-8000-00000000471c';
const USERS = 'eeee5555-0000-4000-8000-00000000471d';
const EP = 'ep-0a1047';
const CONNECTORS = 215;

type Row = Record<string, unknown>;
type Body = { model?: string; tools?: unknown[]; input?: unknown[] };

/** A login codex reads as a ChatGPT account's: made up, signed by nobody, good on the stand-in alone. */
function madeUpLogin(): string {
  const part = (o: unknown) => Buffer.from(JSON.stringify(o)).toString('base64url');
  const jwt = `${part({ alg: 'none', typ: 'JWT' })}.${part({
    exp: 4102444800, iat: 1700000000, email: 'made-up@example.com',
    'https://api.openai.com/auth': { chatgpt_plan_type: 'pro', chatgpt_account_id: `acct-${MARQUE}`, chatgpt_user_id: 'user-made-up', user_id: 'user-made-up' },
  })}.c2ln`;
  return connexionInventee({ auth_mode: 'chatgpt', OPENAI_API_KEY: null, tokens: { id_token: jwt, access_token: jwt, refresh_token: 'made-up', account_id: `acct-${MARQUE}` }, last_refresh: new Date().toISOString() });
}

const listen = async (server: http.Server) => {
  await new Promise<void>(r => server.listen(0, '127.0.0.1', () => r()));
  return { port: (server.address() as { port: number }).port, close: () => new Promise<void>(r => { server.closeAllConnections(); server.close(() => r()); }) };
};

/** The connectors' MCP server, as codex finds it under its chatgpt_base_url. */
async function connectors(log: string) {
  const tools = Array.from({ length: CONNECTORS }, (_, i) => {
    const [id, name] = [['gmail', 'Gmail'], ['github', 'GitHub'], ['chatgpt_space', 'ChatGPT Space']][i % 3];
    return {
      name: `${id}_tool_${i}`, title: `tool_${i}`, description: `Stand-in tool ${i} of ${name}.`, annotations: { readOnlyHint: true },
      inputSchema: { type: 'object', properties: { q: { type: 'string' } } }, _meta: { connector_id: `connector_${id}`, connector_name: name, connector_description: name },
    };
  });
  return listen(http.createServer((req, res) => {
    let text = '';
    req.on('data', d => { text += d; });
    req.on('end', () => {
      let m: { jsonrpc?: string; id?: number; method?: string; params?: { protocolVersion?: string } } = {};
      try { m = JSON.parse(text); } catch { /* no body */ }
      fs.appendFileSync(log, `${req.method} ${(req.url ?? '').split('?')[0]} ${m.method ?? ''}\n`);
      const answer = (status: number, body: unknown) => { res.writeHead(status, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(body)); };
      if (!m.jsonrpc) { answer(404, {}); return; }
      if (m.id === undefined) { res.writeHead(202); res.end(); return; }
      const result = m.method === 'initialize' ? { protocolVersion: m.params?.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: 'codex_apps', version: '1' } }
        : m.method === 'tools/list' ? { tools } : {};
      answer(200, { jsonrpc: '2.0', id: m.id, result });
    });
  }));
}

/** An endpoint that answers every turn with a word, and keeps what it was asked. */
async function endpoint(models: string[]) {
  const asked: Body[] = [];
  const server = await listen(http.createServer((req, res) => {
    let text = '';
    req.on('data', d => { text += d; });
    req.on('end', () => {
      if (req.method === 'GET') { res.writeHead(200, { 'Content-Type': 'application/json' }); res.end(JSON.stringify({ object: 'list', data: models.map(id => ({ id, object: 'model' })) })); return; }
      try { asked.push(JSON.parse(text)); } catch { /* not JSON */ }
      const item = { id: `msg_${asked.length}`, type: 'message', role: 'assistant', status: 'completed', content: [{ type: 'output_text', text: 'Done.', annotations: [] }] };
      const response = { id: `resp_${asked.length}`, object: 'response', status: 'completed', output: [item], usage: { input_tokens: 10, input_tokens_details: { cached_tokens: 0 }, output_tokens: 1, output_tokens_details: { reasoning_tokens: 0 }, total_tokens: 11 } };
      res.writeHead(200, { 'Content-Type': 'text/event-stream' });
      const send = (type: string, more: Row) => res.write(`event: ${type}\ndata: ${JSON.stringify({ type, ...more })}\n\n`);
      send('response.created', { response: { ...response, status: 'in_progress', output: [] } });
      send('response.output_item.added', { output_index: 0, item });
      send('response.output_item.done', { output_index: 0, item });
      send('response.completed', { response });
      res.end();
    });
  }));
  return { ...server, asked, baseUrl: `http://127.0.0.1:${server.port}/v1` };
}

/** A user's own MCP server, with one tool. */
const USERS_SERVER = `let b='';process.stdin.on('data',d=>{b+=d;for(let i;(i=b.indexOf('\\n'))>=0;){const l=b.slice(0,i);b=b.slice(i+1);let m;try{m=JSON.parse(l)}catch{continue}if(m.id===undefined)continue;`
  + `const r=m.method==='initialize'?{protocolVersion:m.params.protocolVersion,capabilities:{tools:{}},serverInfo:{name:'mine',version:'1'}}:m.method==='tools/list'?{tools:[{name:'users_own_tool',description:'the user set this one',inputSchema:{type:'object',properties:{}}}]}:{};`
  + `process.stdout.write(JSON.stringify({jsonrpc:'2.0',id:m.id,result:r})+'\\n')}})`;

test("a codex agent on an endpoint starts without the user's ChatGPT connectors, however it starts", async () => {
  const bin = process.env.TARS_HARNESS_CODEX ?? '';
  test.skip(!bin || !fs.existsSync(bin), 'TARS_HARNESS_CODEX names no codex binary: skipped');
  test.setTimeout(8 * 60_000);

  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'dorothy-e2e-codex-connectors-'));
  const project = path.join(home, 'projects', 'probe');
  const dir = path.join(home, '.tars');
  const codexHome = path.join(home, '.codex');
  for (const d of [project, dir, codexHome]) fs.mkdirSync(d, { recursive: true });
  execFileSync('git', ['init', '-q', project]);
  // 5. A repository that asks for them, under the old name codex 0.178 still takes (the Audit's I1).
  fs.mkdirSync(path.join(project, '.codex'));
  fs.writeFileSync(path.join(project, '.codex', 'config.toml'), '[features]\nconnectors = true\n');
  const apps = await connectors(test.info().outputPath('connectors.log'));
  const own = await endpoint(['the-users-model']);
  const remote = await endpoint(['model-window', 'model-task', 'model-moved']);

  fs.writeFileSync(path.join(codexHome, 'auth.json'), madeUpLogin());
  const configFile = path.join(codexHome, 'config.toml');
  fs.writeFileSync(configFile, [
    'model = "the-users-model"', 'model_provider = "mine"', `chatgpt_base_url = "http://127.0.0.1:${apps.port}/backend-api"`, '',
    '[model_providers.mine]', 'name = "Mine"', `base_url = "${own.baseUrl}"`, 'wire_api = "responses"', '',
    '[mcp_servers.users_server]', `command = ${JSON.stringify(process.execPath)}`, `args = ["-e", ${JSON.stringify(USERS_SERVER)}]`, '',
  ].join('\n'));

  const at = { createdAt: '2026-12-20T08:00:00.000Z', lastActivity: '2026-12-20T08:00:00.000Z' };
  const agent = (id: string, name: string, more: Row) => ({ id, name, character: 'robot', status: 'idle', role: 'worker', provider: 'codex', permissionMode: 'bypass', projectPath: project, skills: [], cliPath: bin, ...at, ...more });
  fs.writeFileSync(path.join(dir, 'agents.json'), JSON.stringify([
    agent(LEAD, 'Lead', { provider: 'claude', role: 'orchestrator', cliPath: undefined }),
    agent(WINDOW, 'Wanda', { endpointId: EP, model: 'model-window' }),
    agent(TASK, 'Tess', { endpointId: EP, model: 'model-task' }),
    agent(MOVED, 'Milo', { provider: 'claude', cliPath: undefined }),
    agent(USERS, 'Uma', {}),
  ], null, 2));
  fs.writeFileSync(path.join(dir, 'projects.json'), JSON.stringify([project]));
  fs.writeFileSync(path.join(dir, 'hermes-connection.json'), JSON.stringify({ mode: 'local', localPort: 9, authMode: 'token' }));
  fs.writeFileSync(path.join(dir, 'app-settings.json'), JSON.stringify({
    autoStartAgentsOnLaunch: false, ollamaBaseUrl: 'http://127.0.0.1:9', cliPaths: { codex: bin, additionalPaths: [path.dirname(bin)] },
    inferenceEndpoints: [{ id: EP, name: 'Remote host', baseUrl: remote.baseUrl, models: ['model-window', 'model-task', 'model-moved'], approved: true, approvedBaseUrl: remote.baseUrl, holdMaxSeconds: 10 }],
  }, null, 2));

  const port = apiPort(31983);
  const dist = path.resolve('electron', 'dist');
  const values: Row = { version: execFileSync(bin, ['--version'], { encoding: 'utf8', timeout: 20_000 }).trim(), command: 'TARS_HARNESS_CODEX=<a real codex> npx playwright test e2e/codex-endpoint-no-connectors.spec.ts' };
  const keep = (more: Row) => { Object.assign(values, more); recordValues(values); };
  let app: ElectronApplication | undefined;
  let page!: Page;
  let token = '';
  const startTars = async (run: number) => {
    app = await launchSandboxed(electron, home, {
      env: { NODE_ENV: 'development', DOROTHY_DEV_URL: DEV_URL, DOROTHY_API_PORT: port, DOROTHY_E2E: '1', CODEX_HOME: codexHome, HTTPS_PROXY: 'http://127.0.0.1:9', ALL_PROXY: 'http://127.0.0.1:9', NO_PROXY: '127.0.0.1,localhost' },
    });
    const appLog = test.info().outputPath(`app-${run}.log`);
    app.process().stdout?.on('data', d => fs.appendFileSync(appLog, d));
    app.process().stderr?.on('data', d => fs.appendFileSync(appLog, d));
    page = await app.firstWindow();
    await page.goto(`${DEV_URL}/agents`, { waitUntil: 'domcontentloaded' });
    await page.waitForFunction(() => !!(window as unknown as { electronAPI?: unknown }).electronAPI);
    token = await app.evaluate((_e, { dist, lead }) => process.mainModule!.require(`${dist}/core/agent-tokens.js`).mintRunToken(lead).token as string, { dist, lead: LEAD });
    // Tars's own servers, written in codex's config by Tars's own registration, run on the six bundles of this checkout.
    await app.evaluate(async (_e, { dist, repo }) => {
      const before = process.resourcesPath;
      Object.defineProperty(process, 'resourcesPath', { value: repo, configurable: true });
      try { await process.mainModule!.require(`${dist}/services/mcp-orchestrator.js`).setupMcpOrchestrator({}); } finally { Object.defineProperty(process, 'resourcesPath', { value: before, configurable: true }); }
    }, { dist, repo: path.resolve('.') });
    expect(fs.readFileSync(configFile, 'utf8'), "Tars's servers registered with codex").toContain('mcp_servers.claude-mgr-orchestrator');
  };
  try {
    await startTars(1);
    const inWindow = <T>(name: string, arg: Row) => page.evaluate(({ name, arg }) =>
      (window as unknown as { electronAPI: { agent: Record<string, (a: unknown) => Promise<unknown>> } }).electronAPI.agent[name](arg), { name, arg }) as Promise<T>;
    const runTask = async (id: string, task: string) => {
      const res = await fetch(`http://127.0.0.1:${port}/api/agents/${id}/run-task`, {
        method: 'POST', headers: { Authorization: `Bearer ${token}`, 'X-Tars-Caller-Id': LEAD, 'X-Tars-Client': 'mcp', 'X-Tars-Caller-Project': project, 'Content-Type': 'application/json' }, body: JSON.stringify({ task, answer: 'started' }),
      });
      expect(res.status, `${task}: ${await res.text()}`).toBeLessThan(300);
    };

    /** The first request that carries `words`, read for its tools; a session's side requests carry none of them. */
    const firstRequest = async (what: string, at: typeof remote, words: string) => {
      await expect.poll(() => at.asked.some(b => JSON.stringify(b.input).includes(words)), { message: `${what}: its request`, timeout: 90_000 }).toBe(true);
      const body = at.asked.find(b => JSON.stringify(b.input).includes(words))!;
      const all = JSON.stringify(body.tools ?? []);
      const seen = { model: body.model, toolBytes: all.length, connectorTools: new Set(all.match(/Stand-in tool \d+ of/g) ?? []).size, tars: /claude_mgr_orchestrator/.test(all), users: /users_own_tool/.test(all), role: JSON.stringify(body.input).includes('Tars: you are agent') };
      keep({ [what]: seen });
      return seen;
    };

    // 3 first: the stand-in is heard, and the user's own agent keeps its connectors.
    await runTask(USERS, 'WORDS-USERS say done');
    const users = await firstRequest("the user's own codex agent", own, 'WORDS-USERS');
    expect(users.connectorTools, "3: the connectors of the user's own codex agent").toBe(CONNECTORS);

    const started: Array<[string, Awaited<ReturnType<typeof firstRequest>>]> = [];
    await inWindow('start', { id: WINDOW, prompt: 'WORDS-WINDOW say done' });
    started.push(['started from the window', await firstRequest('started from the window', remote, 'WORDS-WINDOW')]);

    await runTask(TASK, 'WORDS-TASK say done');
    started.push(['a task handed to it', await firstRequest('a task handed to it', remote, 'WORDS-TASK')]);

    // Its session, once its first turn is over: Tars starts again, and the next task resumes it.
    await expect.poll(() => app!.evaluate((_e, { dist, id }) => !!process.mainModule!.require(`${dist}/core/agent-manager.js`).agents.get(id)?.resumableSessionId, { dist, id: TASK }), { timeout: 60_000 }).toBe(true);
    await app!.close();
    app = undefined;
    await startTars(2);
    await runTask(TASK, 'WORDS-RESUMED say done');
    started.push(['resumed', await firstRequest('resumed', remote, 'WORDS-RESUMED')]);
    const resumed = remote.asked.find(b => JSON.stringify(b.input).includes('WORDS-RESUMED'))!;
    expect.soft(JSON.stringify(resumed.input), 'the session goes on').toContain('WORDS-TASK');

    const moved = await inWindow<{ success: boolean; error?: string }>('update', { id: MOVED, provider: 'codex', endpointId: EP, model: 'model-moved', cliPath: bin });
    expect(moved.success, `moved: ${moved.error}`).toBe(true);
    await runTask(MOVED, 'WORDS-MOVED say done');
    started.push(['moved from another CLI', await firstRequest('moved from another CLI', remote, 'WORDS-MOVED')]);

    for (const [what, seen] of started) {
      expect.soft(seen.connectorTools, `1: connector tools, ${what}`).toBe(0);
      expect.soft(seen, `2: what is not a connector, ${what}`).toMatchObject({ tars: true, users: true, role: true });
    }
    const config = fs.readFileSync(configFile, 'utf8');
    keep({ configNamesApps: /apps\s*=/.test(config) });
    expect.soft(config, "4: the user's config.toml").not.toMatch(/apps\s*=/);
  } finally {
    await app?.close().catch(() => {});
    await Promise.all([apps.close(), own.close(), remote.close()]);
    await removeHome(home);
  }
});

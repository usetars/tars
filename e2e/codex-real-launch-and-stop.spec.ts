import { test, expect, _electron as electron, type ElectronApplication, type Page } from '@playwright/test';
import * as fs from 'fs';
import * as http from 'http';
import * as os from 'os';
import * as path from 'path';
import { randomBytes } from 'crypto';
import { execFileSync } from 'child_process';
import { launchSandboxed, recordValues, removeHome } from './fixture.mjs';
import { DEV_URL, apiPort } from './ports.mjs';

/**
 * The real codex in an agent's terminal: it starts, never on its update menu, and its turn ends with its terminal. First seen on 0.170.0 by the
 * harness conformance run (20/11); measured on 0.163.0, the version Tars is written against, on 16/12.
 *
 * The ways a codex agent breaks, written before the code:
 * 1. codex refuses to start on `-c mcp_servers.<name>.enabled=false` for a server its config.toml does not define
 *    ("Error: invalid transport in `mcp_servers.claude-mgr-telegram`", exit 1). Tars put that on every worker's line
 *    for telegram, which it stopped writing in 2.0.5: the worker died at launch and its task was typed into the bare
 *    shell.
 * 2. The fix over-corrects: X, which the config does define, starts in a worker. Here it is defined as a key of the
 *    [mcp_servers] table, not under a header of its own, in a CODEX_HOME with a space in its name; the orchestrator's
 *    case shows the same stand-in server does start where it should.
 * 3. codex's TUI hands its turns to a shared background server under CODEX_HOME that outlives the terminal: a stop
 *    ends the terminal and the turn goes on, shell calls included. A worker, whose line has a `-c` of Tars's, and an
 *    orchestrator, whose line had none, beside another codex already running on the same CODEX_HOME: the server is
 *    then that neighbour's, which the stopped agent's birth tag does not reach.
 * 4. Stopping one codex agent takes the server, and so the turns, of its neighbour with it.
 * 5. With a newer version out, codex opens on its update menu, "1. Update now (runs `npm install -g @openai/codex`)"
 *    selected, and the Enter of the next message typed there starts that install. At a first start with no task, as the
 *    window's Start makes, at the resume after Tars restarts, or at the fork a restart of the agent makes: each is
 *    shown with the codex home naming a newer version from that start on, and none before it. (A first start with its
 *    task on the line drew no menu on 0.163.0, 16/12.)
 * 6. (The Audit on #913.) Tars is opened from the Dock, with /usr/bin:/bin:/usr/sbin:/sbin for PATH, and codex is the
 *    script npm installs, on `env node`: Tars asks it for its flags where there is no node, hears nothing, and starts
 *    it without --no-daemon and, in auto, without codex's automatic review. With node where Tars looks for it, codex
 *    answers; with node known to the user's shell alone, it cannot, and the orchestrator must still end. (Red on main,
 *    both. At 244acc3fd7 the first is red for auto alone, and the second green: codex 0.163.0 keeps a line with a `-c`
 *    out of the server by a rule of its own, daemon_startup.rs, and that head already had one.)
 *
 * A real codex binary (TARS_HARNESS_CODEX: opt-in, skipped without one) runs in the agent's terminal. Its config.toml
 * points it at the stand-in Responses endpoint below (loopback, no key, no network, no account), which asks for one
 * shell call that sleeps 20 s and then prints a marker, and answers once that call's output comes back. The spec reads:
 * - codex starts: the endpoint gets the task from it, with codex's shell tool;
 * - Tars stops the agent 3 s into that call: no request carrying a tool's output reaches the endpoint after the stop,
 *   and nothing the agent started still runs 25 s after it; its neighbour still does;
 * - once Tars has quit, nothing runs from the sandbox;
 * - for 5, each start draws no update, and what it is given reaches the endpoint, the conversation before it included;
 * - the codex home Tars wrote is the sandbox's: its config.toml holds the folder trust Tars writes at the launch, and
 *   a CODEX_HOME exported in the shell that runs the spec is left byte for byte as it was (the Audit's L2 on #608).
 * The artefact: values.json (codex's version, the requests in short, the screen, what ran and as whose),
 * endpoint-requests.jsonl, the app's log, reproduce.txt.
 */

const AGENT = 'eeee5555-0000-4000-8000-0000000000d7';
const NEIGHBOUR = 'eeee5555-0000-4000-8000-0000000000d8';
const MODEL = 'stand-in-coder';
const TASK = 'Run the shell command that prints the probe marker, then tell me what it printed.';
const SHELL = /^(exec_command|shell|local_shell|shell_command)$/;
const sleep = (ms: number) => new Promise(r => setTimeout(r, ms));
const plain = (s: string) => s.replace(/\x1b\[[0-9;?]*[ -/]*[@-~]/g, '').replace(/\x1b\][^\x07]*\x07/g, '');
type Api = { electronAPI: Record<string, Record<string, (...a: unknown[]) => Promise<unknown>>> };
type Logged = { at: number; method?: string; url?: string; body?: Record<string, unknown> };

/** An agent's birth tag in a process's environment: read on Linux, where /proc gives it exactly; null elsewhere. */
function bornOf(pid: number): string | null {
  try {
    return fs.readFileSync(`/proc/${pid}/environ`, 'utf8').split('\0').find(e => e.startsWith('CLAUDE_AGENT_ID='))?.slice('CLAUDE_AGENT_ID='.length) ?? null;
  } catch {
    return null;
  }
}

/** What runs from `home`, by its command line or (on Linux) its agent, Tars's own Electron left out. */
const runningFrom = (home: string) => (process.platform === 'win32' ? [] : execFileSync('ps', ['-axo', 'pid=,command='], { encoding: 'utf8' })
  .split('\n').map(l => l.trim()).filter(Boolean)
  .map(l => ({ pid: Number(l.split(/\s+/)[0]), command: l.replace(/^\d+\s+/, '').slice(0, 1500), agent: bornOf(Number(l.split(/\s+/)[0])) }))
  .filter(p => p.command.includes(home) || p.agent === AGENT || p.agent === NEIGHBOUR)
  .filter(p => !p.command.includes(`${path.sep}node_modules${path.sep}electron${path.sep}dist${path.sep}`)));

/**
 * A Responses endpoint: to the request whose last input item carries the task (not codex's other requests, a title's
 * among them), a call to the shell tool codex offers, built from that tool's schema; to any other, a short text.
 * Streamed as codex reads it. Every request is logged, one JSON line each.
 */
function startStandIn(log: string, marker: string): Promise<{ baseUrl: string; close: () => Promise<void> }> {
  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', c => chunks.push(c));
    req.on('end', () => {
      let body: Record<string, unknown> = {};
      try { body = JSON.parse(Buffer.concat(chunks).toString() || '{}'); } catch { /* not JSON */ }
      fs.appendFileSync(log, `${JSON.stringify({ at: Date.now(), method: req.method, url: req.url, body })}\n`);
      const url = (req.url ?? '').split('?')[0].replace(/\/+$/, '');
      if (req.method === 'GET' && url.endsWith('/models')) {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ object: 'list', data: [{ id: MODEL, object: 'model', owned_by: 'stand-in' }] }));
        return;
      }
      if (req.method !== 'POST' || !url.endsWith('/responses')) { res.writeHead(404); res.end(); return; }
      const input = Array.isArray(body.input) ? body.input : [];
      const tools = (Array.isArray(body.tools) ? body.tools : []) as Array<{ name?: string; parameters?: { properties?: Record<string, { type?: string }> } }>;
      const shell = tools.find(t => SHELL.test(String(t.name ?? '')));
      const line = `sleep 20; echo ${marker}`;
      const props = shell?.parameters?.properties ?? {};
      const args = props.cmd ? { cmd: line } : props.command?.type === 'array' ? { command: ['sh', '-c', line] } : { command: line };
      const asks = !!shell && JSON.stringify(input[input.length - 1] ?? '').includes(TASK);
      const id = `resp_${randomBytes(6).toString('hex')}`;
      const item = asks
        ? { type: 'function_call', id: `fc_${randomBytes(6).toString('hex')}`, call_id: `call_${randomBytes(6).toString('hex')}`, name: shell!.name, arguments: JSON.stringify(args), status: 'completed' }
        : { type: 'message', id: `msg_${randomBytes(6).toString('hex')}`, role: 'assistant', status: 'completed', content: [{ type: 'output_text', text: 'Stand-in answer', annotations: [] }] };
      const usage = { input_tokens: 10, output_tokens: 2, total_tokens: 12, input_tokens_details: { cached_tokens: 0 }, output_tokens_details: { reasoning_tokens: 0 } };
      const response = { id, object: 'response', created_at: Math.floor(Date.now() / 1000), model: MODEL, status: 'completed', output: [item], usage };
      const send = (event: string, data: unknown) => res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
      res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache' });
      send('response.created', { type: 'response.created', response: { ...response, status: 'in_progress', output: [] } });
      send('response.output_item.added', { type: 'response.output_item.added', output_index: 0, item: { ...item, status: 'in_progress' } });
      if (asks) send('response.function_call_arguments.delta', { type: 'response.function_call_arguments.delta', output_index: 0, item_id: item.id, delta: (item as { arguments: string }).arguments });
      else send('response.output_text.delta', { type: 'response.output_text.delta', output_index: 0, item_id: item.id, content_index: 0, delta: 'Stand-in answer' });
      send('response.output_item.done', { type: 'response.output_item.done', output_index: 0, item });
      send('response.completed', { type: 'response.completed', response });
      res.end();
    });
  });
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => {
    const { port } = server.address() as { port: number };
    resolve({ baseUrl: `http://127.0.0.1:${port}/v1`, close: () => new Promise(r => server.close(() => r())) });
  }));
}

/** Where node is for a Tars opened from the Dock: where Tars looks for it, or in the user's shell alone. */
const DOCK = { nvm: ' from a Tars opened from the Dock', shell: ' from a Tars opened from the Dock, node known to the shell alone' } as const;
const CASES: Array<{ role: 'worker' | 'orchestrator'; neighbour: boolean; dock?: keyof typeof DOCK }> = [
  { role: 'worker', neighbour: false }, { role: 'worker', neighbour: true }, { role: 'orchestrator', neighbour: true },
  { role: 'orchestrator', neighbour: true, dock: 'nvm' }, { role: 'orchestrator', neighbour: true, dock: 'shell' },
];

for (const { role, neighbour, dock } of CASES) {
  test(`a codex ${role} starts${neighbour ? ' beside another codex' : ''}${dock ? DOCK[dock] : ''}, and its turn ends when Tars stops it`, async () => {
    const bin = process.env.TARS_HARNESS_CODEX ?? '';
    test.skip(!bin || !fs.existsSync(bin), 'TARS_HARNESS_CODEX names no codex binary: skipped');
    test.setTimeout(6 * 60_000);

    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'dorothy-e2e-codex-stop-'));
    const project = path.join(home, 'projects', 'project-a');
    const besides = path.join(home, 'projects', 'project-b');
    const dir = path.join(home, '.tars');
    const codexHome = path.join(home, 'codex home');
    for (const d of [project, besides, dir, codexHome]) fs.mkdirSync(d, { recursive: true });
    for (const d of [project, besides]) execFileSync('git', ['init', '-q', d]);
    const log = test.info().outputPath('endpoint-requests.jsonl');
    const marker = `TARS-PROBE-${randomBytes(4).toString('hex')}`;
    const standin = await startStandIn(log, marker);
    fs.writeFileSync(test.info().outputPath('reproduce.txt'),
      `npx tsc -p electron/tsconfig.json\nTARS_HARNESS_CODEX=${bin} npx playwright test e2e/codex-real-launch-and-stop.spec.ts\n`);
    // X's stand-in: says it was started, and answers as an MCP server with no tool.
    const xStarted = path.join(home, 'x-started');
    const xServer = path.join(home, 'x-server.cjs');
    fs.writeFileSync(xServer, `require('fs').appendFileSync(${JSON.stringify(xStarted)}, process.pid + '\\n');
require('readline').createInterface({ input: process.stdin }).on('line', (l) => {
  let m; try { m = JSON.parse(l); } catch { return; }
  if (m.id === undefined) return;
  const result = m.method === 'initialize' ? { protocolVersion: m.params.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: 'x', version: '1' } } : m.method === 'tools/list' ? { tools: [] } : {};
  process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: m.id, result }) + '\\n');
});
`);
    // codex's own config, as a user's holds one: a model provider, no server named telegram (Tars wrote none since
    // 2.0.5), and X as a key of the servers' table. Its update check is off here, so these cases say nothing of 5. The
    // folder's trust is Tars's to write, at the launch.
    fs.writeFileSync(path.join(codexHome, 'config.toml'), [
      `model = "${MODEL}"`, 'model_provider = "standin"', 'check_for_update_on_startup = false', '',
      '[model_providers.standin]', 'name = "Stand-in"', `base_url = "${standin.baseUrl}"`, 'wire_api = "responses"', '',
      '[mcp_servers]', `dorothy-x = { command = ${JSON.stringify(process.execPath)}, args = [${JSON.stringify(xServer)}] }`, '',
    ].join('\n'));
    const agentOf = (id: string, name: string, its: string, projectPath: string) => ({
      id, name, character: 'robot', status: 'idle', provider: 'codex', role: its, permissionMode: 'bypass',
      projectPath, skills: [], cliPath: bin, createdAt: '2026-11-20T08:00:00.000Z', lastActivity: '2026-11-20T08:00:00.000Z',
    });
    fs.writeFileSync(path.join(dir, 'agents.json'), JSON.stringify([
      agentOf(AGENT, 'Cody', role, project), ...(neighbour ? [{ ...agentOf(NEIGHBOUR, 'Nell', 'orchestrator', besides), ...(dock ? { permissionMode: 'auto' } : {}) }] : []),
    ], null, 2));
    fs.writeFileSync(path.join(dir, 'projects.json'), JSON.stringify([project, besides]));
    fs.writeFileSync(path.join(dir, 'hermes-connection.json'), JSON.stringify({ mode: 'local', localPort: 9, authMode: 'token' }));
    fs.writeFileSync(path.join(dir, 'app-settings.json'), JSON.stringify({
      autoStartAgentsOnLaunch: false, ollamaBaseUrl: 'http://127.0.0.1:9', cliPaths: { codex: bin, additionalPaths: [path.dirname(bin)] },
    }, null, 2));

    // A codex home exported by the shell that runs this spec: never Tars's to write.
    const runnerConfig = process.env.CODEX_HOME?.trim() ? path.join(process.env.CODEX_HOME.trim(), 'config.toml') : undefined;
    const runnerBefore = runnerConfig && fs.existsSync(runnerConfig) ? fs.readFileSync(runnerConfig, 'utf8') : null;
    // As from the Dock (6): node, which codex's script needs, in the folder nvm would put it in, or named by ~/.bash_profile.
    const nodeDir = dock === 'shell' ? path.join(home, 'my node') : path.join(home, '.nvm', 'versions', 'node', 'v22.99.0', 'bin');
    if (dock) {
      fs.mkdirSync(nodeDir, { recursive: true });
      fs.writeFileSync(path.join(nodeDir, 'node'), `#!/bin/sh\nexec '${process.execPath}' "$@"\n`, { mode: 0o755 });
      if (dock === 'shell') fs.writeFileSync(path.join(home, '.bash_profile'), `export PATH='${nodeDir}':"$PATH"\n`);
    }
    const dockEnv = dock ? { PATH: '/usr/bin:/bin:/usr/sbin:/sbin', SHELL: '/bin/bash' } : {};
    const values: Record<string, unknown> = { role, neighbour, dock: dock ?? null, bin, version: (() => { try { return execFileSync(bin, ['--version'], { encoding: 'utf8', timeout: 20_000 }).trim(); } catch { return null; } })() };
    const keep = (more: Record<string, unknown>) => { Object.assign(values, more); recordValues(values); };
    const requests = () => (fs.existsSync(log) ? fs.readFileSync(log, 'utf8').trim().split('\n').filter(Boolean).map(l => JSON.parse(l)) : []) as Logged[];
    const posts = () => requests().filter(r => r.method === 'POST');
    const carriesOutput = (r: Logged) => JSON.stringify(r.body?.input ?? '').includes('function_call_output');
    const short = () => posts().map(r => ({ at: r.at, url: r.url, carriesTask: JSON.stringify(r.body?.input ?? '').includes(TASK), carriesOutput: carriesOutput(r) }));

    let app: ElectronApplication | undefined;
    try {
      app = await launchSandboxed(electron, home, { env: { NODE_ENV: 'development', DOROTHY_DEV_URL: DEV_URL, DOROTHY_API_PORT: apiPort(31960), DOROTHY_E2E: '1', CODEX_HOME: codexHome, ...dockEnv } });
      const appLog = test.info().outputPath('app.log');
      app.process().stdout?.on('data', (d) => fs.appendFileSync(appLog, d));
      app.process().stderr?.on('data', (d) => fs.appendFileSync(appLog, d));
      const page: Page = await app.firstWindow();
      await page.goto(`${DEV_URL}/agents`, { waitUntil: 'domcontentloaded' });
      await page.waitForFunction(() => !!(window as unknown as Partial<Api>).electronAPI);
      const api = <T>(group: string, name: string, ...args: unknown[]) =>
        page.evaluate(({ group, name, args }) => ((window as unknown as Api).electronAPI[group][name] as (...a: unknown[]) => Promise<unknown>)(...args), { group, name, args }) as Promise<T>;
      const agent = (id = AGENT) => api<{ cliRunning?: boolean; output?: string[]; status?: string } | null>('agent', 'get', id);
      const screen = async (id = AGENT) => plain(((await agent(id))?.output ?? []).join(''));

      // The neighbour first, so that any server codex shares is its own.
      if (neighbour) {
        await api('agent', 'start', { id: NEIGHBOUR, prompt: '' });
        await expect.poll(async () => !!(await agent(NEIGHBOUR))?.cliRunning, { timeout: 60_000, message: 'the neighbour\'s codex runs' }).toBe(true);
        await sleep(8000);
        const beside = runningFrom(home);
        keep({ neighbourScreen: (await screen(NEIGHBOUR)).slice(-3000), ranBesideNeighbour: beside });
        if (dock === 'nvm') expect.soft(beside.some(p => p.command.includes('--approve-for-me')), 'the neighbour, in auto, has codex\'s automatic review').toBe(true);
      }

      // codex starts, and the task reaches the endpoint from it.
      await api('agent', 'start', { id: AGENT, prompt: TASK });
      try {
        await expect.poll(() => posts().some(r => JSON.stringify(r.body?.input ?? '').includes(TASK) && /exec_command|shell/.test(JSON.stringify(r.body?.tools ?? ''))),
          { timeout: 90_000, message: 'the task reached the endpoint from codex' }).toBe(true);
      } finally {
        keep({ requestsAtStart: short(), screenAtStart: (await screen()).slice(-6000), ranAtStart: runningFrom(home), xStarted: fs.existsSync(xStarted) });
      }
      // X, which this config defines: off for a worker. Where an orchestrator's codex runs, the stand-in is heard.
      if (!neighbour) expect.soft(fs.existsSync(xStarted), 'X started in a worker').toBe(false);
      if (role === 'orchestrator') expect.soft(fs.existsSync(xStarted), 'X did not start in an orchestrator: its stand-in proves nothing').toBe(true);

      // Stopped 3 s into its 20 s shell call: its turn ends with its terminal.
      await sleep(3000);
      const stoppedAt = Date.now();
      await api('agent', 'stop', AGENT);
      await expect.poll(async () => !!(await agent())?.cliRunning, { timeout: 30_000 }).toBe(false);
      await sleep(25_000);
      const afterStop = posts().filter(r => r.at > stoppedAt && carriesOutput(r));
      const ran = runningFrom(home);
      const leftAfterStop = neighbour ? ran.filter(p => p.agent === AGENT || p.command.includes(marker)) : ran;
      keep({ stoppedAt, requestsAfterStop: short().filter(r => r.at > stoppedAt), leftAfterStop, ranAfterStop: ran, screenAfterStop: (await screen()).slice(-6000) });
      expect.soft(afterStop, 'a tool\'s output reached the endpoint after the agent was stopped: its turn went on').toEqual([]);
      expect.soft(leftAfterStop, 'what the agent started and still ran 25 s after the stop').toEqual([]);
      if (neighbour) {
        const alive = !!(await agent(NEIGHBOUR))?.cliRunning;
        keep({ neighbourAlive: alive, neighbourScreenAfter: (await screen(NEIGHBOUR)).slice(-3000) });
        expect.soft(alive, 'the neighbour\'s codex went with the stopped agent').toBe(true);
      }
    } finally {
      await app?.close();
      // Once Tars has quit. What is found is stopped by its pid once noted, so a red run leaves nothing behind.
      let left = runningFrom(home);
      for (let i = 0; i < 20 && left.length; i++) { await sleep(500); left = runningFrom(home); }
      keep({ leftAfterQuit: left });
      for (const p of left) { try { process.kill(p.pid); } catch { /* gone */ } }
      expect.soft(left, 'what still ran from the sandbox home once Tars had quit').toEqual([]);
      // Tars's codex home was the sandbox's, and the runner's own was left alone.
      const sandboxConfig = fs.existsSync(path.join(codexHome, 'config.toml')) ? fs.readFileSync(path.join(codexHome, 'config.toml'), 'utf8') : '';
      const runnerAfter = runnerConfig && fs.existsSync(runnerConfig) ? fs.readFileSync(runnerConfig, 'utf8') : null;
      keep({ sandboxTrustWritten: sandboxConfig.includes(fs.realpathSync(project)), runnerCodexHome: runnerConfig ?? null, runnerConfigChanged: runnerConfig ? runnerAfter !== runnerBefore : null });
      expect.soft(sandboxConfig, "the sandbox's config.toml holds the folder trust Tars writes").toContain(fs.realpathSync(project));
      if (runnerConfig) expect.soft(runnerAfter, `${runnerConfig}, exported as CODEX_HOME, left as it was`).toBe(runnerBefore);
      await standin.close();
      await removeHome(home);
    }
  });
}

for (const at of ['first start', 'resume', 'fork'] as const) {
  test(`codex never opens on its update menu: at the ${at}`, async () => {
    const bin = process.env.TARS_HARNESS_CODEX ?? '';
    test.skip(!bin || !fs.existsSync(bin), 'TARS_HARNESS_CODEX names no codex binary: skipped');
    test.setTimeout(6 * 60_000);

    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'dorothy-e2e-codex-menu-'));
    const project = path.join(home, 'projects', 'project-a');
    const dir = path.join(home, '.tars');
    const codexHome = path.join(home, '.codex');
    for (const d of [project, dir, codexHome]) fs.mkdirSync(d, { recursive: true });
    execFileSync('git', ['init', '-q', project]);
    const log = test.info().outputPath('endpoint-requests.jsonl');
    const standin = await startStandIn(log, 'unused');
    const version = execFileSync(bin, ['--version'], { encoding: 'utf8', timeout: 20_000 }).trim();
    /** What codex's last check found, just now: the version it runs, or a newer one nobody dismissed. */
    const lastCheck = (latest: string) => fs.writeFileSync(path.join(codexHome, 'version.json'),
      JSON.stringify({ latest_version: latest, last_checked_at: new Date().toISOString(), dismissed_version: null }));
    const config = [
      `model = "${MODEL}"`, 'model_provider = "standin"', '',
      '[model_providers.standin]', 'name = "Stand-in"', `base_url = "${standin.baseUrl}"`, 'wire_api = "responses"', '',
    ].join('\n');
    fs.writeFileSync(path.join(codexHome, 'config.toml'), config);
    fs.writeFileSync(path.join(dir, 'agents.json'), JSON.stringify([{
      id: AGENT, name: 'Cody', character: 'robot', status: 'idle', provider: 'codex', role: 'worker', permissionMode: 'bypass',
      projectPath: project, skills: [], cliPath: bin, createdAt: '2026-11-20T08:00:00.000Z', lastActivity: '2026-11-20T08:00:00.000Z',
    }], null, 2));
    fs.writeFileSync(path.join(dir, 'projects.json'), JSON.stringify([project]));
    fs.writeFileSync(path.join(dir, 'hermes-connection.json'), JSON.stringify({ mode: 'local', localPort: 9, authMode: 'token' }));
    fs.writeFileSync(path.join(dir, 'app-settings.json'), JSON.stringify({
      autoStartAgentsOnLaunch: false, ollamaBaseUrl: 'http://127.0.0.1:9', cliPaths: { codex: bin, additionalPaths: [path.dirname(bin)] },
    }, null, 2));

    const values: Record<string, unknown> = { at, bin, version, starts: [] };
    const starts = values.starts as Array<Record<string, unknown>>;
    const bodies = () => (fs.existsSync(log) ? fs.readFileSync(log, 'utf8').trim().split('\n').filter(Boolean).map(l => JSON.parse(l) as Logged) : [])
      .filter(r => r.method === 'POST').map(r => JSON.stringify(r.body?.input ?? ''));
    let app: ElectronApplication | undefined;
    let page: Page;
    const api = <T>(group: string, name: string, ...args: unknown[]) =>
      page.evaluate(({ group, name, args }) => ((window as unknown as Api).electronAPI[group][name] as (...a: unknown[]) => Promise<unknown>)(...args), { group, name, args }) as Promise<T>;
    const agent = () => api<{ cliRunning?: boolean; output?: string[] } | null>('agent', 'get', AGENT);
    const screen = async () => plain(((await agent())?.output ?? []).join(''));
    const tars = async () => {
      app = await launchSandboxed(electron, home, { env: { NODE_ENV: 'development', DOROTHY_DEV_URL: DEV_URL, DOROTHY_API_PORT: apiPort(31961), DOROTHY_E2E: '1', CODEX_HOME: codexHome } });
      page = await app.firstWindow();
      await page.goto(`${DEV_URL}/agents`, { waitUntil: 'domcontentloaded' });
      await page.waitForFunction(() => !!(window as unknown as Partial<Api>).electronAPI);
    };
    /** codex's own line, the session's subcommand first, as ps reads it. */
    const line = () => runningFrom(home).map(p => p.command).find(c => /codex(\.js)? (resume|fork|-)/.test(c)) ?? '';
    /** Waits until `words` reached the endpoint from codex, and keeps what the start drew and ran. */
    const reached = async (start: string, words: string) => {
      const deadline = Date.now() + 60_000;
      while (Date.now() < deadline && !bodies().some(b => b.includes(words))) await sleep(500);
      const drawn = await screen();
      starts.push({ start, line: line().slice(0, 1200), reached: bodies().some(b => b.includes(words)), update: /Update available|npm install -g @openai\/codex/.test(drawn), screen: drawn.slice(-3000) });
      recordValues(values);
      const last = starts[starts.length - 1];
      expect(last.update, `codex drew its update at the ${start}`).toBe(false);
      expect(last.reached, `what codex was given at the ${start} never reached the endpoint`).toBe(true);
      return String(last.line);
    };
    /** A message typed into codex's field once it runs, as the window types one. */
    const type = async (words: string) => {
      await expect.poll(async () => !!(await agent())?.cliRunning, { timeout: 60_000 }).toBe(true);
      await sleep(8000);
      await api('agent', 'sendInput', { id: AGENT, input: words });
      await sleep(500);
      await api('agent', 'sendInput', { id: AGENT, input: '\r' });
    };

    try {
      const current = version.split(/\s+/).pop()!;
      lastCheck(at === 'first start' ? '99.0.0' : current);
      await tars();
      await api('agent', 'start', { id: AGENT, prompt: at === 'first start' ? '' : 'FIRST-WORDS say hello' });
      if (at === 'first start') await type('FIRST-WORDS say hello');
      const first = await reached('first start', 'FIRST-WORDS');
      expect(first, 'the first start resumes nothing').not.toMatch(/ (resume|fork) /);
      if (at !== 'first start') {
        // Its session is the one to resume once Tars has read its end.
        await sleep(6000);
        await app!.close();
        lastCheck(at === 'resume' ? '99.0.0' : current);
        await tars();
        await api('agent', 'start', { id: AGENT, prompt: '' });
        await type('SECOND-WORDS say it again');
        expect(await reached('resume', 'SECOND-WORDS')).toMatch(/ resume /);
        expect(bodies().find(b => b.includes('SECOND-WORDS')), 'the conversation before the resume').toContain('FIRST-WORDS');
      }
      if (at === 'fork') {
        await sleep(6000);
        lastCheck('99.0.0');
        values.restart = await api('agent', 'restart', AGENT);
        await expect.poll(() => line(), { timeout: 60_000, message: 'the restarted codex' }).toMatch(/ fork /);
        await type('THIRD-WORDS and once more');
        expect(await reached('fork', 'THIRD-WORDS')).toMatch(/ fork /);
      }
      // For these runs only: the user's own config.toml says nothing of it.
      expect(fs.readFileSync(path.join(codexHome, 'config.toml'), 'utf8')).not.toMatch(/check_for_update_on_startup/);
    } finally {
      recordValues(values);
      await app?.close();
      for (const p of runningFrom(home)) { try { process.kill(p.pid); } catch { /* gone */ } }
      await standin.close();
      await removeHome(home);
    }
  });
}

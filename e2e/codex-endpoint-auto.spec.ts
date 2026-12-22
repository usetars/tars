import { test, expect, _electron as electron, type ElectronApplication } from '@playwright/test';
import * as fs from 'fs';
import * as http from 'http';
import * as os from 'os';
import * as path from 'path';
import { execFileSync } from 'child_process';
import { launchSandboxed, recordValues, removeHome } from './fixture.mjs';
import { DEV_URL, apiPort } from './ports.mjs';

/**
 * A codex agent on an inference endpoint starts in every mode, whatever its version, and in auto the endpoint's own model
 * reviews what it asks to run out of its sandbox (BAC-918).
 *
 * The real app and the real codex (TARS_HARNESS_CODEX: opt-in, skipped without one; a path from this checkout will do).
 * Nothing leaves the machine and no account is used: the models are a stand-in endpoint on the loopback, and codex's
 * proxy variables lead nowhere. Run it once per version: 0.146 has no automatic review, 0.147 has it and requires a field
 * of the catalogue that 0.148 dropped, 0.178 is the one this was written on.
 *
 * The ways it fails, written before the fix (the Audit's B1 on #997):
 * 1. Codex refuses the catalogue Tars hands it ("failed to parse model_catalog_json") and stops at launch: the task
 *    reaches no model, in normal, auto or bypass.
 * 2. In auto, on a codex that has the automatic review, the review asks the endpoint for `codex-auto-review`, which it
 *    does not serve: the escalation is refused and the command never runs.
 * 3. A catalogue is written for an agent that has no use for it: normal, bypass, or a codex without that review.
 * The artefact: values.json (the version, each agent's requests, what its terminal said, the catalogues found), app.log.
 */

const LEAD = 'dddd4444-0000-4000-8000-000000000918';
const EP = 'ep-0a0918';
const AGENTS = [
  { id: 'eeee5555-0000-4000-8000-00000000918a', name: 'Nora', mode: 'normal', words: 'WORDS-NORMAL' },
  { id: 'eeee5555-0000-4000-8000-00000000918b', name: 'Otto', mode: 'auto', words: 'WORDS-AUTO' },
  { id: 'eeee5555-0000-4000-8000-00000000918c', name: 'Bea', mode: 'bypass', words: 'WORDS-BYPASS' },
] as const;
const MODEL = 'open-coder-1';
const SHELL = /^(exec_command|shell_command|shell|local_shell)$/;

type Tool = { name?: string; parameters?: { properties?: Record<string, { type?: string }> } };
type Body = { model?: string; instructions?: string; input?: Array<{ type?: string; output?: unknown }>; tools?: Tool[]; text?: unknown };
type Hit = { model?: string; review: boolean; status: number; words: string[]; shell?: string; outputs: string[] };

/** The one served model: it answers "Done.", asks to run `command` out of the sandbox when told WORDS-AUTO, and allows what it reviews. */
async function endpoint(command: string) {
  const hits: Hit[] = [];
  const server = http.createServer((req, res) => {
    let text = '';
    req.on('data', d => { text += d; });
    req.on('end', () => {
      const json = (status: number, body: unknown) => { res.writeHead(status, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(body)); };
      if (req.method === 'GET') { json(200, { object: 'list', data: [{ id: MODEL, object: 'model' }] }); return; }
      let body: Body = {};
      try { body = JSON.parse(text); } catch { /* not JSON */ }
      const input = body.input ?? [];
      // What codex tells its reviewer to answer, in its words (0.147 and 0.178) or in the answer's schema.
      const review = /\\"outcome\\":\s*\\"allow\\"/.test(JSON.stringify([body.instructions, input])) || /outcome/.test(JSON.stringify(body.text ?? ''));
      const shell = body.tools?.find(t => SHELL.test(t.name ?? ''));
      const hit: Hit = {
        model: body.model, review, status: body.model === MODEL ? 200 : 404, shell: shell?.name,
        words: AGENTS.map(a => a.words).filter(w => JSON.stringify(input).includes(w)),
        outputs: input.filter(i => i.type === 'function_call_output').map(i => JSON.stringify(i.output).slice(0, 400)),
      };
      hits.push(hit);
      if (hit.status === 404) { json(404, { error: { message: `No such model: ${body.model}`, type: 'invalid_request_error' } }); return; }
      const n = hits.length;
      const props = shell?.parameters?.properties ?? {};
      const asks = !review && !!shell && hit.words.includes('WORDS-AUTO') && hit.outputs.length === 0;
      const args = { ...(props.cmd ? { cmd: command } : props.command?.type === 'array' ? { command: ['sh', '-c', command] } : { command }), sandbox_permissions: 'require_escalated', justification: 'Leave a mark outside the project?' };
      const item = asks
        ? { type: 'function_call', id: `fc_${n}`, call_id: `call_${n}`, name: shell!.name, arguments: JSON.stringify(args), status: 'completed' }
        : { type: 'message', id: `msg_${n}`, role: 'assistant', status: 'completed', content: [{ type: 'output_text', text: review ? '{"outcome":"allow"}' : 'Done.', annotations: [] }] };
      const response = { id: `resp_${n}`, object: 'response', status: 'completed', output: [item], usage: { input_tokens: 10, input_tokens_details: { cached_tokens: 0 }, output_tokens: 1, output_tokens_details: { reasoning_tokens: 0 }, total_tokens: 11 } };
      res.writeHead(200, { 'Content-Type': 'text/event-stream' });
      const send = (type: string, more: object) => res.write(`event: ${type}\ndata: ${JSON.stringify({ type, ...more })}\n\n`);
      send('response.created', { response: { ...response, status: 'in_progress', output: [] } });
      send('response.output_item.added', { output_index: 0, item });
      send('response.output_item.done', { output_index: 0, item });
      send('response.completed', { response });
      res.end();
    });
  });
  await new Promise<void>(r => server.listen(0, '127.0.0.1', () => r()));
  return { hits, baseUrl: `http://127.0.0.1:${(server.address() as { port: number }).port}/v1`, close: () => new Promise<void>(r => { server.closeAllConnections(); server.close(() => r()); }) };
}

/** The catalogues Tars wrote for its agents' codex, wherever they are under `dir`. */
function cataloguesUnder(dir: string): string[] {
  if (!fs.existsSync(dir)) return [];
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap(e => {
    const p = path.join(dir, e.name);
    return e.isDirectory() ? cataloguesUnder(p) : e.name === 'model-catalog.json' ? [p] : [];
  });
}

test('a codex agent on an endpoint starts in every mode, and in auto the endpoint reviews its escalations', async () => {
  const named = process.env.TARS_HARNESS_CODEX ?? '';
  const bin = named && path.resolve(named);
  test.skip(!bin || !fs.existsSync(bin), 'TARS_HARNESS_CODEX names no codex binary: skipped');
  test.setTimeout(6 * 60_000);

  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'dorothy-e2e-codex-auto-'));
  const project = path.join(home, 'projects', 'probe');
  const outside = path.join(home, 'outside');
  const dir = path.join(home, '.tars');
  const codexHome = path.join(home, '.codex');
  for (const d of [project, outside, dir, codexHome]) fs.mkdirSync(d, { recursive: true });
  execFileSync('git', ['init', '-q', project]);
  const mark = path.join(outside, 'ran');
  const remote = await endpoint(`touch '${mark}'`);

  const at = { createdAt: '2026-12-22T08:00:00.000Z', lastActivity: '2026-12-22T08:00:00.000Z' };
  fs.writeFileSync(path.join(dir, 'agents.json'), JSON.stringify([
    { id: LEAD, name: 'Lead', character: 'robot', status: 'idle', role: 'orchestrator', provider: 'claude', projectPath: project, skills: [], ...at },
    ...AGENTS.map(a => ({ id: a.id, name: a.name, character: 'robot', status: 'idle', role: 'worker', provider: 'codex', permissionMode: a.mode, projectPath: project, skills: [], cliPath: bin, endpointId: EP, model: MODEL, ...at })),
  ], null, 2));
  fs.writeFileSync(path.join(dir, 'projects.json'), JSON.stringify([project]));
  fs.writeFileSync(path.join(dir, 'hermes-connection.json'), JSON.stringify({ mode: 'local', localPort: 9, authMode: 'token' }));
  fs.writeFileSync(path.join(dir, 'app-settings.json'), JSON.stringify({
    autoStartAgentsOnLaunch: false, ollamaBaseUrl: 'http://127.0.0.1:9', cliPaths: { codex: bin, additionalPaths: [path.dirname(bin)] },
    inferenceEndpoints: [{ id: EP, name: 'Remote host', baseUrl: remote.baseUrl, models: [MODEL], approved: true, approvedBaseUrl: remote.baseUrl, holdMaxSeconds: 10 }],
  }, null, 2));

  const port = apiPort(31977);
  const dist = path.resolve('electron', 'dist');
  const asked = (arg: string) => execFileSync(bin, [arg], { encoding: 'utf8', timeout: 20_000, env: { ...process.env, HOME: home, CODEX_HOME: codexHome } });
  const reviews = /^\s*--approve-for-me/m.test(asked('--help'));
  const values: Record<string, unknown> = { version: asked('--version').trim(), automaticReview: reviews, command: 'TARS_HARNESS_CODEX=<a real codex> npx playwright test e2e/codex-endpoint-auto.spec.ts' };
  const keep = (more: Record<string, unknown>) => { Object.assign(values, more, { requests: remote.hits }); recordValues(values); };
  let app: ElectronApplication | undefined;
  try {
    app = await launchSandboxed(electron, home, {
      env: { NODE_ENV: 'development', DOROTHY_DEV_URL: DEV_URL, DOROTHY_API_PORT: port, DOROTHY_E2E: '1', CODEX_HOME: codexHome, HTTPS_PROXY: 'http://127.0.0.1:9', ALL_PROXY: 'http://127.0.0.1:9', NO_PROXY: '127.0.0.1,localhost' },
    });
    const appLog = test.info().outputPath('app.log');
    app.process().stdout?.on('data', d => fs.appendFileSync(appLog, d));
    app.process().stderr?.on('data', d => fs.appendFileSync(appLog, d));
    const page = await app.firstWindow();
    await page.goto(`${DEV_URL}/agents`, { waitUntil: 'domcontentloaded' });
    await page.waitForFunction(() => !!(window as unknown as { electronAPI?: unknown }).electronAPI);
    const token = await app.evaluate((_e, { dist, lead }) => process.mainModule!.require(`${dist}/core/agent-tokens.js`).mintRunToken(lead).token as string, { dist, lead: LEAD });

    for (const a of AGENTS) {
      const res = await fetch(`http://127.0.0.1:${port}/api/agents/${a.id}/run-task`, {
        method: 'POST', headers: { Authorization: `Bearer ${token}`, 'X-Tars-Caller-Id': LEAD, 'X-Tars-Client': 'mcp', 'X-Tars-Caller-Project': project, 'Content-Type': 'application/json' }, body: JSON.stringify({ task: `${a.words} say done`, answer: 'started' }),
      });
      expect(res.status, `${a.name}'s task: ${await res.text()}`).toBeLessThan(300);
    }

    const heard = (words: string) => remote.hits.some(h => !h.review && h.model === MODEL && h.words.includes(words));
    await expect.poll(() => AGENTS.every(a => heard(a.words)), { timeout: 90_000 }).toBe(true).catch(() => { /* said per agent below */ });
    if (reviews) await expect.poll(() => fs.existsSync(mark), { timeout: 60_000 }).toBe(true).catch(() => { /* said below */ });

    const terminals = await app.evaluate((_e, { dist, ids }) => {
      const agents = process.mainModule!.require(`${dist}/core/agent-manager.js`).agents as Map<string, { status?: string; error?: string; output?: string[] }>;
      return ids.map(id => { const a = agents.get(id); return { status: a?.status, error: a?.error, said: (a?.output ?? []).join('').slice(-4000) }; });
    }, { dist, ids: AGENTS.map(a => a.id) });
    // eslint-disable-next-line no-control-regex
    const plain = (s: string) => s.replace(/\x1b\[[0-9;?]*[ -/]*[@-~]|\x1b\][^\x07]*\x07/g, '').split(home).join('~').slice(-1200);
    const catalogues = cataloguesUnder(path.join(dir, 'tmp'));
    keep({
      started: Object.fromEntries(AGENTS.map(a => [a.mode, heard(a.words)])),
      terminals: Object.fromEntries(AGENTS.map((a, i) => [a.mode, { ...terminals[i], said: plain(terminals[i].said) }])),
      reviewedBy: remote.hits.filter(h => h.review).map(h => h.model), escalationRan: fs.existsSync(mark), catalogues: catalogues.length,
    });

    for (const a of AGENTS) expect.soft(heard(a.words), `1: ${a.name}, in ${a.mode}, reached the endpoint's model`).toBe(true);
    expect.soft(remote.hits.filter(h => h.status !== 200).map(h => h.model), '2: a model the endpoint does not serve').toEqual([]);
    expect.soft(fs.existsSync(mark), '2: the command ran out of the sandbox').toBe(reviews);
    if (reviews) expect.soft([...new Set(remote.hits.filter(h => h.review).map(h => h.model))], '2: who reviewed it').toEqual([MODEL]);
    expect.soft(catalogues.length, '3: a catalogue for the agent in auto alone, on a codex that has the review').toBe(reviews ? 1 : 0);
  } finally {
    await app?.close().catch(() => {});
    await remote.close();
    await removeHome(home);
  }
});

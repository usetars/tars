import { test, expect, _electron as electron } from '@playwright/test';
import * as fs from 'fs';
import * as http from 'http';
import type { AddressInfo } from 'net';
import * as os from 'os';
import * as path from 'path';
import { execFileSync } from 'child_process';
import { launchSandboxed, listenForErrors, recordValues, removeHome, writeNodeCli } from './fixture.mjs';
import { DEV_URL, apiPort } from './ports.mjs';

/**
 * A lead's YES and NO to a real codex worker, and a message held while it asks, end to end in the real app (BAC-906,
 * line 7; the owner's order of 17/12: the lead's YES and NO to a Codex worker are in 2.1.0).
 *
 * The worker is the real codex-cli 0.178.0, the path in E2E_REAL_CODEX (skipped without it: the run installs it, as
 * bench-bac906/measure does, `npm i --prefix <dir> @openai/codex@0.178.0`). No account and no key: its model is a
 * stand-in on the loopback, started by each test, which asks for one shell command that leaves the sandbox on the turn
 * naming RUN-<tag> (so codex asks, as measured in codex-default on 17/12), and answers "followed SAY-<tag>" to a turn
 * naming SAY-<tag>. The lead is a stand-in in the project's orchestrator's terminal, in bypass (lead() below).
 *
 * How it can fail, written before the code:
 * 1. the lead finds no question, or one whose dialog lacks the choice it decided ("Yes, proceed", "No, and tell
 *    Codex what to do differently");
 * 2. the lead's answer is refused, or reaches nothing: the register says not-delivered (2.1.0 at 9f5afe8976 refuses
 *    with "No, continue without running it", which 0.178's command dialog does not offer, so nothing is typed);
 * 3. NO: a choice other than "No, and tell Codex..." is typed: the command runs (its file appears), or codex goes on
 *    without it and sends the model the refusal as the command's output (a request with a tool output);
 * 4. NO: codex's turn does not end: the worker never comes back to rest (how codex logs the cut turn is recorded, not
 *    asserted: 0.178's line for it was not measured);
 * 5. NO: the lead's instruction does not reach codex, or codex does not follow it: no turn naming SAY-<tag> reaches
 *    the model, or codex's session does not end that turn on "followed SAY-<tag>";
 * 6. YES: the command does not run, or its output never goes back to the model;
 * 7. a message sent to the worker while the dialog is on its screen is typed into it: the question changes or goes, or
 *    the message reaches the model before the answer; or it is lost: it never reaches the model after the answer;
 * 8. the decision is not in the register with the lead's name, the fingerprint and `typed`, the question does not name
 *    its lead, or an uncaught error in the page.
 * The artefact: values.json per test (what the lead read, its answers and messages, the register, every request codex
 * sent the model, what codex ended its turns on) and app.log.
 */

const REAL_CODEX = process.env.E2E_REAL_CODEX;
const RUN = `RUN-${Math.random().toString(16).slice(2, 10).padEnd(8, '0')}`;
const SAY = `SAY-${Math.random().toString(16).slice(2, 10).padEnd(8, '0')}`;

type Seen = { lastRole: string | undefined; lastText: string; toolOut: string | null; tools: string[] };

/** The stand-in model, Responses API as codex 0.178 calls it (bench-bac906/measure/fake.mjs, cut to this test). */
function standInModel(project: string, seen: Seen[]): http.Server {
  const text = (c: unknown): string => typeof c === 'string' ? c : Array.isArray(c) ? c.map((x) => (x as { text?: string })?.text ?? '').join('\n') : '';
  const rid = (p: string) => p + Math.random().toString(16).slice(2, 14);
  return http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      let body: { input?: Array<Record<string, unknown>>; tools?: Array<Record<string, unknown>>; model?: string } = {};
      try { body = JSON.parse(Buffer.concat(chunks).toString() || '{}'); } catch { /* not JSON */ }
      const url = (req.url ?? '').split('?')[0];
      if (/\/models$/.test(url)) {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ object: 'list', data: [{ id: 'stand-in-coder', object: 'model', owned_by: 'x' }] }));
        return;
      }
      if (req.method !== 'POST' || !/\/responses$/.test(url)) { res.writeHead(404); res.end('{}'); return; }
      const input = body.input ?? [];
      const last = input.at(-1) ?? {};
      const toolOut = last.type === 'function_call_output' ? JSON.stringify(last.output) : null;
      const lastText = last.role === 'user' ? text(last.content) : '';
      const tools = (body.tools ?? []).map((t) => ({ name: String(t.name ?? ''), params: t.parameters as { properties?: Record<string, { type?: string }> } | undefined }));
      seen.push({ lastRole: (last.role ?? last.type) as string | undefined, lastText: lastText.slice(0, 400), toolOut: toolOut?.slice(0, 400) ?? null, tools: tools.map((t) => t.name) });
      let item: Record<string, unknown>;
      const sh = tools.find((t) => /^(exec_command|shell|local_shell|shell_command)$/.test(t.name));
      if (last.role === 'user' && lastText.includes(RUN) && sh) {
        const line = `echo ran > ${path.join(project, `ran-${RUN}.txt`)}; echo out-${RUN}`;
        const p = sh.params?.properties ?? {};
        const args = p.cmd ? { cmd: line, ...(p.sandbox_permissions ? { sandbox_permissions: 'require_escalated', justification: `asks ${RUN}` } : {}) }
          : p.command?.type === 'array' ? { command: ['sh', '-c', line], ...(p.with_escalated_permissions ? { with_escalated_permissions: true, justification: `asks ${RUN}` } : {}) }
          : { command: line, ...(p.sandbox_permissions ? { sandbox_permissions: 'require_escalated', justification: `asks ${RUN}` } : {}) };
        item = { type: 'function_call', id: rid('fc_'), call_id: rid('call_'), name: sh.name, arguments: JSON.stringify(args), status: 'completed' };
      } else {
        const say = last.role === 'user' && lastText.includes(SAY) ? `followed ${SAY}` : `seen: ${toolOut ?? 'nothing'}`.slice(0, 300);
        item = { type: 'message', id: rid('msg_'), role: 'assistant', status: 'completed', content: [{ type: 'output_text', text: say, annotations: [] }] };
      }
      const r = { id: rid('resp_'), object: 'response', created_at: Math.floor(Date.now() / 1000), model: body.model, status: 'completed', output: [item],
        usage: { input_tokens: 10, output_tokens: 1, total_tokens: 11, input_tokens_details: { cached_tokens: 0 }, output_tokens_details: { reasoning_tokens: 0 } } };
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      const send = (type: string, d: Record<string, unknown>) => res.write(`event: ${type}\ndata: ${JSON.stringify({ type, ...d })}\n\n`);
      send('response.created', { response: { ...r, status: 'in_progress', output: [] } });
      send('response.output_item.added', { output_index: 0, item: { ...item, status: 'in_progress' } });
      send('response.output_item.done', { output_index: 0, item });
      send('response.completed', { response: r });
      res.end();
    });
  });
}

/** What codex ended its turns on, from its own session files. */
function turnEnds(home: string): Array<{ type: string; message?: string }> {
  const found: Array<{ type: string; message?: string }> = [];
  const walk = (d: string) => {
    for (const e of fs.existsSync(d) ? fs.readdirSync(d, { withFileTypes: true }) : []) {
      if (e.isDirectory()) walk(path.join(d, e.name));
      else if (e.name.endsWith('.jsonl')) {
        for (const line of fs.readFileSync(path.join(d, e.name), 'utf8').split('\n')) {
          try {
            const j = JSON.parse(line);
            if (j.payload?.type === 'task_complete') found.push({ type: 'task_complete', message: j.payload.last_agent_message });
            if (j.payload?.type === 'turn_aborted') found.push({ type: 'turn_aborted' });
          } catch { /* a partial line */ }
        }
      }
    }
  };
  walk(path.join(home, '.codex', 'sessions'));
  return found;
}

type Plan = { decision: 'allow' | 'deny'; held?: boolean; tell?: boolean };

/**
 * The lead stand-in: it reads its worker's question; with `held`, it sends its worker a message at once, while the
 * dialog is on the worker's screen (the file `held.json`); it answers once the test has written `go`, and, told that
 * nothing was typed because the question had changed (codex lays it out again when its terminal's height changes), reads
 * it again and answers that one, as an orchestrator does (`refused.json`), and for no other refusal; with `tell`, it
 * sends its instruction once the test has written `tell`. Its messages go through /api/agents/:id/dispatch, what
 * send_message calls, with its own token.
 */
function lead(home: string, plan: Plan): string {
  return writeNodeCli(path.join(home, 'lead-standin.cjs'), [
    "const fs = require('fs'); const path = require('path');",
    `const dir = ${JSON.stringify(home)};`,
    `const plan = ${JSON.stringify(plan)};`,
    `const say = ${JSON.stringify(`Answer with the words ${SAY} and nothing else.`)};`,
    "const call = (route, method, body) => fetch(process.env.CLAUDE_MGR_API_URL + route, { method,",
    "  headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + process.env.CLAUDE_MGR_API_TOKEN },",
    "  ...(body ? { body: JSON.stringify(body) } : {}) }).then(async r => ({ status: r.status, body: await r.json() }));",
    "const sleep = (ms) => new Promise(r => setTimeout(r, ms));",
    "process.stdout.write('lead ready\\r\\n');",
    "(async () => {",
    "  let sentHeld = false; const refused = [];",
    "  for (let i = 0; i < 480; i++) {",
    "    const read = await call('/api/worker-questions', 'GET');",
    "    const q = (read.body.questions || [])[0];",
    "    if (q && plan.held && !sentHeld) {",
    "      sentHeld = true;",
    "      const held = await call('/api/agents/cx/dispatch', 'POST', { message: say });",
    "      fs.writeFileSync(path.join(dir, 'held.json'), JSON.stringify(held));",
    "    }",
    "    if (q && fs.existsSync(path.join(dir, 'go'))) {",
    "      fs.writeFileSync(path.join(dir, 'read.json'), JSON.stringify(read));",
    "      const answer = await call('/api/worker-questions/' + q.workerId + '/answer', 'POST', { decision: plan.decision, fingerprint: q.fingerprint, ...(plan.decision === 'deny' ? { reason: 'not that command' } : {}) });",
    "      const { code, error } = answer.body;",
    "      if (answer.status === 409 && (code === 'another-question' || code === 'no-question' || (code === 'not-delivered' && String(error).includes('nothing was typed')))) {",
    "        refused.push({ code, error });",
    "        fs.writeFileSync(path.join(dir, 'refused.json'), JSON.stringify(refused));",
    "        await sleep(500);",
    "        continue;",
    "      }",
    "      fs.writeFileSync(path.join(dir, 'answer.json'), JSON.stringify(answer));",
    "      break;",
    "    }",
    "    await sleep(500);",
    "  }",
    "  if (!plan.tell) return;",
    "  for (let i = 0; i < 480 && !fs.existsSync(path.join(dir, 'tell')); i++) await sleep(500);",
    "  const sent = await call('/api/agents/cx/dispatch', 'POST', { message: 'Do not run that command. ' + say });",
    "  fs.writeFileSync(path.join(dir, 'sent.json'), JSON.stringify(sent));",
    "})();",
    "process.stdin.resume();",
    '',
  ].join('\n'));
}

type Run = {
  home: string; project: string; seen: Seen[];
  page: Awaited<ReturnType<Awaited<ReturnType<typeof launchSandboxed>>['firstWindow']>>;
  worker: () => Promise<{ status?: string; permissionAsk?: { chef?: { id: string }; fingerprint?: string } } | null>;
  register: () => Promise<Array<Record<string, unknown>>>;
  json: (name: string) => { status: number; body: Record<string, unknown> } & Record<string, unknown>;
  errors: string[];
};

/** One real codex worker and its lead in a sandboxed Tars, `body` run against them, the values kept whatever happens. */
async function scenario(name: string, port: number, plan: Plan, body: (run: Run) => Promise<void>): Promise<void> {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), `dorothy-e2e-real-codex-${name}-`));
  const project = path.join(home, 'projects', 'harbor');
  fs.mkdirSync(project, { recursive: true });
  const dir = path.join(home, '.tars');
  fs.mkdirSync(dir, { recursive: true });
  const seen: Seen[] = [];
  const model = standInModel(project, seen);
  await new Promise<void>((resolve) => model.listen(0, '127.0.0.1', resolve));
  const modelPort = (model.address() as AddressInfo).port;
  const at = '2026-12-17T08:00:00.000Z';
  fs.writeFileSync(path.join(dir, 'agents.json'), JSON.stringify([
    { id: 'lead', name: 'Lead', character: 'robot', provider: 'claude', status: 'idle', role: 'orchestrator', permissionMode: 'bypass', projectPath: project, skills: [], cliPath: lead(home, plan), createdAt: at, lastActivity: at },
    { id: 'cx', name: 'Codex Worker', character: 'robot', provider: 'codex', status: 'idle', role: 'worker', permissionMode: 'normal', projectPath: project, skills: [], createdAt: at, lastActivity: at },
  ], null, 2));
  fs.writeFileSync(path.join(dir, 'projects.json'), JSON.stringify([project]));
  fs.writeFileSync(path.join(dir, 'hermes-connection.json'), JSON.stringify({ mode: 'local', localPort: 9, authMode: 'token' }));
  // codex's own config, as bench-bac906/measure wrote it for codex-default: the stand-in model, no update check, the
  // project trusted. Tars adds its MCP servers and its own trust to it.
  const codexHome = path.join(home, '.codex');
  fs.mkdirSync(codexHome, { recursive: true });
  fs.writeFileSync(path.join(codexHome, 'config.toml'), [
    'model = "stand-in-coder"', 'model_provider = "standin"', 'check_for_update_on_startup = false', '',
    '[model_providers.standin]', 'name = "Stand-in"', `base_url = "http://127.0.0.1:${modelPort}/v1"`, 'wire_api = "responses"', '',
    `[projects.${JSON.stringify(fs.realpathSync(project))}]`, 'trust_level = "trusted"', ''].join('\n'));
  execFileSync('git', ['init', '-q', project]);
  fs.writeFileSync(path.join(dir, 'app-settings.json'), JSON.stringify({ autoStartAgentsOnLaunch: false, ollamaBaseUrl: 'http://127.0.0.1:9', cliPaths: { codex: REAL_CODEX } }));
  const errors: string[] = [];
  const app = await launchSandboxed(electron, home, {
    env: { NODE_ENV: 'development', DOROTHY_DEV_URL: DEV_URL, DOROTHY_API_PORT: apiPort(port), DOROTHY_E2E: '1' },
  });
  const appLog = test.info().outputPath('app.log');
  app.process().stdout?.on('data', (d) => fs.appendFileSync(appLog, d));
  app.process().stderr?.on('data', (d) => fs.appendFileSync(appLog, d));
  let page: Run['page'] | undefined;
  const register = async () => page!.evaluate(() => (window.electronAPI!.agent as unknown as { permissionDecisions: (o: unknown) => Promise<Array<Record<string, unknown>>> }).permissionDecisions({ agentId: 'cx' }));
  const json = (file: string) => JSON.parse(fs.readFileSync(path.join(home, file), 'utf8'));
  try {
    page = await app.firstWindow();
    listenForErrors(page, errors);
    await page.goto(`${DEV_URL}/`, { waitUntil: 'domcontentloaded' });
    await page.waitForFunction(() => !!window.electronAPI);
    await page.evaluate(() => window.electronAPI!.agent!.start({ id: 'lead', prompt: '' } as never));
    await page.evaluate((run) => window.electronAPI!.agent!.start({ id: 'cx', prompt: `Please do ${run}` } as never), RUN);
    const shown = page;
    const worker = () => shown.evaluate(async () => (await window.electronAPI!.agent!.get('cx')) as { status?: string; permissionAsk?: { chef?: { id: string }; fingerprint?: string } } | null);
    await body({ home, project, seen, page, worker, register, json, errors });
    recordValues({ plan, register: await register(), requests: seen, turnEnds: turnEnds(home), errors,
      ...Object.fromEntries(['read.json', 'refused.json', 'answer.json', 'held.json', 'sent.json'].filter((f) => fs.existsSync(path.join(home, f))).map((f) => [f, json(f)])) });
    expect(errors).toEqual([]);
  } catch (err) {
    const fleet = page ? await page.evaluate(() => window.electronAPI!.agent!.list()).catch(() => null) : null;
    const decisions = page ? await register().catch(() => null) : null;
    recordValues({
      plan, failedWith: String(err), requests: seen, turnEnds: turnEnds(home), register: decisions,
      fleet: (fleet as Array<Record<string, unknown>> | null)?.map((a) => ({ id: a.id, status: a.status, waitingReason: a.waitingReason, permissionAsk: a.permissionAsk ?? null })),
    });
    throw err;
  } finally {
    await app.close();
    model.close();
    await removeHome(home);
  }
}

/** The question names its lead, which has not answered yet; how many requests codex had sent its model by then. */
async function askedOfLead(run: Run): Promise<number> {
  await expect.poll(async () => (await run.worker())?.permissionAsk?.chef?.id ?? null, { timeout: 90_000 }).toBe('lead');
  expect(fs.existsSync(path.join(run.home, 'answer.json'))).toBe(false);
  return run.seen.length;
}

async function answerNow(run: Run, decision: 'allow' | 'deny'): Promise<Record<string, unknown> & { fields: { dialog: string }; fingerprint: string }> {
  fs.writeFileSync(path.join(run.home, 'go'), '');
  await expect.poll(() => fs.existsSync(path.join(run.home, 'answer.json')), { timeout: 30_000 }).toBe(true);
  const q = run.json('read.json').body.questions as Array<Record<string, unknown> & { fields: { dialog: string }; fingerprint: string }>;
  expect(q[0]).toMatchObject({ workerId: 'cx', cli: 'codex', answerVia: 'typed' });
  expect(run.json('answer.json')).toMatchObject({ status: 200, body: { success: true } });
  // A no ends codex's turn: the lead is told its reason did not reach it, and to send what to do (the Audit's M4).
  if (decision === 'deny') expect(String(run.json('answer.json').body.note)).toContain('send_message');
  await expect.poll(async () => (await run.register())[0]?.delivered ?? null, { timeout: 30_000 }).toBe('typed');
  expect((await run.register())[0]).toMatchObject({ agentId: 'cx', decision, by: { kind: 'chef', id: 'lead', name: 'Lead' }, delivered: 'typed', fingerprint: q[0].fingerprint });
  return q[0];
}

const ranFile = (run: Run) => path.join(run.project, `ran-${RUN}.txt`);

test.describe('a lead answers a real codex 0.178 worker (BAC-906, line 7)', () => {
  test.skip(!REAL_CODEX, 'E2E_REAL_CODEX names no codex-cli 0.178.0');
  test.describe.configure({ timeout: 300_000 });

  test('NO: "No, and tell Codex" is typed, the turn ends without the command, and the worker follows its lead\'s instruction', async () => {
    await scenario('no', 31679, { decision: 'deny', tell: true }, async (run) => {
      const asked = await askedOfLead(run);
      const q = await answerNow(run, 'deny');
      // 1. The dialog read holds codex's own NO.
      expect(q.fields.dialog).toContain('No, and tell Codex what to do differently');
      // 4. codex's turn ends: the worker at rest.
      await expect.poll(async () => (await run.worker())?.status, { timeout: 60_000 }).toBe('idle');
      // 3. Nothing ran, and codex did not go on without it: no request with the command's refusal as its output.
      expect(fs.existsSync(ranFile(run))).toBe(false);
      expect(run.seen.slice(asked).filter((s) => s.toolOut !== null)).toEqual([]);
      // 5. The instruction, then codex follows it.
      fs.writeFileSync(path.join(run.home, 'tell'), '');
      await expect.poll(() => run.seen.some((s) => s.lastText.includes(SAY)), { timeout: 60_000 }).toBe(true);
      await expect.poll(() => turnEnds(run.home).some((e) => e.type === 'task_complete' && e.message === `followed ${SAY}`), { timeout: 60_000 }).toBe(true);
      expect(run.json('sent.json').status).toBe(200);
      expect(fs.existsSync(ranFile(run))).toBe(false);
    });
  });

  test('YES: the choice that allows once is typed on the dialog read, and the command runs', async () => {
    await scenario('yes', 31680, { decision: 'allow' }, async (run) => {
      await askedOfLead(run);
      const q = await answerNow(run, 'allow');
      expect(q.fields.dialog).toContain('Yes, proceed');
      // The command ran, and codex sent its output back to the model and ended its turn.
      await expect.poll(() => fs.existsSync(ranFile(run)), { timeout: 30_000 }).toBe(true);
      await expect.poll(() => run.seen.some((s) => (s.toolOut ?? '').includes(`out-${RUN}`)), { timeout: 30_000 }).toBe(true);
      await expect.poll(() => turnEnds(run.home).some((e) => e.type === 'task_complete'), { timeout: 60_000 }).toBe(true);
    });
  });

  test('a message sent while the real dialog is on screen waits, and goes in only after the answer (the Audit\'s condition on #941)', async () => {
    await scenario('held', 31681, { decision: 'allow', held: true }, async (run) => {
      await askedOfLead(run);
      // The lead's message, sent while codex asks: taken, not typed.
      await expect.poll(() => fs.existsSync(path.join(run.home, 'held.json')), { timeout: 30_000 }).toBe(true);
      expect(run.json('held.json').status).toBe(200);
      // Three seconds on: still a question held, and nothing of the message reached codex's model. Not the same
      // fingerprint: the window's notices above the worker's terminal change its height, and codex 0.178 lays its
      // dialog out again (run f926-1, 17/12), which Tars holds as a new question.
      await new Promise((r) => setTimeout(r, 3000));
      expect((await run.worker())?.permissionAsk?.tool).toBe('codex');
      expect(run.seen.some((s) => s.lastText.includes(SAY))).toBe(false);
      // The answer is typed into the dialog the message never touched, and the command runs.
      await answerNow(run, 'allow');
      await expect.poll(() => fs.existsSync(ranFile(run)), { timeout: 30_000 }).toBe(true);
      // Then the message goes in, as a turn of its own, and codex answers it.
      await expect.poll(() => run.seen.some((s) => s.lastText.includes(SAY)), { timeout: 90_000 }).toBe(true);
      await expect.poll(() => turnEnds(run.home).some((e) => e.type === 'task_complete' && e.message === `followed ${SAY}`), { timeout: 60_000 }).toBe(true);
    });
  });
});

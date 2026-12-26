import { test, expect, _electron as electron } from '@playwright/test';
import * as fs from 'fs';
import * as http from 'http';
import * as os from 'os';
import * as path from 'path';
import type { AddressInfo, Socket } from 'net';
import { launchSandboxed, recordValues } from './fixture.mjs';
import { DEV_URL, apiPort } from './ports.mjs';

/**
 * An agent cut by an outage goes on with its work by itself once its model answers (BAC-1254), in the real app: two
 * workers on one model server, through Tars's own relay; the server's port is closed, then opened again.
 *
 * How it fails, each checked on its own:
 * V1 the cut agent reads in error, or as if it worked, and nothing says which address does not answer and who waits;
 * V2 the task it had in hand is said over, or another one is opened when it goes on: its asker never reads the answer;
 * V3 it is sent on while the server is down, more than once, or on another conversation;
 * V4 it is sent on over a text somebody began in its terminal, or after that person wrote to it;
 * V5 what waited in its queue goes in before its turn is done;
 * V6 the wait is still shown once it is over.
 */

type Outage = { address: string; since: string; agents: Array<{ id: string }>; words: string };
type Agent = { id: string; status: string; currentTask?: string; error?: string; cliRunning?: boolean; currentSessionId?: string };
type Api = { electronAPI: {
  agent: { start(p: { id: string; prompt: string }): Promise<unknown>; list(): Promise<Agent[]>; sendInput(p: { id: string; input: string }): Promise<unknown> };
  modelOutages: { list(): Promise<Outage[]> };
} };

const EP = 'ep-0b1254';
const MODEL = 'stand-in-coder';
const HOOKS = path.resolve('hooks');

/** A stand-in named `claude`: Tars's own hooks, one request to its model a turn, a call to Tars's API when told `CALL>>`. */
const STAND_IN = String.raw`
const fs = require('fs'), path = require('path'), crypto = require('crypto');
const { spawnSync } = require('child_process');
const id = process.env.CLAUDE_AGENT_ID;
const sid = crypto.randomUUID();
const dir = path.join(process.env.HOME, '.claude', 'projects', process.cwd().replace(/[^a-zA-Z0-9]/g, '-'));
fs.mkdirSync(dir, { recursive: true });
const transcript = path.join(dir, sid + '.jsonl');
fs.writeFileSync(transcript, '');
const record = (file, o) => fs.appendFileSync(path.join(process.env.HOME, file), JSON.stringify({ at: Date.now(), id, sid, ...o }) + '\n');
const hook = (name, payload) => spawnSync('/bin/bash', [path.join(HOOKS, name)], {
  input: JSON.stringify({ session_id: sid, cwd: process.cwd(), transcript_path: transcript, ...payload }), env: process.env, timeout: 20000,
});
const line = (o) => fs.appendFileSync(transcript, JSON.stringify({ sessionId: sid, timestamp: new Date().toISOString(), ...o }) + '\n');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function turn(prompt) {
  record('prompts.jsonl', { prompt });
  hook('user-prompt-submit.sh', { hook_event_name: 'UserPromptSubmit', prompt });
  line({ type: 'user', message: { role: 'user', content: prompt } });
  const call = /CALL>> (\S+) (\S+)(?: (.*))?$/.exec(prompt);
  if (call) {
    const answer = await fetch(process.env.CLAUDE_MGR_API_URL + call[2], {
      method: call[1], headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + process.env.CLAUDE_MGR_API_TOKEN, 'X-Tars-Caller-Id': id },
      ...(call[1] === 'GET' ? {} : { body: call[3] || '{}' }),
    });
    let body; try { body = await answer.json(); } catch { body = null; }
    record('calls.jsonl', { status: answer.status, body });
  }
  let said = 'done';
  if (id !== 'lead') {
    const release = path.join(process.env.HOME, 'release');
    while (/HOLD/.test(prompt) && !fs.existsSync(release)) await sleep(100);
    const answer = await fetch(process.env.ANTHROPIC_BASE_URL + '/v1/messages', {
      method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + process.env.ANTHROPIC_AUTH_TOKEN },
      body: JSON.stringify({ model: process.env.ANTHROPIC_MODEL, max_tokens: 10, messages: [{ role: 'user', content: prompt }] }),
    });
    const text = await answer.text();
    if (!answer.ok) {
      hook('stop-failure.sh', { hook_event_name: 'StopFailure', error: 'server_error', last_assistant_message: 'API Error: ' + answer.status + ' ' + text });
      return;
    }
    said = 'the answer, after ' + (/could not be reached/.test(prompt) ? 'the outage' : 'one turn');
  }
  line({ type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text: said }] } });
  await sleep(200);
  hook('on-stop.sh', { hook_event_name: 'Stop', stop_hook_active: false, last_assistant_message: said });
}

process.stdin.setRawMode(true);
hook('session-start.sh', { hook_event_name: 'SessionStart', source: 'startup' });
process.stdout.write('READY\r\n> ');
let buffer = '', pasting = false, queue = Promise.resolve();
process.stdin.on('data', (data) => {
  for (const piece of data.toString().split(/(\x1b\[20[01]~)/)) {
    if (piece === '\x1b[200~') { pasting = true; continue; }
    if (piece === '\x1b[201~') { pasting = false; continue; }
    for (const ch of piece) {
      if (ch === '\r' && !pasting) {
        const typed = buffer;
        buffer = '';
        if (typed.trim()) queue = queue.then(() => turn(typed));
      } else buffer += ch;
    }
  }
});
process.stdin.resume();
`;

/** A model server on a port of its own, which can be closed as a cut network closes it, and opened again. */
function modelServer() {
  const open = new Set<Socket>();
  const asked: number[] = [];
  const server = http.createServer((req, res) => {
    req.resume();
    if (req.method === 'POST') asked.push(Date.now());
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(req.method === 'GET' ? { object: 'list', data: [{ id: MODEL, object: 'model' }] }
      : { id: 'msg_1', type: 'message', role: 'assistant', model: MODEL, content: [{ type: 'text', text: 'ok' }], stop_reason: 'end_turn', usage: { input_tokens: 1, output_tokens: 1 } }));
  });
  server.on('connection', (s) => { open.add(s); s.on('close', () => open.delete(s)); });
  let port = 0;
  return {
    asked,
    up: async () => { await new Promise<void>((r) => server.listen(port, '127.0.0.1', r)); port = (server.address() as AddressInfo).port; return `http://127.0.0.1:${port}/v1`; },
    down: async () => { const closed = new Promise<void>((r) => server.close(() => r())); for (const s of open) s.destroy(); await closed; },
  };
}

const lines = (file: string) => (fs.existsSync(file) ? fs.readFileSync(file, 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l)) : []);

test.skip(process.platform === 'win32', 'the stand-ins are typed into a POSIX shell; the rule itself is platform-free and its unit tests run everywhere');

test('two agents cut by an outage go on by themselves once their model server answers', async () => {
  test.setTimeout(420_000);
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'dorothy-e2e-goes-on-'));
  const project = path.join(home, 'projects', 'demo');
  const dir = path.join(home, '.tars');
  const bin = path.join(home, 'bin');
  for (const d of [project, dir, bin]) fs.mkdirSync(d, { recursive: true });
  const model = modelServer();
  const baseUrl = await model.up();
  const cli = path.join(bin, 'claude');
  fs.writeFileSync(cli, `#!${process.execPath}\nconst HOOKS = ${JSON.stringify(HOOKS)};\n${STAND_IN}`, { mode: 0o755 });
  const agent = (id: string, name: string, more: object) => ({
    id, name, character: 'robot', provider: 'claude', status: 'idle', permissionMode: 'normal',
    projectPath: project, skills: [], cliPath: cli, createdAt: '2026-12-25T08:00:00.000Z', lastActivity: '2026-12-25T08:00:00.000Z', ...more,
  });
  const onServer = { role: 'worker', endpointId: EP, model: MODEL };
  fs.writeFileSync(path.join(dir, 'agents.json'), JSON.stringify([
    agent('lead', 'Project Lead', { role: 'orchestrator' }), agent('first', 'First Worker', onServer), agent('second', 'Second Worker', onServer),
  ], null, 2));
  fs.writeFileSync(path.join(dir, 'projects.json'), JSON.stringify([project]));
  fs.writeFileSync(path.join(dir, 'hermes-connection.json'), JSON.stringify({ mode: 'local', localPort: 9, authMode: 'token' }));
  fs.writeFileSync(path.join(dir, 'app-settings.json'), JSON.stringify({
    autoStartAgentsOnLaunch: false, ollamaBaseUrl: 'http://127.0.0.1:9',
    // No hold: the relay answers at once, as it does today once its own wait is over.
    inferenceEndpoints: [{ id: EP, name: 'Model server', baseUrl, models: [MODEL], approved: true, approvedBaseUrl: baseUrl, holdMaxSeconds: 0, extraHeaders: {}, approvedExtraHeaders: {} }],
  }));
  const seen: Record<string, unknown> = {};
  const soft = expect.soft;
  const promptsOf = (who: string) => lines(path.join(home, 'prompts.jsonl')).filter((p) => p.id === who) as Array<{ at: number; sid: string; prompt: string }>;
  const notes = (who: string) => promptsOf(who).filter((p) => /could not be reached/.test(p.prompt));
  const calls = () => lines(path.join(home, 'calls.jsonl'));

  const app = await launchSandboxed(electron, home, {
    env: { NODE_ENV: 'development', DOROTHY_DEV_URL: DEV_URL, DOROTHY_API_PORT: apiPort(32150), DOROTHY_E2E: '1' },
  });
  try {
    const page = await app.firstWindow();
    await page.goto(`${DEV_URL}/agents`, { waitUntil: 'domcontentloaded' });
    await page.waitForFunction(() => !!(window as unknown as Partial<Api>).electronAPI);
    const list = () => page.evaluate(() => (window as unknown as Api).electronAPI.agent.list());
    const outages = () => page.evaluate(() => (window as unknown as Api).electronAPI.modelOutages.list());
    const type = (id: string, input: string) => page.evaluate((p) => (window as unknown as Api).electronAPI.agent.sendInput(p), { id, input });
    const card = async (id: string) => (await list()).find((a) => a.id === id)!;
    const ids = ['lead', 'first', 'second'];
    for (const id of ids) await page.evaluate((i) => (window as unknown as Api).electronAPI.agent.start({ id: i, prompt: '' }), id);
    await expect.poll(async () => (await list()).filter((a) => ids.includes(a.id) && a.cliRunning && a.currentSessionId).length, { timeout: 90_000 }).toBe(3);
    const ask = async (call: string) => {
      const before = calls().length;
      await type('lead', `CALL>> ${call}\r`);
      await expect.poll(() => calls().length, { timeout: 30_000 }).toBe(before + 1);
      return calls()[before].body;
    };
    const hand = (to: string, task: string) => ask(`POST /api/agents/${to}/run-task ${JSON.stringify({ task, answer: 'started' })}`);

    const taskId = String((await hand('first', 'TASK-1 HOLD the work')).taskId);
    seen.taskId = taskId;
    await hand('second', 'TASK-1 HOLD the work');
    await expect.poll(() => promptsOf('first').length + promptsOf('second').length, { timeout: 30_000 }).toBe(2);
    await hand('first', 'TASK-2 the next one');

    await model.down();
    fs.writeFileSync(path.join(home, 'release'), '');
    await expect.poll(async () => (await outages())[0]?.agents.length, { timeout: 30_000, message: 'V1: the address and who waits on it' }).toBe(2);
    seen.outages = await outages();
    soft((await outages()).length, 'V1: one line for one address').toBe(1);
    soft((await outages())[0].words, 'V1: named, and that they go on by themselves').toMatch(/Model server.*2 agents.*by themselves/);
    const waiting = await card('first');
    seen.waiting = waiting;
    soft(waiting.status, 'V1: not in error').toBe('running');
    soft(waiting.currentTask, 'V1: what its card says').toMatch(/network.*by itself/i);
    const during = (await ask(`GET /api/tasks/${taskId}`)).task;
    seen.during = during;
    soft(during.outcome, 'V2: its task is still open').toBe('running');
    soft(during.modelWait, 'V2: and says why').toMatch(/network/);

    // Somebody begins a text in the second one's terminal, and leaves it there.
    await type('second', 'a text begun');
    // Two looks at the server at least, while it is down.
    await page.waitForTimeout(65_000);
    soft(notes('first').length + notes('second').length, 'V3: nothing typed while the server is down').toBe(0);

    await model.up();
    const back = Date.now();
    await expect.poll(() => notes('first').length, { timeout: 60_000, message: 'V3: the first goes on' }).toBe(1);
    soft(notes('first')[0].at, 'V3: once the server is back').toBeGreaterThan(back);
    await soft.poll(() => promptsOf('first').some((p) => /TASK-2/.test(p.prompt)), { timeout: 60_000, message: 'V5: its queue goes on after it' }).toBe(true);
    const order = promptsOf('first').map((p) => (/TASK-\d/.exec(p.prompt)?.[0] ?? 'the note'));
    soft(order, 'V5: in order, the cut task not handed again').toEqual(['TASK-1', 'the note', 'TASK-2']);
    soft(new Set(promptsOf('first').map((p) => p.sid)).size, 'V3: on its conversation').toBe(1);
    const after = (await ask(`GET /api/tasks/${taskId}`)).task;
    seen.after = after;
    soft(after, 'V2: the same task, its real answer').toMatchObject({ id: during.id, outcome: 'completed' });
    soft(after.result, 'V2: the answer of the turn that went on').toContain('after the outage');
    soft(await outages(), 'V6: no address is said down').toEqual([]);
    soft((await card('first')).currentTask ?? '', 'V6: nor its card').not.toMatch(/network/i);

    // The second one: two more looks, then its text is sent by the person.
    await page.waitForTimeout(65_000);
    soft(notes('second').length, 'V4: not over a text begun').toBe(0);
    await type('second', '\r');
    await expect.poll(() => promptsOf('second').map((p) => p.prompt).at(-1), { timeout: 30_000 }).toBe('a text begun');
    await page.waitForTimeout(65_000);
    soft(notes('second').length, 'V4: nor after somebody wrote').toBe(0);
    soft(notes('first').length, 'V3: once').toBe(1);
    seen.prompts = Object.fromEntries(ids.map((i) => [i, promptsOf(i)]));
    seen.asked = model.asked.length;
  } finally {
    recordValues(seen);
    await app.close().catch(() => { /* gone */ });
    await model.down().catch(() => { /* closed already */ });
  }
});

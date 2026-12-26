import { test, expect, _electron as electron } from '@playwright/test';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { launchSandboxed, recordValues } from './fixture.mjs';
import { DEV_URL, apiPort } from './ports.mjs';

/**
 * An agent's queue waits while its model does not answer, and goes on once it does (BAC-1245), in the real app.
 *
 * Two workers of one project, each held in a first task while two more wait. The first worker's turn ends on its
 * account's limit, in Claude Code's own words, with the reset Tars reads from the status line's counters; the second's
 * ends on an error of the task itself. The ways this fails, each checked on its own:
 * G1 the limit does not pause the queue: the second task goes in, and fails the same way;
 * G2 what waits is lost, or out of order, or the window does not say why it waits;
 * G3 whoever handed the cut task is not told that it is unfinished, and why; or the task is run again;
 * G4 the queue does not go on by itself after the reset, or not in order;
 * G5 an error of the task itself pauses the queue.
 *
 * Not driven here: a network that is cut, whose return Tars reads at the vendor's address, which a sandbox does not
 * reach (model-wait.test.ts and model-check.test.ts hold it).
 */

type QueueView = { paused?: { since: string; why: string }; items: Array<{ ref: string; title: string }> };
type Api = { electronAPI: {
  agent: { start(p: { id: string; prompt: string }): Promise<unknown>; list(): Promise<Array<{ id: string; cliRunning?: boolean; currentSessionId?: string }>>; sendInput(p: { id: string; input: string }): Promise<unknown> };
  agentQueue: { get(id: string): Promise<QueueView> };
} };

const HOOKS = path.resolve('hooks');

/** A stand-in named `claude`: it runs Tars's own hooks, calls Tars's API when told `CALL>>`, and ends a turn told `FAIL>> <kind>` as Claude Code ends one on an API error. */
const STAND_IN = String.raw`
const fs = require('fs'), path = require('path'), crypto = require('crypto');
const { spawnSync } = require('child_process');
const id = process.env.CLAUDE_AGENT_ID;
const sid = crypto.randomUUID();
const dir = path.join(process.env.HOME, '.claude', 'projects', process.cwd().replace(/[^a-zA-Z0-9]/g, '-'));
fs.mkdirSync(dir, { recursive: true });
const transcript = path.join(dir, sid + '.jsonl');
fs.writeFileSync(transcript, '');
const record = (file, o) => fs.appendFileSync(path.join(process.env.HOME, file), JSON.stringify({ at: new Date().toISOString(), id, ...o }) + '\n');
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
  // For who works on the task: its asker reads the same words in the call it makes, and in what Tars tells it.
  const fail = id === 'lead' ? null : /FAIL>> (\w+)/.exec(prompt);
  if (fail) {
    const release = path.join(process.env.HOME, 'release-' + id);
    while (!fs.existsSync(release)) await sleep(200);
    const words = fail[1] === 'rate_limit' ? "You've hit your session limit · resets 3:45pm" : 'API Error: 400 the request is not valid';
    hook('stop-failure.sh', { hook_event_name: 'StopFailure', error: fail[1], last_assistant_message: words });
    return;
  }
  line({ type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text: 'done' }] } });
  await sleep(200);
  hook('on-stop.sh', { hook_event_name: 'Stop', stop_hook_active: false, last_assistant_message: 'done' });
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

const lines = (file: string) => (fs.existsSync(file) ? fs.readFileSync(file, 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l)) : []);

test.skip(process.platform === 'win32', 'the stand-ins are typed into a POSIX shell; the rule itself is platform-free and its unit tests run everywhere');

test('a queue waits while its model does not answer, then goes on in order', async () => {
  test.setTimeout(420_000);
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'dorothy-e2e-model-wait-'));
  const project = path.join(home, 'projects', 'demo');
  const dir = path.join(home, '.tars');
  const bin = path.join(home, 'bin');
  const counters = path.join(dir, 'rate-limits.d');
  for (const d of [project, bin, counters]) fs.mkdirSync(d, { recursive: true });
  const cli = path.join(bin, 'claude');
  fs.writeFileSync(cli, `#!${process.execPath}\nconst HOOKS = ${JSON.stringify(HOOKS)};\n${STAND_IN}`, { mode: 0o755 });
  const agent = (id: string, name: string, role = 'worker') => ({
    id, name, character: 'robot', provider: 'claude', status: 'idle', role, permissionMode: 'normal',
    projectPath: project, skills: [], cliPath: cli, createdAt: '2026-12-25T08:00:00.000Z', lastActivity: '2026-12-25T08:00:00.000Z',
  });
  fs.writeFileSync(path.join(dir, 'agents.json'), JSON.stringify([agent('lead', 'Project Lead', 'orchestrator'), agent('limited', 'Limited Worker'), agent('mistaken', 'Mistaken Worker')], null, 2));
  fs.writeFileSync(path.join(dir, 'projects.json'), JSON.stringify([project]));
  fs.writeFileSync(path.join(dir, 'hermes-connection.json'), JSON.stringify({ mode: 'local', localPort: 9, authMode: 'token' }));
  fs.writeFileSync(path.join(dir, 'app-settings.json'), JSON.stringify({ autoStartAgentsOnLaunch: false, ollamaBaseUrl: 'http://127.0.0.1:9' }));
  const seen: Record<string, unknown> = {};
  const soft = expect.soft;
  const promptsOf = (who: string) => lines(path.join(home, 'prompts.jsonl')).filter((p) => p.id === who).map((p) => String(p.prompt));
  const tasksOf = (who: string) => promptsOf(who).map((p) => /TASK-\d/.exec(p)?.[0]).filter(Boolean);
  const calls = () => lines(path.join(home, 'calls.jsonl'));

  const app = await launchSandboxed(electron, home, {
    env: { NODE_ENV: 'development', DOROTHY_DEV_URL: DEV_URL, DOROTHY_API_PORT: apiPort(32140), DOROTHY_E2E: '1' },
  });
  try {
    const page = await app.firstWindow();
    await page.goto(`${DEV_URL}/agents`, { waitUntil: 'domcontentloaded' });
    await page.waitForFunction(() => !!(window as unknown as Partial<Api>).electronAPI);
    const queueOf = (id: string) => page.evaluate((i) => (window as unknown as Api).electronAPI.agentQueue.get(i), id);
    const ids = ['lead', 'limited', 'mistaken'];
    for (const id of ids) await page.evaluate((i) => (window as unknown as Api).electronAPI.agent.start({ id: i, prompt: '' }), id);
    await expect.poll(async () => (await page.evaluate(() => (window as unknown as Api).electronAPI.agent.list())).filter((a) => ids.includes(a.id) && a.cliRunning && a.currentSessionId).length, { timeout: 90_000 }).toBe(3);
    const hand = async (to: string, task: string) => {
      const before = calls().length;
      await page.evaluate((input) => (window as unknown as Api).electronAPI.agent.sendInput({ id: 'lead', input }), `CALL>> POST /api/agents/${to}/run-task ${JSON.stringify({ task, answer: 'started' })}\r`);
      await expect.poll(() => calls().length, { timeout: 30_000 }).toBe(before + 1);
    };
    for (const [to, kind] of [['limited', 'rate_limit'], ['mistaken', 'invalid_request']]) {
      await hand(to, `TASK-1 FAIL>> ${kind}`);
      await expect.poll(() => tasksOf(to), { timeout: 30_000 }).toEqual(['TASK-1']);
      await hand(to, 'TASK-2 the second');
      await hand(to, 'TASK-3 the third');
      expect((await queueOf(to)).items.length).toBe(2);
    }

    // The account's window ends in 20 s: Tars goes on a minute after it.
    const resetsAt = Math.floor(Date.now() / 1000) + 20;
    fs.writeFileSync(path.join(counters, 'default.json'), JSON.stringify({ updatedAt: Math.floor(Date.now() / 1000), rate_limits: { five_hour: { used_percentage: 100, resets_at: resetsAt } } }));
    for (const who of ['limited', 'mistaken']) fs.writeFileSync(path.join(home, `release-${who}`), '');

    await soft.poll(() => tasksOf('mistaken'), { timeout: 60_000, message: 'G5: an error of the task itself lets the next ones in' }).toEqual(['TASK-1', 'TASK-2', 'TASK-3']);
    const held = await queueOf('limited');
    seen.held = held;
    soft(tasksOf('limited'), 'G1: nothing goes in while the account is at its limit').toEqual(['TASK-1']);
    soft(held.items.map((i) => i.title.slice(0, 6)), 'G2: what waits, in order').toEqual(['TASK-2', 'TASK-3']);
    soft(held.paused?.why, 'G2: why it waits').toMatch(/limit/);
    await soft.poll(() => promptsOf('lead').some((p) => /did not finish/.test(p) && /session limit/.test(p)), { timeout: 30_000, message: 'G3: its asker is told it is unfinished, and why' }).toBe(true);

    await soft.poll(() => tasksOf('limited'), { timeout: 150_000, message: 'G3 and G4: the queue goes on after the reset, in order, the cut task not run again' }).toEqual(['TASK-1', 'TASK-2', 'TASK-3']);
    soft(Date.now(), 'G4: not before the reset').toBeGreaterThan(resetsAt * 1000);
    soft((await queueOf('limited')).paused, 'G4: no longer paused').toBeUndefined();
    seen.prompts = Object.fromEntries(ids.map((i) => [i, promptsOf(i)]));
  } finally {
    recordValues(seen);
    await app.close().catch(() => { /* gone */ });
  }
});

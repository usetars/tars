import { test, expect, _electron as electron } from '@playwright/test';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { launchSandboxed, recordValues, removeHome } from './fixture.mjs';
import { DEV_URL, apiPort } from './ports.mjs';

/**
 * Why an agent is kept awake can be read while it is, and the idle prompt does not put its sleep off (BAC-920), in the
 * real app.
 *
 * Seen in the 2.1.0 CLI matrix: a Claude Code agent stayed awake 2 min 16 s past its delay, and the only reason anyone
 * could read was `recent`, written before that: nothing wrote the next one to agents.json, and GET /api/agents did not
 * serve it. And Claude Code's idle prompt, 60 s after each turn, restarted the count.
 *
 * How it fails, each driven below:
 * 1. An agent held for its running child (`busy`) reads `recent`, or nothing, in GET /api/agents.
 * 2. agents.json keeps `recent` past one autosave (30 s) once the reason is `busy`. The delay is 40 s, over the
 *    autosave, so that the file is clean when the reason changes: only that change can have it written.
 * 3. The idle prompt restarts the rest: the agent sleeps a full delay after the prompt, not after its turn.
 * 4. The window's "since" stops moving with the status, a sleep rule having changed it.
 *
 * The CLI is a stand-in named `claude` (a node script, as an npm install of Claude Code is) that runs Tars's own hook
 * scripts with the JSON Claude Code gives them and keeps a transcript where Claude Code keeps it. It asks the API with
 * its own token, as Tars's MCP server does.
 */

type Agent = { id: string; status: string; cliRunning?: boolean; currentSessionId?: string; statusSince?: string; restSince?: string; waitingReason?: string; asleepSince?: string; sleepHeld?: { why: string; at: string } };
type Api = { electronAPI: { agent: {
  start(p: { id: string; prompt: string }): Promise<unknown>;
  get(id: string): Promise<Agent>;
  sendInput(p: { id: string; input: string }): Promise<{ success: boolean }>;
} } };

const HOOKS = path.resolve('hooks');

const STAND_IN = String.raw`
const fs = require('fs'), path = require('path'), crypto = require('crypto');
const { spawnSync, spawn } = require('child_process');
const id = process.env.CLAUDE_AGENT_ID;
const args = process.argv.slice(2);
const resumed = args.indexOf('--resume');
const sid = resumed === -1 ? crypto.randomUUID() : args[resumed + 1];
const dir = path.join(process.env.HOME, '.claude', 'projects', process.cwd().replace(/[^a-zA-Z0-9]/g, '-'));
fs.mkdirSync(dir, { recursive: true });
const transcript = path.join(dir, sid + '.jsonl');
if (!fs.existsSync(transcript)) fs.writeFileSync(transcript, '');
const record = (file, o) => fs.appendFileSync(path.join(process.env.HOME, file), JSON.stringify({ at: new Date().toISOString(), id, ...o }) + '\n');
const hook = (name, payload) => spawnSync('/bin/bash', [path.join(HOOKS, name)], {
  input: JSON.stringify({ session_id: sid, cwd: process.cwd(), transcript_path: transcript, ...payload }), env: process.env, timeout: 20000,
});
const line = (o) => fs.appendFileSync(transcript, JSON.stringify({ sessionId: sid, timestamp: new Date().toISOString(), ...o }) + '\n');
// A job left running under its CLI, and what the API says of this agent, every 2 s.
if (id === 'busy') {
  spawn('/bin/sh', ['-c', 'exec sleep 600'], { stdio: 'ignore' });
  setInterval(async () => {
    try {
      const answer = await fetch(process.env.CLAUDE_MGR_API_URL + '/api/agents', { headers: { Authorization: 'Bearer ' + process.env.CLAUDE_MGR_API_TOKEN, 'X-Tars-Caller-Id': id } });
      const me = (await answer.json()).agents.find((a) => a.id === id);
      record('api.jsonl', { status: answer.status, sleepHeld: me && me.sleepHeld });
    } catch (err) { record('api.jsonl', { error: String(err) }); }
  }, 2000);
}
function turn(prompt) {
  hook('user-prompt-submit.sh', { hook_event_name: 'UserPromptSubmit', prompt });
  line({ type: 'user', message: { role: 'user', content: prompt } });
  line({ type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text: 'done' }] } });
  hook('on-stop.sh', { hook_event_name: 'Stop', stop_hook_active: false, last_assistant_message: 'done' });
  line({ type: 'system', subtype: 'turn_duration', durationMs: 1 });
  record('ended.jsonl', { sid });
  // Claude Code's idle prompt, 60 s after the turn.
  if (id === 'prompted') setTimeout(() => {
    record('idle-prompt.jsonl', { sid });
    hook('notification.sh', { hook_event_name: 'Notification', notification_type: 'idle_prompt', message: 'Claude is waiting for your input' });
  }, 62000);
}
process.stdin.setRawMode(true);
hook('session-start.sh', { hook_event_name: 'SessionStart', source: resumed === -1 ? 'startup' : 'resume' });
process.stdout.write('READY\r\n> ');
let buffer = '';
let pasting = false;
process.stdin.on('data', (data) => {
  for (const piece of data.toString().split(/(\x1b\[20[01]~)/)) {
    if (piece === '\x1b[200~') { pasting = true; continue; }
    if (piece === '\x1b[201~') { pasting = false; continue; }
    for (const ch of piece) {
      if (ch === '\r' && !pasting) { const typed = buffer; buffer = ''; if (typed.trim()) turn(typed); } else buffer += ch;
    }
  }
});
process.stdin.resume();
`;

type Line = { at: string; id: string; status?: number; sleepHeld?: { why: string } };
const lines = (file: string): Line[] => (fs.existsSync(file) ? fs.readFileSync(file, 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l)) : []);

test.skip(process.platform === 'win32', 'the sleep pass reads the process table through ps, which Windows has none of: there no agent is put to sleep (agent-sleep.ts)');

/** One worker on the stand-in, its CLI up and one turn ended. */
async function boot(id: string, sleepAfterMs: number, basePort: number) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), `dorothy-e2e-held-${id}-`));
  const project = path.join(home, 'projects', 'demo');
  const dir = path.join(home, '.tars');
  const bin = path.join(home, 'bin');
  for (const d of [project, dir, bin]) fs.mkdirSync(d, { recursive: true });
  const cli = path.join(bin, 'claude');
  fs.writeFileSync(cli, `#!${process.execPath}\nconst HOOKS = ${JSON.stringify(HOOKS)};\n${STAND_IN}`, { mode: 0o755 });
  fs.writeFileSync(path.join(dir, 'agents.json'), JSON.stringify([{
    id, name: 'Worker', character: 'robot', provider: 'claude', status: 'idle', role: 'worker', permissionMode: 'normal',
    projectPath: project, skills: [], cliPath: cli, createdAt: '2026-12-22T08:00:00.000Z', lastActivity: '2026-12-22T08:00:00.000Z',
  }], null, 2));
  fs.writeFileSync(path.join(dir, 'projects.json'), JSON.stringify([project]));
  fs.writeFileSync(path.join(dir, 'hermes-connection.json'), JSON.stringify({ mode: 'local', localPort: 9, authMode: 'token' }));
  fs.writeFileSync(path.join(dir, 'app-settings.json'), JSON.stringify({ autoStartAgentsOnLaunch: false, ollamaBaseUrl: 'http://127.0.0.1:9' }));
  const app = await launchSandboxed(electron, home, {
    env: { NODE_ENV: 'development', DOROTHY_DEV_URL: DEV_URL, DOROTHY_API_PORT: apiPort(basePort), DOROTHY_E2E: '1', DOROTHY_SLEEP_AFTER_MS: String(sleepAfterMs) },
  });
  const mainLog = fs.createWriteStream(test.info().outputPath('main.log'));
  app.process().stdout?.on('data', (d) => mainLog.write(d));
  app.process().stderr?.on('data', (d) => mainLog.write(d));
  const page = await app.firstWindow();
  await page.goto(`${DEV_URL}/agents`, { waitUntil: 'domcontentloaded' });
  await page.waitForFunction(() => !!(window as unknown as Partial<Api>).electronAPI);
  const get = () => page.evaluate((i) => (window as unknown as Api).electronAPI.agent.get(i), id);
  await page.evaluate((i) => (window as unknown as Api).electronAPI.agent.start({ id: i, prompt: '' }), id);
  await expect.poll(async () => { const a = await get(); return !!a.cliRunning && !!a.currentSessionId; }, { timeout: 90_000, message: 'its CLI is up' }).toBe(true);
  await page.evaluate((i) => (window as unknown as Api).electronAPI.agent.sendInput({ id: i, input: 'hello\r' }), id);
  await expect.poll(() => lines(path.join(home, 'ended.jsonl')).length, { timeout: 30_000, message: 'its turn ended' }).toBe(1);
  await expect.poll(async () => (await get()).status, { timeout: 15_000 }).toBe('idle');
  const saved = () => (JSON.parse(fs.readFileSync(path.join(dir, 'agents.json'), 'utf8')).agents as Agent[]).find((a) => a.id === id)!;
  const close = async () => {
    await app.close().catch(() => { /* gone */ });
    mainLog.end();
    await removeHome(home);
  };
  return { home, page, get, saved, close };
}

test('an agent held awake by a job it left running says so, in the API and in agents.json', async () => {
  test.setTimeout(240_000);
  const { home, page, get, saved, close } = await boot('busy', 40_000, 31712);
  const seen: Record<string, unknown> = {};
  try {
    await expect.poll(async () => (await get()).sleepHeld?.why, { timeout: 80_000, message: 'the pass holds it for its job' }).toBe('busy');
    const heldAt = Date.now();
    const said = () => lines(path.join(home, 'api.jsonl')).at(-1);
    await expect.soft.poll(() => said()?.sleepHeld?.why, { timeout: 10_000, message: '1: GET /api/agents says busy' }).toBe('busy');
    seen.api = said();
    await expect.soft.poll(() => saved().sleepHeld?.why, { timeout: 40_000, message: '2: agents.json says busy within one autosave' }).toBe('busy');
    seen.saved = saved().sleepHeld;
    seen.savedAfterMs = Date.now() - heldAt;
    seen.agent = await get();
    expect((await get()).status, 'its job keeps it awake').not.toBe('asleep');
    await page.screenshot({ path: test.info().outputPath('held-busy.png') });
  } finally {
    recordValues(seen);
    await close();
  }
});

test('the idle prompt does not put the sleep off: the delay counts from the end of the turn', async () => {
  test.setTimeout(300_000);
  const SLEEP_AFTER_MS = 80_000;
  const { home, page, get, close } = await boot('prompted', SLEEP_AFTER_MS, 31714);
  const seen: Record<string, unknown> = {};
  try {
    const rested = await get();
    seen.rested = { status: rested.status, statusSince: rested.statusSince, restSince: rested.restSince };
    await expect.poll(async () => { const a = await get(); return `${a.status} ${a.waitingReason}`; }, { timeout: 80_000, message: 'the idle prompt reached Tars' }).toBe('waiting idle');
    const prompted = await get();
    seen.prompted = { status: prompted.status, statusSince: prompted.statusSince, restSince: prompted.restSince };
    // 4. The window's "since" still says when the status began.
    expect.soft(Date.parse(prompted.statusSince!), '4: the status is since the prompt').toBeGreaterThan(Date.parse(rested.statusSince!) + 50_000);
    await expect.poll(async () => (await get()).status, { timeout: SLEEP_AFTER_MS * 2, message: 'it sleeps' }).toBe('asleep');
    const asleep = await get();
    const promptAt = Date.parse(lines(path.join(home, 'idle-prompt.jsonl'))[0].at);
    seen.asleepSince = asleep.asleepSince;
    seen.afterTurnMs = Date.parse(asleep.asleepSince!) - Date.parse(rested.statusSince!);
    seen.afterPromptMs = Date.parse(asleep.asleepSince!) - promptAt;
    // 3. Never before the delay, and well under a delay after the prompt (the old build: a full one).
    expect(seen.afterTurnMs as number, 'not before the delay').toBeGreaterThanOrEqual(SLEEP_AFTER_MS);
    expect(seen.afterPromptMs as number, '3: not a full delay after the prompt').toBeLessThan(SLEEP_AFTER_MS);
    await page.screenshot({ path: test.info().outputPath('asleep.png') });
  } finally {
    recordValues(seen);
    await close();
  }
});

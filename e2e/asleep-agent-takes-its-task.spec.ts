import { test, expect, _electron as electron } from '@playwright/test';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { launchSandboxed, recordValues } from './fixture.mjs';
import { DEV_URL, apiPort } from './ports.mjs';

/**
 * A task handed to an asleep agent wakes it, goes into its terminal and runs, in the real app (B2, 2026-12-18).
 *
 * On the owner's 2.1.0 (17e73c6ebc), the owner signed Claude Code in to another account at about 10:27Z. Three asleep
 * agents were then handed a task. Each was woken on its own conversation, `claude --resume <id> "<task>"`, a
 * conversation begun on the account before: Claude Code drew "This session belongs to another account", asked which
 * account to continue on, and dropped the task ("so nothing was sent", claude 2.1.352). No turn began. One task failed
 * after 15 minutes ("its turn did not begin"), two agents were said, 10 minutes on, never to have taken their message.
 *
 * Here: a lead (the project's orchestrator) and a worker, started from the window, on the account the sandbox's
 * .claude.json signs in. The worker is put to sleep by the real pass, then the sandbox signs in to another account,
 * then the lead hands the worker a task with run-task, as delegate_task does. The task must begin and end, and the
 * lead's call answer `completed` with the worker's answer. Red on 17e73c6ebc: the worker resumes onto the question,
 * the task never goes in, and the call has not answered when the wait ends.
 *
 * The CLIs are stand-ins named `claude` (node scripts, as an npm install of Claude Code is) that run Tars's own hook
 * scripts, keep a transcript where Claude Code keeps it with its `session-owner` record, continue the session
 * `--resume` names, and, as Claude Code 2.1.352 does, ask which account to continue on when that session was begun on
 * another account than .claude.json's (and the move is not among `approvedAccountMoves`): SessionStart runs, the
 * question is drawn, the task is dropped, and an Esc exits.
 */

const HOOKS = path.resolve('hooks');
const OLD = { acct: 'aaaa1111-0000-4000-8000-000000000001', org: 'aaaa2222-0000-4000-8000-000000000001' };
const NEW = { acct: 'bbbb1111-0000-4000-8000-000000000002', org: 'bbbb2222-0000-4000-8000-000000000002' };

const STAND_IN = String.raw`
const fs = require('fs'), path = require('path'), crypto = require('crypto');
const { spawnSync } = require('child_process');
const id = process.env.CLAUDE_AGENT_ID;
const args = process.argv.slice(2);
const resumed = args.indexOf('--resume');
const sid = resumed === -1 ? crypto.randomUUID() : args[resumed + 1];
const dir = path.join(process.env.HOME, '.claude', 'projects', process.cwd().replace(/[^a-zA-Z0-9]/g, '-'));
fs.mkdirSync(dir, { recursive: true });
const transcript = path.join(dir, sid + '.jsonl');
if (!fs.existsSync(transcript)) fs.writeFileSync(transcript, '');
const record = (file, o) => fs.appendFileSync(path.join(process.env.HOME, file), JSON.stringify({ at: new Date().toISOString(), id, ...o }) + '\n');
const line = (o) => fs.appendFileSync(transcript, JSON.stringify(o) + '\n');
const dashes = args.indexOf('--');
const launchPrompt = dashes === -1 ? '' : args.slice(dashes + 1).join(' ');
// Who is signed in, and who began this session: Claude Code's own records.
const config = JSON.parse(fs.readFileSync(path.join(process.env.HOME, '.claude.json'), 'utf8'));
const login = config.oauthAccount;
const owners = fs.readFileSync(transcript, 'utf8').split('\n').filter((l) => l.includes('"session-owner"')).map((l) => JSON.parse(l));
const owner = owners[owners.length - 1];
const approved = config.approvedAccountMoves || {};
const asks = !!owner && (owner.accountUuid !== login.accountUuid || owner.organizationUuid !== login.organizationUuid)
  && !approved['login:' + owner.accountUuid + ':' + owner.organizationUuid + '>login:' + login.accountUuid + ':' + login.organizationUuid];
record('launches.jsonl', { pid: process.pid, sid, resume: resumed === -1 ? null : args[resumed + 1], prompt: launchPrompt, asks });
if (!owner) line({ type: 'session-owner', accountUuid: login.accountUuid, organizationUuid: login.organizationUuid, via: 'login', sessionId: sid });
const hook = (name, payload) => spawnSync('/bin/bash', [path.join(HOOKS, name)], {
  input: JSON.stringify({ session_id: sid, cwd: process.cwd(), transcript_path: transcript, ...payload }), env: process.env, timeout: 20000,
});
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const api = (route, body) => fetch(process.env.CLAUDE_MGR_API_URL + route, {
  method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + process.env.CLAUDE_MGR_API_TOKEN, 'X-Tars-Caller-Id': id }, body: JSON.stringify(body),
});

async function turn(prompt) {
  record('prompts.jsonl', { sid, prompt });
  hook('user-prompt-submit.sh', { hook_event_name: 'UserPromptSubmit', prompt });
  line({ type: 'user', timestamp: new Date().toISOString(), message: { role: 'user', content: prompt } });
  // The lead, told to, hands the worker a task, as delegate_task does, and keeps what the call answers.
  if (id === 'lead' && prompt.includes('DELEGATE>>')) {
    const answer = await api('/api/agents/worker/run-task', { task: 'TASK>> draw the board' });
    record('calls.jsonl', { status: answer.status, body: await answer.json() });
  }
  // The same, to the keeper, which a person woke onto the question and has not answered yet.
  if (id === 'lead' && prompt.includes('DELEGATE2>>')) {
    const answer = await api('/api/agents/keeper/run-task', { task: 'TASK2>> sort the inbox' });
    record('calls2.jsonl', { status: answer.status, body: await answer.json() });
  }
  const said = id === 'worker' && prompt.includes('TASK>>') ? 'BOARD-DRAWN' : 'done';
  line({ type: 'assistant', timestamp: new Date().toISOString(), message: { role: 'assistant', content: [{ type: 'text', text: said }] } });
  await sleep(300);
  hook('on-stop.sh', { hook_event_name: 'Stop', stop_hook_active: false, last_assistant_message: said });
}

process.stdin.setRawMode(true);
hook('session-start.sh', { hook_event_name: 'SessionStart', source: resumed === -1 ? 'startup' : 'resume' });
let queue = Promise.resolve();
let asking = asks;
let buffer = '';
let pasting = false;
if (asking) {
  // Claude Code's question, its rows as 2.1.352 draws them; the task on the command line is dropped.
  process.stdout.write('\r\n This session belongs to another account\r\n Started as old@example.com · Logged in as new@example.com\r\n\r\n'
    + ' ❯ 1. Copy to new@example.com and continue\r\n   2. Continue, and don\'t ask again for this pair of accounts\r\n   3. Exit Claude Code\r\n\r\n'
    + ' enter to confirm · esc to exit');
} else {
  process.stdout.write('SCREEN-OF-' + id + ' session ' + sid + '\r\n> ');
  if (launchPrompt.trim()) queue = queue.then(() => turn(launchPrompt));
}
process.stdin.on('data', (data) => {
  if (asking) {
    record('question-keys.jsonl', { keys: data.toString('hex') });
    // Esc (a bracketed paste opens with one) is "Exit Claude Code"; Enter, the first answer, copies the conversation
    // to the account signed in and goes on in it, at its prompt. The task the command line carried stays dropped.
    if (data.toString().startsWith('\x1b')) process.exit(0);
    if (data.toString().includes('\r')) {
      asking = false;
      line({ type: 'session-owner', accountUuid: login.accountUuid, organizationUuid: login.organizationUuid, via: 'login', sessionId: sid });
      process.stdout.write('\x1b[2J\x1b[HSCREEN-OF-' + id + ' session ' + sid + '\r\n> ');
    }
    return;
  }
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

type Agent = { id: string; status: string; cliRunning?: boolean; currentSessionId?: string; newConversation?: { why: string } };
type Api = { electronAPI: { agent: {
  start(p: { id: string; prompt: string }): Promise<unknown>;
  wake(id: string): Promise<{ success: boolean; error?: string }>;
  list(): Promise<Agent[]>;
  get(id: string): Promise<Agent>;
  sendInput(p: { id: string; input: string }): Promise<{ success: boolean }>;
} } };

const lines = (file: string) => (fs.existsSync(file) ? fs.readFileSync(file, 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l)) : []);

test.skip(process.platform === 'win32', 'the sleep pass reads the process table through ps, which Windows has none of: there no agent is put to sleep (agent-sleep.ts), and the stand-ins are node scripts run by their #! line. The resume rule itself is the same code on every system, held by __tests__/electron/claude-session-owner.test.ts');

test('a task handed to an asleep agent, whose conversation was begun on another Claude account, wakes it and runs', async () => {
  test.setTimeout(240_000);
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'dorothy-e2e-asleep-task-'));
  const project = path.join(home, 'projects', 'demo');
  const dir = path.join(home, '.tars');
  const bin = path.join(home, 'bin');
  for (const d of [project, dir, bin]) fs.mkdirSync(d, { recursive: true });
  const cli = path.join(bin, 'claude');
  fs.writeFileSync(cli, `#!${process.execPath}\nconst HOOKS = ${JSON.stringify(HOOKS)};\n${STAND_IN}`, { mode: 0o755 });
  const agent = (id: string, name: string, role = 'worker') => ({
    id, name, character: 'robot', provider: 'claude', status: 'idle', role, permissionMode: 'normal',
    projectPath: project, skills: [], cliPath: cli, createdAt: '2026-12-18T08:00:00.000Z', lastActivity: '2026-12-18T08:00:00.000Z',
  });
  fs.writeFileSync(path.join(dir, 'agents.json'), JSON.stringify([agent('lead', 'Project Lead', 'orchestrator'), agent('worker', 'Board Worker'), agent('keeper', 'Inbox Keeper')], null, 2));
  fs.writeFileSync(path.join(dir, 'projects.json'), JSON.stringify([project]));
  fs.writeFileSync(path.join(dir, 'hermes-connection.json'), JSON.stringify({ mode: 'local', localPort: 9, authMode: 'token' }));
  fs.writeFileSync(path.join(dir, 'app-settings.json'), JSON.stringify({ autoStartAgentsOnLaunch: false, ollamaBaseUrl: 'http://127.0.0.1:9' }));
  const claudeJson = path.join(home, '.claude.json');
  /** Claude Code signed in to `who`: Tars writes this file too (the folders' trust), so only the sign-in is changed. */
  const signIn = (who: { acct: string; org: string }) => {
    const now = fs.existsSync(claudeJson) ? JSON.parse(fs.readFileSync(claudeJson, 'utf8')) : {};
    fs.writeFileSync(claudeJson, JSON.stringify({ ...now, oauthAccount: { accountUuid: who.acct, organizationUuid: who.org, emailAddress: 'someone@example.com' } }));
  };
  signIn(OLD);
  const launchesFile = path.join(home, 'launches.jsonl');
  const promptsFile = path.join(home, 'prompts.jsonl');
  const callsFile = path.join(home, 'calls.jsonl');
  const port = apiPort(31304);
  const dist = path.resolve('electron', 'dist');

  const app = await launchSandboxed(electron, home, {
    env: { NODE_ENV: 'development', DOROTHY_DEV_URL: DEV_URL, DOROTHY_API_PORT: port, DOROTHY_E2E: '1' },
  });
  try {
    const page = await app.firstWindow();
    await page.goto(`${DEV_URL}/agents`, { waitUntil: 'domcontentloaded' });
    await page.waitForFunction(() => !!(window as unknown as Partial<Api>).electronAPI);
    const list = () => page.evaluate(() => (window as unknown as Api).electronAPI.agent.list());
    const get = (id: string) => page.evaluate((i) => (window as unknown as Api).electronAPI.agent.get(i), id);

    for (const id of ['lead', 'worker', 'keeper']) await page.evaluate((i) => (window as unknown as Api).electronAPI.agent.start({ id: i, prompt: '' }), id);
    await expect.poll(async () => (await list()).filter((a) => a.cliRunning && a.currentSessionId).length, { timeout: 90_000 }).toBe(3);
    const first = Object.fromEntries(lines(launchesFile).map((l) => [l.id, l]));
    const launchesOf = (id: string) => lines(launchesFile).filter((l) => l.id === id);
    const keysOf = (id: string) => lines(path.join(home, 'question-keys.jsonl')).filter((k) => k.id === id).map((k) => k.keys);

    // ── The worker and the keeper rest 40 minutes, and the pass that runs every minute puts them to sleep ──
    const restAndCheck = () => app.evaluate(async (_e, { dist }) => {
      const req = process.mainModule!.require;
      const { agents } = req(`${dist}/core/agent-manager.js`);
      const fortyMinutesAgo = new Date(Date.now() - 40 * 60_000).toISOString();
      for (const id of ['worker', 'keeper']) {
        const w = agents.get(id);
        w.statusSince = w.restSince = fortyMinutesAgo;
        w.lastTurnStartedAt = undefined;
        w.workHandedAt = undefined;
      }
      return req(`${dist}/services/agent-sleep.js`).checkSleep() as Promise<Array<{ agentId: string; slept: boolean; why?: string }>>;
    }, { dist });
    await expect.poll(async () => {
      await restAndCheck();
      return `${(await get('worker')).status} ${(await get('keeper')).status}`;
    }, { timeout: 30_000, intervals: [500] }).toBe('asleep asleep');

    // ── The owner signs Claude Code in to another account ──
    signIn(NEW);

    // ── 1. The lead hands the asleep worker a task: a new conversation takes it, and everyone is told ──
    const handedAt = Date.now();
    await page.evaluate(() => (window as unknown as Api).electronAPI.agent.sendInput({ id: 'lead', input: 'DELEGATE>> give the worker the board\r' }));
    await expect.poll(() => launchesOf('worker').length, { timeout: 30_000, message: 'the worker was woken' }).toBe(2);
    const wake = launchesOf('worker')[1];
    // The call answers once the task has ended: its turn began and ended.
    let call: { status: number; body: Record<string, unknown> } | undefined;
    let worker: Agent | undefined;
    let keptOutput = '';
    try {
      await expect.poll(() => (call = lines(callsFile)[0]), { timeout: 90_000, message: 'the lead\'s run-task answered' }).toBeTruthy();
    } finally {
      worker = await get('worker').catch(() => undefined);
      // Its kept output, which the Logs page reads (agent:get gives the terminal's screen instead).
      keptOutput = await app.evaluate((_e, { dist }) => {
        const { agents } = process.mainModule!.require(`${dist}/core/agent-manager.js`);
        return (agents.get('worker').output as string[]).join('');
      }, { dist }).catch(() => '');
      recordValues({
        first: first.worker, wake, call, sinceHandedMs: Date.now() - handedAt,
        workerPrompts: lines(promptsFile).filter((p) => p.id === 'worker'),
        keysIntoTheWorkersQuestion: keysOf('worker'),
        worker: worker && { status: worker.status, newConversation: worker.newConversation }, keptOutputTail: keptOutput.slice(-600),
      });
    }

    expect(wake.asks, 'the worker was woken onto Claude Code\'s question which account to continue on').toBe(false);
    expect(wake.resume, 'a conversation Claude Code would ask about is not resumed by a start with a task: a new one is started').toBeNull();
    expect(wake.prompt).toContain('TASK>> draw the board');
    expect(wake.prompt, 'the agent is told its conversation is a new one').toContain('[Tars: this session is a new conversation.');
    expect(lines(promptsFile).filter((p) => p.id === 'worker' && p.prompt.includes('TASK>> draw the board')).length).toBe(1);
    expect(call!.status).toBe(200);
    expect(call!.body).toMatchObject({ ok: true, started: true, outcome: 'completed', newConversation: { why: 'begun-on-another-claude-account' } });
    expect(String(call!.body.text ?? '')).toContain('BOARD-DRAWN');
    expect(worker?.newConversation?.why).toBe('begun-on-another-claude-account');
    expect(keptOutput, 'its output says it').toContain('[Tars] This session is a new conversation');
    expect(keysOf('worker'), 'nothing was typed into the question').toEqual([]);

    // ── 2. A person wakes the keeper from the window, with no task: it resumes, and the question is theirs ──
    const woke = await page.evaluate(() => (window as unknown as Api).electronAPI.agent.wake('keeper'));
    await expect.poll(() => launchesOf('keeper').length, { timeout: 30_000, message: 'the keeper was woken' }).toBe(2);
    const keeperWake = launchesOf('keeper')[1];
    await expect.poll(async () => (await get('keeper')).currentSessionId, { timeout: 30_000, message: 'its session registered' }).toBe(first.keeper.sid);
    // The lead hands it a task while the question shows: refused at once, with why, and taken back.
    const handed2At = Date.now();
    await page.evaluate(() => (window as unknown as Api).electronAPI.agent.sendInput({ id: 'lead', input: 'DELEGATE2>> give the keeper the inbox\r' }));
    let call2: { status: number; body: Record<string, unknown> } | undefined;
    try {
      await expect.poll(() => (call2 = lines(path.join(home, 'calls2.jsonl'))[0]), { timeout: 30_000, message: 'the lead\'s second run-task answered' }).toBeTruthy();
    } finally {
      recordValues({ woke, keeperWake, call2, call2Ms: Date.now() - handed2At, keysBeforeTheAnswer: keysOf('keeper') });
    }
    expect(woke.success).toBe(true);
    expect(keeperWake.resume, 'a start with no task resumes: the person may keep the conversation').toBe(first.keeper.sid);
    expect(keeperWake.asks).toBe(true);
    expect(call2!.status).toBe(409);
    expect(call2!.body).toMatchObject({ code: 'account_question', started: false });
    expect(keysOf('keeper'), 'nothing Tars typed went into the question').toEqual([]);
    // The person answers "Copy to ... and continue": the task taken back does not go in by itself.
    await page.evaluate(() => (window as unknown as Api).electronAPI.agent.sendInput({ id: 'keeper', input: '\r' }));
    await expect.poll(() => keysOf('keeper'), { timeout: 10_000 }).toEqual(['0d']);
    await new Promise((r) => setTimeout(r, 4_000));
    const keeperPrompts = lines(promptsFile).filter((p) => p.id === 'keeper');
    recordValues({ keysAfterTheAnswer: keysOf('keeper'), keeperPrompts });
    expect(keeperPrompts.filter((p) => p.prompt.includes('TASK2>>')), 'the task its sender was told to send again never ran').toEqual([]);
  } finally {
    await app.close().catch(() => { /* gone */ });
  }
});

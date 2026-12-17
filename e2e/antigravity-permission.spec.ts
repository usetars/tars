import { test, expect, _electron as electron } from '@playwright/test';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { launchSandboxed, recordValues, removeHome, stepShot } from './fixture.mjs';
import { DEV_URL, apiPort } from './ports.mjs';

/**
 * An Antigravity agent stopped at a permission question reads as waiting for an answer, with the question, in the real
 * app (2.1.0), once with the classic shell and once with the new interface. agy fires no hook for it: in the test app on
 * 2026-12-16, two agents read `running` while the real agy 1.5.32 waited for good.
 *
 * Agent `ag` runs a stand-in named `agy`, which at its task runs Tars's own hooks as agy does (SessionStart,
 * PreInvocation, Stop), draws the two questions the real 1.5.32 drew, byte for byte but for the paths, one after the
 * other, and waits at each for an answer typed in its terminal. Meanwhile the orchestrator sends it a message.
 * Asserted:
 * 1. at each question, ag is waiting on a permission, and what it asks about is the file, then the command;
 * 2. nothing of the message reaches the terminal while a question is drawn: its Enter would answer yes;
 * 3. each answered at the keyboard, yes to the first and no to the second, ag runs again, then rests; and the message goes in once the turn has ended.
 * Red before the change: ag reads running through both questions.
 * The artefact: values.json (the status and what it waits on, at each step, every key the stand-in got), screenshots.
 */

const HOOKS = path.resolve('hooks', 'antigravity');
const RULE = '─'.repeat(120);
const STAND_IN = String.raw`
const fs = require('fs'), path = require('path'), crypto = require('crypto');
const { spawnSync } = require('child_process');
if (process.argv[2] === 'models') { process.stdout.write('Error: Please sign in to view available models.\n'); process.exit(1); }
const HOME = process.env.HOME;
const conv = crypto.randomUUID();
const log = (o) => fs.appendFileSync(path.join(HOME, 'agy.jsonl'), JSON.stringify({ at: Date.now(), ...o }) + '\n');
const logs = path.join(HOME, '.gemini', 'antigravity-cli', 'brain', conv, '.system_generated', 'logs');
let steps = 0;
const step = (o) => { fs.mkdirSync(logs, { recursive: true }); fs.appendFileSync(path.join(logs, 'transcript.jsonl'), JSON.stringify({ step_index: steps++, status: 'DONE', created_at: new Date().toISOString().replace(/\.\d+Z$/, 'Z'), ...o }) + '\n'); };
const hook = (script, payload) => spawnSync('/bin/bash', [path.join(HOOKS, script)], { input: JSON.stringify({ conversationId: conv, cwd: process.cwd(), transcriptPath: path.join(logs, 'transcript.jsonl'), ...payload }), env: process.env, timeout: 20000 });
const END = '\x1b[90mesc to cancel\x1b[m\x1b[84X\x1b[84C\x1b[2mGemini 4 Hydrogen · low\x1b[m';
const NAV = '\x1b[94;1m↑/↓\x1b[90;22m Navigate · ';
const QUESTIONS = [
  ['\x1b[33;1mCreate file\x1b[m', '\x1b[90m' + RULE + '\x1b[m', '', '\x1b[37;1m/work/demo/question.txt\x1b[m  \x1b[32m+1\x1b[m', '\x1b[37m  \x1b[90m1 \x1b[39;48;5;65m \x1b[32m+  \x1b[39moui\x1b[K\x1b[m', '',
    '\x1b[1mAllow creation of this file?\x1b[m', '\x1b[94m> 1. Yes, allow creation\x1b[K\x1b[m', '  2. No, deny creation', '', '  ' + NAV + '\x1b[94;1mf\x1b[90;22m full diff\x1b[m', END],
  ['\x1b[33;1mCommand\x1b[m', '\x1b[90m' + RULE + '\x1b[m', '', '\x1b[37;1mRequesting permission for:\x1b[m', '\x1b[37m   date > heure.txt\x1b[m', '',
    '\x1b[1mRun this command?\x1b[m', '\x1b[94m> 1. Yes, run command\x1b[K\x1b[m', "  2. Yes, and always allow in this conversation for commands that start with 'date > heure.txt'",
    "  3. Yes, and always allow for commands that start with 'date > heure.txt' (Persist to settings.json)", '  4. No, cancel', '', '  ' + NAV + '\x1b[94;1mtab\x1b[90;22m Amend · \x1b[94;1mctrl+g\x1b[90;22m edit/expand command\x1b[m', END],
];
const draw = (rows) => process.stdout.write('\x1b[2J\x1b[H' + rows.join('\r\n'));
const field = () => draw(['', RULE, '> ', RULE, '? for shortcuts']);
let answer = null;
let typed = '', pasting = false, first = true, queue = Promise.resolve();
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function turn(prompt) {
  log({ turn: prompt });
  if (first) hook('session-start.sh', { hookEventName: 'SessionStart', lastUserInput: prompt });
  step({ source: 'USER_EXPLICIT', type: 'USER_INPUT', content: prompt });
  hook('turn-start.sh', { hookEventName: 'PreInvocation', invocationNum: 0, lastUserInput: prompt });
  if (first) {
    first = false;
    for (const [i, q] of QUESTIONS.entries()) {
      draw(q); log({ asks: i });
      await new Promise((resolve) => { answer = resolve; });
      answer = null; log({ answered: i });
      draw(['● Working', '', '> ', END]);
      await sleep(3500);
    }
  }
  step({ source: 'MODEL', type: 'PLANNER_RESPONSE', model: 'gemini-4-hydrogen-low', input_tokens: 10, cache_read_tokens: 0, output_tokens: 5, content: 'Done.' });
  hook('on-stop.sh', { hookEventName: 'Stop', terminationReason: 'NO_TOOL_CALL', error: '', fullyIdle: true });
  log({ ended: prompt }); field();
}
process.stdin.setRawMode(true);
process.stdin.on('data', (data) => {
  const keys = data.toString();
  if (answer) { log({ atQuestion: keys }); if (keys.includes('\r')) answer(); return; }
  for (const piece of keys.split(/(\x1b\[20[01]~)/)) {
    if (piece === '\x1b[200~') { pasting = true; continue; }
    if (piece === '\x1b[201~') { pasting = false; continue; }
    for (const ch of piece) {
      if (ch === '\r' && !pasting) { const p = typed; typed = ''; if (p.trim()) queue = queue.then(() => turn(p)); } else typed += ch;
    }
  }
});
process.stdin.resume();
log({ launched: process.argv.slice(2) }); field();
const at = process.argv.indexOf('-i');
if (at > 0) queue = queue.then(() => turn(process.argv[at + 1]));
`;

type Agent = { id: string; status: string; waitingReason?: string; waitingOn?: { kind: string; text: string }; cliRunning?: boolean };
type Api = { electronAPI: { agent: { start(p: { id: string; prompt: string }): Promise<unknown>; list(): Promise<Agent[]>; sendInput(p: { id: string; input: string }): Promise<unknown> } } };

test.skip(process.platform === 'win32', 'the stand-in runs the bash hooks; the reading of the screen is platform-free and its unit tests run everywhere');

for (const newInterface of [false, true]) {
  test(`an Antigravity agent at a permission question is waiting, and says on what${newInterface ? ' (new interface)' : ''}`, async () => {
    test.setTimeout(240_000);
    const home = fs.mkdtempSync(path.join(os.tmpdir(), `dorothy-e2e-agy-asks-${newInterface ? 'ni' : 'classic'}-`));
    const project = path.join(home, 'projects', 'demo');
    const dir = path.join(home, '.tars');
    const bin = path.join(home, 'bin');
    for (const d of [project, dir, bin]) fs.mkdirSync(d, { recursive: true });
    const agy = path.join(bin, 'agy');
    fs.writeFileSync(agy, `#!${process.execPath}\nconst HOOKS = ${JSON.stringify(HOOKS)};\nconst RULE = ${JSON.stringify(RULE)};\n${STAND_IN}`, { mode: 0o755 });
    const agent = (id: string, name: string, role: string, provider: string) => ({
      id, name, character: 'robot', provider, status: 'idle', role, projectPath: project, skills: [], permissionMode: 'normal',
      ...(provider === 'antigravity' ? { cliPath: agy } : {}), createdAt: '2026-12-16T08:00:00.000Z', lastActivity: '2026-12-16T08:00:00.000Z',
    });
    fs.writeFileSync(path.join(dir, 'agents.json'), JSON.stringify([agent('lead', 'Project Lead', 'orchestrator', 'claude'), agent('ag', 'Antigravity Agent', 'worker', 'antigravity')], null, 2));
    fs.writeFileSync(path.join(dir, 'projects.json'), JSON.stringify([project]));
    fs.writeFileSync(path.join(dir, 'app-settings.json'), JSON.stringify({ autoStartAgentsOnLaunch: false, ollamaBaseUrl: 'http://127.0.0.1:9', newInterface, cliPaths: { antigravity: agy, additionalPaths: [bin] } }));
    const lines = () => (fs.existsSync(path.join(home, 'agy.jsonl')) ? fs.readFileSync(path.join(home, 'agy.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l) as Record<string, unknown>) : []);
    const port = apiPort(newInterface ? 31670 : 31669);
    const dist = path.resolve('electron', 'dist');
    const seen: Record<string, unknown> = { newInterface };
    const app = await launchSandboxed(electron, home, { env: { NODE_ENV: 'development', DOROTHY_DEV_URL: DEV_URL, DOROTHY_API_PORT: port, DOROTHY_E2E: '1' } });
    try {
      const page = await app.firstWindow();
      await page.goto(`${DEV_URL}/agents`, { waitUntil: 'domcontentloaded' });
      await page.waitForFunction(() => !!(window as unknown as Partial<Api>).electronAPI, null, { timeout: 120_000 });
      const ag = async () => { const a = (await page.evaluate(() => (window as unknown as Api).electronAPI.agent.list())).find((x) => x.id === 'ag')!; return { status: a.status, waitingReason: a.waitingReason, waitingOn: a.waitingOn }; };
      const states: Array<{ step: string; ag: unknown }> = [];
      seen.states = states;
      await page.evaluate(() => { void (window as unknown as Api).electronAPI.agent.start({ id: 'ag', prompt: 'Create the file, then run the command' }); });

      let sent = false;
      for (const [i, about] of ['Allow creation of this file? /work/demo/question.txt', 'Run this command? date > heure.txt'].entries()) {
        await expect.poll(() => lines().some((l) => l.asks === i), { timeout: 60_000, message: `question ${i} drawn` }).toBe(true);
        const waiting = await expect.poll(async () => (await ag()).status, { timeout: 10_000 }).toBe('waiting').then(() => true, () => false);
        states.push({ step: `question ${i}`, ag: await ag() });
        expect.soft(waiting, `1: at question ${i}, the agent reads waiting`).toBe(true);
        expect.soft(await ag(), '1: and says on what').toEqual({ status: 'waiting', waitingReason: 'permission', waitingOn: { kind: 'permission', text: about } });
        await stepShot(page, `agy-question-${i}-${newInterface ? 'new' : 'classic'}`);
        if (!sent) {
          sent = true;
          const token = await app.evaluate((_e, { dist }) => process.mainModule!.require(`${dist}/core/agent-tokens.js`).mintAgentToken('lead') as string, { dist });
          const res = await fetch(`http://127.0.0.1:${port}/api/agents/ag/message`, { method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` }, body: JSON.stringify({ message: 'MARK-FROM-LEAD the review is ready' }), signal: AbortSignal.timeout(30_000) });
          seen.message = { status: res.status, body: await res.json().catch(() => null) };
        }
        await page.waitForTimeout(4_000);
        expect.soft(lines().filter((l) => l.atQuestion !== undefined).length, '2: something was typed into the question').toBe(i);
        // The person answers, in the agent's terminal: yes to the file, and to the command the arrows down to no.
        for (const input of i === 0 ? ['\r'] : ['\x1b[B', '\x1b[B', '\x1b[B', '\r']) await page.evaluate((keys) => (window as unknown as Api).electronAPI.agent.sendInput({ id: 'ag', input: keys }), input);
        await expect.poll(async () => (await ag()).status, { timeout: 10_000, message: `3: question ${i} answered, the agent runs` }).toBe('running');
        states.push({ step: `question ${i} answered`, ag: await ag() });
      }
      await expect.poll(() => lines().filter((l) => l.ended !== undefined).length, { timeout: 40_000, message: '3: the turn ended, then the message ran' }).toBe(2);
      await expect.poll(async () => (await ag()).status, { timeout: 10_000 }).not.toBe('waiting');
      states.push({ step: 'the end', ag: await ag() });
      expect(String(lines().filter((l) => l.turn !== undefined)[1].turn), "3: the orchestrator's message, after the turn").toContain('MARK-FROM-LEAD');
    } finally {
      recordValues({ ...seen, log: lines() });
      await app.close().catch(() => undefined);
      await removeHome(home);
    }
  });
}

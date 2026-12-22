import { test, expect, _electron as electron } from '@playwright/test';
import type { Page } from '@playwright/test';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { launchSandboxed, markWhatsNewSeen, recordValues, removeHome, stepShot } from './fixture.mjs';
import { DEV_URL, apiPort } from './ports.mjs';
import { LATEST_RELEASE, WHATS_NEW_STORAGE_KEY } from '@/data/changelog';

/**
 * An agent whose Claude Code asked a question before its session takes the first task sent to it (2.1.0), in the real
 * app, once with the classic shell and once with the new interface.
 *
 * Claude Code asks "Adding a new directory" about each folder handed with --add-dir that ~/.claude.json does not
 * trust, before its session starts and with no hook to say so. The person answers with an arrow and Enter in the
 * agent's panel. Tars read those keys as keys in the input field, and every task sent to that agent then waited for
 * good behind "a draft Tars cannot read".
 *
 * The CLI is a stand-in named `claude` that asks as Claude Code does (the folders of its --add-dir against
 * ~/.claude.json, a folder above counting), takes the answer from the keyboard, then runs Tars's own hook scripts and
 * writes its transcript. Four workers of one project, started from the window with no task:
 * 1. `fresh`, with no folder of its own: it asks nothing, since the one folder it is handed is Tars's, which Tars
 *    trusts before the launch. Red before the fix: it asks about ~/.tars, at every start.
 * 2. `asked`, with a secondary project, the person's choice, which Tars does not trust for them: the question is
 *    answered at the keyboard, the session starts, and the task its orchestrator then hands it reaches it and ends.
 *    Red before the fix: the task never goes in.
 *    Then Tars quits and starts again, and the agent's conversation is resumed: asked again, answered again, and the
 *    next task reaches it too. Red before the fix: that one never goes in either.
 * 3. `typing`, the same, whose session starts 4 s after the answer, while the person types a message: the task waits,
 *    the message stays whole in the field; sent, it goes alone, and the task goes in after it. Green before the fix;
 *    red when the start of a session empties the field.
 * 4. `words`, the same, whose person types at the question itself and sends it, which the question refuses, then
 *    answers: the CLI keeps those words and shows them in its field, as Claude Code 2.1.347 does ("your text is
 *    kept"). The task waits behind them; sent, they go alone, and the task goes in after. Green before the fix; red
 *    when the Enter that answered is taken to have emptied the field.
 * The artefact: values.json (the questions asked, the field as Tars has it after each key and each step, every line each
 * CLI got with its time, the tasks), screenshots.
 */

const HOOKS = path.resolve('hooks');
const OWN_WORDS = 'look at the login page first';

const STAND_IN = String.raw`
const fs = require('fs'), path = require('path'), crypto = require('crypto');
const { spawnSync } = require('child_process');
const id = process.env.CLAUDE_AGENT_ID;
const args = process.argv.slice(2);
if (args.includes('--version')) { console.log('2.1.347 (Claude Code)'); process.exit(0); }
const resumed = args.indexOf('--resume');
const sid = resumed === -1 ? crypto.randomUUID() : args[resumed + 1];
const dir = path.join(process.env.HOME, '.claude', 'projects', process.cwd().replace(/[^a-zA-Z0-9]/g, '-'));
fs.mkdirSync(dir, { recursive: true });
const transcript = path.join(dir, sid + '.jsonl');
const record = (file, o) => fs.appendFileSync(path.join(process.env.HOME, file), JSON.stringify({ at: Date.now(), id, ...o }) + '\n');
const hook = (name, payload) => spawnSync('/bin/bash', [path.join(HOOKS, name)], {
  input: JSON.stringify({ session_id: sid, cwd: process.cwd(), transcript_path: transcript, ...payload }), env: process.env, timeout: 20000,
});
const line = (o) => fs.appendFileSync(transcript, JSON.stringify({ sessionId: sid, timestamp: new Date().toISOString(), ...o }) + '\n');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// The folders handed that ~/.claude.json does not trust, themselves or by a folder above them.
let projects = {};
try { projects = JSON.parse(fs.readFileSync(path.join(process.env.HOME, '.claude.json'), 'utf8')).projects || {}; } catch {}
const trusted = (folder) => {
  for (let at = fs.realpathSync(folder); ; at = path.dirname(at)) {
    if (projects[at] && projects[at].hasTrustDialogAccepted === true) return true;
    if (path.dirname(at) === at) return false;
  }
};
const asks = args.filter((_, i) => args[i - 1] === '--add-dir').filter((folder) => !trusted(folder));

let onKey = () => {};
process.stdin.setRawMode(true);
process.stdin.on('data', (data) => onKey(data.toString()));

/** The question, as Claude Code draws it: the arrows move, Enter answers. "No" is the first, as a person must move. */
function ask(folder) {
  return new Promise((resolve) => {
    let yes = false;
    let moved = false;
    let kept = buffer;
    const draw = () => process.stdout.write('\x1b[2J\x1b[HAdding a new directory:\r\n\r\n ' + folder + '\r\n\r\n Your answer holds for this session.\r\n\r\n '
      + (yes ? '  ' : '> ') + 'No, start without it\r\n ' + (yes ? '> ' : '  ') + 'Yes, add it\r\n\r\n enter to confirm, esc to exit\r\n');
    record('questions.jsonl', { folder });
    draw();
    onKey = (keys) => {
      for (const key of keys.match(/\x1b\[[A-D]|[^\x1b]/g) || []) {
        // Kept for the field. An Enter on them alone answers nothing: an arrow first.
        if (key >= ' ' && key.length === 1) { kept += key; moved = false; continue; }
        if (key === '\x1b[A' || key === '\x1b[B') { yes = !yes; moved = true; draw(); }
        if (key === '\r' && (moved || !kept)) {
          onKey = early;
          buffer = yes ? kept : '';
          record('answers.jsonl', { folder, yes });
          resolve();
          return;
        }
      }
    };
  });
}

let buffer = '';
let pasting = false;
let queue = Promise.resolve();
/** What is typed before the prompt is up stays in the terminal, and the field shows it. */
const early = (keys) => { buffer += keys; };
function field(keys) {
  for (const piece of keys.split(/(\x1b\[20[01]~)/)) {
    if (piece === '\x1b[200~') { pasting = true; continue; }
    if (piece === '\x1b[201~') { pasting = false; continue; }
    for (const ch of piece) {
      if (ch === '\r' && !pasting) {
        const typed = buffer;
        buffer = '';
        if (typed.trim()) { record('typed.jsonl', { prompt: typed }); queue = queue.then(() => turn(typed)); }
      } else buffer += ch;
    }
  }
  process.stdout.write('\r\x1b[K> ' + buffer.split('\n').pop());
}

async function turn(prompt) {
  hook('user-prompt-submit.sh', { hook_event_name: 'UserPromptSubmit', prompt });
  line({ type: 'user', message: { role: 'user', content: prompt } });
  const answer = 'Answered: ' + (prompt.match(/[A-Z]+>>/) || ['your words'])[0];
  line({ type: 'assistant', message: { id: 'msg-' + Date.now(), role: 'assistant', content: [{ type: 'text', text: answer }] } });
  await sleep(200);
  hook('on-stop.sh', { hook_event_name: 'Stop', stop_hook_active: false, last_assistant_message: answer });
  line({ type: 'system', subtype: 'turn_duration', durationMs: 1 });
}

(async () => {
  for (const folder of asks) await ask(folder);
  onKey = early;
  // A conversation from the start, so that one whose task never came is resumed too.
  if (!fs.existsSync(transcript)) line({ type: 'user', message: { role: 'user', content: 'started' } });
  process.stdout.write('\x1b[2J\x1b[Hstarting\r\n');
  if (id === 'typing') await sleep(4000);
  const source = resumed === -1 ? 'startup' : 'resume';
  record('sessions.jsonl', { source });
  hook('session-start.sh', { hook_event_name: 'SessionStart', source });
  process.stdout.write('SCREEN-OF-' + id + '\r\n');
  onKey = field;
  field('');
})();
`;

type Line = { at: number; id: string; folder?: string; prompt?: string; source?: string };
type Agent = { id: string; status: string; currentSessionId?: string };
type Task = { id: string; outcome: string; result?: string };
type Api = { electronAPI: { agent: { start(p: { id: string; prompt: string }): Promise<unknown>; list(): Promise<Agent[]> } } };

test.skip(process.platform === 'win32', 'the stand-in runs the bash hooks; the rule is platform-free and its unit tests run everywhere');

for (const newInterface of [false, true]) {
  test(`the first task reaches an agent whose CLI asked a question before its session${newInterface ? ' (new interface)' : ''}`, async () => {
    test.setTimeout(420_000);
    const home = fs.mkdtempSync(path.join(os.tmpdir(), `dorothy-e2e-asked-${newInterface ? 'ni' : 'classic'}-`));
    const project = path.join(home, 'projects', 'demo');
    const other = path.join(home, 'projects', 'other');
    const dir = path.join(home, '.tars');
    const bin = path.join(home, 'bin');
    for (const d of [project, other, dir, bin]) fs.mkdirSync(d, { recursive: true });
    const cli = path.join(bin, 'claude');
    fs.writeFileSync(cli, `#!${process.execPath}\nconst HOOKS = ${JSON.stringify(HOOKS)};\n${STAND_IN}`, { mode: 0o755 });
    fs.writeFileSync(path.join(home, '.claude.json'), JSON.stringify({ projects: {} }));
    const agent = (id: string, name: string, over: Record<string, unknown> = {}) => ({
      id, name, character: 'robot', provider: 'claude', status: 'idle', role: 'worker', permissionMode: 'normal',
      projectPath: project, skills: [], cliPath: cli, createdAt: '2026-12-16T08:00:00.000Z', lastActivity: '2026-12-16T08:00:00.000Z', ...over,
    });
    fs.writeFileSync(path.join(dir, 'agents.json'), JSON.stringify([
      agent('lead', 'Project Lead', { role: 'orchestrator' }), agent('fresh', 'Fresh'),
      agent('asked', 'Asked', { secondaryProjectPath: other }), agent('typing', 'Typing', { secondaryProjectPath: other }),
      agent('words', 'Words', { secondaryProjectPath: other }),
    ], null, 2));
    fs.writeFileSync(path.join(dir, 'projects.json'), JSON.stringify([project]));
    fs.writeFileSync(path.join(dir, 'app-settings.json'), JSON.stringify({ autoStartAgentsOnLaunch: false, ollamaBaseUrl: 'http://127.0.0.1:9', newInterface }));
    const read = (file: string, id: string) => (fs.existsSync(path.join(home, file)) ? fs.readFileSync(path.join(home, file), 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l) as Line) : [])
      .filter((l) => l.id === id);
    const port = apiPort(newInterface ? 31666 : 31665);
    const dist = path.resolve('electron', 'dist');
    const seen: Record<string, unknown> = { newInterface };
    /** The app on this home, its window ready: opened twice, the second time as after a quit. */
    const open = async () => {
      const app = await launchSandboxed(electron, home, {
        env: { NODE_ENV: 'development', DOROTHY_DEV_URL: DEV_URL, DOROTHY_API_PORT: port, DOROTHY_E2E: '1' },
      });
      const page = await app.firstWindow();
      await page.setViewportSize({ width: 1600, height: 1000 }).catch(() => {});
      await markWhatsNewSeen(page, WHATS_NEW_STORAGE_KEY, String(LATEST_RELEASE.id));
      await page.goto(`${DEV_URL}/`, { waitUntil: 'domcontentloaded' });
      await page.waitForFunction(() => !!(window as unknown as Partial<Api>).electronAPI, null, { timeout: 120_000 });
      const token = await app.evaluate((_e, { dist }) => {
        const req = process.mainModule!.require;
        return req(`${dist}/core/agent-tokens.js`).mintAgentToken('lead') as string;
      }, { dist });
      return { app, page, token };
    };
    let { app, page, token } = await open();
    try {
      const api = async (method: string, route: string, body?: unknown) => {
        const res = await fetch(`http://127.0.0.1:${port}${route}`, {
          method, headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` }, ...(body ? { body: JSON.stringify(body) } : {}),
        });
        return await res.json() as Record<string, unknown>;
      };
      // The field as Tars has it, kept after each step: what makes the task wait, or go in.
      const fields: Array<{ id: string; after: string; draft: unknown }> = [];
      seen.fields = fields;
      const field = async (id: string, after: string) => {
        const draft = await app.evaluate((_e, { dist, id }) => {
          const req = process.mainModule!.require;
          const { ptyProcesses, draftOf } = req(`${dist}/core/pty-manager.js`);
          const terminal = ptyProcesses.get(req(`${dist}/core/agent-manager.js`).agents.get(id)?.ptyId);
          return terminal ? draftOf(terminal) as unknown : null;
        }, { dist, id });
        fields.push({ id, after, draft });
      };
      const start = (id: string) => page.evaluate((who) => { void (window as unknown as Api).electronAPI.agent.start({ id: who, prompt: '' }); }, id);
      /** Registered with Tars, by its hook, as a session of that source. */
      const registered = async (id: string, source = 'startup') => read('sessions.jsonl', id).some((l) => l.source === source)
        && !!(await page.evaluate(() => (window as unknown as Api).electronAPI.agent.list())).find((a) => a.id === id)?.currentSessionId;
      const questions = (id: string) => read('questions.jsonl', id).map((l) => l.folder!);
      const typed = (id: string) => read('typed.jsonl', id).map((l) => l.prompt!);

      // 1. Nothing asked about the folder Tars itself hands the agent.
      await start('fresh');
      await expect.poll(async () => questions('fresh').length > 0 || await registered('fresh'), { timeout: 60_000 }).toBe(true);
      const trusts = Object.entries((JSON.parse(fs.readFileSync(path.join(home, '.claude.json'), 'utf8')) as { projects: Record<string, { hasTrustDialogAccepted?: boolean }> }).projects)
        .filter(([, p]) => p.hasTrustDialogAccepted === true).map(([folder]) => folder);
      Object.assign(seen, { freshAsked: questions('fresh'), trusts });
      expect.soft(questions('fresh'), 'Claude Code asks about the folder Tars hands it').toEqual([]);
      expect.soft(trusts).toContain(fs.realpathSync(dir));
      expect.soft(trusts, "the person's own folder is theirs to trust").not.toContain(fs.realpathSync(other));

      // 2. The question answered at the keyboard, then a task: on a new session, then on the same one resumed.
      for (const [round, mark] of [['startup', 'FIRST>>'], ['resume', 'RESUMED>>']] as const) {
        if (round === 'resume') {
          await app.close();
          ({ app, page, token } = await open());
        }
        const before = questions('asked').length;
        await start('asked');
        await answerAtTheKeyboard(page, 'asked', () => questions('asked').length - before, () => registered('asked', round), (after) => field('asked', `${round}: ${after}`));
        expect.soft(questions('asked').slice(before), `${round}: the person's folder is asked about`).toContain(other);
        await stepShot(page, `asked-${round}-${newInterface ? 'new' : 'classic'}`);
        const handed = await api('POST', '/api/agents/asked/run-task', { task: `${mark} run the gate`, answer: 'started' });
        const arrived = await expect.poll(() => typed('asked').some((p) => p.includes(`${mark} run the gate`)), { timeout: 30_000 }).toBe(true).then(() => true, () => false);
        await field('asked', `${round}: the task handed`);
        const task = (await api('GET', `/api/tasks/${String(handed.taskId)}?wait=20`)).task as Task | undefined;
        seen[round] = { asked: questions('asked').slice(before), handed, arrived, task };
        expect.soft(arrived, `${round}: the task reached the CLI`).toBe(true);
        expect.soft(task, round).toMatchObject({ outcome: 'completed', result: `Answered: ${mark}` });
      }
      seen.askedTyped = read('typed.jsonl', 'asked');

      // 3. and 4. Words typed while the CLI starts, or at its question: the task waits behind them, and neither takes
      // the other along.
      for (const [id, mark, at] of [['typing', 'SECOND>>', 'after'], ['words', 'THIRD>>', 'before']] as const) {
        await start(id);
        await answerAtTheKeyboard(page, id, () => questions(id).length, () => registered(id), (after) => field(id, after), { [at]: OWN_WORDS });
        const behind = api('POST', `/api/agents/${id}/run-task`, { task: `${mark} run the gate`, answer: 'started' }).catch((err: Error) => ({ error: err.message }));
        await new Promise((r) => setTimeout(r, 12_000));
        const meanwhile = typed(id);
        await field(id, 'the task handed');
        await stepShot(page, `${id}-held-${newInterface ? 'new' : 'classic'}`);
        const screen = (await page.locator(`[data-agent-panel="${id}"] .xterm-rows`).innerText()).replace(/\u00a0/g, ' ');
        expect.soft(meanwhile, `${id}: something went into the field behind the person's words`).toEqual([]);
        expect.soft(screen, id).toContain(OWN_WORDS);
        await page.keyboard.press('Enter');
        await expect.poll(() => typed(id).length, { timeout: 40_000 }).toBeGreaterThanOrEqual(2).catch(() => undefined);
        seen[id] = { meanwhile, fieldWhole: screen.includes(OWN_WORDS), typed: read('typed.jsonl', id) };
        expect.soft(typed(id)[0], `${id}: the person's message, alone`).toBe(OWN_WORDS);
        expect.soft(typed(id)[1], id).toContain(`${mark} run the gate`);
        (seen[id] as Record<string, unknown>).behind = await behind;
      }
    } finally {
      recordValues(seen);
      await app.close().catch(() => { /* gone */ });
      await removeHome(home);
    }
  });
}

/**
 * A claude agent's first task after Tars opens, while another claude rewrites Claude Code's settings file as it read it
 * (BAC-903, #938; QA-2's gate, 17/12). Claude Code asks "Do you trust the files in this folder?" before its session when
 * the file does not trust the agent's folder, "No, exit" selected: the first task's Enter answers it, and the agent ends.
 * Tars writes that trust when the agent's shell opens; any claude that read the file before then writes it back as it
 * read it, `claude auth status` as Tars opens among them (2 starts in 9 on a Mac lost the trust). Here the race is
 * played every time: the stand-in `claude`, asked `auth status` (as the accounts list asks it), answers signed in and
 * leaves a writer behind, in a group of its own as a claude's own write outlives its answer, which waits for Tars to
 * trust the agent's folder in that file, then writes back the copy taken before (no trust for that folder). Asked to
 * start, the stand-in reads the trust as Claude Code does (the folder or one above, in $CLAUDE_CONFIG_DIR/.claude.json
 * when set, else ~/.claude.json), asks when it is missing, and ends on the next Enter.
 *
 * How it can fail, written before the code:
 * 1. the trust written when the shell opened is gone when the agent's claude reads the file: it asks, the first task's
 *    Enter answers "No, exit", and the task never reaches it;
 * 2. the same for an agent on a second Claude account, whose claude reads its account's own file (CLAUDE_CONFIG_DIR),
 *    where the trust is written again only in ~/.claude.json (the Audit's M1 on #938);
 * 3. the race not played: the writer never saw the trust, or wrote nothing, and the test proves nothing (each round
 *    asserts the writer's write);
 * 4. (BAC-1060) a project reached through a link: Claude Code reads the trust under the folder's real path, and the
 *    second account got it under the path Tars saved alone. It asks at every start there, and no first task arrives.
 *    On macOS every temporary folder is behind such a link (/var), so the plain round shows it too; on Linux only the
 *    round with a link of its own does. So the test runs once on each.
 * Red on a0869fb3d8 (1 and 2: the question, the task never arrives); red on 10814d648e for 2 only; red on e305039b2d for
 * 4, on the second account.
 * The artefact: values.json (each round's launches with the trust read, the questions, the writer's writes, the tasks).
 */
const TRUST_WRITER = String.raw`
const fs = require('fs');
const [file, stale, folder, log] = process.argv.slice(1);
const end = Date.now() + 120000;
const tick = () => {
  let projects = {};
  try { projects = JSON.parse(fs.readFileSync(file, 'utf8')).projects || {}; } catch {}
  if (projects[folder] && projects[folder].hasTrustDialogAccepted === true) {
    fs.writeFileSync(file, fs.readFileSync(stale));
    fs.appendFileSync(log, JSON.stringify({ at: Date.now(), file, folder }) + '\n');
    return;
  }
  if (Date.now() < end) setTimeout(tick, 20);
};
tick();
`;

const TRUST_STAND_IN = String.raw`
const fs = require('fs'), path = require('path'), crypto = require('crypto');
const { spawn, spawnSync } = require('child_process');
const id = process.env.CLAUDE_AGENT_ID || null;
const args = process.argv.slice(2);
const home = process.env.HOME;
const configDir = process.env.CLAUDE_CONFIG_DIR || null;
const configFile = configDir ? path.join(configDir, '.claude.json') : path.join(home, '.claude.json');
const record = (file, o) => fs.appendFileSync(path.join(home, file), JSON.stringify({ at: Date.now(), id, configDir, ...o }) + '\n');
if (args.includes('--version')) { console.log('2.1.347 (Claude Code)'); process.exit(0); }
if (args[0] === 'auth' && args[1] === 'status') {
  // The marker is taken by one writer only, the test's round's: an auth status asked at any other time leaves none.
  const marker = path.join(home, configDir ? 'race-account' : 'race-default');
  const taken = marker + '.taken-' + process.pid;
  try {
    fs.renameSync(marker, taken);
    const folder = fs.readFileSync(taken, 'utf8').trim();
    spawn(process.execPath, ['-e', WRITER, configFile, path.join(home, configDir ? 'stale-account.json' : 'stale-default.json'), folder, path.join(home, 'stale-writes.jsonl')],
      { detached: true, stdio: 'ignore' }).unref();
  } catch {}
  record('auth.jsonl', {});
  console.log(JSON.stringify({ loggedIn: true, authMethod: 'claude.ai', email: 'e2e@example.invalid', subscriptionType: 'max' }));
  process.exit(0);
}
const resumed = args.indexOf('--resume');
const sid = resumed === -1 ? crypto.randomUUID() : args[resumed + 1];
const dir = path.join(home, '.claude', 'projects', process.cwd().replace(/[^a-zA-Z0-9]/g, '-'));
fs.mkdirSync(dir, { recursive: true });
const transcript = path.join(dir, sid + '.jsonl');
const hook = (name, payload) => spawnSync('/bin/bash', [path.join(HOOKS, name)], {
  input: JSON.stringify({ session_id: sid, cwd: process.cwd(), transcript_path: transcript, ...payload }), env: process.env, timeout: 20000,
});
const line = (o) => fs.appendFileSync(transcript, JSON.stringify({ sessionId: sid, timestamp: new Date().toISOString(), ...o }) + '\n');
let projects = {};
try { projects = JSON.parse(fs.readFileSync(configFile, 'utf8')).projects || {}; } catch {}
const trusted = (() => {
  for (let at = fs.realpathSync(process.cwd()); ; at = path.dirname(at)) {
    if (projects[at] && projects[at].hasTrustDialogAccepted === true) return true;
    if (path.dirname(at) === at) return false;
  }
})();
record('launches.jsonl', { trusted });
process.stdin.setRawMode(true);
if (!trusted) {
  record('trust-questions.jsonl', {});
  process.stdout.write('\x1b[2J\x1b[HDo you trust the files in this folder?\r\n\r\n > 1. No, exit\r\n   2. Yes, proceed\r\n\r\n Enter to confirm\r\n');
  process.stdin.on('data', (d) => { if (String(d).includes('\r')) { record('trust-answers.jsonl', { answer: 'No, exit' }); process.exit(0); } });
} else {
  let buffer = '', pasting = false;
  if (!fs.existsSync(transcript)) line({ type: 'user', message: { role: 'user', content: 'started' } });
  hook('session-start.sh', { hook_event_name: 'SessionStart', source: resumed === -1 ? 'startup' : 'resume' });
  process.stdout.write('\x1b[2J\x1b[HSCREEN-OF-' + id + '\r\n> ');
  process.stdin.on('data', (d) => {
    for (const piece of String(d).split(/(\x1b\[20[01]~)/)) {
      if (piece === '\x1b[200~') { pasting = true; continue; }
      if (piece === '\x1b[201~') { pasting = false; continue; }
      for (const ch of piece) {
        if (ch === '\r' && !pasting) {
          const prompt = buffer; buffer = '';
          if (!prompt.trim()) continue;
          record('typed.jsonl', { prompt });
          hook('user-prompt-submit.sh', { hook_event_name: 'UserPromptSubmit', prompt });
          line({ type: 'user', message: { role: 'user', content: prompt } });
          const answer = 'Answered: ' + (prompt.match(/[A-Z]+>>/) || ['your words'])[0];
          line({ type: 'assistant', message: { id: 'msg-' + Date.now(), role: 'assistant', content: [{ type: 'text', text: answer }] } });
          hook('on-stop.sh', { hook_event_name: 'Stop', stop_hook_active: false, last_assistant_message: answer });
        } else buffer += ch;
      }
    }
  });
}
`;

for (const throughALink of [false, true]) test(`a claude agent takes its first task though a claude rewrote its settings file as Tars opened, on either account (BAC-903)${throughALink ? ', in a project reached through a link (BAC-1060)' : ''}`, async () => {
  test.setTimeout(300_000);
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'dorothy-e2e-trust-race-'));
  const project = path.join(home, 'projects', 'demo');
  const dir = path.join(home, '.tars');
  const bin = path.join(home, 'bin');
  const accounts = path.join(home, '.claude-accounts');
  const account2 = path.join(accounts, 'acct-0000a2');
  const checkout = path.join(home, 'checkout');
  for (const d of [throughALink ? checkout : project, path.dirname(project), dir, bin]) fs.mkdirSync(d, { recursive: true });
  if (throughALink) fs.symlinkSync(checkout, project);
  fs.mkdirSync(account2, { recursive: true, mode: 0o700 });
  fs.chmodSync(accounts, 0o700);
  fs.mkdirSync(path.join(home, '.tars-private'), { recursive: true, mode: 0o700 });
  const cli = path.join(bin, 'claude');
  fs.writeFileSync(cli, `#!${process.execPath}\nconst HOOKS = ${JSON.stringify(HOOKS)};\nconst WRITER = ${JSON.stringify(TRUST_WRITER)};\n${TRUST_STAND_IN}`, { mode: 0o755 });
  const userFile = path.join(home, '.claude.json');
  const accountFile = path.join(account2, '.claude.json');
  fs.writeFileSync(userFile, JSON.stringify({ hasCompletedOnboarding: true, projects: {} }));
  fs.writeFileSync(accountFile, JSON.stringify({ hasCompletedOnboarding: true, projects: {} }));
  fs.writeFileSync(path.join(home, '.tars-private', 'claude-accounts.json'), JSON.stringify({
    enabled: true,
    accounts: [
      { id: 'default', label: 'Account 1', configDir: null, enabled: true },
      { id: 'acct-0000a2', label: 'Account 2', configDir: fs.realpathSync(account2), enabled: true },
    ],
  }));
  const agent = (id: string, over: Record<string, unknown> = {}) => ({
    id, name: id, character: 'robot', provider: 'claude', status: 'idle', role: 'worker', permissionMode: 'normal',
    projectPath: project, skills: [], cliPath: cli, createdAt: '2026-12-17T08:00:00.000Z', lastActivity: '2026-12-17T08:00:00.000Z', ...over,
  });
  fs.writeFileSync(path.join(dir, 'agents.json'), JSON.stringify([
    agent('lead', { role: 'orchestrator' }),
    agent('one', { claudeAccountId: 'default', claudeAccountPin: 'default' }),
    agent('two', { claudeAccountId: 'acct-0000a2', claudeAccountPin: 'acct-0000a2' }),
  ], null, 2));
  fs.writeFileSync(path.join(dir, 'projects.json'), JSON.stringify([project]));
  fs.writeFileSync(path.join(dir, 'app-settings.json'), JSON.stringify({ autoStartAgentsOnLaunch: false, ollamaBaseUrl: 'http://127.0.0.1:9', cliPaths: { claude: cli } }));
  const lines = (file: string, id?: string) => (fs.existsSync(path.join(home, file)) ? fs.readFileSync(path.join(home, file), 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l) as Record<string, unknown>) : [])
    .filter((l) => id === undefined || l.id === id);
  const port = apiPort(31667);
  const dist = path.resolve('electron', 'dist');
  const seen: Record<string, unknown> = {};
  const app = await launchSandboxed(electron, home, {
    env: { NODE_ENV: 'development', DOROTHY_DEV_URL: DEV_URL, DOROTHY_API_PORT: port, DOROTHY_E2E: '1' },
  });
  try {
    const page = await app.firstWindow();
    await markWhatsNewSeen(page, WHATS_NEW_STORAGE_KEY, String(LATEST_RELEASE.id));
    await page.goto(`${DEV_URL}/`, { waitUntil: 'domcontentloaded' });
    await page.waitForFunction(() => !!(window as unknown as Partial<Api>).electronAPI, null, { timeout: 120_000 });
    const token = await app.evaluate((_e, { dist }) => {
      const req = process.mainModule!.require;
      return req(`${dist}/core/agent-tokens.js`).mintAgentToken('lead') as string;
    }, { dist });
    const api = async (method: string, route: string, body?: unknown) => {
      const res = await fetch(`http://127.0.0.1:${port}${route}`, {
        method, headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` }, ...(body ? { body: JSON.stringify(body) } : {}),
      });
      return await res.json() as Record<string, unknown>;
    };
    const folder = fs.realpathSync(project);
    for (const [id, account, file, mark] of [['one', 'default', userFile, 'ONE>>'], ['two', 'acct-0000a2', accountFile, 'TWO>>']] as const) {
      // The file as a claude read it before Tars trusted the folder: the folder untrusted, kept as its stale copy.
      const before = JSON.parse(fs.readFileSync(file, 'utf8')) as { projects?: Record<string, unknown> };
      if (before.projects) delete before.projects[folder];
      fs.writeFileSync(file, JSON.stringify(before));
      fs.writeFileSync(path.join(home, account === 'default' ? 'stale-default.json' : 'stale-account.json'), JSON.stringify(before));
      fs.writeFileSync(path.join(home, account === 'default' ? 'race-default' : 'race-account'), folder);
      const auths = lines('auth.jsonl').length;
      await page.evaluate((which) => (window as unknown as { electronAPI: { claudeAccounts: { refresh(id?: string): Promise<unknown> } } }).electronAPI.claudeAccounts.refresh(which), account);
      await expect.poll(() => lines('auth.jsonl').length, { timeout: 30_000 }).toBeGreaterThan(auths);
      const writes = lines('stale-writes.jsonl').length;
      // Started from the window, as after a click: its shell opens (Tars trusts the folder), the writer takes the trust
      // away, and its claude is typed.
      await page.evaluate((who) => { void (window as unknown as Api).electronAPI.agent.start({ id: who, prompt: '' }); }, id);
      await expect.poll(() => lines('launches.jsonl', id).length, { timeout: 60_000 }).toBeGreaterThan(0);
      await expect.poll(async () => !!(await page.evaluate(() => (window as unknown as Api).electronAPI.agent.list())).find((a) => a.id === id)?.currentSessionId, { timeout: 15_000 })
        .toBe(true).catch(() => undefined);
      const handed = await api('POST', `/api/agents/${id}/run-task`, { task: `${mark} the first task`, answer: 'started' });
      const arrived = await expect.poll(() => lines('typed.jsonl', id).some((l) => String(l.prompt).includes(`${mark} the first task`)), { timeout: 60_000 })
        .toBe(true).then(() => true, () => false);
      seen[id] = {
        handed, arrived, launches: lines('launches.jsonl', id), questions: lines('trust-questions.jsonl', id), answers: lines('trust-answers.jsonl', id),
        staleWrites: lines('stale-writes.jsonl').slice(writes),
      };
      // 3. The race was played: the writer took the trust away after Tars wrote it.
      expect.soft(lines('stale-writes.jsonl').length, `${id}: the claude that read the file before wrote it back`).toBeGreaterThan(writes);
      // 1, 2. No trust question, and the task reached the agent's claude.
      expect.soft(lines('trust-questions.jsonl', id), `${id}: asked whether to trust its folder`).toEqual([]);
      expect.soft(arrived, `${id}: the first task reached its claude`).toBe(true);
      expect.soft(lines('launches.jsonl', id).map((l) => l.configDir ?? null), `${id}: on its account`).toEqual([account === 'default' ? null : fs.realpathSync(account2)]);
    }
  } finally {
    recordValues(seen);
    await app.close().catch(() => { /* gone */ });
    await removeHome(home);
  }
});

/** Down, Enter, in the agent's own panel, for each question its CLI asks, until its session is up; `words` typed at the first one, or right after the answer. */
async function answerAtTheKeyboard(page: Page, id: string, asked: () => number, up: () => Promise<boolean>, field: (after: string) => Promise<void>, words: { before?: string; after?: string } = {}): Promise<void> {
  await expect.poll(asked, { timeout: 60_000 }).toBe(1);
  const panel = page.locator(`[data-agent-panel="${id}"] .xterm-screen`);
  await expect(panel).toBeVisible({ timeout: 60_000 });
  await panel.click();
  const end = Date.now() + 60_000;
  let after = words.after ?? '';
  if (words.before) {
    await page.keyboard.type(words.before, { delay: 20 });
    await page.keyboard.press('Enter');
    await page.waitForTimeout(150);
    await field('words typed at the question, and sent');
  }
  for (let answered = 0; Date.now() < end; ) {
    if (asked() > answered) {
      await page.keyboard.press('ArrowDown');
      await page.waitForTimeout(150);
      await field('the arrow');
      await page.keyboard.press('Enter');
      await page.waitForTimeout(50);
      await field('the Enter that answered');
      answered += 1;
      // A second question, on a build that asks about two folders, comes at once.
      await page.waitForTimeout(700);
      continue;
    }
    if (after) { await page.keyboard.type(after, { delay: 20 }); after = ''; await field('words typed before the session'); }
    if (await up()) { await field('the session registered'); return; }
    await page.waitForTimeout(200);
  }
  throw new Error(`${id}: no session a minute after its question was answered`);
}

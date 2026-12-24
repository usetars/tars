import { test, expect, _electron as electron } from '@playwright/test';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { launchSandboxed, recordValues } from './fixture.mjs';
import { DEV_URL, apiPort } from './ports.mjs';
import { startFakeRelay } from '../__tests__/fixtures/fake-tars-relay';

/**
 * A task's final answer written after the task ended (2.1.2, BAC-1072), in the real app: Claude Code and Qwen Code can
 * write their last line a moment after the Stop that ends the task, and Tars gave back a sentence from before the
 * agent's last action, the task marked completed.
 *
 * A sandbox HOME with one project, its orchestrator "Lead" (no CLI: its own token makes the calls) and a worker whose
 * CLI is a stand-in named `claude`, which runs Tars's own hook scripts and writes its transcript as Claude Code 2.1.354
 * does: the `stop_reason` of its message on every line. Three tasks, the last one queued behind the second:
 * - LATE: a long sentence beside a tool call, the Stop, then the final answer (past 4000 bytes) 900 ms later.
 * - MISSING: the same sentence and call, the Stop, and no final answer at all.
 * - REPORT: a report that ends its turn, a memory note beside a Write, a closing line.
 * And one more, to another project's orchestrator whose question to the user waited for Hermes (a stand-in):
 * - ASKED-LATE: as LATE, and Hermes takes the question between the Stop and the final answer, so Tars has a notice to
 *   type there (the Audit's B1 on #1034). Its answer is the final one, whole, and the notice goes in once, after it.
 * LATE is handed a second time and read as task_status reads it, with no wait, over and over from its start: the first
 * read that says it completed has its final answer. Red without the hold of GET /api/tasks/:id: it has none.
 * Asserted by each task's id: LATE's answer is the final one, whole, and nothing else; MISSING's has none, said within
 * the limit, and REPORT goes in without waiting for that limit; REPORT's keeps its report and its closing line, without
 * the note. Red before the fix: LATE and MISSING give the sentence; ASKED-LATE gives nothing on 275b37fbcd. The artefact: values.json (each answer as read, and how long after the Stop it came).
 *   npx playwright test e2e/final-answer-late.spec.ts
 */

const HOOKS = path.resolve('hooks');
const REPORT = `## Report\n\nThe migration is reversible, and both queries got their index. ${'Detail. '.repeat(60)}`;
const SENTENCE = `I am now running the tests, and I will report once they are done. ${'Then I check the notes. '.repeat(10)}`.trim();
const FINAL = `The tests pass. ${'detail '.repeat(1200)}END`;
const LATE_MS = 900;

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
const hook = (name, payload) => spawnSync('/bin/bash', [path.join(HOOKS, name)], {
  input: JSON.stringify({ session_id: sid, cwd: process.cwd(), transcript_path: transcript, ...payload }), env: process.env, timeout: 20000,
});
const line = (o) => fs.appendFileSync(transcript, JSON.stringify({ sessionId: sid, timestamp: new Date().toISOString(), ...o }) + '\n');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const dashes = args.indexOf('--');
const launchPrompt = dashes === -1 ? '' : args.slice(dashes + 1).join(' ');
record('launches.jsonl', { pid: process.pid, sid, prompt: launchPrompt });
let busy = false;
let stopped = false;

async function turn(prompt, written) {
  busy = true;
  stopped = false;
  record('prompts.jsonl', { sid, prompt });
  hook('user-prompt-submit.sh', { hook_event_name: 'UserPromptSubmit', prompt });
  if (!written) line({ type: 'user', message: { role: 'user', content: prompt } });
  let n = 0;
  // One message: each block on a line of its own, its stop_reason on every one.
  const says = (stop, ...content) => {
    const mid = 'msg-' + sid + '-' + (++n) + '-' + Date.now();
    for (const block of content) line({ type: 'assistant', message: { id: mid, role: 'assistant', stop_reason: stop, content: [block] } });
  };
  const text = (t) => ({ type: 'text', text: t });
  const acts = (sentence, name) => {
    says('tool_use', text(sentence), { type: 'tool_use', id: 'toolu_' + n, name, input: {} });
    line({ type: 'user', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'toolu_' + n, content: 'ok' }] }, toolUseResult: {} });
  };
  acts(SENTENCE, 'Bash');
  if (prompt.includes('REPORT>>')) {
    says('end_turn', text(REPORT));
    acts('Saving the lessons to memory.', 'Write');
    says('end_turn', text('Done.'));
  }
  await sleep(200);
  record('stops.jsonl', { prompt });
  hook('on-stop.sh', { hook_event_name: 'Stop', stop_hook_active: false, last_assistant_message: SENTENCE });
  stopped = true;
  if (prompt.includes('LATE>>')) {
    await sleep(LATE_MS);
    says('end_turn', text(FINAL));
  }
  line({ type: 'system', subtype: 'turn_duration', durationMs: 1 });
  busy = false;
}

process.stdin.setRawMode(true);
hook('session-start.sh', { hook_event_name: 'SessionStart', source: resumed === -1 ? 'startup' : 'resume' });
process.stdout.write('SCREEN-OF-' + id + '\r\n> ');
let buffer = '';
let pasting = false;
let queue = Promise.resolve();
// A launch prompt it drops: it sits at its prompt, idle, and says so.
if (launchPrompt.trim()) queue = queue.then(() => turn(launchPrompt));
process.stdin.on('data', (data) => {
  for (const piece of data.toString().split(/(\x1b\[20[01]~)/)) {
    if (piece === '\x1b[200~') { pasting = true; continue; }
    if (piece === '\x1b[201~') { pasting = false; continue; }
    for (const ch of piece) {
      if (ch === '\r' && !pasting) {
        const typed = buffer;
        buffer = '';
        if (typed.trim()) {
          record('typed.jsonl', { sid, busy, prompt: typed });
          // Its turn over and its last line still to write: what is typed there is written at once, as the next prompt.
          const early = busy && stopped;
          if (early) line({ type: 'user', message: { role: 'user', content: typed } });
          queue = queue.then(() => turn(typed, early));
        }
      } else buffer += ch;
    }
  }
});
process.stdin.resume();
`;

const lines = (file: string) => (fs.existsSync(file) ? fs.readFileSync(file, 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l)) : []);
type Task = { id: string; outcome: string; result?: string };

test.skip(process.platform === 'win32', 'the stand-in is typed into a POSIX shell; the rule is platform-free and its unit tests run everywhere');

test('a final answer written after the end is the one given back, and one that never comes is said missing', async () => {
  test.setTimeout(240_000);
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'dorothy-e2e-late-answer-'));
  const project = path.join(home, 'projects', 'demo');
  const other = path.join(home, 'projects', 'other');
  const dir = path.join(home, '.tars');
  const bin = path.join(home, 'bin');
  for (const d of [project, other, dir, bin]) fs.mkdirSync(d, { recursive: true });
  const cli = path.join(bin, 'claude');
  fs.writeFileSync(cli, `#!${process.execPath}\nconst HOOKS = ${JSON.stringify(HOOKS)};\nconst [REPORT, SENTENCE, FINAL, LATE_MS] = ${JSON.stringify([REPORT, SENTENCE, FINAL, LATE_MS])};\n${STAND_IN}`, { mode: 0o755 });
  const agent = (id: string, name: string, role = 'worker') => ({
    id, name, character: 'robot', provider: 'claude', status: 'idle', role, permissionMode: 'normal',
    projectPath: project, skills: [], cliPath: cli, createdAt: '2026-10-28T08:00:00.000Z', lastActivity: '2026-10-28T08:00:00.000Z',
  });
  fs.writeFileSync(path.join(dir, 'agents.json'), JSON.stringify([agent('lead', 'Project Lead', 'orchestrator'), agent('w', 'Worker'), { ...agent('asker', 'Other Lead', 'orchestrator'), projectPath: other }], null, 2));
  fs.writeFileSync(path.join(dir, 'projects.json'), JSON.stringify([project, other]));
  fs.writeFileSync(path.join(dir, 'app-settings.json'), JSON.stringify({ autoStartAgentsOnLaunch: false, ollamaBaseUrl: 'http://127.0.0.1:9' }));
  const port = apiPort(31517);
  const dist = path.resolve('electron', 'dist');
  const seen: Record<string, unknown> = {};
  const hermes = await startFakeRelay('e2e-hermes-token');
  const app = await launchSandboxed(electron, home, {
    env: { NODE_ENV: 'development', DOROTHY_DEV_URL: DEV_URL, DOROTHY_API_PORT: port, DOROTHY_E2E: '1' },
  });
  try {
    const page = await app.firstWindow();
    await page.goto(`${DEV_URL}/agents`, { waitUntil: 'domcontentloaded' });
    await page.waitForFunction(() => !!(window as unknown as { electronAPI?: unknown }).electronAPI);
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
    const hand = async (task: string) => (await api('POST', '/api/agents/w/run-task', { task, answer: 'started' })).taskId;
    const at = (file: string, mark: string) => Date.parse((lines(path.join(home, file)) as { at: string; prompt: string }[]).find((l) => l.prompt.includes(mark))!.at);
    const answerOf = async (taskId: unknown, mark: string) => {
      let read: Task | undefined;
      for (const until = Date.now() + 120_000; Date.now() < until;) {
        read = (await api('GET', `/api/tasks/${String(taskId)}?wait=20`)).task as Task | undefined;
        if (read && !['queued', 'starting', 'running'].includes(read.outcome)) break;
      }
      return { ...read, msAfterStop: Date.now() - at('stops.jsonl', mark) };
    };
    const late = await answerOf(await hand('LATE>> run the tests'), 'LATE>>');
    seen.late = late;
    // What task_status reads, asked every 50 ms: the first read that says the task ended.
    const askedOften = await hand('LATE>> run the tests once more');
    let atOnce: Task | undefined;
    for (const until = Date.now() + 60_000; Date.now() < until;) {
      atOnce = (await api('GET', `/api/tasks/${String(askedOften)}`)).task as Task | undefined;
      if (atOnce && !['queued', 'starting', 'running'].includes(atOnce.outcome)) break;
      await new Promise((r) => setTimeout(r, 50));
    }
    seen.atOnce = atOnce;
    const second = await hand('MISSING>> run them again');
    const third = await hand('REPORT>> ship the migration');
    const missing = await answerOf(second, 'MISSING>>');
    seen.missing = missing;
    const report = await answerOf(third, 'REPORT>>');
    seen.report = report;
    const nextTypedAfterMs = at('prompts.jsonl', 'REPORT>>') - at('stops.jsonl', 'MISSING>>');
    seen.nextTypedAfterMs = nextTypedAfterMs;

    // ASKED-LATE: its question kept while Hermes is down, and taken between its Stop and its final answer.
    hermes.mode = 'down';
    seen.asked = await app.evaluate(async (_e, { dist, port, token }) => {
      const req = process.mainModule!.require;
      req(`${dist}/services/hermes-config.js`).writeHermesConnection({ mode: 'local', localPort: port, authMode: 'token', token });
      return await req(`${dist}/services/user-questions.js`).askUser({ agentId: 'asker', question: 'Which database?' }) as Record<string, unknown>;
    }, { dist, port: hermes.port, token: hermes.token });
    const asked = (await api('POST', '/api/agents/asker/run-task', { task: 'ASKED-LATE>> run the tests', answer: 'started', allowCrossProject: true })).taskId;
    await expect.poll(() => (lines(path.join(home, 'stops.jsonl')) as { prompt: string }[]).some((l) => l.prompt.includes('ASKED-LATE>>')), { timeout: 60_000, intervals: [20] }).toBe(true);
    await app.evaluate(async (_e, { dist }) => {
      const asker = process.mainModule!.require(`${dist}/core/agent-manager.js`).agents.get('asker');
      for (const until = Date.now() + 10_000; asker.status === 'running' && Date.now() < until;) await new Promise((r) => setTimeout(r, 10));
    }, { dist });
    hermes.mode = 'ok';
    await app.evaluate((_e, { dist }) => process.mainModule!.require(`${dist}/services/hermes-relay.js`).relayTick() as Promise<void>, { dist });
    const askedLate = await answerOf(asked, 'ASKED-LATE>>');
    seen.askedLate = askedLate;
    const GONE = 'has now been sent to the user';
    const gone = () => (lines(path.join(home, 'typed.jsonl')) as { id: string; prompt: string }[]).filter((l) => l.id === 'asker' && l.prompt.includes(GONE)).length;
    await expect.poll(gone, { timeout: 30_000 }).toBe(1);
    const noticeAfterStopMs = at('typed.jsonl', GONE) - at('stops.jsonl', 'ASKED-LATE>>');
    seen.noticeAfterStopMs = noticeAfterStopMs;

    expect(late).toMatchObject({ outcome: 'completed', result: FINAL });
    expect(atOnce, 'read with no wait, just after its end').toMatchObject({ outcome: 'completed', result: FINAL });
    expect(missing.outcome).toBe('completed');
    expect(missing.result).toBeUndefined();
    // The limit is 3 s; what is over it is the hook and the follow's own steps.
    expect(missing.msAfterStop).toBeLessThan(8_000);
    // The next task does not wait for that limit.
    expect(nextTypedAfterMs).toBeLessThan(2_500);
    expect(report.result).toBe(`${REPORT}\n\nDone.`);
    expect(seen.asked).toMatchObject({ ok: true, queued: true });
    expect(askedLate).toMatchObject({ outcome: 'completed', result: FINAL });
    expect(noticeAfterStopMs).toBeGreaterThanOrEqual(LATE_MS);
    expect(gone()).toBe(1);
  } finally {
    recordValues(seen);
    await app.close().catch(() => { /* gone */ });
    await hermes.close();
    fs.rmSync(home, { recursive: true, force: true });
  }
});

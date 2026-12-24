import { test, expect, _electron as electron } from '@playwright/test';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { launchSandboxed, recordValues, removeHome, stepShot, writeNodeCli } from './fixture.mjs';
import { DEV_URL, apiPort } from './ports.mjs';

/**
 * A permission that is no longer asked holds no message, and one that is asked is never missed (BAC-1092, 2.1.2), in
 * the real app.
 *
 * The state mod's Stop drops the question Tars held, the mod hands it back to Claude Code, and the shell hook then
 * posts a permission dialog that is no longer there. No post ever ended that wait: every message to the agent stayed
 * behind it for hours, the first one pasted into its field with no Enter.
 *
 * One agent, a stand-in for claude that posts what the mod and the shell hooks post, with its own token, and writes to
 * a file everything typed into its terminal, key by key (raw mode, so a paste with no Enter shows). A message comes to
 * it from the project's orchestrator, through POST /api/agents/:id/message.
 *
 * Asserted:
 * 1. the late post, before the message: the agent stays at rest, and the message goes in with its Enter;
 * 2. the late post between the paste and its Enter, the incident's own order (Tars says `running` by then, with no
 *    turn begun): the Enter goes;
 * 3. a real dialog during a turn, and 4. one that background work opens at rest: the agent reads as waiting on a
 *    permission, the message is held, no Enter goes, one notification and no second, and the message goes in once the
 *    dialog is answered.
 * Red with hooks-routes.ts of the train before #1033: 1 and 2 (the message never goes in). Red with #1033's first head
 * (every permission post at rest set aside): 2 and 4.
 * The artefact: values.json (the replies, everything typed with its time, the statuses, the notifications),
 * screenshots, the app's trace with E2E_TRACE=on.
 */

type Agent = { id: string; status: string; waitingReason?: string; permissionAsk?: { subject: string } | null };
type Api = { electronAPI: { agent: { start(p: { id: string; prompt: string }): Promise<unknown>; list(): Promise<Agent[]> } } };
type Script = 'late-before' | 'late-on-paste' | 'dialog-in-turn' | 'dialog-at-rest';

const MARK = 'MARK-FROM-THE-LEAD';
const ALERT = '[notification] title="Docs Writer is waiting for your answer"';

/** The stand-in: `script` says what it posts and when. It waits for the spec by files in its home. */
function standIn(home: string, script: Script): string {
  return writeNodeCli(path.join(home, 'cli-w.cjs'), [
    "const fs = require('fs'); const path = require('path'); const crypto = require('crypto');",
    "if (process.argv.includes('--version')) { console.log('2.1.312 (Claude Code)'); process.exit(0); }",
    `const dir = ${JSON.stringify(home)}; const script = ${JSON.stringify(script)};`,
    "const session = crypto.randomUUID(); const mod = { via: 'mod' };",
    "const log = (file, entry) => fs.appendFileSync(path.join(dir, file), JSON.stringify({ at: Date.now(), ...entry }) + '\\n');",
    "const file = async name => { while (!fs.existsSync(path.join(dir, name))) await new Promise(r => setTimeout(r, 50)); };",
    "const post = (route, body) => fetch(process.env.CLAUDE_MGR_API_URL + route, { method: 'POST',",
    "  headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + process.env.CLAUDE_MGR_API_TOKEN },",
    "  body: JSON.stringify({ agent_id: process.env.CLAUDE_AGENT_ID, session_id: session, ...body }) }).then(r => r.json());",
    "const status = body => post('/api/hooks/status', body);",
    // hooks/permission-request.sh's post, whoever runs the session.
    "const shellAsks = async () => log('shell-asks.jsonl', { reply: await status({ status: 'waiting', waiting_reason: 'permission',",
    "  hook: 'PermissionRequest', opened_at: Date.now(), tool_name: 'Bash', tool_input: { command: 'npm run build' } }) });",
    "let onPaste = null; let seen = '';",
    "process.stdin.setRawMode?.(true);",
    "process.stdin.on('data', async d => {",
    "  const text = String(d); log('typed.jsonl', { text }); seen += text;",
    `  if (!seen.includes(${JSON.stringify(MARK)})) return;`,
    "  const late = onPaste; onPaste = null;",
    "  if (late) await late();",
    // Its Enter: the turn it opens, and its end.
    "  if (text === '\\r') { await status({ status: 'running', event: 'UserPromptSubmit', current_task: 'the message', ...own }); await status({ status: 'idle', ...own }); log('turns.jsonl', { turn: 'ended' }); }",
    "});",
    "const own = script === 'dialog-in-turn' ? {} : mod;",
    "(async () => {",
    "  process.stdout.write('stand-in ready\\r\\n> ');",
    "  await status({ status: 'idle', source: 'startup', ...own });",
    "  await status({ status: 'running', event: 'UserPromptSubmit', current_task: 'build the notes', ...own });",
    "  if (script.startsWith('late')) {",
    "    const asking = (async () => { let a; do a = await post('/api/hooks/permission', { tool: 'Bash', tool_use_id: 'toolu_1',",
    "      input: { command: 'npm run build' }, reason: 'This call requires approval', ...mod }); while (a.decision === 'pending'); return a; })();",
    "    await file('stop-now');",
    "    if (script === 'late-on-paste') onPaste = shellAsks;",
    "    await status({ status: 'idle', ...mod });",
    "    log('answers.jsonl', { answer: await asking });",
    "    if (script === 'late-before') await shellAsks();",
    "    return;",
    "  }",
    "  if (script === 'dialog-at-rest') { await status({ status: 'idle', ...mod }); await file('dialog-now'); }",
    "  process.stdout.write('\\x1b[2J\\x1b[HBash command\\r\\n  npm run build\\r\\nDo you want to proceed?\\r\\n> 1. Yes\\r\\n  2. No\\r\\n\\r\\n Esc to cancel \\u00b7 Tab to amend');",
    "  await shellAsks();",
    "  await file('answer-now');",
    "  process.stdout.write('\\x1b[2J\\x1b[H> ');",
    "  await status({ status: 'running' });",
    "  await status({ status: 'idle', ...own });",
    "})();",
    '',
  ].join('\n'));
}

const lines = <T>(file: string): T[] => (fs.existsSync(file) ? fs.readFileSync(file, 'utf8').trim().split('\n').filter(Boolean).map(l => JSON.parse(l) as T) : []);

/** The app with the stand-in started in the agent w, and what a test reads of both. */
async function withAgent(script: Script, port: string, run: (t: {
  w: () => Promise<Agent | undefined>;
  tell: (name: string) => void;
  send: () => Promise<{ status: number; body: Record<string, unknown> }>;
  pasted: () => boolean;
  enters: () => number;
  shellAsks: () => Array<{ reply: Record<string, unknown> }>;
  turnsEnded: () => number;
  alerts: () => number;
  shot: (name: string) => Promise<void>;
  pause: (ms: number) => Promise<void>;
  keep: (more: Record<string, unknown>) => void;
}) => Promise<void>): Promise<void> {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), `dorothy-e2e-late-permission-${script}-`));
  const project = path.join(home, 'projects', 'parallel');
  const dir = path.join(home, '.tars');
  fs.mkdirSync(project, { recursive: true });
  fs.mkdirSync(dir, { recursive: true });
  const base = { character: 'robot', provider: 'claude', status: 'idle', projectPath: project, skills: [], createdAt: '2026-12-22T08:00:00.000Z', lastActivity: '2026-12-22T08:00:00.000Z' };
  fs.writeFileSync(path.join(dir, 'agents.json'), JSON.stringify([
    { ...base, id: 'w', name: 'Docs Writer', role: 'worker', permissionMode: 'bypass', cliPath: standIn(home, script) },
    { ...base, id: 'o', name: 'Parallel Lead', role: 'orchestrator' },
  ], null, 2));
  fs.writeFileSync(path.join(dir, 'projects.json'), JSON.stringify([project]));
  fs.writeFileSync(path.join(dir, 'hermes-connection.json'), JSON.stringify({ mode: 'local', localPort: 9, authMode: 'token' }));
  fs.writeFileSync(path.join(dir, 'app-settings.json'), JSON.stringify({ autoStartAgentsOnLaunch: false, ollamaBaseUrl: 'http://127.0.0.1:9', notificationsEnabled: true }));
  const typed = () => lines<{ at: number; text: string }>(path.join(home, 'typed.jsonl'));
  const values: Record<string, unknown> = { script };
  let out = '';
  const app = await launchSandboxed(electron, home, {
    env: { NODE_ENV: 'development', DOROTHY_DEV_URL: DEV_URL, DOROTHY_API_PORT: port, DOROTHY_E2E: '1', DOROTHY_DIALOG_HOLD_ALERT_MS: '1000' },
    onLaunch: (started: Awaited<ReturnType<typeof launchSandboxed>>) => { started.process().stdout?.on('data', (chunk) => { out += String(chunk); }); },
  });
  const alerts = () => out.split(ALERT).length - 1;
  try {
    const page = await app.firstWindow();
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.goto(`${DEV_URL}/`, { waitUntil: 'domcontentloaded' });
    await page.waitForFunction(() => !!(window as unknown as Partial<Api>).electronAPI);
    const w = async () => (await page.evaluate(() => (window as unknown as Api).electronAPI.agent.list())).find(a => a.id === 'w');
    const token = await app.evaluate((_e, { dist }) => process.mainModule!.require(`${dist}/core/agent-tokens.js`).mintAgentToken('o') as string, { dist: path.resolve('electron', 'dist') });
    await page.evaluate(() => (window as unknown as Api).electronAPI.agent.start({ id: 'w', prompt: '' }));
    await run({
      w,
      tell: name => fs.writeFileSync(path.join(home, name), '1'),
      send: () => fetch(`http://127.0.0.1:${port}/api/agents/w/message`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
        body: JSON.stringify({ message: MARK }),
        signal: AbortSignal.timeout(60_000),
      }).then(async r => ({ status: r.status, body: await r.json() as Record<string, unknown> })),
      pasted: () => typed().some(t => t.text.includes(MARK)),
      // The Enter comes 300 ms after the paste, a chunk of its own.
      enters: () => typed().filter(t => t.text === '\r').length,
      shellAsks: () => lines(path.join(home, 'shell-asks.jsonl')),
      turnsEnded: () => lines(path.join(home, 'turns.jsonl')).length,
      alerts,
      shot: name => stepShot(page, name),
      pause: ms => page.waitForTimeout(ms),
      keep: more => Object.assign(values, more),
    });
  } finally {
    recordValues({ ...values, typed: typed(), shellAsks: lines(path.join(home, 'shell-asks.jsonl')), answers: lines(path.join(home, 'answers.jsonl')), alerts: alerts() });
    await app.close().catch(() => undefined);
    await removeHome(home);
  }
}

const WAITS = ['waiting', 'permission'];
const read = (a: Agent | undefined) => [a?.status, a?.waitingReason];

for (const [script, port, title] of [
  ['late-before', 32001, 'a permission posted after the turn ended leaves the agent at rest, and the next message goes in'],
  ['late-on-paste', 32005, 'a permission posted between the paste of a message and its Enter does not hold the Enter'],
] as const) {
  test(title, async () => {
    test.setTimeout(180_000);
    await withAgent(script, apiPort(port), async (t) => {
      await expect.poll(async () => (await t.w())?.permissionAsk?.subject ?? '', { timeout: 60_000 }).toContain('npm run build');
      t.tell('stop-now');
      if (script === 'late-before') await expect.poll(() => t.shellAsks().length, { timeout: 15_000 }).toBe(1);
      else await expect.poll(async () => (await t.w())?.status, { timeout: 15_000, intervals: [50] }).toBe('idle');
      const reply = await t.send();
      t.keep({ reply });
      expect(reply.status).toBe(200);
      await expect.poll(() => t.enters(), { message: 'the message went in with its Enter', timeout: 20_000 }).toBe(1);
      expect(t.pasted()).toBe(true);
      await expect.poll(() => t.turnsEnded(), { timeout: 15_000 }).toBe(1);
      await expect.poll(async () => (await t.w())?.status, { timeout: 15_000 }).toBe('idle');
      await t.shot(script);
      // The late post did reach Tars, and was set aside as such.
      expect(t.shellAsks().map(a => a.reply.ignored)).toEqual(['late-permission']);
      expect(t.alerts()).toBe(0);
    });
  });
}

for (const [script, port, title] of [
  ['dialog-in-turn', 32009, 'a real permission during a turn holds a message, told once, and never gets its Enter'],
  ['dialog-at-rest', 32013, 'a real permission that background work opens at rest is not missed: it holds a message, told once'],
] as const) {
  test(title, async () => {
    test.setTimeout(180_000);
    await withAgent(script, apiPort(port), async (t) => {
      if (script === 'dialog-at-rest') {
        await expect.poll(async () => (await t.w())?.status, { timeout: 60_000 }).toBe('idle');
        t.tell('dialog-now');
      }
      await expect.poll(() => t.shellAsks().length, { timeout: 60_000 }).toBe(1);
      const asked = await t.w();
      t.keep({ asked });
      expect(read(asked), 'the agent says it waits for a permission').toEqual(WAITS);
      const reply = await t.send();
      t.keep({ reply });
      expect(reply.body).toMatchObject({ success: true, held: true, heldReason: expect.stringMatching(/shows a dialog/) });
      await expect.poll(() => t.alerts(), { timeout: 20_000 }).toBe(1);
      // Three more looks at the terminal, one a second: no second notification, and nothing typed.
      await t.pause(3_500);
      await t.shot(`${script}-held`);
      expect(t.alerts(), 'told once').toBe(1);
      expect(t.enters(), 'an Enter would answer the dialog').toBe(0);
      expect(t.pasted()).toBe(false);
      expect(read(await t.w())).toEqual(WAITS);

      t.tell('answer-now');
      await expect.poll(() => t.enters(), { message: 'the message goes in once the dialog is answered', timeout: 20_000 }).toBe(1);
      expect(t.pasted()).toBe(true);
      await expect.poll(() => t.turnsEnded(), { timeout: 15_000 }).toBe(1);
      await t.shot(`${script}-answered`);
      expect(t.alerts()).toBe(1);
    });
  });
}

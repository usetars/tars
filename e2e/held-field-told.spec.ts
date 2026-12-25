import { test, expect, _electron as electron } from '@playwright/test';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { launchSandboxed, recordValues, removeHome, stepShot, writeNodeCli } from './fixture.mjs';
import { DEV_URL, apiPort } from './ports.mjs';

/**
 * A message held by a text left in an agent's terminal: whoever sent it is told why, the person is told once, their
 * text is left whole, and the wait can be read afterwards without it (BAC-1149), in the real app.
 *
 * One agent, a stand-in for claude with a field of its own (raw mode): it writes to a file what its field holds after
 * each chunk, and each prompt it is sent. The text goes in through agent:input, the channel an agent's panel writes a
 * person's keys to. The messages come from the project's orchestrator, through POST /api/agents/:id/message.
 *
 * Asserted:
 * 1. sent just after a key: held, and the reason says somebody types;
 * 2. sent once the typing has stopped: held, and the reason says a text was left there;
 * 3. one notification, and no second;
 * 4. meanwhile the field holds the text and nothing else, no prompt was sent, and no wait is recorded yet;
 * 5. the text cleared, both messages go in, each a prompt of its own, in order;
 * 6. one line in ~/.tars/logs/held-messages.log for the whole wait, with its length and what ended it, and the text
 *    nowhere in the file.
 * Red on the code before the change: 1 (one sentence for every reason). Red without the alert: 3.
 * The artefact: values.json (the replies, the field, the prompts, the notifications, the log), screenshots, the app's
 * trace with E2E_TRACE=on.
 */

type Agent = { id: string; status: string; currentSessionId?: string };
type Api = { electronAPI: { agent: {
  start(p: { id: string; prompt: string }): Promise<unknown>;
  list(): Promise<Agent[]>;
  sendInput(p: { id: string; input: string }): Promise<{ success: boolean }>;
} } };
type Reply = { status: number; body: { held?: boolean; heldReason?: string } };

const LEFT = 'words nobody has sent';
const ALERT = '[notification] title="Docs Writer has ';

function standIn(home: string): string {
  return writeNodeCli(path.join(home, 'cli-w.cjs'), [
    "const fs = require('fs'); const path = require('path'); const crypto = require('crypto');",
    "if (process.argv.includes('--version')) { console.log('2.1.312 (Claude Code)'); process.exit(0); }",
    `const dir = ${JSON.stringify(home)}; const session = crypto.randomUUID(); const mod = { via: 'mod' };`,
    "const log = (file, entry) => fs.appendFileSync(path.join(dir, file), JSON.stringify({ at: Date.now(), ...entry }) + '\\n');",
    "const status = body => fetch(process.env.CLAUDE_MGR_API_URL + '/api/hooks/status', { method: 'POST',",
    "  headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + process.env.CLAUDE_MGR_API_TOKEN },",
    "  body: JSON.stringify({ agent_id: process.env.CLAUDE_AGENT_ID, session_id: session, ...mod, ...body }) }).then(r => r.json());",
    "let field = ''; let turns = Promise.resolve();",
    "process.stdin.setRawMode?.(true);",
    "process.stdin.on('data', d => {",
    // The markers of a paste are no text, and neither is any other sequence.
    "  for (const key of String(d).replace(/\\x1b\\[[0-9;]*[~A-Za-z]/g, '')) {",
    "    if (key === '\\r') {",
    "      const prompt = field; field = '';",
    "      if (!prompt) continue;",
    "      log('prompts.jsonl', { prompt });",
    "      turns = turns.then(async () => { await status({ status: 'running', event: 'UserPromptSubmit', current_task: prompt }); await status({ status: 'idle' }); });",
    "    } else if (key === '\\x03') field = '';",
    "    else if (key === '\\n' || key >= ' ') field += key;",
    "  }",
    "  log('field.jsonl', { field });",
    "  process.stdout.write('\\x1b[2J\\x1b[H> ' + field.replace(/\\n/g, '\\r\\n'));",
    "});",
    "process.stdout.write('stand-in ready\\r\\n> ');",
    "status({ status: 'idle', source: 'startup' }).then(() => log('ready.jsonl', {}));",
    '',
  ].join('\n'));
}

const lines = <T>(file: string): T[] => (fs.existsSync(file) ? fs.readFileSync(file, 'utf8').trim().split('\n').filter(Boolean).map(l => JSON.parse(l) as T) : []);

test('a text left in a terminal holds messages: the reason is said, the person told once, the wait recorded without the text', async () => {
  test.setTimeout(180_000);
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'dorothy-e2e-held-field-'));
  const project = path.join(home, 'projects', 'parallel');
  const dir = path.join(home, '.tars');
  fs.mkdirSync(project, { recursive: true });
  fs.mkdirSync(dir, { recursive: true });
  const base = { character: 'robot', provider: 'claude', status: 'idle', projectPath: project, skills: [], createdAt: '2026-12-23T08:00:00.000Z', lastActivity: '2026-12-23T08:00:00.000Z' };
  fs.writeFileSync(path.join(dir, 'agents.json'), JSON.stringify([
    { ...base, id: 'w', name: 'Docs Writer', role: 'worker', permissionMode: 'bypass', cliPath: standIn(home) },
    { ...base, id: 'o', name: 'Parallel Lead', role: 'orchestrator' },
  ], null, 2));
  fs.writeFileSync(path.join(dir, 'projects.json'), JSON.stringify([project]));
  fs.writeFileSync(path.join(dir, 'hermes-connection.json'), JSON.stringify({ mode: 'local', localPort: 9, authMode: 'token' }));
  fs.writeFileSync(path.join(dir, 'app-settings.json'), JSON.stringify({ autoStartAgentsOnLaunch: false, ollamaBaseUrl: 'http://127.0.0.1:9', notificationsEnabled: true }));
  const heldLog = path.join(dir, 'logs', 'held-messages.log');
  const recorded = () => (fs.existsSync(heldLog) ? fs.readFileSync(heldLog, 'utf8') : '');
  const field = () => lines<{ field: string }>(path.join(home, 'field.jsonl')).at(-1)?.field;
  const prompts = () => lines<{ prompt: string }>(path.join(home, 'prompts.jsonl')).map(l => l.prompt);
  const values: Record<string, unknown> = {};
  const port = apiPort(32017);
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
    const token = await app.evaluate((_e, { dist }) => process.mainModule!.require(`${dist}/core/agent-tokens.js`).mintAgentToken('o') as string, { dist: path.resolve('electron', 'dist') });
    const send = (message: string): Promise<Reply> => fetch(`http://127.0.0.1:${port}/api/agents/w/message`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
      body: JSON.stringify({ message }),
      signal: AbortSignal.timeout(60_000),
    }).then(async r => ({ status: r.status, body: await r.json() as Reply['body'] }));
    const keys = (input: string) => page.evaluate(i => (window as unknown as Api).electronAPI.agent.sendInput({ id: 'w', input: i }), input);

    await page.evaluate(() => (window as unknown as Api).electronAPI.agent.start({ id: 'w', prompt: '' }));
    await expect.poll(() => lines(path.join(home, 'ready.jsonl')).length, { message: 'the session registered', timeout: 60_000 }).toBe(1);

    for (const key of LEFT) await keys(key);
    const whileTyping = await send('FIRST-MESSAGE');
    values.whileTyping = whileTyping;
    expect(whileTyping.body).toMatchObject({ held: true, heldReason: expect.stringMatching(/^Somebody is typing in that terminal\./) });

    await expect.poll(() => alerts(), { message: 'the person is told', timeout: 30_000 }).toBe(1);
    const onceLeft = await send('SECOND-MESSAGE');
    values.onceLeft = onceLeft;
    expect(onceLeft.body).toMatchObject({ held: true, heldReason: expect.stringMatching(/was left there, not sent/) });
    // Three more looks at the field, one a second.
    await page.waitForTimeout(3_500);
    await stepShot(page, 'held');
    expect(alerts(), 'told once').toBe(1);
    expect(field(), 'the text is left whole').toBe(LEFT);
    expect(prompts()).toEqual([]);
    expect(recorded(), 'a wait is recorded when it ends').toBe('');

    await keys('\x03');
    await expect.poll(() => prompts().length, { message: 'both messages go in once the text is cleared', timeout: 30_000 }).toBe(2);
    expect(prompts()[0]).toContain('FIRST-MESSAGE');
    expect(prompts()[0]).not.toContain('SECOND-MESSAGE');
    expect(prompts()[1]).toContain('SECOND-MESSAGE');
    expect(prompts().join('\n')).not.toContain(LEFT);
    await stepShot(page, 'in');

    const waits = recorded().trim().split('\n').filter(Boolean);
    expect(waits).toHaveLength(1);
    const wait = JSON.parse(waits[0].slice(waits[0].indexOf('{'))) as { since: string; until: string };
    expect(wait).toMatchObject({ agentId: 'w', by: ['typing', 'draft'], messages: 2, fieldChars: LEFT.length, end: 'cleared', told: true });
    expect(Date.parse(wait.until)).toBeGreaterThan(Date.parse(wait.since));
    expect(recorded()).not.toContain(LEFT);
    expect(alerts()).toBe(1);
  } finally {
    recordValues({ ...values, field: field(), prompts: prompts(), alerts: alerts(), recorded: recorded() });
    await app.close().catch(() => undefined);
    await removeHome(home);
  }
});

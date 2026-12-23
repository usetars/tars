import { test, expect, _electron as electron, type Page } from '@playwright/test';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { launchSandboxed, recordValues, removeHome, seedSandbox, stepShot, writeNodeCli } from './fixture.mjs';
import { DEV_URL, apiPort } from './ports.mjs';

/**
 * A worker's permission question its lead may answer, seen and taken back from the window, the register of decisions,
 * and the owner's switch (BAC-906, line 7 of the 2.1.0 matrix; the owner's decision of 17/12: a worker's lead answers
 * any question, and the person's answer always wins). Frames: `Permission asked of Tars · its lead answers`,
 * `... · new interface, its lead answers` and `Settings · Permissions`.
 *
 * Two stand-ins for claude with the state mod, in one project. The worker asks Tars about three calls, one after the
 * other (POST /api/hooks/permission with its own token, asking again while Tars answers `pending`), and writes each
 * decision it is handed to its file. The lead, the project's orchestrator, reads its workers' questions with its own
 * token (GET /api/worker-questions) and allows the one whose command is `npm test`, and that one only.
 *
 * 1. `echo one`: the panel line, the card and the window name the lead; the person takes it back from the window, the
 *    window says so, and allows it;
 * 2. `npm test`: the lead allows it, by its own route; the window's Decisions tab lists both, newest first, who decided
 *    each, and that each reached claude by its hook;
 * 3. the person turns the switch off in Settings, Permissions; `echo three` is asked then, names no lead, and the
 *    person denies it from the panel.
 *
 * The artefact: the decisions the worker was handed, what the page showed at each step and the register, in
 * values.json, and a screenshot of each step.
 */

const WORKER = { id: 'worker', name: 'Frontend Engineer' };
const LEAD = { id: 'lead', name: 'Lead' };

function workerStandIn(home: string): string {
  const calls = [
    { tool_use_id: 'toolu_one', command: 'echo one' },
    { tool_use_id: 'toolu_test', command: 'npm test' },
    { tool_use_id: 'toolu_three', command: 'echo three', after: path.join(home, 'go-three') },
  ];
  return writeNodeCli(path.join(home, 'worker.cjs'), [
    "const fs = require('fs'); const crypto = require('crypto');",
    "if (process.argv.includes('--version')) { console.log('2.1.289 (Claude Code)'); process.exit(0); }",
    "const session = crypto.randomUUID();",
    `const answers = ${JSON.stringify(path.join(home, 'answers.jsonl'))};`,
    `const CALLS = ${JSON.stringify(calls)};`,
    "const post = (route, body) => fetch(process.env.CLAUDE_MGR_API_URL + route, {",
    "  method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + process.env.CLAUDE_MGR_API_TOKEN },",
    "  body: JSON.stringify({ agent_id: process.env.CLAUDE_AGENT_ID, session_id: session, ...body }),",
    "}).then(r => r.json());",
    "const pause = ms => new Promise(r => setTimeout(r, ms));",
    "(async () => {",
    "  process.stdout.write('worker ready\\r\\n');",
    "  await post('/api/hooks/status', { status: 'idle', source: 'startup' });",
    "  await post('/api/hooks/status', { status: 'running', event: 'UserPromptSubmit', current_task: 'Run the checks' });",
    "  for (const call of CALLS) {",
    "    if (call.after) while (!fs.existsSync(call.after)) await pause(300);",
    "    const input = { command: call.command, description: 'a check' };",
    "    let answer;",
    "    do answer = await post('/api/hooks/permission', { tool: 'Bash', input, tool_use_id: call.tool_use_id });",
    "    while (answer.decision === 'pending');",
    "    fs.appendFileSync(answers, JSON.stringify({ call: call.tool_use_id, ...answer }) + '\\n');",
    "    process.stdout.write('* ' + call.command + ': ' + answer.decision + '\\r\\n');",
    "    await pause(1000);",
    "  }",
    "})();",
    "process.stdin.resume();",
    '',
  ].join('\n'));
}

function leadStandIn(home: string): string {
  return writeNodeCli(path.join(home, 'lead.cjs'), [
    "const fs = require('fs'); const crypto = require('crypto');",
    "if (process.argv.includes('--version')) { console.log('2.1.289 (Claude Code)'); process.exit(0); }",
    "const session = crypto.randomUUID();",
    `const seen = ${JSON.stringify(path.join(home, 'lead-seen.jsonl'))};`,
    "const auth = { Authorization: 'Bearer ' + process.env.CLAUDE_MGR_API_TOKEN, 'Content-Type': 'application/json' };",
    "const api = (route, init = {}) => fetch(process.env.CLAUDE_MGR_API_URL + route, { ...init, headers: auth }).then(r => r.json());",
    "const pause = ms => new Promise(r => setTimeout(r, ms));",
    "(async () => {",
    "  process.stdout.write('lead ready\\r\\n');",
    "  await api('/api/hooks/status', { method: 'POST', body: JSON.stringify({ agent_id: process.env.CLAUDE_AGENT_ID, session_id: session, status: 'idle', source: 'startup' }) });",
    "  for (;;) {",
    "    const { questions = [] } = await api('/api/worker-questions').catch(() => ({}));",
    "    for (const q of questions) {",
    "      fs.appendFileSync(seen, JSON.stringify({ worker: q.workerId, command: q.fields && q.fields.command }) + '\\n');",
    "      if (q.fields && q.fields.command === 'npm test') {",
    "        const r = await api('/api/worker-questions/' + q.workerId + '/answer', { method: 'POST', body: JSON.stringify({ decision: 'allow', fingerprint: q.fingerprint, reason: 'the tests touch nothing' }) });",
    "        fs.appendFileSync(seen, JSON.stringify({ answered: q.fields.command, ...r }) + '\\n');",
    "      }",
    "    }",
    "    await pause(500);",
    "  }",
    "})();",
    "process.stdin.resume();",
    '',
  ].join('\n'));
}

const answersOf = (home: string) => {
  const file = path.join(home, 'answers.jsonl');
  return fs.existsSync(file) ? fs.readFileSync(file, 'utf8').trim().split('\n').filter(Boolean).map(l => JSON.parse(l)) : [];
};
const flatText = async (page: Page, selector: string) => (await page.locator(selector).first().innerText()).replace(/\s+/g, ' ');
const ask = (page: Page) => page.locator(`[data-permission-ask="${WORKER.id}"]`);

test('a worker\'s question names its lead, is taken back from the window, every decision is listed, and the owner\'s switch turns it off', async () => {
  test.setTimeout(300_000);
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'dorothy-e2e-lead-answers-'));
  seedSandbox(home);
  const project = path.join(home, 'projects', 'tars');
  const at = '2026-12-17T08:00:00.000Z';
  fs.writeFileSync(path.join(home, '.tars', 'agents.json'), JSON.stringify([
    // The lead runs in bypass: only a lead in bypass answers its workers' questions (#926, the Audit's M1).
    { id: LEAD.id, name: LEAD.name, character: 'robot', provider: 'claude', status: 'idle', role: 'orchestrator', permissionMode: 'bypass',
      projectPath: project, skills: [], cliPath: leadStandIn(home), createdAt: at, lastActivity: at },
    { id: WORKER.id, name: WORKER.name, character: 'robot', provider: 'claude', status: 'idle', role: 'worker',
      projectPath: project, skills: [], cliPath: workerStandIn(home), createdAt: at, lastActivity: at },
  ], null, 2));

  const app = await launchSandboxed(electron, home, {
    env: { NODE_ENV: 'development', DOROTHY_DEV_URL: DEV_URL, DOROTHY_API_PORT: apiPort(31407), DOROTHY_E2E: '1' },
  });
  const seen: Record<string, unknown> = {};
  try {
    const page = await app.firstWindow();
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.waitForLoadState('domcontentloaded');
    await page.goto(`${DEV_URL}/`, { waitUntil: 'domcontentloaded' });

    // 1. The panel line names the lead, and offers the person's answers beside take it back.
    await expect(ask(page)).toContainText('echo one', { timeout: 90_000 });
    await expect(ask(page).locator('[data-ask-lead]')).toHaveText(`${LEAD.name} answers`);
    await expect(ask(page).getByRole('button', { name: 'take it back', exact: true })).toBeVisible();
    seen.panel = await flatText(page, `[data-permission-ask="${WORKER.id}"]`);
    await stepShot(page, '01-panel-lead-answers');

    // The card says who answers it.
    await page.goto(`${DEV_URL}/agents`, { waitUntil: 'domcontentloaded' });
    const card = page.locator(`[data-agent-card="${WORKER.id}"]`);
    await expect(card.locator('[data-ask-lead]')).toHaveText(`${LEAD.name} answers it`, { timeout: 30_000 });
    seen.card = (await card.innerText()).replace(/\s+/g, ' ');
    await stepShot(page, '02-card-lead');

    // The window: the lead under why and rule; take it back, then allow.
    await card.getByRole('button', { name: 'open', exact: true }).click();
    await expect(ask(page).locator('dd[data-ask-lead]')).toHaveText(`${LEAD.name} answers it`);
    await stepShot(page, '03-window-lead');
    await ask(page).getByRole('button', { name: 'take it back', exact: true }).click();
    await expect(ask(page).locator('dd[data-ask-lead]')).toHaveText(`taken back from ${LEAD.name}`, { timeout: 15_000 });
    await expect(ask(page).getByRole('button', { name: 'take it back', exact: true })).toHaveCount(0);
    seen.windowTakenBack = await flatText(page, `[data-permission-ask="${WORKER.id}"]`);
    await stepShot(page, '04-window-taken-back');
    await ask(page).getByRole('button', { name: 'allow', exact: true }).click();
    await expect.poll(() => answersOf(home).length, { timeout: 15_000 }).toBe(1);

    // 2. npm test: the lead allows it by its own route, nothing clicked here.
    await expect.poll(() => answersOf(home).length, { timeout: 60_000 }).toBe(2);
    await page.getByRole('radio', { name: 'Decisions', exact: true }).click();
    const rows = page.locator('[data-permission-decision]');
    await expect(rows).toHaveCount(2, { timeout: 15_000 });
    await expect(rows.nth(0)).toContainText('allowed');
    await expect(rows.nth(0)).toContainText('Bash · npm test');
    // A lead's reason is for a deny only (#926, answer_worker_question): an allow is recorded in Tars's own words.
    await expect(rows.nth(0)).toContainText(`by ${LEAD.name} · Your orchestrator "${LEAD.name}" allowed it in Tars`);
    await expect(rows.nth(0)).toContainText('reached claude by its hook');
    await expect(rows.nth(1)).toContainText('Bash · echo one');
    await expect(rows.nth(1)).toContainText('by you');
    seen.decisionsTab = await rows.allInnerTexts();
    await stepShot(page, '05-window-decisions');
    await page.keyboard.press('Escape');

    // 3. The owner's switch, off from Settings, Permissions: the next question names no lead.
    await page.goto(`${DEV_URL}/settings?section=permissions`, { waitUntil: 'domcontentloaded' });
    const toggle = page.getByRole('switch', { name: 'Orchestrators answer their agents\' questions' });
    await expect(toggle).toHaveAttribute('aria-checked', 'true', { timeout: 30_000 });
    await expect(page.getByRole('switch', { name: 'Claude in Chrome acts without asking' })).toHaveAttribute('aria-checked', 'false');
    await stepShot(page, '06-settings-switches');
    await toggle.click();
    await expect(toggle).toHaveAttribute('aria-checked', 'false', { timeout: 15_000 });
    const switchAfter = await page.evaluate(() => (window as unknown as { electronAPI: { leadsAnswerWorkers: { get: () => Promise<{ on: boolean }> } } }).electronAPI.leadsAnswerWorkers.get());
    expect(switchAfter).toEqual({ on: false });
    fs.writeFileSync(path.join(home, 'go-three'), '');

    await page.goto(`${DEV_URL}/`, { waitUntil: 'domcontentloaded' });
    await expect(ask(page)).toContainText('echo three', { timeout: 60_000 });
    await expect(ask(page).locator('[data-ask-lead]')).toHaveCount(0);
    seen.panelNoLead = await flatText(page, `[data-permission-ask="${WORKER.id}"]`);
    await stepShot(page, '07-panel-no-lead');
    await ask(page).getByRole('button', { name: 'deny', exact: true }).click();
    await ask(page).getByRole('textbox').press('Enter');
    await expect.poll(() => answersOf(home).length, { timeout: 15_000 }).toBe(3);

    const register = await page.evaluate((id) => (window as unknown as { electronAPI: { agent: { permissionDecisions: (o: unknown) => Promise<unknown[]> } } }).electronAPI.agent.permissionDecisions({ agentId: id, limit: 10 }), WORKER.id);
    const answers = answersOf(home);
    const leadSeen = fs.existsSync(path.join(home, 'lead-seen.jsonl')) ? fs.readFileSync(path.join(home, 'lead-seen.jsonl'), 'utf8').trim().split('\n').map(l => JSON.parse(l)) : [];
    recordValues({ seen, answers, register, switchAfter, leadSeen });
    expect(answers.map(({ call, decision }) => ({ call, decision }))).toEqual([
      { call: 'toolu_one', decision: 'allow' },
      { call: 'toolu_test', decision: 'allow' },
      { call: 'toolu_three', decision: 'deny' },
    ]);
    expect(leadSeen.some(l => l.command === 'echo three'), 'the switch off, the lead is shown no question').toBe(false);
    expect((register as Array<{ by: { kind: string } }>).map(e => e.by.kind)).toEqual(['person', 'chef', 'person']);
  } finally {
    await app.close();
    await removeHome(home);
  }
});

/**
 * A refusal at the delay, read by the person. How it can fail, written before the code:
 * 1. the program closed before it took the refusal, and the window says the question was "left to you": nobody can answer
 *    it any more, Tars refused it;
 * 2. the window does not say that it was refused, after how long, or that it never reached the program and why;
 * 3. the same refusal reads otherwise once its program took it;
 * 4. the agent's window and its project's page do not say the same.
 * The register is written before the app starts, as its engine writes it (services/lead-answers.ts PermissionDecisionEntry).
 */
test('a refusal at the delay that its program never took says it was refused, never that it was left to the person', async () => {
  test.setTimeout(300_000);
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'dorothy-e2e-delay-refusal-'));
  seedSandbox(home);
  const project = path.join(home, 'projects', 'tars');
  const now = new Date().toISOString();
  // A stand-in that asks nothing: no program of the machine is started.
  const quiet = writeNodeCli(path.join(home, 'quiet.cjs'), [
    "if (process.argv.includes('--version')) { console.log('2.1.289 (Claude Code)'); process.exit(0); }",
    "process.stdout.write('ready\\r\\n');",
    "process.stdin.resume();",
    '',
  ].join('\n'));
  fs.writeFileSync(path.join(home, '.tars', 'agents.json'), JSON.stringify([
    { id: WORKER.id, name: WORKER.name, character: 'robot', provider: 'claude', status: 'idle', role: 'worker',
      projectPath: project, skills: [], cliPath: quiet, createdAt: now, lastActivity: now },
  ], null, 2));
  const why = 'its program closed, or stopped asking, before it took the answer';
  const refused = { at: now, agentId: WORKER.id, agentName: WORKER.name, cli: 'claude', tool: 'Bash', fingerprint: 'f', decision: 'deny', by: { kind: 'delay', minutes: 30 }, reason: 'Nobody answered this permission question in Tars within 30 minutes, so Tars refused it.' };
  const register = [
    { ...refused, id: 'pd-taken', subject: 'npm run build', delivered: 'hook' },
    { ...refused, id: 'pd-lost', subject: 'npm test', delivered: 'not-delivered', deliveredWhy: why },
  ];
  const priv = path.join(home, '.tars-private');
  fs.mkdirSync(priv, { recursive: true, mode: 0o700 });
  fs.writeFileSync(path.join(priv, 'permission-decisions.jsonl'), register.map(e => `${JSON.stringify(e)}\n`).join(''), { mode: 0o600 });

  const app = await launchSandboxed(electron, home, {
    env: { NODE_ENV: 'development', DOROTHY_DEV_URL: DEV_URL, DOROTHY_API_PORT: apiPort(31407), DOROTHY_E2E: '1' },
  });
  const seen: Record<string, unknown> = {};
  try {
    const page = await app.firstWindow();
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.waitForLoadState('domcontentloaded');
    await page.goto(`${DEV_URL}/agents`, { waitUntil: 'domcontentloaded' });
    await page.locator(`[data-agent-card="${WORKER.id}"]`).getByRole('button', { name: 'open', exact: true }).click({ timeout: 90_000 });
    await page.getByRole('radio', { name: 'Decisions', exact: true }).click();
    const row = (id: string) => page.locator(`[data-permission-decision="${id}"]`);
    const lines = (id: string) => row(id).locator('p').allInnerTexts();
    await expect(row('pd-lost')).toBeVisible({ timeout: 30_000 });
    seen.window = { lost: await row('pd-lost').innerText(), taken: await row('pd-taken').innerText() };
    await stepShot(page, '01-window-refused-at-the-delay');
    // 1, 2, 3.
    await expect(row('pd-lost')).toContainText('denied');
    await expect(row('pd-taken')).toContainText('denied');
    expect(await lines('pd-lost')).toEqual(['Bash · npm test', 'nobody answered in 30 min', `not delivered · ${why}`]);
    expect(await lines('pd-taken')).toEqual(['Bash · npm run build', 'nobody answered in 30 min', 'reached claude by its hook']);
    await page.keyboard.press('Escape');

    // 4. The project's page, one line for both.
    await page.goto(`${DEV_URL}/project?path=${encodeURIComponent(project)}`, { waitUntil: 'domcontentloaded' });
    await expect(row('pd-lost')).toBeVisible({ timeout: 60_000 });
    seen.project = { lost: await row('pd-lost').innerText(), taken: await row('pd-taken').innerText() };
    await stepShot(page, '02-project-refused-at-the-delay');
    await expect(row('pd-lost')).toContainText('denied');
    expect((await lines('pd-lost')).at(-1)).toBe(`nobody answered in 30 min · not delivered · ${why}`);
    expect((await lines('pd-taken')).at(-1)).toBe('nobody answered in 30 min');
  } finally {
    recordValues({ seen, register });
    await app.close();
    await removeHome(home);
  }
});

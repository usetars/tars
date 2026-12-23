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
 * 1. `echo one`: the panel line, the agent's row in Agents and Home's card name the lead; the person takes it back from
 *    Home, whose card says so, and allows it;
 * 2. `npm test`: the lead allows it, by its own route; Approvals, in the agent's detail in Agents, lists both, newest
 *    first, who decided each, and that each reached claude by its hook;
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

test('a worker\'s question names its lead, is taken back from Home, every decision is listed, and the owner\'s switch turns it off', async () => {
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

    // Its row in Agents says who answers it.
    await page.goto(`${DEV_URL}/agents`, { waitUntil: 'domcontentloaded' });
    const card = page.locator(`[data-agent-card="${WORKER.id}"]`);
    await expect(card.locator('[data-ask-lead]')).toHaveText(`${LEAD.name} answers it`, { timeout: 30_000 });
    seen.row = (await card.innerText()).replace(/\s+/g, ' ');
    await stepShot(page, '02-row-lead');

    // Home's card: the lead under the call; take it back, then allow.
    await page.goto(`${DEV_URL}/home?path=${encodeURIComponent(project)}`, { waitUntil: 'domcontentloaded' });
    const asked = page.locator(`[data-home-ask="${WORKER.id}"]`);
    await expect(asked.locator('[data-ask-call]')).toHaveText('echo one', { timeout: 30_000 });
    await expect(asked.getByText(`${LEAD.name} may answer it`, { exact: true })).toBeVisible();
    await stepShot(page, '03-home-lead');
    await asked.getByRole('button', { name: 'Take it back', exact: true }).click();
    await expect(asked.getByText(`Taken back from ${LEAD.name}`, { exact: true })).toBeVisible({ timeout: 15_000 });
    await expect(asked.getByText(`${LEAD.name} may answer it`, { exact: true })).toHaveCount(0);
    await expect(asked.getByRole('button', { name: 'Take it back', exact: true })).toHaveCount(0);
    seen.homeTakenBack = await flatText(page, `[data-home-ask="${WORKER.id}"]`);
    await stepShot(page, '04-home-taken-back');
    await asked.getByRole('button', { name: 'Allow once', exact: true }).click();
    await expect.poll(() => answersOf(home).length, { timeout: 15_000 }).toBe(1);

    // 2. npm test: the lead allows it by its own route, nothing clicked here.
    await expect.poll(() => answersOf(home).length, { timeout: 60_000 }).toBe(2);
    await page.goto(`${DEV_URL}/agents`, { waitUntil: 'domcontentloaded' });
    await card.locator('[data-agent-open]').click({ timeout: 30_000 });
    await page.locator(`[data-agent-detail="${WORKER.id}"]`).getByRole('tab', { name: 'Approvals', exact: true }).click();
    const rows = page.locator('[data-permission-decision]');
    await expect(rows).toHaveCount(2, { timeout: 15_000 });
    await expect(rows.nth(0)).toContainText('allowed');
    await expect(rows.nth(0)).toContainText('Bash · npm test');
    // A lead's reason is for a deny only (#926, answer_worker_question): an allow is recorded in Tars's own words.
    await expect(rows.nth(0)).toContainText(`by ${LEAD.name} · Your orchestrator "${LEAD.name}" allowed it in Tars`);
    await expect(rows.nth(0)).toContainText('reached claude by its hook');
    await expect(rows.nth(1)).toContainText('Bash · echo one');
    await expect(rows.nth(1)).toContainText('by you');
    seen.approvalsTab = await rows.allInnerTexts();
    await stepShot(page, '05-detail-approvals');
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

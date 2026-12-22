import { test, expect, _electron as electron, type Page } from '@playwright/test';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { LATEST_RELEASE, WHATS_NEW_STORAGE_KEY } from '@/data/changelog';
import { launchSandboxed, listenForErrors, markWhatsNewSeen, recordValues, stepShot, removeHome } from './fixture.mjs';
import { DEV_URL, apiPort } from './ports.mjs';

/**
 * A price not known, in the Usage page of the real app (2.1.0, line 9 of the
 * multi-CLI matrix: a task's tokens shown for every CLI, a price not known
 * written unknown, never 0). Frames: `Usage · cost per task` and its light
 * copy, the state "a task whose tokens are counted but whose model has no
 * price".
 *
 * The sandbox holds a ledger of three tasks of the last hours and a catalogue
 * pricing claude-opus-5 only, marked fresh so no fetch replaces it:
 * - the lead's, on Claude, priced from its transcript: $2.00;
 * - the Qwen helper's, on Qwen Code over ACP, whose run reported its tokens
 *   (212.5k) and no cost: its model, qwen3-coder, has no price;
 * - the Codex helper's, launched on Codex's default model, which left no
 *   tokens to read.
 * Seeded rather than run: the chain that writes a ledger is task-cost.spec.ts.
 * This one reads what the page makes of them, through the real IPC.
 *
 * How it can fail (written before the code; on the base, the Qwen task reads
 * "not counted" beside its tokens, the count says 2 not counted, the note
 * says Codex is never counted, and the Codex task's model row reads "codex"):
 * 1. the task at an unknown price reads "not counted" or $0.00, in its own
 *    cost, its total, its agent's average, its model's average or its agent's
 *    row in the agent view; or the task without tokens reads unknown;
 * 2. the count beside the list lumps the two together; the note under it
 *    names Codex, or does not say what unknown means;
 * 3. the task that names no model is averaged under "codex" rather than
 *    "Codex · default model";
 * 4. anything in the list or its averages reads $0.00.
 *
 * The artefact: a screenshot per step, the last one in light, and values.json
 * with the rows, the averages and the agent rows read, and the report
 * usage.tasks gave.
 */

const H = 3_600_000;
const SPLASH = 'div.fixed.inset-0.z-\\[200\\]';

type Row = { text: string; agent: string; provider: string; model: string; tokens: string; own: string; total: string };
type Average = { name: string; tasks: string; counted: string; cost: string };
type Api = { electronAPI: { usage: { tasks(q?: { sinceDays?: number }): Promise<unknown> } } };

test('a task whose tokens are counted at no known price reads unknown, one with no tokens not counted, and nothing reads $0.00', async () => {
  test.setTimeout(240_000);
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'dorothy-e2e-task-cost-unknown-'));
  const dir = path.join(home, '.tars');
  const tars = path.join(home, 'projects', 'tars');
  for (const folder of [dir, tars]) fs.mkdirSync(folder, { recursive: true });

  const agent = (id: string, name: string, provider: string) => ({
    id, name, character: 'robot', provider, status: 'idle', role: 'worker', projectPath: tars, skills: [],
    createdAt: '2026-10-01T08:00:00.000Z', lastActivity: '2026-10-01T08:00:00.000Z',
  });
  fs.writeFileSync(path.join(dir, 'agents.json'), JSON.stringify([
    agent('lead', 'Project Lead', 'claude'), agent('qwen', 'Qwen Helper', 'qwen-code'), agent('codex', 'Codex Helper', 'codex'),
  ], null, 2));
  fs.writeFileSync(path.join(dir, 'projects.json'), JSON.stringify([tars]));
  fs.writeFileSync(path.join(dir, 'hermes-connection.json'), JSON.stringify({ mode: 'local', localPort: 9, authMode: 'token' }));
  fs.writeFileSync(path.join(dir, 'app-settings.json'), JSON.stringify({ autoStartAgentsOnLaunch: false, ollamaBaseUrl: 'http://127.0.0.1:9' }));
  fs.writeFileSync(path.join(dir, 'model-catalog.json'), JSON.stringify({
    anthropic: { models: { 'claude-opus-5': { id: 'claude-opus-5', name: 'Claude Opus 5', cost: { input: 1, output: 2, cache_read: 0.1, cache_write: 1.25 } } } },
  }));
  fs.writeFileSync(path.join(dir, 'model-catalog.meta.json'), JSON.stringify({ fetchedAt: Date.now() }));

  const now = Date.now();
  const base = (id: string, agentId: string, text: string, startedAt: number, over: Record<string, unknown>) => ({
    id, agentId, projectPath: tars, worktreePath: null, accountId: null,
    source: 'agent', requesterAgentId: 'lead', parentTaskId: 'task-lead',
    text, startedAt, endedAt: startedAt + 8 * 60_000, lastAt: startedAt + 8 * 60_000, outcome: 'completed',
    turns: 3, sessionIds: [], ...over,
  });
  const lines = [
    { t: 'task', task: base('task-lead', 'lead', 'fix the build on main', now - 3 * H, {
      provider: 'claude', model: 'claude-opus-5', source: 'terminal', requesterAgentId: null, parentTaskId: null,
      endedAt: now - 3 * H + 30 * 60_000, lastAt: now - 3 * H + 30 * 60_000, turns: 1, sessionIds: ['sess-lead'],
    }) },
    { t: 'task', task: base('task-qwen', 'qwen', 'port the settings tests to Linux', now - 2 * H, {
      provider: 'qwen-code', model: 'qwen3-coder',
      acp: { inputTokens: 200_000, outputTokens: 12_500, cachedReadTokens: 0, cachedWriteTokens: 0, costUSD: null },
    }) },
    { t: 'task', task: base('task-codex', 'codex', 'translate the strings', now - 1 * H, { provider: 'codex', model: null }) },
  ];
  fs.writeFileSync(path.join(dir, 'task-ledger.jsonl'), lines.map(l => JSON.stringify(l)).join('\n') + '\n');
  const transcript = path.join(home, '.claude', 'projects', tars.replace(/[^a-zA-Z0-9]/g, '-'), 'sess-lead.jsonl');
  fs.mkdirSync(path.dirname(transcript), { recursive: true });
  fs.writeFileSync(transcript, JSON.stringify({
    type: 'assistant', requestId: 'req_1', timestamp: new Date(now - 3 * H + 60_000).toISOString(),
    message: { id: 'msg_1', model: 'claude-opus-5', usage: { input_tokens: 1_000_000, output_tokens: 500_000 } },
  }) + '\n');

  const app = await launchSandboxed(electron, home, {
    env: { NODE_ENV: 'development', DOROTHY_DEV_URL: DEV_URL, DOROTHY_API_PORT: apiPort(31397), DOROTHY_E2E: '1' },
  });
  const errors: string[] = [];
  const seen: Record<string, unknown> = {};
  try {
    const page = await app.firstWindow();
    listenForErrors(page, errors);
    await markWhatsNewSeen(page, WHATS_NEW_STORAGE_KEY, String(LATEST_RELEASE.id));
    await page.setViewportSize({ width: 1440, height: 900 });
    const panel = page.locator('[data-tasks-panel]');
    const open = async (p: Page) => {
      await p.goto(`${DEV_URL}/usage`, { waitUntil: 'domcontentloaded' });
      await expect(p.locator('[data-tasks-panel]')).toBeVisible({ timeout: 90_000 });
      await expect(p.locator(SPLASH)).toHaveCount(0, { timeout: 15_000 });
    };
    const rows = (): Promise<Row[]> => panel.locator('[data-task-row]').evaluateAll(els => els.map(el => {
      const cell = (name: string) => (el.querySelector(`[data-cell="${name}"]`)?.textContent ?? '').trim();
      return { text: cell('text'), agent: cell('agent'), provider: cell('provider'), model: cell('model'), tokens: cell('tokens'), own: cell('own'), total: cell('total') };
    }));
    const averages = (which: string): Promise<Average[]> => page.locator(`[data-task-averages="${which}"] [data-average-row]`).evaluateAll(els => els.map(el => {
      const cell = (name: string) => (el.querySelector(`[data-cell="${name}"]`)?.textContent ?? '').trim();
      return { name: cell('name'), tasks: cell('tasks'), counted: cell('counted'), cost: cell('cost') };
    }));
    // What the tasks say, their list and their averages: the tiles above are another source (the transcripts).
    const noFreeTask = async () => {
      const texts = await page.locator('[data-tasks-panel], [data-task-averages]').allInnerTexts();
      seen.texts = texts;
      for (const text of texts) expect(text).not.toContain('$0.00');
    };
    const shot = async (name: string) => {
      await panel.scrollIntoViewIfNeeded();
      await stepShot(page, name);
    };

    await open(page);
    seen.report = await page.evaluate(() => (window as unknown as Api).electronAPI.usage.tasks({ sinceDays: 14 }));

    // By task: each row says what is known of it.
    await expect(panel.locator('[data-task-row]')).toHaveCount(3, { timeout: 30_000 });
    await expect(panel).toContainText('3 tasks · 1 not counted · 1 price unknown');
    seen.rows = await rows();
    expect(seen.rows).toEqual([
      { text: 'translate the strings', agent: 'Codex Helper', provider: 'Codex', model: '-', tokens: '-', own: 'not counted', total: 'not counted' },
      { text: 'port the settings tests to Linux', agent: 'Qwen Helper', provider: 'Qwen Code', model: 'qwen3-coder', tokens: '212.5k', own: 'unknown', total: 'unknown' },
      { text: 'fix the build on main', agent: 'Project Lead', provider: 'Claude', model: 'Opus 5', tokens: '1.5M', own: '$2.00', total: '$2.00partial' },
    ]);
    seen.note = await panel.locator('p', { hasText: /^Not counted:/ }).innerText();
    expect(seen.note).toContain('Unknown:');
    expect(seen.note).not.toMatch(/Codex|Gemini/);
    seen.byAgent = await averages('agent');
    seen.byModel = await averages('model');
    expect(seen.byAgent).toEqual([
      { name: 'Project Lead', tasks: '1', counted: '1', cost: '$2.00' },
      { name: 'Codex Helper', tasks: '1', counted: '0', cost: 'not counted' },
      { name: 'Qwen Helper', tasks: '1', counted: '0', cost: 'unknown' },
    ]);
    expect(seen.byModel).toEqual([
      { name: 'Opus 5', tasks: '1', counted: '1', cost: '$2.00' },
      { name: 'Codex · default model', tasks: '1', counted: '0', cost: 'not counted' },
      { name: 'qwen3-coder', tasks: '1', counted: '0', cost: 'unknown' },
    ]);
    await noFreeTask();
    await shot('01-by-task');
    await page.locator('[data-task-averages="model"]').scrollIntoViewIfNeeded();
    await stepShot(page, '01b-averages');

    // By agent: the same words in each agent's row and the count.
    await panel.getByRole('radio', { name: /^By agent/ }).click();
    await expect(panel.locator('[data-agent-row]')).toHaveCount(3, { timeout: 15_000 });
    await expect(panel).toContainText('3 agents · 1 task not counted · 1 task price unknown');
    seen.agentRows = await panel.locator('[data-agent-row]').evaluateAll(els => els.map(el => ({
      agent: (el.querySelector('[data-cell="agent"] [data-value]')?.textContent ?? '').trim(),
      tokens: (el.querySelector('[data-cell="tokens"] [data-value]')?.textContent ?? '').trim(),
      cost: (el.querySelector('[data-cell="cost"] [data-value]')?.textContent ?? '').trim(),
    })));
    expect(seen.agentRows).toEqual(expect.arrayContaining([
      { agent: 'Qwen Helper', tokens: '212.5k', cost: 'unknown' },
      { agent: 'Codex Helper', tokens: '-', cost: 'not counted' },
      { agent: 'Project Lead', tokens: '1.5M', cost: '$2.00' },
    ]));
    await noFreeTask();
    await shot('02-by-agent');
    await panel.getByRole('radio', { name: /^By task/ }).click();

    // Light, as its copy of the frame draws it.
    await page.evaluate(() => localStorage.setItem('tars-theme', 'light'));
    await open(page);
    await expect(panel.locator('[data-task-row]')).toHaveCount(3, { timeout: 30_000 });
    await shot('03-light');

    recordValues({ seen, pageErrors: errors });
    expect(errors, errors.join('\n')).toEqual([]);
  } finally {
    await app.close().catch(() => { /* gone */ });
    await removeHome(home);
  }
});

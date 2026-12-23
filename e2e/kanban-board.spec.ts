import { test, expect, _electron as electron, type Locator } from '@playwright/test';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { LATEST_RELEASE, WHATS_NEW_STORAGE_KEY } from '@/data/changelog';
import { launchSandboxed, listenForErrors, markWhatsNewSeen, recordValues, removeHome, stepShot, writeNodeCli } from './fixture.mjs';
import { DEV_URL, apiPort } from './ports.mjs';
import { kanbanTask, standInConnection, startStandInHermes } from './stand-in-hermes.mjs';

/**
 * The Kanban page on Hermes's boards, in the real app, against a stand-in of Hermes (chapter 9 of design/b/kanban.pen).
 *
 * 1. The states: reading (9.35); the board and its list (9.03, 9.07); a board with no card (9.34); Hermes that does not
 *    answer (9.36), that signed Tars out (9.55), that refuses (9.56).
 * 2. Two boards hold a card of the same id: each call names the board its card was read on, so the other one's never moves.
 * 3. A card dragged to another column is moved in Hermes (9.60). One Hermes refuses goes back where it was, and Hermes's
 *    reason is said (9.61).
 * 4. A card given to an agent of Tars names it, and says "working" while that agent works, and only then. The agent runs a
 *    stand-in of claude, which reports its turn to Tars as the hooks do and ends it when the spec says.
 * 5. The panel of a card (9.05): moved, given, commented, refused then sent again (9.50), and removed once asked (9.51).
 * 6. The filters (9.30) and a new task (9.33).
 *
 * Red on the page before this one: it has one board, no list, no drag and no agent. Red on each mutant of the plan that
 * comes with it. The artefact: values.json (every sentence read, every request received) and a picture of each state.
 */

const EDITOR = 'e2e00000-0000-4000-8000-0000000000a1';
const DAY = 24 * 3600;

/** claude, as far as Tars sees it: it starts a turn, and ends it once `rested` is there. */
function worker(home: string, rested: string): string {
  return writeNodeCli(path.join(home, 'cli-editor.cjs'), [
    "const fs = require('fs'); const crypto = require('crypto');",
    "if (process.argv.includes('--version')) { console.log('2.1.312 (Claude Code)'); process.exit(0); }",
    'const session = crypto.randomUUID();',
    "const post = (body) => fetch(process.env.CLAUDE_MGR_API_URL + '/api/hooks/status', { method: 'POST',",
    "  headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + process.env.CLAUDE_MGR_API_TOKEN },",
    '  body: JSON.stringify({ agent_id: process.env.CLAUDE_AGENT_ID, session_id: session, ...body }) });',
    '(async () => {',
    "  process.stdout.write('stand-in ready\\r\\n');",
    "  await post({ status: 'idle', source: 'startup' });",
    "  await post({ status: 'running', event: 'UserPromptSubmit', current_task: 'rewrite the install page' });",
    `  while (!fs.existsSync(${JSON.stringify(rested)})) await new Promise(done => setTimeout(done, 200));`,
    "  await post({ status: 'idle' });",
    '})();',
    'process.stdin.resume();',
    '',
  ].join('\n'));
}

function seedBoards() {
  const at = Math.floor(Date.now() / 1000);
  return {
    default: {
      name: 'Docs',
      tasks: [
        kanbanTask({ id: 't_58', title: 'Search results show drafts' }),
        kanbanTask({ id: 't_57', title: 'Broken links on the API page' }),
        kanbanTask({ id: 't_54', title: 'Changelog page', status: 'todo', assignee: 'writer' }),
        kanbanTask({ id: 't_49', title: 'Monthly link check', status: 'scheduled', assignee: 'tars:unclaimed', tenant: '/srv/lighthouse-docs' }),
        kanbanTask({ id: 't_50', title: 'Rewrite the install page', status: 'ready', assignee: `tars:${EDITOR}`, tenant: '/srv/lighthouse-docs', body: 'Shorter.\n\nFiled by Orion (Tars agent abc).' }),
        kanbanTask({ id: 't_47', title: 'Screenshots for the Settings guide', status: 'running', assignee: 'writer', current_run_started_at: at - 6 * 60 - 5, created_at: at - 3 * DAY, body: 'One screenshot per Settings tab.' }),
        kanbanTask({ id: 't_45', title: 'Translate the quick start', status: 'blocked', link_counts: { parents: 1, children: 0 } }),
        kanbanTask({ id: 't_44', title: 'Glossary of terms', status: 'review', assignee: 'reviewer' }),
        kanbanTask({ id: 't_41', title: 'Move the docs to the new theme', status: 'done', assignee: 'writer', completed_at: at - 3 * DAY }),
      ],
      links: { t_45: { parents: ['t_44'], children: [] } },
      events: { t_47: [
        { id: 1, kind: 'created', payload: null, created_at: at - 3 * DAY, run_id: null },
        { id: 2, kind: 'promoted', payload: null, created_at: at - 420, run_id: null },
        { id: 3, kind: 'claimed', payload: { run_id: 1 }, created_at: at - 360, run_id: 1 },
      ] },
    },
    ops: { name: 'Ops', tasks: [kanbanTask({ id: 't_58', title: 'Rotate the logs' })] },
    empty: { name: 'Attic', tasks: [] },
  };
}

test('Kanban: Hermes\'s boards, their cards moved, refused, given, commented and removed, and the agent at work on one', async () => {
  test.setTimeout(300_000);
  const hermes = await startStandInHermes({ boards: seedBoards(), profiles: [{ name: 'writer' }, { name: 'reviewer' }, { name: 'researcher' }] });
  hermes.set('slow');
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'dorothy-e2e-kanban-'));
  const project = path.join(home, 'projects', 'lighthouse-docs');
  fs.mkdirSync(project, { recursive: true });
  const dir = path.join(home, '.tars');
  const rested = path.join(home, 'rested');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'agents.json'), JSON.stringify([{
    id: EDITOR, name: 'Editor', character: 'robot', provider: 'claude', status: 'idle', role: 'worker', projectPath: project, skills: [], cliPath: worker(home, rested),
    createdAt: '2026-12-01T08:00:00.000Z', lastActivity: '2026-12-01T08:00:00.000Z',
  }]));
  fs.writeFileSync(path.join(dir, 'app-settings.json'), JSON.stringify({ autoStartAgentsOnLaunch: false, ollamaBaseUrl: 'http://127.0.0.1:9' }));
  fs.writeFileSync(path.join(dir, 'hermes-connection.json'), JSON.stringify(standInConnection(hermes.port)));
  const app = await launchSandboxed(electron, home, {
    env: { NODE_ENV: 'development', DOROTHY_DEV_URL: DEV_URL, DOROTHY_API_PORT: apiPort(32076), DOROTHY_E2E: '1' },
  });
  const errors: string[] = [];
  const seen: Record<string, unknown> = {};
  const asked = (method: string, at: string) => hermes.requests.filter((r: { method: string; path: string }) => r.method === method && r.path === `/api/plugins/kanban/${at}`);
  const text = async (at: Locator) => (await at.innerText()).replace(/\s+/g, ' ').trim();
  try {
    const page = await app.firstWindow();
    listenForErrors(page, errors);
    await markWhatsNewSeen(page, WHATS_NEW_STORAGE_KEY, String(LATEST_RELEASE.id));
    await page.setViewportSize({ width: 1600, height: 1000 });
    await page.goto(`${DEV_URL}/kanban`, { waitUntil: 'domcontentloaded' });
    await expect(page.getByRole('heading', { name: 'Kanban', exact: true })).toBeVisible({ timeout: 90_000 });
    const line = page.locator('[data-kanban-line]');
    const column = (name: string) => page.locator(`[data-column="${name}"]`);
    const card = (id: string) => page.locator(`[data-task="${id}"]`);
    const team = (name: RegExp) => page.getByRole('listbox', { name: 'Teams' }).getByRole('option', { name });
    const panel = page.locator('aside[data-side-panel]');
    const dialog = page.getByRole('dialog');

    // 9.35: reading.
    await expect(line).toHaveText(/^Hermes( · \w+)? · reading$/);
    await stepShot(page, '01-reading');

    // 9.03: the board.
    hermes.set('up');
    await expect(line).toHaveText('Hermes · Docs · 9 tasks', { timeout: 30_000 });
    await expect(column('triage').locator('[data-task]')).toHaveCount(2);
    await expect(column('running')).toContainText('kind: doing');
    await expect(card('t_47')).toContainText('working');
    await expect(card('t_54')).toContainText('writer');
    await expect(card('t_54')).not.toContainText('working');
    await expect(card('t_49'), 'nobody took it on the lane of the agents').toContainText('unassigned');
    await expect(card('t_49')).toContainText('lighthouse-docs t_49');
    await expect(card('t_41')).toContainText('done by writer');
    await expect(team(/Docs/)).toHaveAttribute('aria-selected', 'true');
    seen.cards = await page.locator('[data-task]').allInnerTexts();
    await stepShot(page, '02-board');

    // The agent: named, at rest nothing more; at work "working"; then at rest again.
    await expect(card('t_50')).toContainText('Editor');
    await expect(card('t_50').locator('[data-state]')).toHaveCount(0);
    await page.evaluate(id => window.electronAPI!.agent!.start({ id, prompt: '' } as never), EDITOR);
    await expect(card('t_50').locator('[data-state="working"]')).toHaveText('working', { timeout: 60_000 });
    await stepShot(page, '03-agent-at-work');
    fs.writeFileSync(rested, '');
    await expect(card('t_50').locator('[data-state]')).toHaveCount(0, { timeout: 30_000 });

    // 9.60: dragged to todo, in a window wide enough for the eight columns.
    await page.setViewportSize({ width: 2560, height: 1000 });
    await card('t_57').dragTo(column('todo'));
    await expect(column('todo').locator('[data-task="t_57"]')).toBeVisible();
    await expect.poll(() => asked('PATCH', 'tasks/t_57').length).toBe(1);
    expect(asked('PATCH', 'tasks/t_57')[0]).toMatchObject({ query: { board: 'default' }, body: { status: 'todo' } });

    // 9.61: refused by Hermes, back where it was, and why.
    await card('t_45').dragTo(column('ready'));
    const refused = page.getByRole('alert').filter({ hasText: 'Not moved. Hermes keeps its status.' });
    await expect(refused).toContainText('Glossary of terms');
    expect(await text(refused), 'no long dash on the screen').not.toMatch(/[\u2013\u2014]/);
    await expect(column('blocked').locator('[data-task="t_45"]')).toBeVisible();
    await expect(column('ready').locator('[data-task="t_45"]')).toHaveCount(0);
    seen.refused = await text(refused);
    await stepShot(page, '04-refused');
    await refused.getByRole('button', { name: 'Close' }).click();
    await expect(refused).toHaveCount(0);

    // A card dragged to done says how it was done: Hermes takes none without a word.
    await card('t_54').dragTo(column('done'));
    await expect.poll(() => asked('PATCH', 'tasks/t_54').length).toBe(1);
    expect(asked('PATCH', 'tasks/t_54')[0].body).toEqual({ status: 'done', summary: 'Moved to done by hand, from Tars.' });
    await expect(column('done').locator('[data-task="t_54"]')).toBeVisible();

    // 9.05: the panel.
    await page.setViewportSize({ width: 1600, height: 1000 });
    await card('t_47').click();
    await expect(panel.getByRole('heading', { name: 'Screenshots for the Settings guide' })).toBeVisible();
    await expect(panel).toContainText('One screenshot per Settings tab.');
    await expect(panel).toContainText('Hermes profile');
    await expect(panel.locator('[data-told]')).toHaveText([/^writer\s*took it, running/, /^Hermes\s*moved it to ready/, /^You\s*created it/]);
    await expect(panel).toContainText('writer is running it · 6m');
    await stepShot(page, '05-panel');

    // 9.50: a comment refused stays typed, and goes on Retry.
    const comment = panel.getByRole('textbox', { name: 'Leave a comment' });
    await comment.fill('Use the light theme for the second set.');
    hermes.set('down');
    await comment.press('Enter');
    await expect(panel.getByRole('alert')).toContainText('Could not post the comment.');
    await expect(comment).toHaveValue('Use the light theme for the second set.');
    await stepShot(page, '06-comment-refused');
    hermes.set('up');
    await panel.getByRole('button', { name: 'Retry' }).click();
    await expect(panel.locator('[data-told]').filter({ hasText: 'Use the light theme for the second set.' })).toHaveCount(1);
    await expect(comment).toHaveValue('');

    // 9.47, 9.48: moved and given from the panel. Nobody is written as an empty name: Hermes leaves a null one as it is.
    await panel.getByRole('button', { name: /^Assignee/ }).click();
    const give = page.getByRole('menu', { name: 'Assignee' });
    await expect(give).toContainText('Hermes profiles');
    await expect(give.getByRole('menuitemradio')).toHaveText(['writer', 'reviewer', 'researcher', 'Unassigned']);
    await stepShot(page, '07-give-to');
    await give.getByRole('menuitemradio', { name: 'Unassigned' }).click();
    await expect(panel.getByRole('button', { name: /^Assignee/ })).toContainText('unassigned');
    expect(asked('PATCH', 'tasks/t_47').at(-1).body).toEqual({ assignee: '' });
    await panel.getByRole('button', { name: /^Column/ }).click();
    await page.getByRole('menu', { name: 'Column' }).getByRole('menuitemradio', { name: 'review' }).click();
    await expect(column('review').locator('[data-task="t_47"]')).toBeVisible();
    await panel.getByRole('button', { name: /^Column/ }).click();
    await page.getByRole('menu', { name: 'Column' }).getByRole('menuitemradio', { name: 'running' }).click();
    await expect(panel.getByRole('alert')).toContainText('use the dispatcher/claim path');
    await expect(panel.getByRole('button', { name: /^Column/ })).toContainText('review');

    // 9.51: removed once asked for.
    await panel.getByRole('button', { name: 'Remove' }).click();
    await expect(dialog.getByRole('heading', { name: 'Remove t_47?' })).toBeVisible();
    await stepShot(page, '08-remove');
    await dialog.getByRole('button', { name: 'Cancel' }).click();
    expect(asked('DELETE', 'tasks/t_47')).toHaveLength(0);
    await panel.getByRole('button', { name: 'Remove' }).click();
    await dialog.getByRole('button', { name: 'Remove' }).click();
    await expect(card('t_47')).toHaveCount(0);
    await expect(panel).toHaveCount(0);

    // The link from a card to its agent.
    await card('t_50').click();
    await expect(panel.getByRole('link', { name: 'Open Editor' })).toHaveAttribute('href', new RegExp(`agent=${EDITOR}`));
    await expect(panel.locator('[data-told]')).toHaveCount(0);
    await expect(panel).toContainText('by Orion');
    await page.keyboard.press('Escape');
    await expect(panel).toHaveCount(0);

    // 9.07: the list.
    await page.getByRole('radio', { name: 'List' }).click();
    await expect(page.locator('[data-column]')).toHaveCount(0);
    await expect(page.locator('[data-task]')).toHaveCount(8);
    seen.list = await page.locator('[data-task]').allInnerTexts();
    await stepShot(page, '09-list');
    await page.getByRole('radio', { name: 'Board' }).click();

    // 9.30: the filters.
    await page.getByRole('button', { name: /^Kind/ }).click();
    const kinds = page.getByRole('menu', { name: 'Kind' });
    await expect(kinds.getByRole('menuitemcheckbox')).toHaveText([/backlog\s*1/, /todo\s*3/, /doing\s*1/, /other\s*1/, /done\s*2/]);
    await kinds.getByRole('menuitemcheckbox', { name: /other/ }).click();
    await kinds.getByRole('menuitemcheckbox', { name: /done/ }).click();
    await expect(line).toHaveText('Hermes · Docs · 3 of 8 tasks');
    await expect(page.getByRole('button', { name: /^Kind/ })).toContainText('other, done');
    await stepShot(page, '10-filter');
    await page.keyboard.press('Escape');
    await page.getByRole('button', { name: /^Assignee/ }).click();
    await page.getByRole('menu', { name: 'Assignee' }).getByRole('menuitemcheckbox', { name: /unassigned/ }).click();
    await expect(line).toHaveText('Hermes · Docs · 1 of 8 tasks');
    await page.keyboard.press('Escape');

    // 2. The other board has a card of the same id: it alone is moved.
    await team(/Ops/).click();
    await expect(line).toHaveText('Hermes · Ops · 1 task');
    await expect(card('t_58')).toContainText('Rotate the logs');
    await card('t_58').dragTo(column('todo'));
    await expect.poll(() => asked('PATCH', 'tasks/t_58').length).toBe(1);
    expect(asked('PATCH', 'tasks/t_58')[0].query).toEqual({ board: 'ops' });
    expect(hermes.boards.default.tasks.find((task: { id: string }) => task.id === 't_58').status).toBe('triage');

    // 9.33: a new task, on the board that is shown.
    await page.getByRole('button', { name: 'New task' }).click();
    await expect(dialog.getByRole('button', { name: 'Create task' })).toBeDisabled();
    await dialog.getByRole('textbox', { name: 'Title' }).fill('A page per keyboard shortcut');
    await dialog.getByRole('textbox', { name: 'Description' }).fill('One page per shortcut.');
    await dialog.getByRole('button', { name: /^Assignee/ }).click();
    await page.getByRole('menu', { name: 'Assignee' }).getByRole('menuitemradio', { name: 'writer' }).click();
    await stepShot(page, '11-new-task');
    await dialog.getByRole('button', { name: 'Create task' }).click();
    await expect(dialog).toHaveCount(0);
    expect(asked('POST', 'tasks')[0]).toMatchObject({ query: { board: 'ops' }, body: { title: 'A page per keyboard shortcut', body: 'One page per shortcut.', assignee: 'writer', triage: true } });
    await expect(column('triage')).toContainText('A page per keyboard shortcut');

    // 9.34: a board with no card.
    await team(/Attic/).click();
    await expect(page.getByText('No tasks on Attic', { exact: true })).toBeVisible();
    await expect(line).toHaveText('Hermes · Attic · 0 tasks');
    await stepShot(page, '12-empty');

    // 9.36: no answer, then back.
    hermes.set('down');
    await team(/Docs/).click();
    await expect(page.getByText('Hermes did not answer', { exact: true })).toBeVisible();
    await expect(page.getByRole('alert').filter({ hasText: 'Hermes did not answer' })).toContainText(`127.0.0.1:${hermes.port}`);
    await expect(team(/Docs/)).toContainText('Hermes · not read');
    await stepShot(page, '13-no-answer');
    // 9.55: signed out.
    hermes.set('signed-out');
    await page.getByRole('button', { name: 'Retry' }).click();
    await expect(page.getByText('Signed out of Hermes', { exact: true })).toBeVisible();
    await expect(page.getByRole('button', { name: 'Sign in to Hermes' })).toBeVisible();
    await stepShot(page, '14-signed-out');
    // 9.56: refused.
    const { default: docs } = hermes.boards;
    delete (hermes.boards as Record<string, unknown>).default;
    hermes.set('up');
    await page.getByRole('button', { name: 'Retry' }).click();
    await expect(page.getByText('Could not read the Hermes board', { exact: true })).toBeVisible();
    await expect(page.getByRole('button', { name: 'Open Hermes settings' })).toBeVisible();
    await stepShot(page, '15-refused');
    Object.assign(hermes.boards, { default: docs });
    await page.getByRole('button', { name: 'Retry' }).click();
    await expect(line).toHaveText('Hermes · Docs · 8 tasks');

    expect(errors).toEqual([]);
  } finally {
    recordValues({ ...seen, requests: hermes.requests, errors });
    await app.close();
    await hermes.close();
    await removeHome(home);
  }
});

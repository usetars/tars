import { test, expect, _electron as electron, type Locator, type Page } from '@playwright/test';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { launchSandboxed, listenForErrors, recordValues, removeHome, stepShot, writeNodeCli } from './fixture.mjs';
import { DEV_URL, apiPort } from './ports.mjs';

/**
 * Home in the real app: frames 5.01 to 5.27 and 4.60 of design/b/shell-home.pen. The agents run a stand-in of claude
 * that asks Tars a permission, as the state mod does, and writes the answer it gets. How it can fail:
 * 1. an agent that asks has no card, or the oldest ask is not on top, or two answers are orange;
 * 2. Allow once can be pressed while lines of the call are hidden, or a line is cut at the card's edge; or stays greyed
 *    once Show all showed them;
 * 3. Allow once or Decline sends the agent another answer than its own;
 * 4. another project's ask is a card here, or its line does not open that project's Home;
 * 5. the agents are not the sidebar's, the orchestrator counts twice, or the count is not of who works and asks;
 * 6. a very long name or command pushes an answer out of its card, or the page is wider than the narrowest window (1200);
 * 7. what is written to the orchestrator is not the draft of its chat's page;
 * 8. at 200 % the agents stay beside the conversation, or cannot be scrolled to; the sidebar covers the page, or its
 *    drawer does not open, or stays open once a link of it was followed, on esc, or on a press outside;
 * 9. a project with no agent, or no project at all, shows an empty page with nothing to do.
 * 10. the buttons of one view end on several right edges, at 1200, 1600, 2560 or 200 %, or not on the one the frames draw.
 * Red on the build before (feat/v3-machine-alerts): there is no /home.
 * The artefact: values.json (the words of each state, the answers the agents got) and a screenshot per step.
 * Reproduce: npx playwright test e2e/home.spec.ts --retries=0
 */

const SPLASH = 'div.fixed.inset-0.z-\\[200\\]';
const LONG = 'with a name far longer than any card could ever hold on one line, whatever the window';
const SCRIPT = Array.from({ length: 10 }, (_, i) => `echo step-${i + 1}`).join('\n');
const WIDE = `npm run e2e -- --grep ${'inbox-and-its-very-long-title-'.repeat(12)}end`;

/** claude, as far as Tars sees it: it starts a turn, asks once, and writes what it was answered. */
function asker(home: string, id: string, tool: string, input: Record<string, string>): string {
  return writeNodeCli(path.join(home, `cli-${id}.cjs`), [
    "const fs = require('fs'); const crypto = require('crypto');",
    "if (process.argv.includes('--version')) { console.log('2.1.312 (Claude Code)'); process.exit(0); }",
    'const session = crypto.randomUUID();',
    "const post = (route, body) => fetch(process.env.CLAUDE_MGR_API_URL + route, { method: 'POST',",
    "  headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + process.env.CLAUDE_MGR_API_TOKEN },",
    '  body: JSON.stringify({ agent_id: process.env.CLAUDE_AGENT_ID, session_id: session, ...body }) }).then(r => r.json());',
    '(async () => {',
    "  process.stdout.write('stand-in ready\\r\\n');",
    "  await post('/api/hooks/status', { status: 'idle', source: 'startup' });",
    "  await post('/api/hooks/status', { status: 'running', event: 'UserPromptSubmit', current_task: 'wire the inbox panel' });",
    '  let answer;',
    `  do answer = await post('/api/hooks/permission', { tool: ${JSON.stringify(tool)}, tool_use_id: 'toolu_${id}', input: ${JSON.stringify(input)}, reason: 'This call requires approval', via: 'mod' });`,
    "  while (answer.decision === 'pending');",
    `  fs.writeFileSync(${JSON.stringify(path.join(home, `answer-${id}.json`))}, JSON.stringify(answer));`,
    '})();',
    'process.stdin.resume();',
    '',
  ].join('\n'));
}

const words = async (where: Locator) => (await where.innerText()).replace(/\s+/g, ' ').trim();

/** The buttons of a card that are not whole inside it. */
async function outside(card: Locator): Promise<string[]> {
  const box = (await card.boundingBox())!;
  const out: string[] = [];
  for (const button of await card.getByRole('button').all()) {
    const r = (await button.boundingBox())!;
    if (r.x < box.x - 1 || r.x + r.width > box.x + box.width + 1 || r.y < box.y - 1 || r.y + r.height > box.y + box.height + 1) out.push(await button.innerText());
  }
  return out;
}

const overflow = (page: Page) => page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);

test('home: who asks is answered from its card, once the call is read whole; the team, another project that asks, and the empty states', async () => {
  test.setTimeout(420_000);
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'dorothy-e2e-home-'));
  const real = fs.realpathSync(home);
  const [atlas, pier, quiet] = ['atlas-demo', 'pier-demo', 'quiet-demo'].map(name => path.join(real, 'projects', name));
  for (const p of [atlas, pier, quiet]) fs.mkdirSync(p, { recursive: true });
  const dir = path.join(home, '.tars');
  fs.mkdirSync(dir, { recursive: true });
  const T0 = '2026-12-10T08:00:00.000Z';
  const agent = (o: Record<string, unknown>) => ({ character: 'robot', provider: 'claude', status: 'idle', skills: [], createdAt: T0, lastActivity: T0, role: 'worker', projectPath: atlas, ...o });
  fs.writeFileSync(path.join(dir, 'agents.json'), JSON.stringify([
    agent({ id: 'orion', name: 'Orion', role: 'orchestrator', model: 'claude-opus-5-5' }),
    agent({ id: 'fe', name: 'Frontend', cliPath: asker(home, 'fe', 'Bash', { command: SCRIPT }) }),
    agent({ id: 'be', name: `Backend ${LONG}`, cliPath: asker(home, 'be', 'Bash', { command: WIDE }) }),
    agent({ id: 'qa', name: 'QA' }),
    agent({ id: 'docs', name: 'Docs', projectPath: pier, cliPath: asker(home, 'docs', 'Read', { file_path: path.join(atlas, 'README.md') }) }),
  ]));
  fs.writeFileSync(path.join(dir, 'projects.json'), JSON.stringify([atlas, pier, quiet]));
  fs.writeFileSync(path.join(dir, 'hermes-connection.json'), JSON.stringify({ mode: 'local', localPort: 9, authMode: 'token' }));
  fs.writeFileSync(path.join(dir, 'app-settings.json'), JSON.stringify({ autoStartAgentsOnLaunch: false, ollamaBaseUrl: 'http://127.0.0.1:9' }));

  const app = await launchSandboxed(electron, home, {
    env: { NODE_ENV: 'development', DOROTHY_DEV_URL: DEV_URL, DOROTHY_API_PORT: apiPort(31730), DOROTHY_E2E: '1' },
  });
  const pageErrors: string[] = [];
  const seen: Record<string, unknown> = {};
  try {
    const page = await app.firstWindow();
    listenForErrors(page, pageErrors);
    await page.setViewportSize({ width: 1200, height: 800 });
    const go = async (route: string) => {
      await page.goto(`${DEV_URL}${route}`, { waitUntil: 'domcontentloaded' });
      await expect(page.locator(SPLASH)).toHaveCount(0, { timeout: 30_000 });
    };
    const title = page.getByRole('heading', { level: 1 });
    const card = (id: string) => page.locator(`[data-home-ask="${id}"]`);
    const start = (id: string) => page.evaluate(agentId => window.electronAPI!.agent!.start({ id: agentId, prompt: '' } as never), id);
    const answered = async (id: string) => {
      const file = path.join(home, `answer-${id}.json`);
      await expect.poll(() => fs.existsSync(file), { timeout: 30_000 }).toBe(true);
      return (JSON.parse(fs.readFileSync(file, 'utf8')) as { decision: string }).decision;
    };

    // 5. The team at rest: the conversation is the orchestrator's, everybody else is a row, as in the sidebar.
    await go(`/home?path=${encodeURIComponent(atlas)}`);
    await expect(title).toHaveText('No agent at work.', { timeout: 90_000 });
    const focus = page.locator('[data-home-focus]');
    const rows = page.getByRole('list', { name: 'Agents' }).getByRole('listitem');
    await expect(focus).toContainText('Orion', { timeout: 30_000 });
    await expect(rows).toHaveCount(3);
    const names = async (where: Locator) => (await where.allInnerTexts()).map(t => t.trim().split(/\s/)[0]);
    const group = page.getByRole('complementary', { name: 'Sidebar' }).getByRole('region', { name: 'atlas-demo', exact: true });
    expect(['Orion', ...await names(rows)]).toEqual(await names(group.locator('[data-chat-row]')));
    expect(await page.locator('[data-home-ask]').count()).toBe(0);
    await stepShot(page, '01-at-rest');

    // 1, 2, 6. Ten lines: three are shown, and Allow once waits for the others.
    await start('fe');
    await expect(card('fe')).toContainText('asks to run a command', { timeout: 60_000 });
    await expect(title).toHaveText('One agent at work.');
    await expect(page.locator('[data-home-counts]')).toContainText('1 asks you');
    const allow = card('fe').getByRole('button', { name: 'Allow once' });
    await expect(card('fe')).toContainText('10 lines · 7 more');
    await expect(card('fe')).not.toContainText('step-4');
    await expect(allow).toHaveAttribute('aria-disabled', 'true');
    await allow.click({ force: true });
    await page.waitForTimeout(1_500);
    expect(fs.existsSync(path.join(home, 'answer-fe.json')), 'a press on the greyed button answers nothing').toBe(false);
    seen.closed = await words(card('fe'));
    await stepShot(page, '02-ten-lines');

    // 1. A second ask goes under the first, and only the first is orange.
    await start('be');
    await expect(card('be')).toBeVisible({ timeout: 60_000 });
    expect(await page.locator('[data-home-ask]').evaluateAll(cards => cards.map(c => c.getAttribute('data-home-ask')))).toEqual(['fe', 'be']);
    await expect(title).toHaveText('Two agents at work.');
    const fill = (id: string) => card(id).getByRole('button', { name: 'Allow once' }).evaluate(b => getComputedStyle(b).backgroundColor);
    expect(await fill('fe')).not.toBe(await fill('be'));

    // 6. One line wider than the card, a name longer still: the words are cut, never an answer, and it is not read whole.
    await expect(card('be').getByRole('button', { name: 'Allow once' })).toHaveAttribute('aria-disabled', 'true');
    for (const id of ['fe', 'be']) expect(await outside(card(id)), id).toEqual([]);
    expect(await overflow(page)).toBeLessThanOrEqual(0);
    await stepShot(page, '03-two-asks-1200');

    // 4. Another project asks: one line, no card.
    await start('docs');
    const other = page.locator(`[data-home-other="${pier}"]`);
    await expect(other).toContainText('Docs asks to read outside pier-demo', { timeout: 60_000 });
    await expect(card('docs')).toHaveCount(0);
    seen.other = await words(other);
    await stepShot(page, '04-another-project');

    // 10. New chat, the last answer of each card and the other project's button end on one line, as far from the edge as
    // in 5.07 and 4.60. Measured from the page's own width, which a scrollbar takes from.
    const fromRight = () => page.locator('[data-home]').evaluate(root => {
      const right = root.getBoundingClientRect().left + root.clientWidth;
      const parts = [root.querySelector('header')!, ...root.querySelectorAll('[data-home-ask], [data-home-other]')];
      return parts.map(part => Math.round(right - [...part.querySelectorAll('button')].at(-1)!.getBoundingClientRect().right));
    });
    const ends: Record<string, number[]> = {};
    for (const [width, height, margin] of [[1200, 800, 64], [1600, 1000, 64], [2560, 1440, 96], [600, 400, 24]]) {
      await page.setViewportSize({ width, height });
      await expect.poll(async () => (ends[width] = await fromRight()), { message: `the right edge at ${width}` }).toEqual([margin, margin, margin, margin]);
    }
    seen.ends = ends;
    await page.setViewportSize({ width: 1200, height: 800 });

    // 2, 3. Shown whole, it can be allowed; the other is declined.
    await card('fe').getByRole('button', { name: 'Show all' }).click();
    await expect(card('fe')).toContainText('echo step-10');
    await expect(allow).not.toHaveAttribute('aria-disabled', 'true');
    await stepShot(page, '05-shown-whole');
    await allow.click();
    seen.fe = await answered('fe');
    expect(seen.fe).toBe('allow');
    await expect(card('fe')).toHaveCount(0, { timeout: 30_000 });
    await card('be').getByRole('button', { name: 'Decline' }).click();
    seen.be = await answered('be');
    expect(seen.be).toBe('deny');
    await expect(card('be')).toHaveCount(0, { timeout: 30_000 });

    // 7. The words written here are the chat's own draft.
    const write = focus.getByRole('textbox', { name: 'Write to Orion' });
    await write.fill('Wire the inbox panel');
    await focus.getByRole('link', { name: 'Orion', exact: true }).click();
    await expect.poll(() => new URL(page.url()).pathname.replace(/\/+$/, ''), { timeout: 30_000 }).toBe('/chats');
    await expect(page.getByRole('group', { name: 'Message composer' }).getByRole('textbox')).toHaveValue('Wire the inbox panel', { timeout: 30_000 });

    // 4. Its line opens the other project's Home, where the ask is a card.
    await go('/home');
    await other.getByRole('button', { name: 'Open pier-demo', exact: true }).click({ timeout: 60_000 });
    await expect(card('docs')).toContainText('asks to read outside pier-demo', { timeout: 30_000 });
    await expect(page.getByRole('button', { name: 'Add an orchestrator' })).toBeVisible();
    await card('docs').getByRole('button', { name: 'Allow once' }).click();
    seen.docs = await answered('docs');
    expect(seen.docs).toBe('allow');

    // 8. The window at 200 %: the agents under the conversation, and the page scrolls to them.
    await go(`/home?path=${encodeURIComponent(atlas)}`);
    await expect(rows).toHaveCount(3, { timeout: 60_000 });
    await page.setViewportSize({ width: 600, height: 400 });
    await expect.poll(async () => {
      const [talk, first] = [await focus.boundingBox(), await rows.first().boundingBox()];
      return !!talk && !!first && first.y >= talk.y + talk.height;
    }).toBe(true);
    await rows.last().scrollIntoViewIfNeeded();
    await expect(rows.last()).toBeInViewport();
    expect(await overflow(page)).toBeLessThanOrEqual(0);
    await stepShot(page, '06-200-percent');
    const drawer = page.getByRole('complementary', { name: 'Sidebar' });
    const menu = page.getByRole('button', { name: 'Open the sidebar' });
    await expect(drawer).toBeHidden();
    await menu.click();
    await expect(drawer.getByRole('navigation', { name: 'Main menu' })).toBeInViewport({ ratio: 1 });
    await stepShot(page, '06b-drawer');
    await page.keyboard.press('Escape');
    await expect(drawer).toBeHidden();
    await expect(menu).toBeFocused();
    await menu.click();
    await page.mouse.click(500, 300);
    await expect(drawer).toBeHidden();
    await menu.click();
    await drawer.getByRole('link', { name: 'Kanban', exact: true }).click();
    await expect.poll(() => new URL(page.url()).pathname.replace(/\/+$/, ''), { timeout: 30_000 }).toBe('/kanban');
    await expect(drawer).toBeHidden();
    expect(await page.evaluate(() => document.documentElement.scrollHeight - window.innerHeight), 'the page keeps its foot in the window').toBeLessThanOrEqual(0);
    await stepShot(page, '06c-kanban');
    // Whatever goes to another page from it puts it away: New chat, Projects under More, a result of the search, a page's key.
    const gone = async (way: string, to: RegExp) => {
      await expect.poll(() => { const url = new URL(page.url()); return url.pathname.replace(/\/+$/, '') + url.search; }, { timeout: 30_000 }).toMatch(to);
      await expect.soft(drawer, way).toBeHidden();
      if (await drawer.isVisible()) await page.keyboard.press('Escape');
      await expect(drawer).toBeHidden();
    };
    await menu.click();
    await drawer.getByRole('button', { name: 'More', exact: true }).click();
    await page.getByRole('menuitem', { name: 'Projects', exact: true }).click();
    await gone('Projects', /^\/projects$/);
    await menu.click();
    await page.keyboard.press(process.platform === 'darwin' ? 'Meta+k' : 'Control+k');
    await page.getByRole('dialog', { name: 'Search', exact: true }).getByRole('combobox').fill('schedules');
    await page.keyboard.press('Enter');
    await gone('a result of the search', /^\/crons$/);
    await menu.click();
    await page.keyboard.press(process.platform === 'darwin' ? 'Meta+1' : 'Control+1');
    await gone('the key of a page', /^$/);
    // To the page shown, whose address moves by its query alone.
    await go('/chats');
    await expect(menu).toBeVisible({ timeout: 60_000 });
    await menu.click();
    await drawer.getByRole('button', { name: 'New chat', exact: true }).click();
    await gone('New chat', /^\/chats\?new=1$/);
    await stepShot(page, '06d-new-chat');
    await page.setViewportSize({ width: 1200, height: 800 });

    // 9. A project with nobody, then none at all.
    await go(`/home?path=${encodeURIComponent(quiet)}`);
    await expect(title).toHaveText('No agent yet.', { timeout: 60_000 });
    await expect(page.getByRole('link', { name: 'Talk to Tars' })).toBeVisible();
    await page.getByRole('button', { name: 'Add an orchestrator' }).click();
    await expect(page.getByRole('dialog')).toBeVisible({ timeout: 30_000 });
    await stepShot(page, '07-no-agent');
    seen.errors = pageErrors;
    expect(pageErrors).toEqual([]);
  } finally {
    recordValues(seen);
    await app.close().catch(() => undefined);
    await removeHome(home);
  }
});

test('home with no project: a project to add, and Tars', async () => {
  test.setTimeout(180_000);
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'dorothy-e2e-home-none-'));
  const dir = path.join(home, '.tars');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'agents.json'), '[]');
  fs.writeFileSync(path.join(dir, 'hermes-connection.json'), JSON.stringify({ mode: 'local', localPort: 9, authMode: 'token' }));
  fs.writeFileSync(path.join(dir, 'app-settings.json'), JSON.stringify({ autoStartAgentsOnLaunch: false, ollamaBaseUrl: 'http://127.0.0.1:9' }));
  const app = await launchSandboxed(electron, home, {
    env: { NODE_ENV: 'development', DOROTHY_DEV_URL: DEV_URL, DOROTHY_API_PORT: apiPort(31733), DOROTHY_E2E: '1' },
  });
  const pageErrors: string[] = [];
  try {
    const page = await app.firstWindow();
    listenForErrors(page, pageErrors);
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.goto(`${DEV_URL}/home`, { waitUntil: 'domcontentloaded' });
    await expect(page.getByRole('heading', { level: 1 })).toHaveText('No project yet.', { timeout: 90_000 });
    await expect(page.getByRole('button', { name: 'Add a project', exact: true }).last()).toBeVisible();
    await stepShot(page, '08-no-project');
    await page.getByRole('link', { name: 'Talk to Tars' }).click();
    await expect.poll(() => new URL(page.url()).pathname.replace(/\/+$/, ''), { timeout: 30_000 }).toBe('/chat');
    expect(pageErrors).toEqual([]);
  } finally {
    recordValues({ errors: pageErrors });
    await app.close().catch(() => undefined);
    await removeHome(home);
  }
});

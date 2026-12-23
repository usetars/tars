import { test, expect, _electron as electron, type Locator, type Page } from '@playwright/test';
import { execFileSync } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { launchSandboxed, listenForErrors, recordValues, removeHome, stepShot, writeNodeCli } from './fixture.mjs';
import { DEV_URL, apiPort } from './ports.mjs';

/**
 * An agent's detail in the Agents page, in the real app (7.35 of design/b/agents.pen, the owner's choice of 22/12).
 * How it can fail:
 * 1. More or its shortcut opens Agents as a card over another page, and the detail has no page to open in;
 * 2. a click on an agent leaves for Workspace, or opens a window over the page, or two details at once;
 * 3. the detail is not at the right edge, the whole height, 620 wide (520 at 1200), or something scrolls sideways;
 * 4. what it covers can still be reached: a row's text, a filter or a button runs under it;
 * 5. a row or the detail says another state, line or CLI than the agent's; a filter's count is not its rows;
 * 6. a tab is missing or empty: no change, no commit, not the file the CLI reads, no skill, an orchestrator with no Team;
 * 7. the detail does not leave on Escape or its cross, or the focus is lost with it; Escape leaves it from under a menu;
 * 8. Open its chat, or the sidebar's own row, goes elsewhere than Workspace on that agent;
 * 9. Review opens on another repository than the agent's;
 * 10. Start does nothing, or Stop is not offered once it runs;
 * 11. a project it also reads is not saved, or cannot be taken back;
 * 12. the form names git, a worktree, a branch or "Advanced", or calls the role anything but Orchestrator;
 * 13. two buttons are in the accent at once;
 * 14. in light, or at 2560, any of it breaks.
 * Red on the build before (feat/v3-sidebar-fold): More opens a card, and there is no detail.
 * The artefact: values.json (the boxes at each width, every line, every tab) and a screenshot per step.
 * Reproduce: npx playwright test e2e/agent-detail.spec.ts --retries=0
 */

const SPLASH = 'div.fixed.inset-0.z-\\[200\\]';
const at = (page: Page) => new URL(page.url()).pathname.replace(/\/+$/, '') || '/';
const words = async (l: Locator) => (await l.innerText()).replace(/\s+/g, ' ').trim();

test('a click on an agent opens its detail in the Agents page, at every width and in both themes', async () => {
  test.setTimeout(360_000);
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'dorothy-e2e-detail-'));
  const real = fs.realpathSync(home);
  const [atlas, pier] = ['atlas-demo', 'pier-demo'].map(name => path.join(real, 'projects', name));
  for (const p of [atlas, pier]) fs.mkdirSync(path.join(p, 'src'), { recursive: true });
  const git = (cwd: string, ...args: string[]) => execFileSync('git', ['-c', 'user.name=Demo', '-c', 'user.email=demo@example.com', '-c', 'commit.gpgsign=false', ...args], { cwd });
  for (const p of [atlas, pier]) {
    fs.writeFileSync(path.join(p, 'CLAUDE.md'), `# ${path.basename(p)}\n\nRun the checks before you report.\n`);
    fs.writeFileSync(path.join(p, 'AGENTS.md'), '# What codex reads\n');
    fs.writeFileSync(path.join(p, 'src', 'inbox.ts'), 'export const inbox = 1;\n');
    git(p, 'init', '-q', '-b', 'main');
    git(p, 'add', '-A');
    git(p, 'commit', '-q', '-m', `feat: the first of ${path.basename(p)}`);
  }
  fs.writeFileSync(path.join(atlas, 'src', 'inbox.ts'), 'export const inbox = 2;\n');
  fs.writeFileSync(path.join(atlas, 'src', 'empty.ts'), 'export const empty = 0;\n');

  const dir = path.join(home, '.tars');
  fs.mkdirSync(dir, { recursive: true });
  const cli = writeNodeCli(path.join(home, 'cli.cjs'), [
    "if (process.argv.includes('--version')) { console.log('2.1.312 (Claude Code)'); process.exit(0); }",
    "process.stdout.write('stand-in ready\\r\\n');",
    'process.stdin.resume();',
    '',
  ].join('\n'));
  const T0 = '2026-12-10T08:00:00.000Z';
  const agent = (o: Record<string, unknown>) => ({ character: 'robot', provider: 'claude', model: 'claude-sonnet-5', status: 'idle', skills: [], createdAt: T0, lastActivity: T0, role: 'worker', projectPath: atlas, cliPath: cli, ...o });
  fs.writeFileSync(path.join(dir, 'agents.json'), JSON.stringify([
    agent({ id: 'orion', name: 'Orion', role: 'orchestrator', branchName: 'main' }),
    agent({ id: 'fe', name: 'Frontend', branchName: 'inbox', effort: 'high', skills: ['frontend-design'], currentTask: 'Wire the inbox' }),
    agent({ id: 'be', name: 'Backend', provider: 'codex', model: 'gpt-5.3-codex', status: 'stopped', stoppedBy: 'you', stoppedAt: T0, stopReason: 'done for today' }),
    agent({ id: 'qa', name: 'QA', status: 'asleep', asleepSince: T0 }),
    agent({ id: 'docs', name: 'Docs', projectPath: pier }),
  ]));
  fs.writeFileSync(path.join(dir, 'projects.json'), JSON.stringify([atlas, pier]));
  fs.writeFileSync(path.join(dir, 'hermes-connection.json'), JSON.stringify({ mode: 'local', localPort: 9, authMode: 'token' }));
  fs.writeFileSync(path.join(dir, 'app-settings.json'), JSON.stringify({ autoStartAgentsOnLaunch: false, ollamaBaseUrl: 'http://127.0.0.1:9' }));

  const app = await launchSandboxed(electron, home, {
    env: { NODE_ENV: 'development', DOROTHY_DEV_URL: DEV_URL, DOROTHY_API_PORT: apiPort(31743), DOROTHY_E2E: '1' },
  });
  const pageErrors: string[] = [];
  const seen: Record<string, unknown> = {};
  try {
    const page = await app.firstWindow();
    listenForErrors(page, pageErrors);
    await page.setViewportSize({ width: 1600, height: 1000 });
    const go = async (route: string) => {
      await page.goto(`${DEV_URL}${route}`, { waitUntil: 'domcontentloaded' });
      await expect(page.locator(SPLASH)).toHaveCount(0, { timeout: 30_000 });
    };
    const card = (id: string) => page.locator(`[data-agent-card="${id}"]`);
    const open = (id: string) => card(id).locator('[data-agent-open]').click();
    const detail = page.locator('[data-agent-detail]');
    const tab = (name: string) => detail.getByRole('tab', { name, exact: true });
    const sidebar = page.getByRole('complementary', { name: 'Sidebar' });
    const overflow = () => page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
    /** Every button painted in the accent, in the page and the detail. */
    const accents = () => page.locator('main button, [data-agent-detail] button').evaluateAll(els => {
      const probe = document.createElement('div');
      probe.style.background = 'var(--primary)';
      document.body.append(probe);
      const accent = getComputedStyle(probe).backgroundColor;
      probe.remove();
      return els.filter(el => getComputedStyle(el).backgroundColor === accent).map(el => el.textContent?.trim());
    });

    // 1. More opens the page, not a card over another one, and so does its shortcut.
    await go('/kanban');
    await sidebar.getByRole('button', { name: 'More', exact: true }).click();
    await page.getByRole('menu', { name: 'More' }).getByRole('menuitem', { name: 'Agents', exact: true }).click();
    await expect.poll(() => at(page), { timeout: 60_000 }).toBe('/agents');
    await expect(page.getByRole('dialog')).toHaveCount(0);
    await go('/kanban');
    await page.keyboard.press(process.platform === 'win32' ? 'Control+2' : 'Meta+2');
    await expect.poll(() => at(page), { timeout: 60_000 }).toBe('/agents');

    // 5. The rows, the line over the title and the filters.
    await expect(page.locator('[data-agent-card]')).toHaveCount(5, { timeout: 60_000 });
    await expect(page.getByRole('heading', { name: 'Agents', level: 1, exact: true })).toBeVisible();
    await expect(page.locator('[data-agents-line]')).toHaveText('5 agents in 2 projects');
    seen.rows = await page.locator('[data-agent-card]').allInnerTexts();
    await expect(card('fe')).toContainText('claude · Sonnet 5 · inbox');
    await expect(card('fe')).toContainText('Last: Wire the inbox');
    await expect(card('orion')).toContainText('Orchestrator');
    await expect(card('be')).toContainText(/Stopped by you on 10 Dec .*: done for today/);
    await expect(card('qa').getByRole('button', { name: 'Wake', exact: true })).toBeVisible();
    expect(await accents()).toEqual(['New agent']);
    await stepShot(page, '01-agents-1600');
    const filter = (name: RegExp) => page.getByRole('group', { name: 'Show' }).getByRole('button', { name });
    for (const [name, n] of [[/^All\s*5$/, 5], [/^Idle\s*3$/, 3], [/^Asleep\s*1$/, 1], [/^Stopped\s*1$/, 1], [/^Working\s*0$/, 0]] as const) {
      await filter(name).click();
      await expect(page.locator('[data-agent-card]')).toHaveCount(n);
    }
    await expect(page.getByText('No agent matches', { exact: true })).toBeVisible();
    await stepShot(page, '02-no-agent-matches');
    await page.getByRole('button', { name: 'Clear filters', exact: true }).click();
    await page.getByRole('searchbox', { name: 'Filter the agents' }).fill('inbox');
    await expect(page.locator('[data-agent-card]')).toHaveCount(1);
    await page.getByRole('searchbox', { name: 'Filter the agents' }).fill('');

    // 2, 5. A click opens the detail here.
    await open('fe');
    await expect(detail).toHaveCount(1);
    await expect(detail.getByRole('heading', { name: 'Frontend', exact: true })).toBeVisible();
    expect(at(page)).toBe('/agents');
    await expect(page.getByRole('dialog')).toHaveCount(0);
    await expect(detail).toContainText('claude · Sonnet 5 · inbox · high');
    await expect(card('fe').locator('[data-agent-open]')).toHaveAttribute('aria-expanded', 'true');
    // 13. One accent: the detail's.
    expect(await accents()).toEqual(['Open its chat']);

    // 6. Git: what changed in its folder, and what was committed.
    await expect(tab('Git')).toHaveAttribute('aria-selected', 'true');
    expect(await detail.getByRole('tab').allInnerTexts()).toEqual(['Git', 'Memory', 'Skills', 'Approvals']);
    await expect(detail).toContainText('src/inbox.ts', { timeout: 30_000 });
    await expect(detail).toContainText('src/empty.ts');
    await expect(detail).toContainText('+1 new');
    await expect(detail).toContainText('1 modified');
    await expect(detail).toContainText('feat: the first of atlas-demo');
    seen.git = await words(detail);

    // 3, 4. At each width: at the edge, the whole height, and nothing under it.
    const boxes: Record<string, unknown> = {};
    for (const [width, height, wide] of [[1600, 1000, 620], [1200, 800, 520], [2560, 1440, 620]] as const) {
      await page.setViewportSize({ width, height });
      await expect.poll(async () => (await detail.boundingBox())?.width).toBe(wide);
      await expect.poll(async () => Math.round((await detail.boundingBox())!.x)).toBe(width - wide);
      const box = (await detail.boundingBox())!;
      expect([box.x + box.width, box.y, box.height]).toEqual([width, 0, height]);
      expect(await overflow()).toBeLessThanOrEqual(0);
      const under = await page.locator('main button, main a, main input, main [data-agent-card] span').evaluateAll((els, left) => els
        .filter(el => !el.closest('[data-agent-detail]') && !el.closest('[data-agents-filters]'))
        .filter(el => { const r = el.getBoundingClientRect(); return r.width > 0 && r.right > left + 1; })
        .map(el => el.textContent?.trim().slice(0, 40)), box.x);
      expect(under, `under the detail at ${width}`).toEqual([]);
      boxes[width] = box;
      await stepShot(page, `03-detail-${width}`);
    }
    seen.boxes = boxes;
    await page.setViewportSize({ width: 1600, height: 1000 });

    // 6. Memory: the file its CLI reads, another one, and the search.
    await tab('Memory').click();
    const viewer = detail.locator('[data-file-open]');
    await expect(viewer).toContainText('CLAUDE.md', { timeout: 30_000 });
    await expect(viewer).toContainText('Run the checks before you report.');
    await detail.getByRole('button', { name: 'src', exact: true }).click();
    await detail.getByRole('button', { name: /^inbox\.ts/ }).click();
    await expect(viewer).toContainText('export const inbox = 2;');
    await stepShot(page, '04-memory');
    await detail.getByRole('radio', { name: 'contents', exact: true }).click();
    await detail.getByRole('searchbox', { name: 'Search files' }).fill('before you report');
    await expect(detail.locator('[data-file-found]')).toHaveCount(1, { timeout: 15_000 });
    await detail.locator('[data-file-found]').click();
    await expect(viewer).toContainText('Run the checks before you report.');
    await detail.getByRole('searchbox', { name: 'Search files' }).fill('');

    // 11. A project it also reads, saved, then taken back.
    const saved = () => JSON.parse(fs.readFileSync(path.join(dir, 'agents.json'), 'utf8')).find((a: { id: string }) => a.id === 'fe').secondaryProjectPath ?? null;
    await detail.getByRole('button', { name: 'Add a project', exact: true }).click();
    // 7. Escape puts the menu away, and the detail stays.
    await expect(page.getByRole('menu', { name: 'Also reads' })).toBeVisible();
    await page.keyboard.press('Escape');
    await expect(page.getByRole('menu', { name: 'Also reads' })).toHaveCount(0);
    await expect(detail).toHaveCount(1);
    await detail.getByRole('button', { name: 'Add a project', exact: true }).click();
    await page.getByRole('menu', { name: 'Also reads' }).getByRole('menuitem', { name: 'pier-demo', exact: true }).click();
    await expect(detail.getByRole('button', { name: 'Stop reading pier-demo', exact: true })).toBeVisible();
    await expect.poll(saved, { timeout: 15_000 }).toBe(pier);
    await stepShot(page, '05-also-reads');
    await detail.getByRole('button', { name: 'Stop reading pier-demo', exact: true }).click();
    await expect.poll(saved, { timeout: 15_000 }).toBeNull();

    // 6. Skills and Approvals.
    await tab('Skills').click();
    await expect(detail).toContainText('frontend-design');
    await expect(detail.getByRole('radiogroup', { name: 'Permissions' })).toBeVisible();
    await stepShot(page, '06-skills');
    await tab('Approvals').click();
    await expect(detail).toContainText('No decision yet', { timeout: 15_000 });
    await stepShot(page, '07-approvals');

    // 2, 6. Another agent takes its place: the orchestrator, with its team and no Skills; codex, whose file is AGENTS.md.
    await open('orion');
    await expect(detail).toHaveCount(1);
    await expect(detail.getByRole('heading', { name: 'Orion', exact: true })).toBeVisible();
    expect(await detail.getByRole('tab').allInnerTexts()).toEqual(['Team', 'Git', 'Memory', 'Approvals']);
    seen.team = await words(detail);
    expect(seen.team).toMatch(/Idle · 1.*Frontend.*Asleep · 1.*QA.*Stopped · 1.*Backend.*Projects · 2.*atlas-demo.*4 agents.*pier-demo.*1 agent/);
    await expect(detail).toContainText('orchestrator · claude · Sonnet 5 · main');
    await stepShot(page, '08-team');
    await open('be');
    await tab('Memory').click();
    await expect(viewer).toContainText('What codex reads', { timeout: 30_000 });

    // 7. Escape and the cross close it, the focus back on its row.
    await tab('Memory').focus();
    await page.keyboard.press('Escape');
    await expect(detail).toHaveCount(0);
    await expect(card('be').locator('[data-agent-open]')).toBeFocused();
    await open('fe');
    await detail.getByRole('button', { name: 'Close', exact: true }).click();
    await expect(detail).toHaveCount(0);
    expect(await accents()).toEqual(['New agent']);

    // 10. Start, and Stop once it runs.
    await open('fe');
    await detail.getByRole('button', { name: 'Start', exact: true }).click();
    await expect(detail.getByRole('button', { name: 'Stop', exact: true })).toBeVisible({ timeout: 60_000 });
    await detail.getByRole('button', { name: 'Stop', exact: true }).click();
    await expect(detail).toContainText('Stopped by you at', { timeout: 30_000 });

    // 12. The form.
    await detail.getByRole('button', { name: 'Edit', exact: true }).click();
    const form = page.getByRole('dialog');
    await expect(form.getByRole('switch', { name: 'Orchestrator', exact: true })).toBeVisible({ timeout: 30_000 });
    seen.form = await words(form);
    expect(seen.form).not.toMatch(/\b(git|worktrees?|branch(es)?|advanced|super agent)\b/i);
    await stepShot(page, '09-form');
    await page.keyboard.press('Escape');
    await expect(form).toHaveCount(0);
    await expect(detail, 'the form closes, not the detail under it').toHaveCount(1);
    await detail.getByRole('button', { name: 'Close', exact: true }).click();
    await page.getByRole('button', { name: 'New agent', exact: true }).click();
    await expect(page.getByRole('dialog').getByRole('switch', { name: 'Orchestrator', exact: true })).toBeVisible({ timeout: 30_000 });
    seen.newForm = await words(page.getByRole('dialog'));
    expect(seen.newForm).not.toMatch(/\b(git|worktrees?|branch(es)?|advanced|super agent)\b/i);
    await page.keyboard.press('Escape');

    // 9. Review, on the agent's own repository, though it is not the first one.
    await open('docs');
    await detail.getByRole('button', { name: 'Review', exact: true }).click();
    const review = page.getByRole('dialog', { name: 'Review', exact: true });
    await expect(review).toBeVisible({ timeout: 60_000 });
    await expect(review.getByRole('region', { name: 'Changed files' })).toContainText('pier-demo', { timeout: 60_000 });
    await stepShot(page, '10-review');
    await page.keyboard.press('Escape');
    await expect(review).toHaveCount(0);
    await expect(detail, 'the card closes, not the detail under it').toHaveCount(1);

    // 14. In light.
    await page.evaluate(() => localStorage.setItem('tars-theme', 'light'));
    await go('/agents');
    await expect(page.locator('[data-agent-card]')).toHaveCount(5, { timeout: 60_000 });
    expect(await page.evaluate(() => document.documentElement.classList.contains('dark'))).toBe(false);
    await open('fe');
    await expect(detail).toContainText('src/inbox.ts', { timeout: 30_000 });
    for (const [width, height] of [[1600, 1000], [1200, 800], [2560, 1440]] as const) {
      await page.setViewportSize({ width, height });
      await stepShot(page, `11-light-${width}`);
    }
    await page.setViewportSize({ width: 1600, height: 1000 });

    // 8. Open its chat, and the sidebar's row, both on that agent in Workspace.
    await detail.getByRole('button', { name: 'Open its chat', exact: true }).click();
    await expect.poll(() => at(page), { timeout: 60_000 }).toBe('/');
    await expect(page.locator('[data-agent-panel="fe"]')).toBeVisible({ timeout: 60_000 });
    await go('/agents');
    await sidebar.locator('[data-chat-row]').getByRole('link', { name: /^Docs/ }).click();
    await expect.poll(() => at(page), { timeout: 60_000 }).toBe('/');
    await expect(page.locator('[data-agent-panel="docs"]')).toBeVisible({ timeout: 60_000 });

    expect(pageErrors).toEqual([]);
  } finally {
    recordValues(seen);
    await app.close().catch(() => { /* gone */ });
    await removeHome(home);
  }
});

import { test, expect, _electron as electron, type ElectronApplication, type Locator, type Page } from '@playwright/test';
import { execFileSync } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { launchSandboxed, listenForErrors, recordValues, removeHome, stepShot } from './fixture.mjs';
import { DEV_URL, apiPort } from './ports.mjs';

/**
 * The Projects page and a project's own page in the real app: frames 8.01 to 8.19 of design/b/projects.pen. How
 * they can fail:
 * 1. a project is missing or twice, its agents, chats, branch or moment are not its own, or a hidden one is not last;
 * 2. a row's menu offers to remove a folder nobody added, or does not say why it does not; hiding a project leaves it in
 *    the sidebar, or showing it again does not bring it back;
 * 3. another default takes the first one's place without a question, or Cancel changes it;
 * 4. a project's page counts another set than its lists, a member or a chat opens elsewhere, or a member asleep or at
 *    rest has no way to run;
 * 5. a project with no agent offers a chat with nobody, or no way to add its orchestrator;
 * 6. the team's window changes an agent nobody touched, or drops what was chosen;
 * 7. removing asks nothing, or says another number than what goes; Cancel removes something, or a refusal is not said
 *    in the words of the app; Remove leaves an agent, a
 *    chat out of Settled, the project in the list or in the sidebar, or touches the folder on disk;
 * 8. a removed project whose folder Claude Code also knows comes back at the next reading, or Home opens on it;
 * 9. a folder that is gone from the disk reads as any other, or its agents can be started;
 * 10. a project's page misses a past session or how many there are; one opened to be read shows no words, or the wrong
 *    ones, or cannot be put away;
 * 11. what cannot be read shows an empty page with nothing to do, or stays there once it can;
 * 12. a very long name pushes a number or a button out, or the page is wider than the window, at 1200, 1600, 2560 or 200 %.
 * 13. one CLI has more than the others here: the page falls when what Claude Code alone keeps cannot be read, or a
 *    project's last moment is known only when Claude Code wrote it.
 * Red on the build before (train/assembly-300-c, 4ca83d4611): cards in place of rows, no menu, no question.
 * The artefact: values.json (what each state says, what the disk holds after) and a screenshot per step.
 * Reproduce: npx playwright test e2e/projects-page.spec.ts --retries=0
 */

const SPLASH = 'div.fixed.inset-0.z-\\[200\\]';
const T0 = '2026-12-10T08:00:00.000Z';
const LONG = 'customer-onboarding-service-with-a-name-far-longer-than-any-row-could-ever-hold-on-one-line';

const words = async (where: Locator) => (await where.innerText()).replace(/\s+/g, ' ').trim();
const overflow = (page: Page) => page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);

interface Seed { home: string; real: string; dir: string; folder: (name: string) => string }

/** A home whose projects are atlas (a repository, its team and its chats), harbor (one agent), pier (nobody) and old (hidden). */
function seed(prefix: string): Seed {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  const real = fs.realpathSync(home);
  const folder = (name: string) => path.join(real, 'projects', name);
  for (const name of ['atlas-demo', 'harbor-demo', 'pier-demo', 'old-demo', 'seen-demo']) fs.mkdirSync(folder(name), { recursive: true });
  execFileSync('git', ['init', '-q', '-b', 'trunk', folder('atlas-demo')]);
  fs.writeFileSync(path.join(folder('atlas-demo'), 'README.md'), '# atlas\n');
  const dir = path.join(home, '.tars');
  fs.mkdirSync(dir, { recursive: true });
  const agent = (o: Record<string, unknown>) => ({ character: 'robot', provider: 'claude', status: 'idle', skills: [], createdAt: T0, lastActivity: T0, role: 'worker', projectPath: folder('atlas-demo'), ...o });
  fs.writeFileSync(path.join(dir, 'agents.json'), JSON.stringify([
    agent({ id: 'orion', name: 'Orion', role: 'orchestrator', model: 'claude-opus-5-5', lastActivity: '2026-12-11T08:00:00.000Z' }),
    agent({ id: 'fe', name: 'Frontend', model: 'claude-sonnet-5', effort: 'high' }),
    agent({ id: 'qa', name: 'QA', status: 'asleep', asleepSince: T0 }),
    agent({ id: 'docs', name: 'Docs', projectPath: folder('harbor-demo') }),
  ]));
  fs.writeFileSync(path.join(dir, 'projects.json'), JSON.stringify(['atlas-demo', 'harbor-demo', 'pier-demo', 'old-demo'].map(folder)));
  fs.writeFileSync(path.join(dir, 'hermes-connection.json'), JSON.stringify({ mode: 'local', localPort: 9, authMode: 'token' }));
  fs.writeFileSync(path.join(dir, 'app-settings.json'), JSON.stringify({ autoStartAgentsOnLaunch: false, ollamaBaseUrl: 'http://127.0.0.1:9', hiddenProjects: [folder('old-demo')], defaultProjectPath: folder('atlas-demo') }));
  // What Claude Code keeps: atlas is both added and seen, seen-demo only seen.
  for (const [name, id, said] of [['atlas-demo', '1', 'Wire the inbox panel to the route.'], ['seen-demo', '2', 'Rename the export.']] as const) {
    const kept = path.join(home, '.claude', 'projects', folder(name).replace(/[^a-zA-Z0-9]/g, '-'));
    fs.mkdirSync(kept, { recursive: true });
    const session = `00000000-0000-4000-8000-00000000000${id}`;
    const line = (type: 'user' | 'assistant', n: number, text: string) => JSON.stringify({
      type, uuid: `${session.slice(0, -1)}${n}`, parentUuid: null, sessionId: session, cwd: folder(name), timestamp: `2026-10-02T09:0${n}:00.000Z`,
      message: type === 'user' ? { role: 'user', content: text } : { role: 'assistant', model: 'claude-opus-5-5', content: [{ type: 'text', text }] },
    });
    fs.writeFileSync(path.join(kept, `${session}.jsonl`), [line('user', 3, said), line('assistant', 4, 'The panel now reads the route.')].join('\n') + '\n');
  }
  return { home, real, dir, folder };
}

async function launch(home: string, port: number, errors: string[]): Promise<{ app: ElectronApplication; page: Page; go: (route: string) => Promise<void> }> {
  const app = await launchSandboxed(electron, home, {
    env: { NODE_ENV: 'development', DOROTHY_DEV_URL: DEV_URL, DOROTHY_API_PORT: apiPort(port), DOROTHY_E2E: '1' },
  });
  const page = await app.firstWindow();
  listenForErrors(page, errors);
  await page.setViewportSize({ width: 1600, height: 1000 });
  const go = async (route: string) => {
    await page.goto(`${DEV_URL}${route}`, { waitUntil: 'domcontentloaded' });
    await expect(page.locator(SPLASH)).toHaveCount(0, { timeout: 60_000 });
  };
  return { app, page, go };
}

const projectHref = (folder: string) => `/project?path=${encodeURIComponent(folder)}`;

test('the projects: each with its own agents and chats, hidden, made the default, opened, its team changed, and removed', async () => {
  test.setTimeout(420_000);
  const { home, dir, folder } = seed('dorothy-e2e-projects-');
  const errors: string[] = [];
  const seen: Record<string, unknown> = {};
  const { app, page, go } = await launch(home, 31754, errors);
  const settings = () => JSON.parse(fs.readFileSync(path.join(dir, 'app-settings.json'), 'utf8')) as { hiddenProjects?: string[]; defaultProjectPath?: string };
  const onDisk = (file: string) => JSON.parse(fs.readFileSync(path.join(dir, file), 'utf8'));
  try {
    const list = page.locator('[data-projects-page]');
    const row = (name: string) => page.locator(`[data-project-row="${folder(name)}"]`);
    const sidebar = page.getByRole('complementary', { name: 'Sidebar' });
    const group = (name: string) => sidebar.getByRole('region', { name, exact: true });
    const menuOf = async (name: string) => {
      await row(name).getByRole('button', { name: `Actions for ${name}`, exact: true }).click();
      return page.getByRole('menu', { name: `Actions for ${name}`, exact: true });
    };

    // 1. Every project once, the hidden one last, each with what is its own.
    await go('/projects');
    await expect(row('atlas-demo')).toBeVisible({ timeout: 90_000 });
    await expect(row('atlas-demo')).toContainText('· trunk', { timeout: 30_000 });
    const rows = list.locator('[data-project-row]');
    await expect(rows).toHaveCount(5);
    seen.rows = await Promise.all((await rows.all()).map(words));
    expect((seen.rows as string[])[4]).toMatch(/^old-demo hidden/);
    expect(await words(row('atlas-demo'))).toMatch(/^atlas-demo default ~?\S*atlas-demo · trunk at rest 3 3 /);
    expect(await words(row('harbor-demo'))).toMatch(/at rest 1 1 /);
    expect(await words(row('pier-demo'))).toMatch(/no agent at rest 0 0/);
    await expect(list.locator('[data-projects-line]')).toHaveText('5 projects · 4 agents · 1 hidden');
    await stepShot(page, '01-projects');

    // 2. Only an added folder can be removed; hiding and showing move the sidebar with them.
    const seenMenu = await menuOf('seen-demo');
    const remove = seenMenu.getByRole('menuitem', { name: 'Remove from Tars…' });
    await expect(remove).toHaveAttribute('aria-disabled', 'true');
    await remove.hover();
    await expect(page.getByRole('tooltip')).toHaveText('Only a folder you added can be removed.');
    await stepShot(page, '02-not-added');
    await page.keyboard.press('Escape');
    await page.keyboard.press('Escape');
    await expect(group('harbor-demo')).toBeVisible();
    await expect(group('old-demo')).toHaveCount(0);
    await (await menuOf('harbor-demo')).getByRole('menuitem', { name: 'Hide from the sidebar' }).click();
    await expect(group('harbor-demo')).toHaveCount(0);
    await expect(rows.last()).toContainText('demo hidden');
    expect(settings().hiddenProjects).toContain(folder('harbor-demo'));
    const oldMenu = await menuOf('old-demo');
    seen.menu = await Promise.all((await oldMenu.getByRole('menuitem').all()).map(words));
    expect(seen.menu).toEqual(['Open', expect.stringMatching(/^(Reveal in Finder|Show in the file manager)$/), 'Pin as default', 'Show in the sidebar', 'Remove from Tars…']);
    await oldMenu.getByRole('menuitem', { name: 'Show in the sidebar' }).click();
    await expect(group('old-demo')).toBeVisible();
    await (await menuOf('harbor-demo')).getByRole('menuitem', { name: 'Show in the sidebar' }).click();
    await expect(group('harbor-demo')).toBeVisible();

    // 3. Another default is asked for, and Cancel keeps the first.
    await (await menuOf('harbor-demo')).getByRole('menuitem', { name: 'Pin as default' }).click();
    const replacing = page.getByRole('dialog', { name: 'Replace the default project?' });
    await expect(replacing).toContainText('atlas-demo is the default project. Replace it with harbor-demo?');
    await stepShot(page, '03-default');
    await replacing.getByRole('button', { name: 'Cancel', exact: true }).click();
    expect(settings().defaultProjectPath).toBe(folder('atlas-demo'));
    await (await menuOf('harbor-demo')).getByRole('menuitem', { name: 'Pin as default' }).click();
    await replacing.getByRole('button', { name: 'Replace', exact: true }).click();
    await expect(row('harbor-demo')).toContainText('default');
    await expect(row('atlas-demo')).not.toContainText('default');
    await expect.poll(() => settings().defaultProjectPath).toBe(folder('harbor-demo'));

    // 4. A project opened from its row: its figures are its lists'.
    await row('atlas-demo').getByRole('link').click();
    await expect(page.getByRole('heading', { level: 1, name: 'atlas-demo', exact: true })).toBeVisible({ timeout: 30_000 });
    const tile = (name: string) => page.locator(`[data-project-tile="${name}"]`);
    const team = page.getByRole('region', { name: 'Team', exact: true });
    const chats = page.getByRole('region', { name: 'Chats', exact: true });
    await expect(team.locator('[data-team-member]')).toHaveCount(3);
    await expect(chats.locator('[data-project-chat]')).toHaveCount(3);
    await expect(tile('Sessions')).toHaveText(/Sessions\s*1\s*claude 1/, { timeout: 30_000 });
    seen.tiles = await Promise.all(['Agents', 'Chats', 'Sessions', 'Last active'].map(name => words(tile(name))));
    expect((seen.tiles as string[]).slice(0, 2)).toEqual(['Agents 3 at rest', 'Chats 3 none settled']);
    await expect(team.locator('[data-team-member]').filter({ hasText: 'QA' }).getByRole('button', { name: 'Wake', exact: true })).toBeEnabled();
    await expect(team.locator('[data-team-member]').filter({ hasText: 'Frontend' }).getByRole('button', { name: 'Start', exact: true })).toBeEnabled();
    await expect(chats.locator('[data-project-chat]').first()).toHaveAttribute('href', /\/chats\/?\?chat=/);
    await stepShot(page, '04-project');

    // 6. The team's window: one agent's effort is changed, and that agent alone.
    const before = onDisk('agents.json') as Array<{ id: string; effort?: string; model?: string }>;
    await page.getByRole('button', { name: 'Edit team', exact: true }).click();
    const editing = page.getByRole('dialog', { name: 'Edit the team of atlas-demo' });
    await expect(editing.locator('[data-member]')).toHaveCount(3);
    await stepShot(page, '05-team');
    await editing.locator('[data-member="fe"]').getByRole('button', { name: 'Effort of Frontend' }).click();
    await page.getByRole('option', { name: 'medium', exact: true }).click();
    await editing.getByRole('button', { name: 'Save changes', exact: true }).click();
    await expect(editing).toHaveCount(0, { timeout: 30_000 });
    const after = onDisk('agents.json') as typeof before;
    expect(after.map(a => [a.id, a.effort ?? null])).toEqual(before.map(a => [a.id, a.id === 'fe' ? 'medium' : a.effort ?? null]));

    // 5. A project with nobody.
    await go(projectHref(folder('pier-demo')));
    await expect(tile('Agents')).toHaveText(/Agents\s*0\s*none yet/, { timeout: 30_000 });
    await expect(page.getByRole('button', { name: 'New chat', exact: true }).last()).toHaveAttribute('aria-disabled', 'true');
    await stepShot(page, '06-no-agent');
    await team.getByRole('button', { name: 'Add an orchestrator', exact: true }).click();
    await expect(page.getByRole('dialog')).toBeVisible({ timeout: 30_000 });
    await page.keyboard.press('Escape');

    // 7, 8. Removed, once it was asked: its folder, which Claude Code knows too, is out of Tars and whole on disk.
    await go(projectHref(folder('atlas-demo')));
    await expect(team.locator('[data-team-member]')).toHaveCount(3, { timeout: 30_000 });
    const askRemoval = async () => {
      await page.getByRole('button', { name: 'Actions for atlas-demo', exact: true }).click();
      await page.getByRole('menu', { name: 'Actions for atlas-demo', exact: true }).getByRole('menuitem', { name: 'Remove from Tars…' }).click();
      return page.getByRole('dialog', { name: 'Remove atlas-demo from Tars?' });
    };
    const asked = await askRemoval();
    seen.asked = await words(asked);
    await expect(asked).toContainText('Its 3 agents stop and are removed.');
    await expect(asked).toContainText('Its chat moves to Settled, read only.');
    await expect(asked).toContainText('atlas-demo stays on disk, untouched.');
    await stepShot(page, '07-remove');
    await asked.getByRole('button', { name: 'Cancel', exact: true }).click();
    await expect(asked).toHaveCount(0);
    expect((onDisk('agents.json') as unknown[]).length).toBe(4);
    // Refused by the app: its sentence as it is, in the window that asked, and nothing is gone.
    const refusal = 'Its chats cannot be settled now, so nothing was removed: their file could not be read.';
    await app.evaluate(({ ipcMain }, error) => {
      const handlers = (ipcMain as unknown as { _invokeHandlers: Map<string, (...a: unknown[]) => unknown> })._invokeHandlers;
      const held = globalThis as unknown as { __remove?: (...a: unknown[]) => unknown };
      held.__remove = handlers.get('projects:remove');
      handlers.set('projects:remove', () => ({ success: false, code: 'chats-unavailable', error }));
    }, refusal);
    await (await askRemoval()).getByRole('button', { name: 'Remove', exact: true }).click();
    await expect(asked.getByRole('alert')).toHaveText(refusal);
    await stepShot(page, '07-refused');
    await asked.getByRole('button', { name: 'Cancel', exact: true }).click();
    expect((onDisk('agents.json') as unknown[]).length).toBe(4);
    await app.evaluate(({ ipcMain }) => {
      const handlers = (ipcMain as unknown as { _invokeHandlers: Map<string, (...a: unknown[]) => unknown> })._invokeHandlers;
      handlers.set('projects:remove', (globalThis as unknown as { __remove: (...a: unknown[]) => unknown }).__remove);
    });
    await (await askRemoval()).getByRole('button', { name: 'Remove', exact: true }).click();
    await expect(list).toBeVisible({ timeout: 60_000 });
    await expect(row('atlas-demo')).toHaveCount(0);
    await expect(group('atlas-demo')).toHaveCount(0);
    expect((onDisk('agents.json') as Array<{ id: string }>).map(a => a.id)).toEqual(['docs']);
    const settled = (onDisk('chats.json').chats as Array<{ projectPath: string; settledAt: string | null }>).filter(c => c.projectPath === folder('atlas-demo'));
    expect(settled.map(c => c.settledAt !== null)).toEqual([true]);
    expect(onDisk('projects.json')).toBeTruthy();
    expect(fs.readFileSync(path.join(folder('atlas-demo'), 'README.md'), 'utf8')).toBe('# atlas\n');
    // Home does not open on it either, though its settled chat still names its folder.
    await go(`/home?path=${encodeURIComponent(folder('atlas-demo'))}`);
    await expect(page.locator('[data-home]')).toHaveAttribute('data-home', folder('harbor-demo'), { timeout: 60_000 });
    await go('/projects');
    await expect(rows).toHaveCount(4, { timeout: 60_000 });
    await expect(group('atlas-demo')).toHaveCount(0);
    await sidebar.getByRole('button', { name: /^Settled/ }).click();
    await expect(sidebar.getByRole('region', { name: 'Settled' }).locator('[data-chat-row]')).toHaveCount(1);
    await stepShot(page, '08-removed');

    seen.errors = errors;
    expect(errors).toEqual([]);
  } finally {
    recordValues(seen);
    await app.close().catch(() => undefined);
    await removeHome(home);
  }
});

test('a project whose folder is gone, what cannot be read, an old session read, and long names at every width', async () => {
  test.setTimeout(420_000);
  const { home, dir, folder } = seed('dorothy-e2e-projects-edges-');
  // 9. Its folder goes once Tars has it. 12. Twelve projects, one with a very long name.
  fs.mkdirSync(folder('gone-demo'));
  const agents = JSON.parse(fs.readFileSync(path.join(dir, 'agents.json'), 'utf8')) as Array<Record<string, unknown>>;
  fs.writeFileSync(path.join(dir, 'agents.json'), JSON.stringify([
    ...agents,
    { ...agents[1], id: 'lost', name: 'Lost', status: 'stopped', projectPath: folder('gone-demo') },
    { ...agents[1], id: 'long', name: LONG, projectPath: folder(LONG) },
  ]));
  const more = Array.from({ length: 5 }, (_, i) => `spare-${i + 1}`);
  for (const name of [LONG, ...more]) fs.mkdirSync(folder(name));
  fs.writeFileSync(path.join(dir, 'projects.json'), JSON.stringify(['atlas-demo', 'harbor-demo', 'pier-demo', 'old-demo', 'gone-demo', LONG, ...more].map(folder)));
  fs.rmdirSync(folder('gone-demo'));
  // 13. Nobody of Tars in pier-demo, and one session codex had there.
  const rollouts = path.join(home, '.codex', 'sessions', '2026', '10', '03');
  const told = (n: number, type: string, payload: unknown) => JSON.stringify({ timestamp: `2026-10-03T12:00:0${n}.000Z`, type, payload });
  fs.mkdirSync(rollouts, { recursive: true });
  fs.writeFileSync(path.join(rollouts, 'rollout-2026-10-03T12-00-00-00000000-0000-4000-8000-000000000009.jsonl'), [
    told(0, 'session_meta', { id: '00000000-0000-4000-8000-000000000009', timestamp: '2026-10-03T12:00:00.000Z', cwd: folder('pier-demo'), source: 'cli' }),
    told(1, 'event_msg', { type: 'item_completed', item: { type: 'UserMessage', content: [{ type: 'text', text: 'Sort the notes by month.' }] } }),
    told(2, 'event_msg', { type: 'item_completed', item: { type: 'AgentMessage', content: [{ type: 'text', text: 'They are sorted.' }] } }),
  ].join('\n') + '\n');

  const errors: string[] = [];
  const seen: Record<string, unknown> = {};
  const { app, page, go } = await launch(home, 31757, errors);
  try {
    const row = (name: string) => page.locator(`[data-project-row="${folder(name)}"]`);

    // 11. What cannot be read says so, and reads again once it can.
    await app.evaluate(({ ipcMain }) => {
      const handlers = (ipcMain as unknown as { _invokeHandlers: Map<string, (...a: unknown[]) => unknown> })._invokeHandlers;
      const answer = handlers.get('agent:list')!;
      const held = globalThis as unknown as { __refuse: boolean };
      held.__refuse = true;
      handlers.set('agent:list', (...a: unknown[]) => { if (held.__refuse) throw new Error('Tars cannot open agents.json'); return answer(...a); });
      // 13. Claude Code's own data stays unreadable to the end: this page asks no CLI for more than the others.
      handlers.set('claude:getData', () => { throw new Error('Tars cannot open ~/.claude.json'); });
    });
    await go('/projects');
    const alert = page.getByRole('main').getByRole('alert');
    await expect(alert).toContainText('Could not read your projects', { timeout: 60_000 });
    await expect(alert).toContainText('Tars cannot open agents.json');
    await stepShot(page, '01-unread');
    await app.evaluate(() => { (globalThis as unknown as { __refuse: boolean }).__refuse = false; });
    await alert.getByRole('button', { name: 'Retry', exact: true }).click();
    await expect(row(LONG)).toBeVisible({ timeout: 60_000 });
    await expect(alert).toHaveCount(0);
    await expect(row('pier-demo')).toContainText('3 Oct', { timeout: 60_000 });
    seen.codexOnly = await words(row('pier-demo'));

    // 12. The numbers stay on their columns and every button whole, at each width and at 200 %.
    const edges: Record<string, number[]> = {};
    for (const [width, height] of [[1200, 800], [1600, 1000], [2560, 1440], [800, 500]] as const) {
      await page.setViewportSize({ width, height });
      await expect.poll(() => overflow(page), { message: `${width} wide` }).toBeLessThanOrEqual(0);
      const buttons = await page.locator('[data-project-row]').getByRole('button').all();
      const rights = await Promise.all(buttons.map(async button => { const box = (await button.boundingBox())!; return Math.round(box.x + box.width); }));
      edges[width] = [...new Set(rights)];
      expect(edges[width], `${width} wide: one right edge`).toHaveLength(1);
      expect(edges[width][0]).toBeLessThanOrEqual(width);
      await stepShot(page, `02-long-${width}`);
    }
    seen.edges = edges;
    await page.setViewportSize({ width: 1600, height: 1000 });

    // 9. Its folder is gone: it says so, starts nobody, and can still be removed.
    await go(projectHref(folder('gone-demo')));
    const gone = page.locator('[data-project-missing]');
    await expect(gone).toContainText('gone-demo is missing', { timeout: 60_000 });
    await expect(page.locator('[data-team-member]').getByRole('button', { name: 'Start', exact: true })).toHaveAttribute('aria-disabled', 'true');
    await stepShot(page, '03-missing');
    await gone.getByRole('button', { name: 'Remove the project', exact: true }).click();
    await expect(page.getByRole('dialog', { name: 'Remove gone-demo from Tars?' })).toContainText('Its agent stops and is removed.');
    await page.keyboard.press('Escape');

    // 10. A session of October, found by its title in the search and read on its project's page.
    const past = () => page.evaluate(projectPath => window.electronAPI!.sessions!.list({ projectPath }), folder('atlas-demo'));
    await expect.poll(async () => (await past()).sessions.length, { timeout: 30_000 }).toBe(1);
    const { sessions } = await past();
    await go(`${projectHref(folder('atlas-demo'))}&session=${encodeURIComponent(sessions[0].key)}`);
    const kept = page.getByRole('region', { name: 'Sessions', exact: true });
    await expect(kept.locator('[data-session-row]')).toHaveCount(1, { timeout: 60_000 });
    seen.sessions = await words(kept);
    const reading = page.locator('[data-session]');
    await expect(reading).toContainText('Wire the inbox panel to the route.', { timeout: 60_000 });
    await expect(reading).toContainText('The panel now reads the route.');
    seen.session = await words(reading);
    await stepShot(page, '04-session');
    await kept.getByRole('button', { expanded: true }).click();
    await expect(reading).toHaveCount(0);
    await expect.poll(() => new URL(page.url()).searchParams.get('session')).toBeNull();
    // Opened from its row, it is the same.
    await kept.getByRole('button', { name: /Wire the inbox panel/ }).click();
    await expect(reading).toContainText('The panel now reads the route.', { timeout: 30_000 });

    seen.errors = errors;
    expect(errors).toEqual([]);
  } finally {
    recordValues(seen);
    await app.close().catch(() => undefined);
    await removeHome(home);
  }
});

import { test, expect, _electron as electron, type ElectronApplication, type Page } from '@playwright/test';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { execFileSync } from 'child_process';
import { launchSandboxed, recordValues, stepShot } from './fixture.mjs';
import { DEV_URL, apiPort } from './ports.mjs';

/**
 * 2.1.0 has no Load window page (the owner's decision of 01/12, "Load window: no page"): nothing in the window leads to
 * it or shows it, whatever the main process holds. The page's code and the main process stay as they are.
 *
 * The ways it could fail, each read in every state a load window can be in (none, one that waits for an approval, one
 * that runs, one that has ended):
 * 1. More lists "Load window", or leaves its place empty.
 * 2. The sidebar has its row above More ("waits", or the minutes left).
 * 3. A project's page has its Load agents card, whose button opened the page at Projects.
 * 4. The load agent the card listed is on the project's page nowhere at all: without the card, it is in the team.
 * 5. The window still reads the load window when a page opens (load:state, load:projects), for nothing.
 * 6. A window that starts to wait while the page is open makes the row appear (load:changed).
 * 7. Its address still answers: /load-window opens the page, from a link or an address kept, instead of the Dashboard.
 *
 * The real app, the new interface on, one project with a worker and a load agent, its pool written by the spec. The
 * states are reached through the window's own channel, as e2e/load-window-approval.spec.ts does. No gh: the project is
 * allowed by name, which asks it nothing, and the stand-in's path names no file.
 * Red on decf4be54f: 1, 3, 4 and 5 in every state, 2 while one waits or runs, 6, 7.
 * The artefact: values.json with what each state showed, and a picture of More and of the project's page in each.
 */

/** The launch splash, over the page on every document load until its checks answer (4 s at most). */
const SPLASH = 'div.fixed.inset-0.z-\\[200\\]';
const MORE = ['Agents', 'Review', 'Logs', 'Vault', 'Extensions', 'Usage', 'Traces', 'Resources', 'Brain', 'Settings', "What's New"];
const EP = 'ep-0e2e10';

type Row = Record<string, unknown>;
type Api = { electronAPI: Record<string, Record<string, (...a: unknown[]) => Promise<unknown>>> };
type State = { running?: Row; proposal?: Row; last?: Row & { stop?: Row } };
type Seen = { more: string[]; moreHeight: number; sidebarRow: number; agentsCard: number; named: number; team: string[]; reads: string[] };

test('nothing in the window leads to the Load window, whether none is there, one waits, one runs or one has ended', async () => {
  test.setTimeout(5 * 60_000);
  const home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'dorothy-e2e-load-no-way-')));
  const dir = path.join(home, '.tars');
  const project = path.join(home, 'projects', 'harbor');
  fs.mkdirSync(dir, { recursive: true });
  fs.mkdirSync(project, { recursive: true });
  const git = (...args: string[]) => execFileSync('git', args, {
    cwd: project, encoding: 'utf8',
    env: { ...process.env, HOME: home, GIT_AUTHOR_NAME: 'e2e', GIT_AUTHOR_EMAIL: 'e2e@example.invalid', GIT_COMMITTER_NAME: 'e2e', GIT_COMMITTER_EMAIL: 'e2e@example.invalid' },
  }).trim();
  git('init', '-q', '-b', 'main');
  fs.writeFileSync(path.join(project, 'README.md'), 'harbor\n');
  git('add', 'README.md');
  git('commit', '-q', '-m', 'first');
  const head = git('rev-parse', 'HEAD');

  const agent = (over: Row) => ({
    character: 'robot', status: 'idle', role: 'worker', projectPath: project, skills: [],
    createdAt: '2026-12-16T08:00:00.000Z', lastActivity: '2026-12-16T08:00:00.000Z', ...over,
  });
  fs.writeFileSync(path.join(dir, 'agents.json'), JSON.stringify([
    agent({ id: 'w1', name: 'Harbor Worker', provider: 'claude' }),
    agent({ id: 'l1', name: 'Load 1', provider: 'codex', load: true, endpointId: EP, model: 'open-coder-1' }),
  ], null, 2));
  fs.writeFileSync(path.join(dir, 'projects.json'), JSON.stringify([project]));
  fs.writeFileSync(path.join(dir, 'hermes-connection.json'), JSON.stringify({ mode: 'local', localPort: 9, authMode: 'token' }));
  fs.writeFileSync(path.join(dir, 'app-settings.json'), JSON.stringify({
    autoStartAgentsOnLaunch: false, ollamaBaseUrl: 'http://127.0.0.1:9', newInterface: true,
    inferenceEndpoints: [{ id: EP, name: 'Remote host', baseUrl: 'http://127.0.0.1:9/v1', allowTraces: true, models: ['open-coder-1'], approved: true, approvedBaseUrl: 'http://127.0.0.1:9/v1' }],
    traces: { record: true, projects: [project], capBytes: 1024 ** 3, retentionDays: 30, pairs: [{ harness: '*', models: '*' }] },
  }, null, 2));

  const values: Record<string, unknown> = {};
  const keep = (more: Row) => { Object.assign(values, more); recordValues(values); };
  const pageErrors: string[] = [];
  let app: ElectronApplication | undefined;
  try {
    app = await launchSandboxed(electron, home, {
      env: { NODE_ENV: 'development', DOROTHY_DEV_URL: DEV_URL, DOROTHY_API_PORT: apiPort(31990), DOROTHY_E2E: '1', DOROTHY_E2E_GH: path.join(home, 'no-gh') },
    });
    const page: Page = await app.firstWindow();
    page.on('pageerror', e => pageErrors.push(String(e)));
    await page.setViewportSize({ width: 1440, height: 900 });

    // Every read of the load window the window asks for, by its channel, before the handler answers it.
    const counted = await app.evaluate(({ ipcMain }) => {
      const handlers = (ipcMain as unknown as { _invokeHandlers?: Map<string, (...a: unknown[]) => unknown> })._invokeHandlers;
      const reads: string[] = [];
      (globalThis as unknown as { __loadReads: string[] }).__loadReads = reads;
      for (const channel of ['load:state', 'load:projects']) {
        const answer = handlers?.get(channel);
        if (!answer) return false;
        handlers!.set(channel, (...a: unknown[]) => { reads.push(channel); return answer(...a); });
      }
      return true;
    });
    expect(counted, 'the reads of the load window are counted').toBe(true);
    const readsSinceLast = () => app!.evaluate(() => (globalThis as unknown as { __loadReads: string[] }).__loadReads.splice(0));
    const load = <T>(name: string, ...args: unknown[]) =>
      page.evaluate(async ({ name, args }) => (window as unknown as Api).electronAPI.load[name](...args), { name, args }) as Promise<T>;

    /** Opens the chats, More and the project's page afresh, and says what of the load window each shows. */
    const look = async (shot: string): Promise<Seen> => {
      await readsSinceLast();
      await page.goto(`${DEV_URL}/chats`, { waitUntil: 'domcontentloaded' });
      await expect(page.locator(SPLASH)).toHaveCount(0, { timeout: 30_000 });
      const sidebar = page.getByRole('complementary', { name: 'Sidebar' });
      await expect(sidebar.getByRole('navigation', { name: 'Main menu' })).toBeVisible({ timeout: 90_000 });
      // Past one turn of the main process's watch (5 s), which tells the window what changed: an absence is read late.
      await page.waitForTimeout(6_000);
      const sidebarRow = await page.locator('[data-load-sidebar]').count();
      await sidebar.getByRole('button', { name: 'More' }).click();
      const menu = page.getByRole('menu', { name: 'More' });
      await expect(menu).toBeVisible();
      const more = (await menu.getByRole('menuitem').allInnerTexts()).map(s => s.trim());
      const moreHeight = Math.round((await menu.boundingBox())?.height ?? 0);
      let named = await page.getByText('Load window').count();
      await stepShot(page, `${shot}-more`);
      await page.goto(`${DEV_URL}/project?path=${encodeURIComponent(project)}`, { waitUntil: 'domcontentloaded' });
      await expect(page.locator(SPLASH)).toHaveCount(0, { timeout: 30_000 });
      const team = page.getByRole('region', { name: 'Team' });
      await expect(team.locator('[data-team-member]').first()).toBeVisible({ timeout: 90_000 });
      await page.waitForTimeout(2_000);
      named += await page.getByText('Load window').count();
      const members = (await team.locator('[data-team-member]').allInnerTexts()).map(s => (/Load 1|Harbor Worker/.exec(s) ?? [s])[0]).sort();
      const agentsCard = await page.locator('[data-load-agents]').count();
      await stepShot(page, `${shot}-project`);
      return { more, moreHeight, sidebarRow, agentsCard, named, team: members, reads: await readsSinceLast() };
    };
    const states: Record<string, Seen> = {};
    const check = async (name: string, shot: string) => {
      const seen = await look(shot);
      states[name] = seen;
      keep({ states });
      expect.soft(seen.more, `${name}: the pages of More`).toEqual(MORE);
      // Eleven rows of 32, the rule above Settings (9), a gap of 1 between each, the padding and the border.
      expect.soft(seen.moreHeight, `${name}: no empty place left in More`).toBeLessThan(MORE.length * 33 + 9 + 1 + 10 + 2);
      expect.soft(seen.sidebarRow, `${name}: no row above More`).toBe(0);
      expect.soft(seen.agentsCard, `${name}: no Load agents card on the project's page`).toBe(0);
      expect.soft(seen.named, `${name}: "Load window" is written nowhere`).toBe(0);
      expect.soft(seen.team, `${name}: the load agent is in the team`).toEqual(['Harbor Worker', 'Load 1']);
      expect.soft(seen.reads, `${name}: the window reads no load window`).toEqual([]);
    };

    // None.
    await check('none', '01-none');

    // One that waits: the project allowed, a pool written while the page is open.
    const granted = await load<{ ok: boolean }>('grant', { path: project, enabled: true, allowedByName: true, endpointId: EP, model: 'open-coder-1', harnesses: ['codex'] });
    expect(granted.ok, `the grant: ${JSON.stringify(granted)}`).toBe(true);
    const poolDir = path.join(dir, 'load-pools', 'e2e-pool');
    fs.mkdirSync(poolDir, { recursive: true });
    fs.writeFileSync(path.join(poolDir, 'window.json'), JSON.stringify({ rate_per_hour: 12, seed: 4711, window_min: 90, max_concurrent: 1, initial_sessions: 0 }));
    fs.writeFileSync(path.join(poolDir, 'tasks.jsonl'), `${JSON.stringify({
      task_id: 'one', project, repo: null, base_commit: head, prompt: 'Fix the README.', setup: ['echo setup'], test_cmd: 'echo test',
      time_cap_min: 20, harnesses: null, weight: 1, max_runs: 2, split: 'train', train_ok: true,
    })}\n`);
    const waits = await load<State>('state');
    expect(waits.proposal, 'a window waits for an approval').toMatchObject({ pool: 'e2e-pool', runnable: 1 });
    // The page already open, past the watch that tells it (load:changed).
    await page.waitForTimeout(6_000);
    const whileOpen = await page.locator('[data-load-sidebar]').count();
    keep({ rowWhileOpen: whileOpen });
    expect.soft(whileOpen, 'a window that starts to wait adds no row to the page open').toBe(0);
    await check('waits', '02-waits');

    // One that runs.
    const now = await load<State>('state');
    const approved = await load<{ ok: boolean; runId?: string }>('approve', { pool: 'e2e-pool', sha256: now.proposal?.sha256, proposalId: now.proposal?.id, window: {} });
    expect(approved.ok, `the approval: ${JSON.stringify(approved)}`).toBe(true);
    expect((await load<State>('state')).running?.runId, 'a window runs').toBe(approved.runId);
    await check('runs', '03-runs');

    // One that has ended.
    expect(await load<Row>('stop', approved.runId), 'the stop').toMatchObject({ ok: true });
    expect((await load<State>('state')).last?.stop, 'a window has ended').toMatchObject({ reason: 'switch' });
    await check('ended', '04-ended');

    // Its address, asked for as it is.
    await page.goto(`${DEV_URL}/load-window`, { waitUntil: 'domcontentloaded' });
    await page.waitForURL(url => url.pathname === '/', { timeout: 60_000 }).catch(() => {});
    const landed = new URL(page.url()).pathname;
    keep({ address: landed });
    expect.soft(landed, 'the address /load-window goes to the Dashboard').toBe('/');

    keep({ pageErrors });
    expect(pageErrors, 'no uncaught page error').toEqual([]);
  } finally {
    await app?.close().catch(() => {});
    fs.rmSync(home, { recursive: true, force: true });
  }
});

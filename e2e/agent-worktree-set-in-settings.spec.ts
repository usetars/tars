import { test, expect, _electron as electron, type Page } from '@playwright/test';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { execFileSync } from 'child_process';
import { launchSandboxed, recordValues, removeHome, stepShot, waitForIpcHandler } from './fixture.mjs';
import { DEV_URL, apiPort } from './ports.mjs';

/**
 * An agent's worktree and its settings, from the Agents page (JeanBrasse's report of 13/10: "cela
 * n'enregistre absolument rien").
 *
 * The promise of 13/10 changed twice. The owner's decision of 18/12 (Q4, answer A, BAC-927): the window no
 * longer makes a worktree; until then a name that matched no folder made a new git worktree and branch in
 * the project's own .git without a word, which is how a worker got `feat/backend-8` instead of the clone
 * made for it. Then the settings' series 2 (#974, the owner's of 18/12: no working folder and no word of git
 * in New and Edit agent): the window has no worktree control at all, and an agent's worktree is set by an
 * orchestrator's update_agent (e2e/agent-worktree-update.spec.ts) or comes with a new agent's creation.
 *
 * What this keeps proving of the window (QA's port of 18/12): a save from Edit agent, opened from an agent's row, never takes away, moves
 * or makes a worktree. An agent whose worktree update_agent set (a clone the owner made, taken as it was,
 * `worktreeTaken`) keeps it through a save of other settings, its clone untouched, and its next launch runs
 * in it; an agent with none gets none, and the project gets no folder, branch or worktree.
 * How it can fail:
 * 1. Edit agent shows a worktree control or a word of git, or sends a worktree with a save.
 * 2. A save of another setting drops the agent's worktree (agents.json loses worktreePath or branchName), or
 *    the next launch runs in the project's folder instead.
 * 3. A save makes a worktree, a branch or a folder for an agent that has none.
 *
 * A sandbox HOME with two projects, whose agents' CLI is a stand-in that records the folder it is
 * launched in. One project is a git repository holding, in its .worktrees, a clone made for its agent;
 * the other is a plain folder, as many of JeanBrasse's projects are.
 * The artefact: a screenshot per state, values.json (agents.json's worktree fields, the launch's
 * folder, and each agent:update the main process received with what it answered), launches.jsonl.
 */

const SPLASH = 'div.fixed.inset-0.z-\\[200\\]';

test('a save in Edit agent keeps the worktree update_agent set, offers none, and makes none', async () => {
  test.setTimeout(180_000);
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'dorothy-e2e-agent-worktree-'));
  const repo = path.join(home, 'projects', 'demo');
  const plain = path.join(home, 'projects', 'notes');
  const dir = path.join(home, '.tars');
  for (const d of [repo, plain, dir]) fs.mkdirSync(d, { recursive: true });
  const git = (cwd: string, ...args: string[]) => execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
  git(repo, 'init', '-q', '-b', 'main');
  git(repo, 'config', 'user.email', 't@t.example');
  git(repo, 'config', 'user.name', 'T');
  fs.writeFileSync(path.join(repo, 'a.txt'), 'one\n');
  git(repo, 'add', '-A');
  git(repo, 'commit', '-qm', 'init');
  // The clone made for the agent, with a file of its own, as the owner made one per worker on 18/12.
  const clone = path.join(repo, '.worktrees', 'fe-tars');
  fs.mkdirSync(path.dirname(clone), { recursive: true });
  git(repo, 'clone', '-q', repo, clone);
  fs.writeFileSync(path.join(clone, 'KEEP.txt'), 'the owner\'s own file\n');
  const cloneHead = git(clone, 'rev-parse', 'HEAD');
  fs.writeFileSync(path.join(plain, 'notes.md'), 'not in git\n');
  const worktreeCount = () => git(repo, 'worktree', 'list', '--porcelain').split('\n').filter(l => l.startsWith('worktree ')).length;
  const branches = () => git(repo, 'branch', '--format=%(refname:short)').split('\n').filter(Boolean).sort();
  const worktreeFolders = () => fs.readdirSync(path.join(repo, '.worktrees')).filter(n => !n.startsWith('.')).sort();

  const launches = path.join(home, 'launches.jsonl');
  const cli = path.join(home, 'recording-cli.cjs');
  fs.writeFileSync(cli, [
    `#!${process.execPath}`,
    "const fs = require('fs');",
    `fs.appendFileSync(${JSON.stringify(launches)}, JSON.stringify({ id: process.env.CLAUDE_AGENT_ID, cwd: process.cwd() }) + '\\n');`,
    "process.stdout.write('ready\\n');",
    'process.stdin.resume();',
    '',
  ].join('\n'), { mode: 0o755 });
  const agent = (id: string, name: string, projectPath: string, more: Record<string, unknown> = {}) => ({
    id, name, character: 'robot', provider: 'claude', status: 'idle', role: 'worker',
    projectPath, skills: [], cliPath: cli, createdAt: '2026-10-13T08:00:00.000Z', lastActivity: '2026-10-13T08:00:00.000Z', ...more,
  });
  fs.writeFileSync(path.join(dir, 'agents.json'), JSON.stringify([
    // As update_agent leaves an agent it gave the clone made for it (e2e/agent-worktree-update.spec.ts).
    agent('fe', 'Frontend Engineer', repo, { worktreePath: clone, branchName: 'main', worktreeTaken: true }),
    agent('qa', 'QA Engineer', repo), agent('nt', 'Note Taker', plain),
  ], null, 2));
  fs.writeFileSync(path.join(dir, 'projects.json'), JSON.stringify([repo, plain]));
  fs.writeFileSync(path.join(dir, 'hermes-connection.json'), JSON.stringify({ mode: 'local', localPort: 9, authMode: 'token' }));
  fs.writeFileSync(path.join(dir, 'app-settings.json'), JSON.stringify({ autoStartAgentsOnLaunch: false, ollamaBaseUrl: 'http://127.0.0.1:9' }));
  // agents.json is { version, savedAt, agents } once the app has written it; the seed is a bare list.
  const onDisk = (id: string) => {
    const parsed = JSON.parse(fs.readFileSync(path.join(dir, 'agents.json'), 'utf8')) as Array<Record<string, unknown>> | { agents: Array<Record<string, unknown>> };
    return (Array.isArray(parsed) ? parsed : parsed.agents).find(a => a.id === id)!;
  };
  const real = (p: string) => fs.realpathSync(p);

  const app = await launchSandboxed(electron, home, {
    env: { NODE_ENV: 'development', DOROTHY_DEV_URL: DEV_URL, DOROTHY_API_PORT: apiPort(31438), DOROTHY_E2E: '1' },
  });
  const pageErrors: string[] = [];
  const seen: Record<string, unknown> = { cloneHead };
  await waitForIpcHandler(app, 'agent:update');
  // What the dialog sends on save, as the main process receives it, and what agent:update answers.
  await app.evaluate(({ ipcMain }) => {
    const handlers = (ipcMain as unknown as { _invokeHandlers: Map<string, (...args: unknown[]) => unknown> })._invokeHandlers;
    const update = handlers.get('agent:update')!;
    const g = globalThis as unknown as { agentUpdates: unknown[] };
    g.agentUpdates = [];
    handlers.set('agent:update', async (event: unknown, ...args: unknown[]) => {
      const answer = await update(event, ...args) as { success?: boolean; error?: string; code?: string; agent?: { worktreePath?: string; branchName?: string } };
      g.agentUpdates.push({ sent: JSON.parse(JSON.stringify(args[0] ?? null)), answered: { success: answer?.success, error: answer?.error, code: answer?.code, worktreePath: answer?.agent?.worktreePath, branchName: answer?.agent?.branchName } });
      return answer;
    });
  });
  const updates = () => app.evaluate(() => (globalThis as unknown as { agentUpdates: Array<{ sent: Record<string, unknown> | null; answered: Record<string, unknown> }> }).agentUpdates);
  try {
    const page: Page = await app.firstWindow();
    page.on('pageerror', e => pageErrors.push(String(e)));
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.goto(`${DEV_URL}/agents`, { waitUntil: 'domcontentloaded' });
    await expect(page.locator(SPLASH)).toHaveCount(0, { timeout: 30_000 });
    const card = (id: string) => page.locator(`[data-agent-card="${id}"]`);
    // The dialog has no name of its own: it is the one titled Edit agent.
    const dialog = page.getByRole('dialog').filter({ has: page.getByRole('heading', { name: 'Edit agent', exact: true }) });
    /** Edit agent, its options unfolded, and what it says of a worktree: nothing, since series 2. */
    const openSettings = async (id: string) => {
      await card(id).getByRole('button', { name: /^Actions for / }).click();
      await page.getByRole('menu', { name: /^Actions for / }).getByRole('menuitem', { name: 'Edit', exact: true }).click();
      await expect(dialog).toBeVisible({ timeout: 30_000 });
      const options = dialog.getByRole('button', { name: 'Options' });
      if (await options.count()) await options.first().click();
      // The controls 2.1.0 had, by their labels: a path that holds ".worktrees" (the agent's own folder, shown where it
      // works) is no control and may stay (run qset8-1).
      return {
        worktreeWords: await dialog.getByText(/^(Its own worktree|Working folder|Works in|Branch)$/i).count(),
        branchField: await dialog.getByPlaceholder('feat/frontend').count(),
      };
    };
    /** A save of another setting: the name, as a user renames an agent. */
    const renameAndSave = async (name: string) => {
      await dialog.getByLabel('Agent name').fill(name);
      await dialog.getByRole('button', { name: 'Save changes' }).click();
      await expect(dialog).toHaveCount(0, { timeout: 30_000 });
    };
    await expect(card('fe')).toBeVisible({ timeout: 60_000 });
    await stepShot(page, '00-agents');

    // 1, 2. The agent on its clone: Edit agent offers no worktree, and a save keeps the clone.
    seen.feForm = await openSettings('fe');
    expect.soft(seen.feForm, 'Edit agent shows no worktree control and no word of git').toEqual({ worktreeWords: 0, branchField: 0 });
    await stepShot(page, '01-edit-agent-on-its-clone');
    await renameAndSave('Frontend Engineer 2');
    await expect.poll(() => onDisk('fe').name, { timeout: 15_000 }).toBe('Frontend Engineer 2');
    seen.feOnDisk = { worktreePath: onDisk('fe').worktreePath ?? null, branchName: onDisk('fe').branchName ?? null, worktreeTaken: onDisk('fe').worktreeTaken ?? null };
    expect(real(String(onDisk('fe').worktreePath)), 'agents.json keeps the clone').toBe(real(clone));
    expect(onDisk('fe').branchName, 'on the clone\'s branch').toBe('main');
    expect(fs.readFileSync(path.join(clone, 'KEEP.txt'), 'utf8'), 'the clone\'s own file is kept').toBe('the owner\'s own file\n');
    expect(git(clone, 'rev-parse', 'HEAD'), 'its HEAD untouched').toBe(cloneHead);
    const feSent = (await updates()).filter(u => u.sent?.id === 'fe');
    seen.feSent = feSent.map(u => u.sent);
    expect(feSent.length, 'the save reached agent:update').toBeGreaterThan(0);
    expect(feSent.every(u => !u.sent || !('worktree' in u.sent)), 'the save sends no worktree').toBe(true);
    await card('fe').getByRole('button', { name: 'Start', exact: true }).click();
    await expect.poll(() => (fs.existsSync(launches) ? fs.readFileSync(launches, 'utf8') : ''), { timeout: 60_000 }).toContain('"id":"fe"');
    const launch = fs.readFileSync(launches, 'utf8').trim().split('\n').map(l => JSON.parse(l)).find(l => l.id === 'fe');
    seen.launchCwd = launch.cwd;
    expect(real(launch.cwd), 'its next launch runs in the clone').toBe(real(clone));

    // 3. Agents with no worktree, in the repository and in the plain folder: a save makes none.
    for (const [id, name] of [['qa', 'QA Engineer 2'], ['nt', 'Note Taker 2']] as const) {
      const form = await openSettings(id);
      expect.soft(form, `${id}: Edit agent shows no worktree control`).toEqual({ worktreeWords: 0, branchField: 0 });
      await renameAndSave(name);
      await expect.poll(() => onDisk(id).name, { timeout: 15_000 }).toBe(name);
      expect(onDisk(id).worktreePath ?? null, `${id}: no worktree`).toBeNull();
    }
    seen.after = { worktrees: worktreeCount(), branches: branches(), folders: worktreeFolders(), plainWorktrees: fs.existsSync(path.join(plain, '.worktrees')) };
    expect(seen.after, 'no worktree, branch or folder made').toEqual({ worktrees: 1, branches: ['main'], folders: ['fe-tars'], plainWorktrees: false });
    await stepShot(page, '02-saved-nothing-made');

    expect(pageErrors, 'no uncaught page error').toEqual([]);
  } finally {
    // Kept red or green: what the dialog sent on each save and what agent:update answered.
    seen.agentUpdates = await updates().catch(() => null);
    recordValues(seen);
    await app.close().catch(() => {});
    if (fs.existsSync(launches)) fs.copyFileSync(launches, test.info().outputPath('launches.jsonl'));
    await removeHome(home);
  }
});

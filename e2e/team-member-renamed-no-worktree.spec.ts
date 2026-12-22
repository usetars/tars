import { test, expect, _electron as electron } from '@playwright/test';
import { execFileSync } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { launchSandboxed, listenForErrors, recordValues, removeHome, stepShot, writeNodeCli } from './fixture.mjs';
import { DEV_URL, apiPort } from './ports.mjs';

/**
 * A member added in New team and renamed there asks for no worktree (the Audit's B1 on PR 974; frame
 * `Overlay · New team (one screen)`, which has no Branch column since PR 974).
 *
 * A project that is a git repository, and a saved team of two. New team adds two members ("Member 3", "Member 4") and
 * renames them key by key, as a user types, to "Designer" and "Developer". Start on deploy is off; Deploy 4 agents.
 *
 * How it can fail, written before the change:
 * 1. a renamed member is given a branch from its first key (`feat/d`), so the deploy makes it a worktree nobody asked
 *    for, which nothing on the screen shows any more;
 * 2. two renamed members land on the same branch (`feat/d` both), and the deploy is refused in git's words ("two
 *    members work on the branch feat/d"), with no field left to change it;
 * 3. a word of git (branch, worktree, feat/) is on the New team screen;
 * 4. not every member is made;
 * 5. an uncaught error in the page.
 * Red on 7dac756c95 (the head the Audit read): 2, the deploy refused. Green once the name no longer fills a branch.
 * The artefact: values.json (the dialog's text, each member made and its worktree), screenshots.
 */

const ROLES = { Planner: 'You plan the work and hand it out.', Builder: 'You build what the planner hands you.' };
const RENAMED = ['Designer', 'Developer'];
const GIT_WORDS = /\bbranch\b|\bworktrees?\b|feat\//i;

/** Claude Code as the deploy asks it: its version, and signed in. Nothing here starts it as an agent. */
function signedInClaude(home: string): string {
  return writeNodeCli(path.join(home, 'claude-signed-in.cjs'), [
    'const args = process.argv.slice(2);',
    "if (args.includes('--version')) { console.log('2.1.321 (Claude Code)'); process.exit(0); }",
    "if (args[0] === 'auth' && args[1] === 'status') {",
    "  console.log(JSON.stringify({ loggedIn: true, authMethod: 'claude.ai', email: 'new.user@example.com', subscriptionType: 'max' }));",
    '  process.exit(0);',
    '}',
    'process.stdin.resume();',
    '',
  ].join('\n'));
}

test('members added and renamed in new team deploy without a worktree or a word of git', async () => {
  test.setTimeout(240_000);
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'dorothy-e2e-team-renamed-'));
  const project = path.join(home, 'projects', 'harbor');
  fs.mkdirSync(project, { recursive: true });
  fs.writeFileSync(path.join(project, 'README.md'), '# harbor\n');
  const git = (...args: string[]) => execFileSync('git', ['-c', 'user.name=e2e', '-c', 'user.email=e2e@example.com', ...args], { cwd: project, stdio: 'ignore' });
  git('init', '-q', '-b', 'main');
  git('add', 'README.md');
  git('commit', '-q', '-m', 'init');
  const dir = path.join(home, '.tars');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'agents.json'), '[]');
  fs.writeFileSync(path.join(dir, 'projects.json'), JSON.stringify([project]));
  fs.writeFileSync(path.join(dir, 'hermes-connection.json'), JSON.stringify({ mode: 'local', localPort: 9, authMode: 'token' }));
  fs.writeFileSync(path.join(dir, 'app-settings.json'), JSON.stringify({
    autoStartAgentsOnLaunch: false, ollamaBaseUrl: 'http://127.0.0.1:9', newInterface: false, cliPaths: { claude: signedInClaude(home) },
  }));
  const at = '2026-12-18T08:00:00.000Z';
  fs.writeFileSync(path.join(dir, 'team-templates.json'), JSON.stringify({ user: [{
    id: 'two', name: 'Two with roles', description: '', icon: '', createdAt: at, updatedAt: at,
    members: Object.entries(ROLES).map(([name, savedPrompt]) => ({ name, character: 'robot', provider: 'claude', permissionMode: 'auto', skills: [], savedPrompt })),
  }] }));
  const seen: Record<string, unknown> = {};
  const errors: string[] = [];

  const app = await launchSandboxed(electron, home, {
    env: { NODE_ENV: 'development', DOROTHY_DEV_URL: DEV_URL, DOROTHY_API_PORT: apiPort(31991), DOROTHY_E2E: '1' },
  });
  try {
    const page = await app.firstWindow();
    listenForErrors(page, errors);
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.goto(`${DEV_URL}/agents`, { waitUntil: 'domcontentloaded' });
    await page.getByRole('button', { name: '+ Team', exact: true }).click({ timeout: 90_000 });
    const modal = page.getByRole('dialog').filter({ has: page.getByRole('heading', { name: 'New team', exact: true }) });
    await modal.getByRole('button', { name: 'Start from', exact: true }).click();
    await page.getByRole('option').filter({ hasText: 'Two with roles' }).first().click();
    await modal.getByRole('button', { name: 'Project', exact: true }).click();
    await page.getByRole('option').filter({ hasText: 'projects/harbor' }).first().click();

    // Two members added, each renamed key by key, as a user types over "Member N".
    const roles = modal.getByPlaceholder('Role');
    await expect(roles).toHaveCount(2);
    for (const name of RENAMED) {
      await modal.getByRole('button', { name: '+ Add a member', exact: true }).click();
      const input = roles.last();
      await input.click();
      await input.press('ControlOrMeta+a');
      await input.press('Backspace');
      await input.pressSequentially(name, { delay: 20 });
      await expect(input).toHaveValue(name);
    }
    await expect(roles).toHaveCount(4);
    await modal.getByRole('button', { name: /skills per role/ }).click();
    const start = modal.getByText('Start on deploy', { exact: true }).locator('xpath=../..').getByRole('switch');
    await start.click();
    await expect(start).toHaveAttribute('aria-checked', 'false');

    // 3. No word of git on the screen.
    seen.dialogText = (await modal.innerText()).replace(/\s+/g, ' ');
    expect.soft(String(seen.dialogText), 'no word of git in New team').not.toMatch(GIT_WORDS);
    await stepShot(page, '1-renamed');

    await modal.getByRole('button', { name: 'Deploy 4 agents', exact: true }).click();
    // 2. Refused in git's words: the dialog stays and says it. Recorded before the assertion, so the red reads.
    const closed = await expect(modal).toHaveCount(0, { timeout: 60_000 }).then(() => true, () => false);
    if (!closed) seen.refusal = (await modal.innerText()).replace(/\s+/g, ' ');
    await stepShot(page, '2-deployed');
    expect(closed, `the deploy went through (dialog: ${String(seen.refusal ?? '')})`).toBe(true);

    // 1, 4. Every member made, none with a worktree.
    const made = await page.evaluate(() => window.electronAPI!.agent!.list());
    seen.agents = made.map(a => ({ name: a.name, worktree: a.worktreePath ?? null, branch: a.branchName ?? null }));
    expect(made).toHaveLength(4);
    for (const name of [...Object.keys(ROLES), ...RENAMED]) {
      expect(made.some(a => (a.name ?? '').includes(name)), `${name} was made`).toBe(true);
    }
    expect(made.filter(a => a.worktreePath)).toEqual([]);
    const worktrees = execFileSync('git', ['worktree', 'list', '--porcelain'], { cwd: project, encoding: 'utf8' });
    seen.gitWorktrees = worktrees.split('\n').filter(l => l.startsWith('worktree ')).length;
    expect(seen.gitWorktrees, 'the project has its own checkout alone').toBe(1);

    // 5.
    seen.errors = errors;
    expect(errors).toEqual([]);
  } finally {
    recordValues(seen);
    await app.close().catch(() => {});
    removeHome(home);
  }
});

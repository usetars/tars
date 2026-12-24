import { test, expect, _electron as electron, type ElectronApplication, type Locator, type Page } from '@playwright/test';
import { execFileSync } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { launchSandboxed, listenForErrors, recordValues, removeHome, stepShot } from './fixture.mjs';
import { DEV_URL, apiPort } from './ports.mjs';

/**
 * A project whose folder the user moved, found again from its page in the real app (8.14 and 8.35 to 8.37 of
 * design/b/projects.pen; electron/services/project-locate.ts). Every session here is invented; no CLI runs. How it can
 * fail:
 * 1. the page does not say since when the folder is missing, or offers no way to find it;
 * 2. something moves before the question is answered, or after Cancel;
 * 3. a name that is taken is merged with: what Claude Code keeps for another folder is touched, or the page does not
 *    say why nothing moved;
 * 4. the project loses its agents, its chats' numbers, its past sessions, its memory, its trust or its MCP servers; or
 *    another project, whose name starts the same, loses its own;
 * 5. the page, the sidebar or Home still name the old folder, or the project shows twice;
 * 6. a worktree of it is no longer one for git;
 * 7. after a restart it is all as before;
 * 8. a Tars that stopped in the middle leaves half of it moved.
 * Red on the build before (feat/v3-sessions-every-cli): no "Locate the folder" on the page.
 * The artefact: values.json (what the disk holds before, after and after a restart) and a screenshot per step.
 * Reproduce: npx playwright test e2e/locate-the-folder.spec.ts --retries=0
 */

const SPLASH = 'div.fixed.inset-0.z-\\[200\\]';
// Three days ago, whatever the day this runs: the page says the year of another year.
const GONE = new Date(Date.now() - 3 * 86_400_000);
const T0 = GONE.toISOString();
const SINCE = new RegExp(` is missing since ${GONE.getDate()} [A-Z][a-z]{2,3}( \\d{4})? \\d\\d:\\d\\d Remove the project Locate the folder$`);
const id = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const dashed = (p: string) => p.replace(/[^a-zA-Z0-9]/g, '-');
const words = async (where: Locator) => (await where.innerText()).replace(/\s+/g, ' ').trim();
const git = (cwd: string, ...args: string[]) => execFileSync('git', ['-c', 'user.name=e2e', '-c', 'user.email=e2e@example.com', ...args], { cwd, encoding: 'utf8' });
const projectHref = (folder: string) => `/project?path=${encodeURIComponent(folder)}`;

function seed() {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'dorothy-e2e-locate-'));
  const real = fs.realpathSync(home);
  const was = path.join(real, 'projects', 'atlas-demo');
  const now = path.join(real, 'code', 'Atlas Demo');
  const taken = path.join(real, 'code', 'taken');
  const other = `${was}-two`;
  for (const f of [was, other, taken]) fs.mkdirSync(f, { recursive: true });
  git(was, 'init', '-q', '-b', 'trunk');
  fs.writeFileSync(path.join(was, 'README.md'), '# atlas\n');
  git(was, 'add', '.');
  git(was, 'commit', '-q', '-m', 'first');
  git(was, 'worktree', 'add', '-q', path.join(was, '.worktrees', 'fix'), '-b', 'fix');

  const dir = path.join(home, '.tars');
  const json = (file: string, held: unknown) => { fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, JSON.stringify(held, null, 2)); };
  const agent = (o: Record<string, unknown>) => ({ character: 'robot', provider: 'claude', status: 'idle', skills: [], createdAt: T0, lastActivity: T0, role: 'worker', projectPath: was, projectMissingSince: T0, ...o });
  json(path.join(dir, 'agents.json'), [
    agent({ id: 'orion', name: 'Orion', role: 'orchestrator' }),
    agent({ id: 'fix', name: 'Fixer', worktreePath: path.join(was, '.worktrees', 'fix') }),
    agent({ id: 'docs', name: 'Docs', projectPath: other, projectMissingSince: undefined }),
  ]);
  json(path.join(dir, 'projects.json'), [was, other]);
  json(path.join(dir, 'hermes-connection.json'), { mode: 'local', localPort: 9, authMode: 'token' });
  json(path.join(dir, 'app-settings.json'), { autoStartAgentsOnLaunch: false, ollamaBaseUrl: 'http://127.0.0.1:9', defaultProjectPath: was });
  json(path.join(home, '.claude.json'), {
    hasCompletedOnboarding: true,
    projects: { [was]: { hasTrustDialogAccepted: true, mcpServers: { barn: { command: 'barn' } } }, [other]: { mcpServers: { own: { command: 'own' } } } },
  });
  const session = (folder: string, n: number, said: string) => {
    const kept = path.join(home, '.claude', 'projects', dashed(folder));
    fs.mkdirSync(kept, { recursive: true });
    const line = (type: 'user' | 'assistant', text: string) => JSON.stringify({
      type, uuid: `${type}-${n}`, sessionId: id(n), cwd: folder, timestamp: T0,
      message: type === 'user' ? { role: 'user', content: text } : { role: 'assistant', model: 'claude-opus-5-5', content: [{ type: 'text', text }] },
    });
    fs.writeFileSync(path.join(kept, `${id(n)}.jsonl`), `${line('user', said)}\n${line('assistant', 'It is done.')}\n`);
    return kept;
  };
  fs.mkdirSync(path.join(session(was, 1, 'Plan the harvest.'), 'memory'), { recursive: true });
  fs.writeFileSync(path.join(home, '.claude', 'projects', dashed(was), 'memory', 'MEMORY.md'), 'Never on Fridays.\n');
  session(path.join(was, '.worktrees', 'fix'), 2, 'Mend the fence.');
  session(other, 3, 'Paint the door.');
  session(taken, 4, 'Weigh the grain.');
  // codex names the folder in the session itself, which is never written.
  const rollout = path.join(home, '.codex', 'sessions', '2026', '12', '06', `rollout-2026-12-06T10-00-00-${id(5)}.jsonl`);
  fs.mkdirSync(path.dirname(rollout), { recursive: true });
  fs.writeFileSync(rollout, [
    { timestamp: T0, type: 'session_meta', payload: { id: id(5), cwd: was, source: 'cli', timestamp: T0 } },
    { timestamp: T0, type: 'event_msg', payload: { type: 'item_completed', item: { type: 'UserMessage', content: [{ type: 'text', text: 'Water the beans.' }] } } },
  ].map(r => `${JSON.stringify(r)}\n`).join(''));

  // The user moves the folder, in the Finder or a terminal.
  fs.renameSync(was, now);
  return { home, dir, was, now, other, taken, rollout };
}

async function launch(home: string, port: number, errors: string[]): Promise<{ app: ElectronApplication; page: Page; go: (route: string) => Promise<void> }> {
  const app = await launchSandboxed(electron, home, { env: { NODE_ENV: 'development', DOROTHY_DEV_URL: DEV_URL, DOROTHY_API_PORT: apiPort(port), DOROTHY_E2E: '1' } });
  const page = await app.firstWindow();
  listenForErrors(page, errors);
  await page.setViewportSize({ width: 1600, height: 1000 });
  const go = async (route: string) => {
    await page.goto(`${DEV_URL}${route}`, { waitUntil: 'domcontentloaded' });
    await expect(page.locator(SPLASH)).toHaveCount(0, { timeout: 60_000 });
  };
  return { app, page, go };
}

const picks = (app: ElectronApplication, folder: string) => app.evaluate(({ dialog }, picked) => {
  dialog.showOpenDialog = (async () => ({ canceled: false, filePaths: [picked] })) as never;
}, folder);

test('a project whose folder was moved is found again, with everything it had, or not moved at all', async () => {
  test.skip(process.platform === 'win32', 'the seed renames a folder git holds open on Windows; the units cover its paths');
  test.setTimeout(420_000);
  const { home, dir, was, now, other, taken, rollout } = seed();
  const errors: string[] = [];
  const seen: Record<string, unknown> = {};
  const read = (file: string) => JSON.parse(fs.readFileSync(file, 'utf8'));
  const claude = (folder: string, ...rest: string[]) => path.join(home, '.claude', 'projects', dashed(folder), ...rest);
  const kept = () => fs.readdirSync(path.join(home, '.claude', 'projects')).sort();
  const agents = () => (read(path.join(dir, 'agents.json')) as { agents?: Array<Record<string, string>> }).agents ?? read(path.join(dir, 'agents.json'));
  const pathsOf = () => Object.fromEntries((agents() as Array<Record<string, string>>).map(a => [a.id, [a.projectPath, a.worktreePath ?? '']]));
  const past = (page: Page, projectPath: string) => page.evaluate(async p => (await window.electronAPI!.sessions!.list({ projectPath: p })).sessions.map(s => s.title).sort(), projectPath);
  const HARVEST = ['Mend the fence.', 'Plan the harvest.', 'Water the beans.'];
  try {
    const before = kept();
    const first = await launch(home, 32176, errors);
    try {
      const { app, page, go } = first;
      const missing = page.locator('[data-project-missing]');
      const dialog = page.getByRole('dialog', { name: 'Use this folder for atlas-demo?' });

      // 1. It says so, since when, and offers to find it.
      await go(projectHref(was));
      await expect(missing).toContainText('atlas-demo is missing', { timeout: 90_000 });
      seen.missing = await words(missing);
      expect(seen.missing).toMatch(SINCE);
      await stepShot(page, '01-missing');

      // 2. The question first; Cancel changes nothing.
      await picks(app, now);
      await missing.getByRole('button', { name: 'Locate the folder', exact: true }).click();
      await expect(dialog).toContainText('Its agents, conversations, memory, tasks and MCP servers will follow.');
      await expect(dialog).toContainText('Nothing is deleted.');
      seen.question = await words(dialog);
      await stepShot(page, '02-question');
      await dialog.getByRole('button', { name: 'Cancel', exact: true }).click();
      await expect(dialog).toHaveCount(0);
      expect(kept()).toEqual(before);
      expect(pathsOf().orion[0]).toBe(was);

      // 3. A folder Claude Code keeps conversations for already: said, and nothing moved.
      await picks(app, taken);
      await missing.getByRole('button', { name: 'Locate the folder', exact: true }).click();
      await dialog.getByRole('button', { name: 'Use this folder', exact: true }).click();
      await expect(missing).toContainText('Not moved: Claude Code already keeps conversations for', { timeout: 30_000 });
      seen.refused = await words(missing);
      expect(seen.refused).toContain('Nothing was changed.');
      expect(kept()).toEqual(before);
      expect(pathsOf().orion[0]).toBe(was);
      await stepShot(page, '03-not-moved');

      // 4, 5. The right one: everything follows, and the page is the project's, where it is now.
      await picks(app, now);
      await missing.getByRole('button', { name: 'Locate the folder', exact: true }).click();
      await dialog.getByRole('button', { name: 'Use this folder', exact: true }).click();
      const moved = page.locator('[data-project-moved]');
      await expect(moved).toContainText('Its agents, conversations and memory followed.', { timeout: 30_000 });
      seen.moved = await words(moved);
      await expect(missing).toHaveCount(0);
      await expect.poll(() => new URL(page.url()).searchParams.get('path')).toBe(now);
      await expect(page.locator('[data-team-member]')).toHaveCount(2, { timeout: 30_000 });
      await expect.poll(() => past(page, now), { timeout: 30_000 }).toEqual(HARVEST);
      await stepShot(page, '04-moved');
      await moved.getByRole('button', { name: 'Close', exact: true }).click();
      await expect(moved).toHaveCount(0);

      seen.disk = { agents: pathsOf(), projects: read(path.join(dir, 'projects.json')), settings: read(path.join(dir, 'app-settings.json')).defaultProjectPath, kept: kept() };
      expect(pathsOf()).toEqual({ orion: [now, ''], fix: [now, path.join(now, '.worktrees', 'fix')], docs: [other, ''] });
      expect(read(path.join(dir, 'projects.json'))).toEqual([now, other]);
      expect(read(path.join(dir, 'app-settings.json')).defaultProjectPath).toBe(now);
      expect(fs.readFileSync(claude(now, 'memory', 'MEMORY.md'), 'utf8')).toBe('Never on Fridays.\n');
      expect(fs.existsSync(claude(path.join(now, '.worktrees', 'fix'), `${id(2)}.jsonl`))).toBe(true);
      expect(fs.existsSync(claude(was))).toBe(false);
      expect(fs.existsSync(claude(other, `${id(3)}.jsonl`))).toBe(true);
      expect(fs.readFileSync(rollout, 'utf8')).toContain(JSON.stringify(was));
      const claudeProjects = read(path.join(home, '.claude.json')).projects;
      expect(claudeProjects[now]).toMatchObject({ hasTrustDialogAccepted: true, mcpServers: { barn: { command: 'barn' } } });
      expect(claudeProjects[other].mcpServers).toEqual({ own: { command: 'own' } });
      expect(fs.readdirSync(path.join(home, '.tars-private', 'project-moves'))).toEqual([]);

      // 6. git knows the worktree where it is now.
      expect(git(path.join(now, '.worktrees', 'fix'), 'rev-parse', '--abbrev-ref', 'HEAD').trim()).toBe('fix');
      expect(git(now, 'worktree', 'list')).toContain(path.join(now, '.worktrees', 'fix'));

      // 5. Once in the list, under its new name.
      await go('/projects');
      await expect(page.locator(`[data-project-row="${now}"]`)).toHaveCount(1, { timeout: 60_000 });
      await expect(page.locator(`[data-project-row="${was}"]`)).toHaveCount(0);
      await stepShot(page, '05-projects');
    } finally {
      await first.app.close();
    }

    // 7. The same after a restart. 8. And a move cut short before this start is taken back by it.
    const cut = path.join(home, '.tars-private', 'project-moves', 'mv-1766570000000-0a1b2c');
    fs.mkdirSync(cut, { recursive: true });
    const half = [claude(other), claude(path.join(home, 'half'))];
    fs.renameSync(half[0], half[1]);
    fs.writeFileSync(path.join(cut, 'journal.json'), JSON.stringify({ version: 1, id: path.basename(cut), from: other, to: path.join(home, 'half'), at: T0, steps: [{ kind: 'folder', from: half[0], to: half[1] }] }));
    const second = await launch(home, 32177, errors);
    try {
      const { page, go } = second;
      await go(projectHref(now));
      await expect(page.locator('[data-team-member]')).toHaveCount(2, { timeout: 90_000 });
      await expect(page.locator('[data-project-missing]')).toHaveCount(0);
      await expect.poll(() => past(page, now), { timeout: 30_000 }).toEqual(HARVEST);
      expect(fs.existsSync(path.join(half[0], `${id(3)}.jsonl`))).toBe(true);
      expect(fs.existsSync(half[1])).toBe(false);
      expect(fs.existsSync(cut)).toBe(false);
      seen.restarted = { agents: pathsOf(), kept: kept() };
      await stepShot(page, '06-restarted');
    } finally {
      await second.app.close();
    }
    seen.errors = errors;
    expect(errors).toEqual([]);
  } finally {
    recordValues(seen);
    removeHome(home);
  }
});

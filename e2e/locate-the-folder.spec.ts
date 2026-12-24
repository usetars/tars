import { test, expect, _electron as electron, type ElectronApplication, type Locator, type Page } from '@playwright/test';
import { execFileSync } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { followed, willFollow } from '@/lib/conversations-follow';
import { writeFakeClis } from './fake-clis.mjs';
import { launchSandboxed, listenForErrors, recordValues, removeHome, stepShot } from './fixture.mjs';
import { DEV_URL, apiPort } from './ports.mjs';

/**
 * A project whose folder the user moved, found again from its page in the real app (8.14 and 8.35 to 8.37 of
 * design/b/projects.pen; electron/services/project-locate.ts). Every session here is invented, and the CLI of the
 * second test is a stand-in; the real ones are in locate-the-folder-real-clis.live.spec.ts. How it can fail:
 * 1. the page does not say since when the folder is missing, or offers no way to find it;
 * 2. something moves before the question is answered, or after Cancel;
 * 3. two files of one name: one is written over, or the page does not say which it is, or something moved all the same;
 *    or a folder Claude Code was opened in once since is refused, though no name is taken twice;
 * 4. the project loses its agents, its chats' numbers, its past sessions, its memory, its trust or its MCP servers; or
 *    another project, whose name starts the same, loses its own;
 * 5. the page, the sidebar or Home still name the old folder, or the project shows twice;
 * 6. a worktree of it is no longer one for git;
 * 7. after a restart it is all as before;
 * 8. a Tars that stopped in the middle leaves half of it moved;
 * 9. a project with no agent whose folder is gone leaves the list, or its page looks fine and offers an orchestrator;
 * 10. a folder that goes while Tars is open is noticed at the next start only, or one that is back stays missing;
 * 11. an agent that works is closed, or its Stop is grey; one at rest makes the move refused, or is not opened again on
 *     its conversation, in the new folder; one at rest with a draft is named, and its button is a grey Start;
 * 12. nothing shows while it moves;
 * 13. the page says that conversations follow for a CLI nobody saw resume one from the new folder.
 * 14. (8.48) the agent of a chat holds the folder back and is not named as its chat, or its row on the page has no Stop, the
 *     chat open or snoozed.
 * 15. (8.49, 8.50) text left in the field of an agent at rest is called work, its row does not say it, or its Stop loses it
 *     with nothing asked; or Cancel stops it.
 * 16. (8.50) New agent stays orange behind the question on the Agents page.
 * 17. (8.51) an agent of a project inside the folder holds it back, and the page has neither its row nor its Stop.
 * 18. (8.52, 8.53) one at rest whose program Tars cannot tell is said to work, or to hold text; or its row says so; or its
 *     Stop asks nothing.
 * Red on the build before (feat/v3-sessions-every-cli): no "Locate the folder" on the page; 9 to 13, on 7aebd35f9.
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
  // One name in both folders: its memory. And Claude Code was opened once where the project is now.
  fs.mkdirSync(path.join(session(taken, 4, 'Weigh the grain.'), 'memory'), { recursive: true });
  fs.writeFileSync(path.join(home, '.claude', 'projects', dashed(taken), 'memory', 'MEMORY.md'), 'Weigh twice.\n');
  session(now, 6, 'Count the sacks.');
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
  const HARVEST = ['Count the sacks.', 'Mend the fence.', 'Plan the harvest.', 'Water the beans.'];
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
      for (const text of willFollow({ agents: 2, programs: ['claude'] })) await expect(dialog).toContainText(text);
      await expect(dialog).toContainText('Nothing is deleted.');
      seen.question = await words(dialog);
      await stepShot(page, '02-question');
      await dialog.getByRole('button', { name: 'Cancel', exact: true }).click();
      await expect(dialog).toHaveCount(0);
      expect(kept()).toEqual(before);
      expect(pathsOf().orion[0]).toBe(was);

      // 3. A folder Claude Code keeps a memory for already: which file is said, and nothing moved.
      await picks(app, taken);
      await missing.getByRole('button', { name: 'Locate the folder', exact: true }).click();
      await dialog.getByRole('button', { name: 'Use this folder', exact: true }).click();
      await expect(missing).toContainText('Not moved: Claude Code has memory/MEMORY.md for both folders. Rename', { timeout: 30_000 });
      seen.refused = await words(missing);
      expect(seen.refused).toMatch(/, then try again\. Remove the project Locate the folder$/);
      expect(fs.readFileSync(claude(taken, 'memory', 'MEMORY.md'), 'utf8')).toBe('Weigh twice.\n');
      expect(kept()).toEqual(before);
      expect(pathsOf().orion[0]).toBe(was);
      await stepShot(page, '03-not-moved');

      // 4, 5. The right one: everything follows, and the page is the project's, where it is now.
      await picks(app, now);
      await missing.getByRole('button', { name: 'Locate the folder', exact: true }).click();
      await dialog.getByRole('button', { name: 'Use this folder', exact: true }).click();
      const moved = page.locator('[data-project-moved]');
      await expect(moved).toContainText(followed({ agents: 2, programs: ['claude'] }), { timeout: 30_000 });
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
      expect(fs.readdirSync(claude(now)).sort()).toEqual([`${id(1)}.jsonl`, `${id(6)}.jsonl`, 'memory']);
      expect(fs.existsSync(claude(was, `${id(1)}.jsonl`))).toBe(false);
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

type Held = { status: string; cliRunning?: boolean; currentSessionId?: string };

test('a folder moved while Tars is open is noticed, with agents or none, and its agents at rest come back on their conversations', async () => {
  test.skip(process.platform === 'win32', 'a folder a CLI works in cannot be renamed on Windows; the units cover the rest');
  test.setTimeout(420_000);
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'dorothy-e2e-locate-open-'));
  const real = fs.realpathSync(home);
  const [was, now, alone] = [['projects', 'atlas-demo'], ['code', 'Atlas Demo'], ['projects', 'notes']].map(p => path.join(real, ...p));
  const dir = path.join(home, '.tars');
  for (const f of [was, alone, path.dirname(now), dir]) fs.mkdirSync(f, { recursive: true });
  const clis = writeFakeClis(home, ['claude']);
  const agent = (o: Record<string, unknown>) => ({ character: 'robot', provider: 'claude', cliPath: clis.claude, status: 'idle', permissionMode: 'bypass', skills: [], createdAt: T0, lastActivity: T0, role: 'worker', projectPath: was, ...o });
  const write = (file: string, held: unknown) => fs.writeFileSync(path.join(dir, file), JSON.stringify(held, null, 2));
  write('agents.json', [agent({ id: 'ana', name: 'Ana' }), agent({ id: 'ben', name: 'Ben' }), agent({ id: 'cal', name: 'Cal' })]);
  write('projects.json', [was, alone]);
  write('hermes-connection.json', { mode: 'local', localPort: 9, authMode: 'token' });
  write('app-settings.json', { autoStartAgentsOnLaunch: false, ollamaBaseUrl: 'http://127.0.0.1:9' });
  const log = path.join(home, 'fake-cli.jsonl');
  const launches = (who: string) => fs.readFileSync(log, 'utf8').trim().split('\n').map(l => JSON.parse(l) as { agent?: string; launch?: boolean; argv: string[] })
    .filter(l => l.launch && l.agent === who && !l.argv.includes('--version'));
  const errors: string[] = [];
  const seen: Record<string, unknown> = {};
  const { app, page, go } = await launch(home, 32178, errors);
  try {
    const missing = page.locator('[data-project-missing]');
    const get = (who: string) => page.evaluate(i => window.electronAPI!.agent.get(i) as unknown as Promise<Held>, who);
    const says = (who: string, words: string) => page.evaluate(({ id, input }) => window.electronAPI!.agent.sendInput({ id, input }), { id: who, input: `${words}\r` });
    const rests = (who: string) => expect.poll(async () => { const a = await get(who); return `${/^(idle|completed|waiting)$/.test(a.status)} ${a.cliRunning} ${!!a.currentSessionId}`; }, { timeout: 90_000, message: `${who} rests, its CLI up` }).toBe('true true true');

    // 9, 10. The project with no agent: seen while its page is open, in the list, and fine again once it is back.
    await go(projectHref(alone));
    await expect(page.getByRole('button', { name: 'Add an orchestrator', exact: true })).toBeVisible({ timeout: 90_000 });
    fs.renameSync(alone, `${alone}-away`);
    await expect(missing).toContainText('notes is missing', { timeout: 30_000 });
    seen.alone = await words(missing);
    expect(seen.alone).toMatch(/ is missing Remove the project Locate the folder$/);
    await expect(page.getByRole('button', { name: 'Add an orchestrator', exact: true })).toHaveCount(0);
    await stepShot(page, '11-no-agent-missing');
    await go('/projects');
    await expect(page.locator(`[data-project-row="${alone}"]`)).toHaveCount(1, { timeout: 60_000 });
    fs.renameSync(`${alone}-away`, alone);
    await go(projectHref(alone));
    await expect(page.getByRole('button', { name: 'Add an orchestrator', exact: true })).toBeVisible({ timeout: 60_000 });
    await expect(missing).toHaveCount(0, { timeout: 30_000 });

    // Three agents, each with a conversation; Ben then works, and the folder goes.
    await go(projectHref(was));
    for (const who of ['ana', 'ben', 'cal']) await page.evaluate(i => window.electronAPI!.agent.start({ id: i, prompt: 'ECHO first' }), who);
    for (const who of ['ana', 'ben', 'cal']) await rests(who);
    const before = { ana: await get('ana'), ben: await get('ben') };
    await says('ben', 'HOLD harvest');
    const typed = Date.now();
    await expect.poll(async () => (await get('ben')).status, { timeout: 60_000 }).toBe('running');
    fs.renameSync(was, now);
    await expect(missing).toContainText('atlas-demo is missing since', { timeout: 30_000 });
    seen.rows = await page.locator('[data-team-member]').allInnerTexts();
    await stepShot(page, '12-missing-while-open');

    // 11. The one that works is named, can be stopped, and nobody was closed for it.
    const dialog = page.getByRole('dialog', { name: 'Use this folder for atlas-demo?' });
    const moveThere = async () => {
      await picks(app, now);
      await missing.getByRole('button', { name: 'Locate the folder', exact: true }).click();
      // 13. Said only of the CLIs it was seen on.
      for (const text of willFollow({ agents: 3, programs: ['claude'] })) await expect(dialog).toContainText(text);
      await dialog.getByRole('button', { name: 'Use this folder', exact: true }).click();
    };
    await moveThere();
    await expect(missing).toContainText('Not moved: Ben is still working. Stop it first.', { timeout: 30_000 });
    await expect(page.locator('[data-team-member="ben"]').getByRole('button', { name: 'Stop', exact: true })).toBeEnabled();
    expect((await get('ana')).cliRunning).toBe(true);
    await stepShot(page, '13-still-working');
    fs.writeFileSync(path.join(home, 'hold-release-harvest'), '');
    await rests('ben');
    // Keys count as someone typing for 5 seconds: Ben would be named with Cal.
    await expect.poll(() => Date.now() - typed, { timeout: 15_000 }).toBeGreaterThan(6_000);

    // 11, 15. At rest with text left in its field: named for that, and stopped from the same page, by its row, once asked.
    await page.evaluate(() => window.electronAPI!.agent.sendInput({ id: 'cal', input: 'half a thought' }));
    await moveThere();
    await expect(missing).toContainText('Not moved: Cal has text left in its field. Stop it first.', { timeout: 30_000 });
    seen.drafter = (await get('cal')).status;
    expect(seen.drafter).toMatch(/^(idle|completed)$/);
    const cal = page.locator('[data-team-member="cal"]');
    await expect(cal).toContainText('Text left in its field', { timeout: 30_000 });
    await stepShot(page, '13-a-draft-is-named');
    const asks = page.getByRole('dialog', { name: 'Stop Cal?' });
    await cal.getByRole('button', { name: 'Stop', exact: true }).click();
    await expect(asks).toContainText('The text left in its field will be lost.');
    await stepShot(page, '13-stop-asks');
    await asks.getByRole('button', { name: 'Cancel', exact: true }).click();
    await expect(asks).toHaveCount(0);
    expect((await get('cal')).cliRunning).toBe(true);
    // 15. The Agents page asks too.
    await go('/agents');
    await page.locator('[data-agent-card="cal"]').getByRole('button', { name: 'Stop', exact: true }).click({ timeout: 60_000 });
    await expect(asks).toContainText('The text left in its field will be lost.');
    await stepShot(page, '13-stop-asks-on-agents');
    await asks.getByRole('button', { name: 'Cancel', exact: true }).click();
    await expect(asks).toHaveCount(0);
    expect((await get('cal')).cliRunning).toBe(true);
    await go(projectHref(was));
    await expect(missing).toContainText('atlas-demo is missing since', { timeout: 60_000 });
    await cal.getByRole('button', { name: 'Stop', exact: true }).click();
    await asks.getByRole('button', { name: 'Stop', exact: true }).click();
    await expect.poll(async () => { const a = await get('cal'); return `${a.status} ${a.cliRunning}`; }, { timeout: 30_000 }).toBe('stopped false');
    await expect(cal.getByRole('button', { name: 'Start', exact: true })).toHaveAttribute('aria-disabled', 'true');

    // 12. The answer held, for the eye: the button says it, and neither the cross nor Cancel can be pressed.
    await app.evaluate(({ ipcMain }) => {
      const answers = (ipcMain as unknown as { _invokeHandlers: Map<string, (...a: unknown[]) => Promise<unknown>> })._invokeHandlers;
      const answer = answers.get('projects:locate')!;
      answers.set('projects:locate', async (...a) => { await new Promise(r => setTimeout(r, 4_000)); return answer(...a); });
    });
    await moveThere();
    await expect(dialog.getByRole('button', { name: 'Moving', exact: true })).toBeVisible({ timeout: 3_000 });
    await expect(dialog.getByRole('button', { name: 'Close', exact: true })).toHaveAttribute('aria-disabled', 'true');
    await expect(dialog.getByRole('button', { name: 'Cancel', exact: true })).toBeDisabled();
    await stepShot(page, '14-moving');
    await expect(page.locator('[data-project-moved]')).toContainText(followed({ agents: 3, programs: ['claude'] }), { timeout: 60_000 });

    // 11. Both opened again by Tars, each on its conversation, which goes on in the new folder.
    for (const who of ['ana', 'ben'] as const) {
      await expect.poll(() => launches(who).length, { timeout: 90_000, message: `${who} is opened again` }).toBe(2);
      await rests(who);
      const { argv } = launches(who)[1];
      expect(argv[argv.indexOf('--resume') + 1]).toBe(before[who].currentSessionId);
      await says(who, `ECHO second-${who}`);
      const file = path.join(home, '.claude', 'projects', dashed(now), `${before[who].currentSessionId}.jsonl`);
      await expect.poll(() => (fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : ''), { timeout: 60_000 }).toContain(`echo second-${who}`);
      expect(fs.readFileSync(file, 'utf8')).toContain('echo first');
    }
    // The one stopped by hand stays stopped.
    expect(launches('cal').length).toBe(1);
    seen.launches = ['ana', 'ben'].map(who => launches(who).map(l => l.argv.filter(a => /^--resume$|^[0-9a-f-]{36}$/.test(a))));
    await stepShot(page, '15-opened-again');
    seen.errors = errors;
    expect(errors).toEqual([]);
  } finally {
    recordValues(seen);
    await app.close().catch(() => { /* gone */ });
    await removeHome(home);
  }
});

test('an agent that runs a chat and holds the folder back is named by its chat, and stopped from its row', async () => {
  test.skip(process.platform === 'win32', 'a folder a CLI works in cannot be renamed on Windows; the units cover the rest');
  test.setTimeout(300_000);
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'dorothy-e2e-locate-chat-'));
  const real = fs.realpathSync(home);
  const [was, now] = [path.join(real, 'projects', 'atlas-demo'), path.join(real, 'code', 'Atlas Demo')];
  const dir = path.join(home, '.tars');
  for (const f of [was, path.dirname(now), dir]) fs.mkdirSync(f, { recursive: true });
  git(was, 'init', '-q', '-b', 'main');
  fs.writeFileSync(path.join(was, 'README.md'), '# atlas\n');
  git(was, 'add', '.');
  git(was, 'commit', '-q', '-m', 'first');
  const clis = writeFakeClis(home, ['claude']);
  const write = (file: string, held: unknown) => fs.writeFileSync(path.join(dir, file), JSON.stringify(held, null, 2));
  write('agents.json', [{ id: 'orion', name: 'Orion', character: 'robot', provider: 'claude', cliPath: clis.claude, status: 'idle', permissionMode: 'bypass', skills: [], createdAt: T0, lastActivity: T0, role: 'orchestrator', projectPath: was }]);
  write('projects.json', [was]);
  write('hermes-connection.json', { mode: 'local', localPort: 9, authMode: 'token' });
  write('app-settings.json', { autoStartAgentsOnLaunch: false, ollamaBaseUrl: 'http://127.0.0.1:9' });
  const errors: string[] = [];
  const seen: Record<string, unknown> = {};
  const { app, page, go } = await launch(home, 32180, errors);
  try {
    const missing = page.locator('[data-project-missing]');
    const dialog = page.getByRole('dialog', { name: 'Use this folder for atlas-demo?' });
    const row = page.getByRole('region', { name: 'Chats', exact: true }).getByRole('listitem').filter({ hasText: 'Release notes' });
    await go(projectHref(was));
    const chat = await page.evaluate(async projectPath => {
      const chats = window.electronAPI!.chat;
      const { id: chatId } = await chats.create({ projectPath, title: 'Release notes' }) as unknown as { id: string };
      return { chatId, sent: await chats.send({ chatId, text: 'HOLD notes', clientRequestId: 'e2e-hold' }) as unknown as { success: boolean; runnerId: string } };
    }, was);
    seen.sent = chat.sent;
    expect(chat.sent).toMatchObject({ success: true });
    const runner = () => page.evaluate(i => window.electronAPI!.agent.get(i) as unknown as Promise<Held>, chat.sent.runnerId);
    await expect.poll(async () => (await runner()).status, { timeout: 90_000 }).toBe('running');
    // It works from here on: said to run sooner, its CLI not up yet, and a folder that goes then would stop it from starting.
    const log = path.join(home, 'fake-cli.jsonl');
    await expect.poll(() => fs.existsSync(log) && fs.readFileSync(log, 'utf8').includes('"hold":"notes"'), { timeout: 60_000 }).toBe(true);
    await expect(row).toBeVisible({ timeout: 30_000 });
    await expect(row.getByRole('button')).toHaveCount(0);

    fs.renameSync(was, now);
    await expect(missing).toContainText('atlas-demo is missing since', { timeout: 30_000 });
    const stop = row.getByRole('button', { name: 'Stop', exact: true });
    await expect(stop).toBeEnabled({ timeout: 30_000 });
    const moveThere = async () => {
      await picks(app, now);
      await missing.getByRole('button', { name: 'Locate the folder', exact: true }).click();
      await dialog.getByRole('button', { name: 'Use this folder', exact: true }).click();
    };
    await moveThere();
    await expect(missing).toContainText('Not moved: Release notes is still working. Stop it first.', { timeout: 30_000 });
    seen.row = await words(row);
    expect(seen.row).toMatch(/working Stop$/);
    await stepShot(page, '21-a-chat-is-named');

    // Snoozed, it leaves the open chats and keeps its row here for as long as it holds the folder back.
    await page.evaluate(chatId => window.electronAPI!.chat.snooze({ chatId, until: new Date(Date.now() + 86_400_000).toISOString() }), chat.chatId);
    await expect(page.locator('[data-project-tile="Chats"]')).toContainText('1 snoozed', { timeout: 30_000 });
    await expect(stop).toBeEnabled();
    await stop.click();
    await expect.poll(async () => (await runner()).cliRunning, { timeout: 30_000 }).toBe(false);
    await expect(row).toHaveCount(0);
    await stepShot(page, '22-stopped');

    await moveThere();
    await expect(page.locator('[data-project-moved]')).toBeVisible({ timeout: 60_000 });
    seen.errors = errors;
    expect(errors).toEqual([]);
  } finally {
    recordValues(seen);
    await app.close().catch(() => { /* gone */ });
    await removeHome(home);
  }
});

test('an agent of a project inside the folder is stopped from the page, and one Tars cannot tell about only once asked', async () => {
  test.skip(process.platform === 'win32', 'a folder a CLI works in cannot be renamed on Windows; the units cover the rest');
  test.setTimeout(300_000);
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'dorothy-e2e-locate-inside-'));
  const real = fs.realpathSync(home);
  const [was, now] = [path.join(real, 'projects', 'atlas-demo'), path.join(real, 'code', 'Atlas Demo')];
  const site = path.join(was, 'site');
  const dir = path.join(home, '.tars');
  for (const f of [site, path.dirname(now), dir]) fs.mkdirSync(f, { recursive: true });
  const clis = writeFakeClis(home, ['claude']);
  // The same stand-in under a name Tars does not know: what runs in that terminal cannot be told.
  const robin = path.join(home, 'bin', 'robin');
  fs.copyFileSync(clis.claude, robin);
  fs.chmodSync(robin, 0o755);
  const agent = (o: Record<string, unknown>) => ({ character: 'robot', provider: 'claude', status: 'idle', permissionMode: 'bypass', skills: [], createdAt: T0, lastActivity: T0, role: 'worker', ...o });
  const write = (file: string, held: unknown) => fs.writeFileSync(path.join(dir, file), JSON.stringify(held, null, 2));
  write('agents.json', [agent({ id: 'dan', name: 'Dan', projectPath: was, cliPath: robin }), agent({ id: 'writer', name: 'Site Writer', projectPath: site, cliPath: clis.claude })]);
  write('projects.json', [was, site]);
  write('hermes-connection.json', { mode: 'local', localPort: 9, authMode: 'token' });
  write('app-settings.json', { autoStartAgentsOnLaunch: false, ollamaBaseUrl: 'http://127.0.0.1:9' });
  const log = path.join(home, 'fake-cli.jsonl');
  const errors: string[] = [];
  const seen: Record<string, unknown> = {};
  const { app, page, go } = await launch(home, 32181, errors);
  try {
    const missing = page.locator('[data-project-missing]');
    const dialog = page.getByRole('dialog', { name: 'Use this folder for atlas-demo?' });
    const asks = page.getByRole('dialog', { name: 'Stop Dan?' });
    const inside = page.getByRole('region', { name: 'site', exact: true });
    const dan = page.locator('[data-team-member="dan"]');
    const get = (who: string) => page.evaluate(i => window.electronAPI!.agent.get(i) as unknown as Promise<Held>, who);
    const start = (who: string, prompt: string) => page.evaluate(p => window.electronAPI!.agent.start(p), { id: who, prompt });
    const moveThere = async () => {
      await picks(app, now);
      await missing.getByRole('button', { name: 'Locate the folder', exact: true }).click();
      await dialog.getByRole('button', { name: 'Use this folder', exact: true }).click();
    };

    await go(projectHref(was));
    await start('dan', 'ECHO first');
    await start('writer', 'HOLD pricing');
    await expect.poll(async () => { const a = await get('dan'); return `${/^(idle|completed|waiting)$/.test(a.status)} ${a.cliRunning} ${!!a.currentSessionId}`; }, { timeout: 90_000 }).toBe('true true true');
    await expect.poll(() => fs.existsSync(log) && fs.readFileSync(log, 'utf8').includes('"hold":"pricing"'), { timeout: 90_000 }).toBe(true);
    await expect(dan).toBeVisible({ timeout: 60_000 });
    await expect(inside, 'with the folder there, only its own team').toHaveCount(0);

    // 17. Under the team, headed by its project's name, with its state and its Stop.
    fs.renameSync(was, now);
    await expect(missing).toContainText('atlas-demo is missing since', { timeout: 30_000 });
    await expect(inside.locator('[data-team-member="writer"]')).toContainText('working', { timeout: 30_000 });
    await moveThere();
    await expect(missing).toContainText('Not moved: Site Writer is still working. Dan may not be finished. Stop them first.', { timeout: 30_000 });
    seen.inside = await words(inside);
    expect(seen.inside).toMatch(/^site 1 Site Writer .*working Stop$/);
    await stepShot(page, '31-inside-the-folder');
    await inside.getByRole('button', { name: 'Stop', exact: true }).click();
    await expect.poll(async () => { const a = await get('writer'); return `${a.status} ${a.cliRunning}`; }, { timeout: 30_000 }).toBe('stopped false');

    // 18. One phrase, a row at rest as any other, and a Stop that asks.
    await moveThere();
    await expect(missing).toContainText('Not moved: Dan may not be finished. Stop it first.', { timeout: 30_000 });
    seen.dan = await words(dan);
    expect(seen.dan).toMatch(/ (\d+ [A-Z][a-z]{2} )?\d\d:\d\d idle Stop$/);
    await stepShot(page, '32-cannot-tell');
    await dan.getByRole('button', { name: 'Stop', exact: true }).click();
    await expect(asks).toContainText('Text left in its field may be lost.');
    await stepShot(page, '33-cannot-tell-asks');
    await asks.getByRole('button', { name: 'Cancel', exact: true }).click();
    await expect(asks).toHaveCount(0);
    expect((await get('dan')).cliRunning).toBe(true);

    // 16. The Agents page asks too, with nothing orange behind.
    await go('/agents');
    const fresh = page.getByRole('button', { name: 'New agent', exact: true, includeHidden: true });
    await expect(fresh).toHaveClass(/(^| )bg-primary( |$)/, { timeout: 60_000 });
    await page.locator('[data-agent-card="dan"]').getByRole('button', { name: 'Stop', exact: true }).click({ timeout: 60_000 });
    await expect(asks).toContainText('Text left in its field may be lost.');
    await expect(fresh).not.toHaveClass(/(^| )bg-primary( |$)/);
    await stepShot(page, '34-asks-on-agents');
    await asks.getByRole('button', { name: 'Stop', exact: true }).click();
    await expect.poll(async () => { const a = await get('dan'); return `${a.status} ${a.cliRunning}`; }, { timeout: 30_000 }).toBe('stopped false');
    await expect(fresh).toHaveClass(/(^| )bg-primary( |$)/);

    // Nobody holds it back any more: the project moves, and the one inside with it.
    await go(projectHref(was));
    await expect(missing).toContainText('atlas-demo is missing since', { timeout: 60_000 });
    await moveThere();
    await expect(page.locator('[data-project-moved]')).toBeVisible({ timeout: 60_000 });
    await expect(inside).toHaveCount(0);
    const held = JSON.parse(fs.readFileSync(path.join(dir, 'agents.json'), 'utf8')) as { agents?: Array<Record<string, string>> };
    seen.paths = Object.fromEntries((held.agents ?? held as unknown as Array<Record<string, string>>).map(a => [a.id, a.projectPath]));
    expect(seen.paths).toEqual({ dan: now, writer: path.join(now, 'site') });
    await stepShot(page, '35-moved-with-it');
    seen.errors = errors;
    expect(errors).toEqual([]);
  } finally {
    recordValues(seen);
    await app.close().catch(() => { /* gone */ });
    await removeHome(home);
  }
});

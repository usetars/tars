import { test, expect, _electron as electron, type Locator, type Page } from '@playwright/test';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { LATEST_RELEASE, WHATS_NEW_STORAGE_KEY } from '@/data/changelog';
import { launchSandboxed, listenForErrors, markWhatsNewSeen, recordValues, stepShot, removeHome } from './fixture.mjs';
import { DEV_URL, apiPort } from './ports.mjs';

/**
 * AGENTS.md in Brain, and in Tars's own folder after an upgrade (BAC-1071; frame `Brain · Agents · a project's
 * instructions file · states`). A home as 2.1.1 left it (~/.tars/CLAUDE.md a file), with an AGENTS.md of the user's
 * beside it, and five projects with an agent each: quay has an AGENTS.override.md, harbor has an AGENTS.md, orchard only a CLAUDE.md, meadow a CLAUDE.md that says `@AGENTS.md`, grove both.
 *
 * How it can fail, written before the code:
 * 1. after the start, ~/.tars/AGENTS.md is not Tars's text, or ~/.tars/CLAUDE.md does not lead to it: an agent has no
 *    rules, or 2.1.1's;
 * 2. a project's AGENTS.md has no box, or a box does not say which file it is and whose; a project with both has one;
 * 3. an AGENTS.md opens refused, or its save is refused, or said done and not written;
 * 4. a CLAUDE.md that says `@AGENTS.md` opens as that line, or a save writes the whole text over the line;
 * 5. a project with only a CLAUDE.md no longer opens or saves it, or gets an AGENTS.md;
 * 6. saving one file changes another;
 * 7. an uncaught error in the page;
 * 8. (the Audit of #1015) quay's AGENTS.override.md, which Codex and Pi read alone, has no box, or cannot be saved;
 * 9. (the same) the ~/.tars/AGENTS.md the user had before the upgrade is gone.
 * The artefact: values.json (~/.tars's two files, the boxes, each file before and after), a screenshot per step.
 */

const SPLASH = 'div.fixed.inset-0.z-\\[200\\]';
const PROJECTS: Record<string, Record<string, string>> = {
  harbor: { 'AGENTS.md': '# Harbor rules\n' },
  orchard: { 'CLAUDE.md': '# Orchard rules\n' },
  meadow: { 'AGENTS.md': '# Meadow rules\n', 'CLAUDE.md': '@AGENTS.md\n' },
  grove: { 'AGENTS.md': '# Grove rules\n', 'CLAUDE.md': '# Grove, for Claude Code\n' },
  quay: { 'AGENTS.override.md': '# Quay rules\n' },
};

function seed(home: string, newInterface: boolean): void {
  const dir = path.join(home, '.tars');
  for (const folder of [dir, path.join(home, '.claude')]) fs.mkdirSync(folder, { recursive: true });
  fs.writeFileSync(path.join(dir, 'CLAUDE.md'), 'the rules 2.1.1 wrote\n');
  fs.writeFileSync(path.join(dir, 'AGENTS.md'), 'the user\'s own\n');
  for (const [name, files] of Object.entries(PROJECTS)) {
    fs.mkdirSync(path.join(home, 'projects', name), { recursive: true });
    for (const [f, text] of Object.entries(files)) fs.writeFileSync(path.join(home, 'projects', name, f), text);
  }
  fs.writeFileSync(path.join(dir, 'agents.json'), JSON.stringify(Object.keys(PROJECTS).map(name => ({
    id: `agent-${name}`, name: `${name} dev`, character: 'robot', provider: 'claude', status: 'idle', role: 'worker',
    projectPath: path.join(home, 'projects', name), skills: [], createdAt: '2026-12-01T08:00:00.000Z', lastActivity: '2026-12-01T08:00:00.000Z',
  })), null, 2));
  fs.writeFileSync(path.join(dir, 'projects.json'), JSON.stringify(Object.keys(PROJECTS).map(n => path.join(home, 'projects', n))));
  fs.writeFileSync(path.join(dir, 'hermes-connection.json'), JSON.stringify({ mode: 'local', localPort: 9, authMode: 'token' }));
  fs.writeFileSync(path.join(dir, 'app-settings.json'), JSON.stringify({ autoStartAgentsOnLaunch: false, ollamaBaseUrl: 'http://127.0.0.1:9', newInterface }));
}

for (const newInterface of [false, true]) {
  test(`brain names, opens and saves the instructions file each project has${newInterface ? ' (new interface)' : ''}`, async () => {
    test.setTimeout(240_000);
    const home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'dorothy-e2e-agents-md-')));
    seed(home, newInterface);
    const onDisk = () => Object.fromEntries(Object.keys(PROJECTS).map(name => [name, Object.fromEntries(
      ['AGENTS.md', 'AGENTS.override.md', 'CLAUDE.md'].map(f => path.join(home, 'projects', name, f)).filter(f => fs.existsSync(f)).map(f => [path.basename(f), fs.readFileSync(f, 'utf8')]),
    )]));
    const tag = newInterface ? 'new-' : 'classic-';
    const seen: Record<string, unknown> = { newInterface, before: onDisk() };
    const errors: string[] = [];
    const app = await launchSandboxed(electron, home, {
      env: { NODE_ENV: 'development', DOROTHY_DEV_URL: DEV_URL, DOROTHY_API_PORT: apiPort(newInterface ? 31995 : 31992), DOROTHY_E2E: '1' },
    });
    try {
      const page = await app.firstWindow();
      listenForErrors(page, errors);
      await markWhatsNewSeen(page, WHATS_NEW_STORAGE_KEY, String(LATEST_RELEASE.id));
      await page.setViewportSize({ width: 1440, height: 900 });

      let scope: Page | Locator = page;
      if (!newInterface) {
        await page.goto(`${DEV_URL}/memory`, { waitUntil: 'domcontentloaded' });
        await expect(page.locator(SPLASH)).toHaveCount(0, { timeout: 90_000 });
        await page.getByRole('radio', { name: 'Agents' }).click();
      } else {
        await page.goto(`${DEV_URL}/chats`, { waitUntil: 'domcontentloaded' });
        const sidebar = page.getByRole('complementary', { name: 'Sidebar' });
        await expect(sidebar.getByRole('navigation', { name: 'Main menu' })).toBeVisible({ timeout: 90_000 });
        await expect(page.locator(SPLASH)).toHaveCount(0, { timeout: 30_000 });
        await sidebar.getByRole('button', { name: 'More' }).click();
        await page.getByRole('menu', { name: 'More' }).getByRole('menuitem', { name: 'Brain' }).click();
        scope = page.getByRole('dialog', { name: 'Brain' });
        await scope.getByRole('radio', { name: 'Agents' }).click();
      }

      // 1. Tars's own rules, over what 2.1.1 left.
      const dir = path.join(home, '.tars');
      const shipped = fs.readFileSync(path.join(process.cwd(), 'electron', 'resources', 'agent-instructions.md'), 'utf8');
      const link = fs.lstatSync(path.join(dir, 'CLAUDE.md')).isSymbolicLink() ? fs.readlinkSync(path.join(dir, 'CLAUDE.md')) : null;
      seen.tars = { agentsMdIsShipped: fs.existsSync(path.join(dir, 'AGENTS.md')) && fs.readFileSync(path.join(dir, 'AGENTS.md'), 'utf8') === shipped, claudeMdLinksTo: link,
        // 9. What was kept beside, by its text.
        kept: fs.readdirSync(dir).filter(f => f.startsWith('AGENTS.before-tars-')).map(f => fs.readFileSync(path.join(dir, f), 'utf8')) };
      recordValues(seen);
      expect.soft(seen.tars).toEqual({ agentsMdIsShipped: true, claudeMdLinksTo: process.platform === 'win32' ? link : 'AGENTS.md', kept: ['the user\'s own\n'] });
      expect.soft(fs.readFileSync(path.join(dir, 'CLAUDE.md'), 'utf8')).toBe(shipped);

      // 2. A box per file, named after it and its project.
      const canvas = page.locator('[aria-label="Agent graph"]');
      const box = (file: string, project: string) => canvas.locator('button', { hasText: new RegExp(`^${file.replaceAll('.', '\\.')}\\s*instructions · ${project}$`) });
      await expect(canvas.locator('button', { hasText: 'instructions' })).toHaveCount(7, { timeout: 60_000 });
      await expect(scope.getByText('Switching agent', { exact: true })).toHaveCount(0, { timeout: 30_000 });
      seen.boxes = (await canvas.locator('button', { hasText: 'instructions' }).allInnerTexts()).map(t => t.replace(/\s+/g, ' ')).sort();
      recordValues(seen);
      for (const [project, files] of Object.entries(PROJECTS)) for (const f of Object.keys(files)) await expect(box(f, project)).toHaveCount(1);
      await stepShot(page, `${tag}1-boxes`);

      // 3, 4, 5, 6. Opened, edited, saved: the file each box leads to, and no other.
      const want = onDisk();
      const edit = async (file: string, project: string, lands: string) => {
        await box(file, project).click();
        await scope.getByRole('button', { name: 'edit', exact: true }).click();
        const area = scope.locator('textarea');
        await expect(area).toHaveValue(want[project][lands], { timeout: 15_000 });
        const text = `${want[project][lands]}\nEdited from the ${file} box.\n`;
        await area.fill(text);
        await scope.getByRole('button', { name: 'save', exact: true }).click();
        await expect(scope.getByText('Unsaved changes', { exact: true })).toHaveCount(0);
        want[project][lands] = text;
        await expect.poll(onDisk, { timeout: 15_000 }).toEqual(want);
        await stepShot(page, `${tag}2-${project}-${file}`);
        await scope.getByRole('button', { name: 'close', exact: true }).last().click();
      };
      await edit('AGENTS.md', 'harbor', 'AGENTS.md');
      await edit('CLAUDE.md', 'orchard', 'CLAUDE.md');
      await edit('CLAUDE.md', 'meadow', 'AGENTS.md');
      await edit('CLAUDE.md', 'grove', 'CLAUDE.md');
      await edit('AGENTS.override.md', 'quay', 'AGENTS.override.md');
      seen.after = onDisk();

      // 7.
      seen.errors = errors;
      expect(errors).toEqual([]);
    } finally {
      recordValues(seen);
      await app.close().catch(() => {});
      removeHome(home);
    }
  });
}

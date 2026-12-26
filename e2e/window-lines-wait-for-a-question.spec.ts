import { test, expect, _electron as electron, type Locator, type Page } from '@playwright/test';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { execFileSync } from 'child_process';
import { pathToFileURL } from 'url';
import { launchSandboxed, listenForErrors, recordValues, removeHome, stepShot, writeNodeCli } from './fixture.mjs';
import { DEV_URL, apiPort } from './ports.mjs';

/**
 * A line Tars makes for a gesture in the window waits for the question on the agent's screen, in the real app: nothing
 * of it reaches the terminal before a person has answered, then it goes in whole. A person's own keys always go in.
 *
 * Two CLIs, each on its own dialog: codex (e2e/fake-codex.mjs, codex as measured, waiting on a command it asks to run)
 * and a stand-in of Claude Code that draws its permission dialog, which no hook reports, so that only the screen tells.
 * Everything typed into each terminal is written to a file, chunk by chunk, with its time.
 *
 * Two gestures:
 * - a second folder added to the agent, in its window (Memory, Custom Path, Add): `/add-dir <folder>`;
 * - a skill dropped on the agent's panel, on the Dashboard: `use this skill: <name>`. The list skills are dragged from
 *   has no button that opens it in this version, so the drop is given to the board's own drag handler, the function
 *   the mouse would reach.
 *
 * How it can fail, written before the code:
 * 1. anything of the line, or its Enter, reaches the terminal while the question is open, or the question goes by itself;
 * 2. the window does not say that a message waits;
 * 3. the person's "1", typed in the same terminal, does not reach the question;
 * 4. once it is answered, the line does not go in, or goes in cut, twice, with something before it, or with its Enter
 *    in the same write;
 * 5. an uncaught error in the page.
 * Red on the build before: 1, all four (the line and its Enter are typed into the question).
 * The artefact: values.json (every chunk typed, with its time, at each step) and a screenshot of each step.
 */

const SKILL = 'tidy-notes';
type Chunk = { at: number; text: string };
type Gesture = 'folder' | 'skill';

/** Codex as the other specs run it, everything typed into it written down first. */
function codexCli(home: string, typed: string): string {
  const bin = path.join(home, 'bin');
  fs.mkdirSync(bin, { recursive: true });
  return writeNodeCli(path.join(bin, process.platform === 'win32' ? 'codex.cjs' : 'codex'), [
    "const fs = require('fs');",
    `if (process.stdin.isTTY) process.stdin.on('data', d => fs.appendFileSync(${JSON.stringify(typed)}, JSON.stringify({ at: Date.now(), text: String(d) }) + '\\n'));`,
    `process.env.FAKE_CODEX_LOG = ${JSON.stringify(path.join(home, 'codex.jsonl'))};`,
    `import(${JSON.stringify(pathToFileURL(path.resolve('e2e', 'fake-codex.mjs')).href)});`,
    '',
  ].join('\n'));
}

/** Claude Code at its permission dialog, which "1" or Enter answers. */
function claudeCli(home: string, typed: string): string {
  return writeNodeCli(path.join(home, 'claude-standin.cjs'), [
    "const fs = require('fs'); const crypto = require('crypto');",
    "if (process.argv.includes('--version')) { console.log('2.1.312 (Claude Code)'); process.exit(0); }",
    "const session = crypto.randomUUID();",
    "const out = rows => process.stdout.write(rows.join('\\r\\n'));",
    "let asking = false;",
    "process.stdin.setRawMode?.(true);",
    "process.stdin.on('data', d => {",
    "  const text = String(d);",
    `  fs.appendFileSync(${JSON.stringify(typed)}, JSON.stringify({ at: Date.now(), text }) + '\\n');`,
    "  if (asking && /[1\\r]/.test(text)) { asking = false; process.stdout.write('\\x1b[2J\\x1b[H'); out(['* npm run build: allowed', '', '> ']); }",
    "});",
    "fetch(process.env.CLAUDE_MGR_API_URL + '/api/hooks/status', { method: 'POST',",
    "  headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + process.env.CLAUDE_MGR_API_TOKEN },",
    "  body: JSON.stringify({ agent_id: process.env.CLAUDE_AGENT_ID, session_id: session, status: 'idle', source: 'startup' }) }).then(() => {",
    "  asking = true;",
    "  out(['', ' Bash command', '', '   npm run build', '   Build the project', '', ' Do you want to proceed?', ' \\u276f 1. Yes',",
    "    \"   2. Yes, and don't ask again for npm run build commands\", '   3. No', '', ' Esc to cancel \\u00b7 Tab to amend']);",
    "});",
    '',
  ].join('\n'));
}

/** The second folder, added in the agent's window. */
async function addFolder(page: Page, folder: string): Promise<Locator> {
  await page.goto(`${DEV_URL}/agents`, { waitUntil: 'domcontentloaded' });
  await page.locator('[data-agent-card="w"]').getByRole('button', { name: 'open', exact: true }).click({ timeout: 60_000 });
  const agentWindow = page.getByRole('dialog');
  await expect(agentWindow.locator('.xterm-screen').first()).toBeVisible({ timeout: 60_000 });
  // The rail beside the terminal, not the choice of the same name in the window's header.
  await agentWindow.getByRole('radiogroup', { name: 'Agent rail' }).getByRole('radio', { name: 'Memory', exact: true }).click();
  const field = agentWindow.getByPlaceholder('/path/to/project...');
  await field.fill(folder);
  await field.locator('xpath=..').getByRole('button', { name: 'Add', exact: true }).click();
  return agentWindow;
}

/** The skill, dropped on the agent's panel: what the board's drag handler is given once the mouse lets it go there. */
async function dropSkill(page: Page, name: string): Promise<Locator> {
  await page.goto(`${DEV_URL}/`, { waitUntil: 'domcontentloaded' });
  const panel = page.locator('[data-agent-panel="w"]');
  await expect(panel.locator('.xterm-screen')).toBeVisible({ timeout: 60_000 });
  const dropped = await panel.evaluate((el, skillName) => {
    type Fiber = { memoizedProps?: { onDragEnd?: unknown; sensors?: unknown }; return?: Fiber | null };
    const at = Object.keys(el).find((k) => k.startsWith('__reactFiber$'));
    let fiber = at ? (el as unknown as Record<string, Fiber>)[at] : null;
    while (fiber && !(typeof fiber.memoizedProps?.onDragEnd === 'function' && fiber.memoizedProps.sensors)) fiber = fiber.return ?? null;
    if (!fiber) return false;
    (fiber.memoizedProps!.onDragEnd as (event: unknown) => void)({
      active: { id: `skill-${skillName}`, data: { current: { type: 'skill', skillName } } },
      over: { id: 'panel-w', data: { current: { type: 'terminal-panel', agentId: 'w' } } },
    });
    return true;
  }, name);
  expect(dropped, "the board's drag handler was not found").toBe(true);
  return panel;
}

const CASES: Array<{ cli: 'codex' | 'claude'; gesture: Gesture; port: number }> = [
  { cli: 'codex', gesture: 'folder', port: 31328 },
  { cli: 'codex', gesture: 'skill', port: 31329 },
  { cli: 'claude', gesture: 'folder', port: 31338 },
  { cli: 'claude', gesture: 'skill', port: 31339 },
];

for (const { cli, gesture, port } of CASES) {
  // One shell for each CLI, so that both are seen with both gestures.
  const newInterface = cli === 'claude';
  test(`${gesture === 'folder' ? 'a folder added to an agent' : 'a skill dropped on an agent'} waits for the question on its screen: ${cli}`, async () => {
    test.setTimeout(240_000);
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'dorothy-e2e-window-lines-'));
    const project = path.join(home, 'projects', 'harbor');
    const folder = path.join(home, 'projects', 'harbor-docs');
    const dir = path.join(home, '.tars');
    for (const d of [project, folder, dir, path.join(home, '.codex')]) fs.mkdirSync(d, { recursive: true });
    execFileSync('git', ['init', '-q', project]);
    const typedFile = path.join(home, 'typed.jsonl');
    const codex = cli === 'codex' ? codexCli(home, typedFile) : undefined;
    fs.writeFileSync(path.join(dir, 'agents.json'), JSON.stringify([{
      id: 'w', name: 'Harbor Worker', character: 'robot', provider: cli, status: 'idle', role: 'worker', permissionMode: 'normal',
      projectPath: project, skills: [], ...(codex ? {} : { cliPath: claudeCli(home, typedFile) }),
      createdAt: '2026-12-24T08:00:00.000Z', lastActivity: '2026-12-24T08:00:00.000Z',
    }], null, 2));
    fs.writeFileSync(path.join(dir, 'projects.json'), JSON.stringify([project]));
    fs.writeFileSync(path.join(dir, 'hermes-connection.json'), JSON.stringify({ mode: 'local', localPort: 9, authMode: 'token' }));
    fs.writeFileSync(path.join(dir, 'app-settings.json'), JSON.stringify({
      autoStartAgentsOnLaunch: false, ollamaBaseUrl: 'http://127.0.0.1:9', newInterface, ...(codex ? { cliPaths: { codex } } : {}),
    }));
    const chunks = (): Chunk[] => (fs.existsSync(typedFile) ? fs.readFileSync(typedFile, 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l) as Chunk) : []);
    const line = gesture === 'folder' ? `/add-dir ${folder}` : `use this skill: ${SKILL}`;
    const values: Record<string, unknown> = { cli, gesture, newInterface, line };
    const keep = (more: Record<string, unknown>) => { Object.assign(values, more); recordValues(values); };
    const errors: string[] = [];

    const app = await launchSandboxed(electron, home, {
      env: { NODE_ENV: 'development', DOROTHY_DEV_URL: DEV_URL, DOROTHY_API_PORT: apiPort(port), DOROTHY_E2E: '1' },
    });
    try {
      const page = await app.firstWindow();
      listenForErrors(page, errors);
      await page.setViewportSize({ width: 1440, height: 900 });
      await page.goto(`${DEV_URL}/`, { waitUntil: 'domcontentloaded' });
      await page.waitForFunction(() => !!window.electronAPI);
      /** Whether Tars sees a question on the agent's screen. */
      const asks = () => app.evaluate((_e, dist) => {
        const req = process.mainModule!.require;
        const agent = req(`${dist}/core/agent-manager.js`).agents.get('w');
        const terminal = agent?.ptyId ? req(`${dist}/core/pty-manager.js`).ptyProcesses.get(agent.ptyId) : undefined;
        return !!terminal && req(`${dist}/core/terminal-mirror.js`).dialogOnScreen(terminal) as boolean;
      }, path.resolve('electron', 'dist'));

      await page.evaluate((prompt) => window.electronAPI!.agent!.start({ id: 'w', prompt } as never), codex ? 'Please APPROVE harbor7' : '');
      await expect.poll(asks, { timeout: 60_000 }).toBe(true);
      const before = chunks().length;
      const since = () => chunks().slice(before).map((c) => c.text);

      // 1. The gesture, then three seconds: the question still stands, and nothing was typed.
      const view = gesture === 'folder' ? await addFolder(page, folder) : await dropSkill(page, SKILL);
      await page.waitForTimeout(3_000);
      keep({ whileAsked: since(), stillAsked: await asks(), errors });
      await stepShot(page, `${cli}-${gesture}-1-asked`);
      expect(since(), 'typed into the open question').toEqual([]);
      expect(await asks()).toBe(true);
      // 2. The window says that it waits.
      await expect(view.getByText('A message from you')).toBeVisible({ timeout: 10_000 });

      // 3. The person's own key answers it.
      await view.locator('.xterm-screen').first().click();
      await page.keyboard.press('1');
      await expect.poll(() => since()[0], { timeout: 10_000 }).toBe('1');
      await expect.poll(asks, { timeout: 20_000 }).toBe(false);

      // 4. Then the line, whole and once, its Enter on its own.
      await expect.poll(() => since().at(-1), { timeout: 30_000 }).toBe('\r');
      await page.waitForTimeout(3_000);
      keep({ typed: chunks().slice(before), errors });
      await stepShot(page, `${cli}-${gesture}-2-answered`);
      expect(since().join('')).toBe(`1\x1b[200~${line}\x1b[201~\r`);
      expect(since().at(-1)).toBe('\r');
      // 5.
      expect(errors).toEqual([]);
    } finally {
      await app.close();
      await removeHome(home);
    }
  });
}

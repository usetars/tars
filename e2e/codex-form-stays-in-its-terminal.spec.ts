import { test, expect, _electron as electron, type Locator } from '@playwright/test';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { execFileSync } from 'child_process';
import { pathToFileURL } from 'url';
import { launchSandboxed, listenForErrors, recordValues, removeHome, stepShot, writeNodeCli } from './fixture.mjs';
import { DEV_URL, apiPort } from './ports.mjs';

/**
 * The form codex draws before it calls a tool is answered in its terminal, in the real app: the window offers no allow,
 * and a deny, for which the form has no choice Tars types, types nothing, says so, and leaves the question standing.
 *
 * One codex agent in normal mode (e2e/fake-codex.mjs, which draws the form as measured), asked to send a message: it
 * waits on the form of that tool. Everything typed into its terminal is written to a file.
 *
 * How it can fail, written before the code:
 * 1. the panel, or the agent's window, offers allow, or a way to it (show all);
 * 2. a deny types something into the form, or the form goes;
 * 3. the window reads as if codex had been refused: the question leaves, or nothing says that nothing was typed;
 * 4. the person's own Esc, in the terminal, no longer cancels the form;
 * 5. an uncaught error in the page.
 * Red on the version before the choices were read whole (1: allow is offered).
 * The artefact: values.json (the buttons, what the window says, everything typed) and a screenshot of each step.
 */

test('a tool form is never allowed from the window, and a deny there types nothing and says so', async () => {
  test.setTimeout(240_000);
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'dorothy-e2e-codex-form-'));
  const project = path.join(home, 'projects', 'harbor');
  const dir = path.join(home, '.tars');
  const bin = path.join(home, 'bin');
  for (const d of [project, dir, bin, path.join(home, '.codex')]) fs.mkdirSync(d, { recursive: true });
  execFileSync('git', ['init', '-q', project]);
  const typedFile = path.join(home, 'typed.jsonl');
  const codex = writeNodeCli(path.join(bin, process.platform === 'win32' ? 'codex.cjs' : 'codex'), [
    "const fs = require('fs');",
    `if (process.stdin.isTTY) process.stdin.on('data', d => fs.appendFileSync(${JSON.stringify(typedFile)}, JSON.stringify(String(d)) + '\\n'));`,
    `process.env.FAKE_CODEX_LOG = ${JSON.stringify(path.join(home, 'codex.jsonl'))};`,
    `import(${JSON.stringify(pathToFileURL(path.resolve('e2e', 'fake-codex.mjs')).href)});`,
    '',
  ].join('\n'));
  fs.writeFileSync(path.join(dir, 'agents.json'), JSON.stringify([{
    id: 'w', name: 'Harbor Worker', character: 'robot', provider: 'codex', status: 'idle', role: 'worker', permissionMode: 'normal',
    projectPath: project, skills: [], createdAt: '2026-12-24T08:00:00.000Z', lastActivity: '2026-12-24T08:00:00.000Z',
  }], null, 2));
  fs.writeFileSync(path.join(dir, 'projects.json'), JSON.stringify([project]));
  fs.writeFileSync(path.join(dir, 'hermes-connection.json'), JSON.stringify({ mode: 'local', localPort: 9, authMode: 'token' }));
  fs.writeFileSync(path.join(dir, 'app-settings.json'), JSON.stringify({ autoStartAgentsOnLaunch: false, ollamaBaseUrl: 'http://127.0.0.1:9', cliPaths: { codex } }));
  const typed = (): string[] => (fs.existsSync(typedFile) ? fs.readFileSync(typedFile, 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l) as string) : []);
  const values: Record<string, unknown> = {};
  const keep = (more: Record<string, unknown>) => { Object.assign(values, more); recordValues(values); };
  const errors: string[] = [];

  const app = await launchSandboxed(electron, home, {
    env: { NODE_ENV: 'development', DOROTHY_DEV_URL: DEV_URL, DOROTHY_API_PORT: apiPort(31340), DOROTHY_E2E: '1' },
  });
  try {
    const page = await app.firstWindow();
    listenForErrors(page, errors);
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.goto(`${DEV_URL}/`, { waitUntil: 'domcontentloaded' });
    await page.waitForFunction(() => !!window.electronAPI);
    const held = () => page.evaluate(async () => ((await window.electronAPI!.agent!.get('w')) as { permissionAsk?: { withheld?: boolean; answerVia?: string } } | null)?.permissionAsk ?? null);
    await page.evaluate(() => window.electronAPI!.agent!.start({ id: 'w', prompt: 'Please SEND other hello from the harbor' } as never));
    await expect.poll(held, { timeout: 60_000 }).toMatchObject({ answerVia: 'typed', withheld: true });
    const before = typed().length;
    const since = () => typed().slice(before);

    /** 1 to 3, where the question is shown: no allow, then a deny that types nothing and says so. */
    const refused = async (ask: Locator, where: string) => {
      await expect(ask).toBeVisible({ timeout: 30_000 });
      const buttons = (await ask.getByRole('button').allInnerTexts()).map((b) => b.trim().toLowerCase());
      keep({ [`${where}Buttons`]: buttons });
      expect(buttons).toContain('deny');
      expect(buttons).not.toContain('allow');
      expect(buttons).not.toContain('show all');
      await ask.getByRole('button', { name: 'deny', exact: true }).click();
      await ask.getByRole('button', { name: 'deny', exact: true }).click();
      await expect(ask.locator('[data-ask-said]')).toContainText('Tars would type nothing', { timeout: 10_000 });
      await page.waitForTimeout(3_000);
      keep({ [`${where}Says`]: await ask.locator('[data-ask-said]').innerText(), [`${where}Typed`]: since(), [`${where}Held`]: await held() });
      await stepShot(page, `${where}-denied`);
      expect(since(), 'typed into the form').toEqual([]);
      expect(await held()).toMatchObject({ answerVia: 'typed', withheld: true });
    };
    await refused(page.locator('[data-permission-ask="w"]').first(), 'panel');
    await page.goto(`${DEV_URL}/agents`, { waitUntil: 'domcontentloaded' });
    await page.locator('[data-agent-card="w"]').getByRole('button', { name: 'open', exact: true }).click({ timeout: 60_000 });
    const agentWindow = page.getByRole('dialog');
    await refused(agentWindow.locator('[data-permission-ask="w"]').first(), 'window');

    // 4. Its terminal answers it: the form's own Esc.
    await app.evaluate((_e, dist) => {
      const req = process.mainModule!.require;
      const { ptyProcesses, writeHumanInput } = req(`${dist}/core/pty-manager.js`);
      writeHumanInput(ptyProcesses.get(req(`${dist}/core/agent-manager.js`).agents.get('w').ptyId), '\x1b');
    }, path.resolve('electron', 'dist'));
    await expect.poll(held, { timeout: 30_000 }).toBeNull();
    keep({ typed: since(), errors });
    expect(since()).toEqual(['\x1b']);
    // 5.
    expect(errors).toEqual([]);
  } finally {
    await app.close();
    await removeHome(home);
  }
});

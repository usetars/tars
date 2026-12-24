// E2E: why "Create and start" is greyed is always the true reason, and what was written stays while the programs are looked
// at (3.0.0; frames 18.51 and 18.53). The real app on a sandbox HOME, with stand-ins of the programs: no real program,
// account or sign-in file is touched.
//
// How it can fail, written before the code:
// 1. With no program at all, New agent or New team does not say that none is installed, or lets the button be pressed.
// 2. With Codex alone, or Claude Code alone, there and signed out, it says that none is installed, or says nothing.
// 3. With OpenCode there, whose sign-in Tars cannot read, and Codex signed out, it says that something is missing, or the
//    button is greyed.
// 4. "Your agents" does not open the list of the programs.
// 5. The name, the task or the team's first task is gone when the form is opened again; or the sentence is still there
//    once Codex is signed in.
// 6. What was kept comes back once more, after the form was closed.
// 7. Codex is signed in while the form is open, and the form still says that nothing is signed in.
// Its artefact: values.json (what each form said, and what it held after) and one picture per form.
// One command: npx playwright test e2e/what-is-missing.spec.ts
import { test, expect, _electron as electron } from '@playwright/test';
import fs from 'node:fs';
import path from 'node:path';
import { launchSandboxed, listenForErrors, recordValues, removeHome, splashGone, stepShot, writeNodeCli } from './fixture.mjs';
import { computer, onPath, seed } from './first-start-home';
import { DEV_URL, apiPort } from './ports.mjs';

const NONE = 'No agent program is installed';
const SIGNED_OUT = 'No agent program is signed in';
const NAME = 'Billing Notes';
const TASK = 'Write the credit note guide from docs/billing.md';

/** A codex signed out, until the file `signed-in` is beside it. */
const codexOut = (bin: string) => writeNodeCli(path.join(bin, 'codex-out'), `
const fs = require('fs');
const args = process.argv.slice(2);
if (args.includes('--version')) { console.log('codex-cli 0.163.0'); process.exit(0); }
if (args[0] === 'login' && args[1] === 'status') {
  const signedIn = fs.existsSync(${JSON.stringify(path.join(bin, 'signed-in'))});
  console.log(signedIn ? 'Logged in using ChatGPT' : 'Not logged in');
  process.exit(signedIn ? 0 : 1);
}
setInterval(() => {}, 60000);
`);

const CASES: Array<{ name: string; there: (bin: string, claude: string) => Record<string, string>; says: string | null }> = [
  { name: 'none', there: () => ({}), says: NONE },
  { name: 'claude-signed-out', there: (_, claude) => ({ claude }), says: SIGNED_OUT },
  { name: 'codex-signed-out', there: bin => ({ codex: codexOut(bin) }), says: SIGNED_OUT },
  { name: 'opencode-unknown', there: bin => ({ codex: codexOut(bin), opencode: onPath(bin, 'opencode', '2.6.7') }), says: null },
];

for (const { name, there, says } of CASES) {
  test(`${name}: the form says ${says ?? 'nothing is missing'}`, async () => {
    test.setTimeout(5 * 60_000);
    const { home, bin } = seed(`missing-${name}`, () => {}, ['shop'], { signedIn: false });
    const file = path.join(home, '.tars', 'app-settings.json');
    const kept = JSON.parse(fs.readFileSync(file, 'utf8')) as { cliPaths: Record<string, string> };
    const paths = there(bin, kept.cliPaths.claude);
    fs.writeFileSync(file, JSON.stringify({ ...kept, cliPaths: paths, defaultProjectPath: path.join(home, 'work', 'shop') }, null, 2));
    const values: Record<string, unknown> = {};
    const errors: string[] = [];
    const app = await launchSandboxed(electron, home, {
      env: { NODE_ENV: 'development', DOROTHY_DEV_URL: DEV_URL, DOROTHY_API_PORT: apiPort(32073), DOROTHY_E2E: '1' },
    });
    try {
      const page = await app.firstWindow();
      listenForErrors(page, errors);
      await computer(app, { paths });
      await page.goto(`${DEV_URL}/agents`, { waitUntil: 'domcontentloaded' });
      await splashGone(page);
      const open = async (title: 'New agent' | 'New team') => {
        await page.getByRole('button', { name: title, exact: true }).click({ timeout: 60_000 });
        const dialog = page.getByRole('dialog').filter({ has: page.getByRole('heading', { name: title, exact: true }) });
        const reason = dialog.getByRole('status').filter({ hasText: 'No agent program' });
        return {
          dialog, reason,
          programs: dialog.getByRole('button', { name: 'Your agents', exact: true }),
          send: dialog.getByRole('button', { name: title === 'New agent' ? 'Create and start' : /^Deploy \d+ agents$/ }),
          name: dialog.getByRole('textbox', { name: 'Agent name' }),
          task: dialog.getByPlaceholder('Describe what you want done.'),
          brief: dialog.getByPlaceholder('What should this team ship?'),
        };
      };
      const close = async () => {
        await page.getByRole('dialog').getByRole('button', { name: 'Cancel', exact: true }).click();
        await expect(page.getByRole('dialog')).toHaveCount(0);
      };

      // 1, 2, 3.
      for (const title of ['New agent', 'New team'] as const) {
        const form = await open(title);
        if (says) {
          await expect.soft(form.reason, title).toHaveText(says, { timeout: 30_000 });
          await expect.soft(form.programs, title).toBeVisible();
          await expect.soft(form.send, title).toBeDisabled();
        } else {
          await expect.soft(form.send, title).toBeEnabled({ timeout: 30_000 });
          await expect.soft(form.reason, title).toHaveCount(0);
          await expect.soft(form.programs, title).toHaveCount(0);
        }
        values[title] = await form.dialog.innerText();
        recordValues(values);
        await stepShot(page, `${name}-${title === 'New agent' ? 'agent' : 'team'}`);
        await close();
      }

      if (name === 'codex-signed-out') {
        // 4. Each form leads to the list, and is left with something written in it.
        const list = page.getByRole('region', { name: 'Agents', exact: true });
        const codex = list.locator('[data-agent="codex"] [data-agent-state]');
        const askCodex = () => page.evaluate(() => (
          (window as unknown as { electronAPI: { programs: { refresh(id: string): Promise<unknown> } } }).electronAPI.programs.refresh('codex')
        ));
        const back = async () => {
          await list.getByRole('button', { name: 'Back', exact: true }).click();
          await page.getByRole('region', { name: 'Setup assistant', exact: true }).getByRole('button', { name: 'Close', exact: true }).click();
        };
        const team = await open('New team');
        await team.brief.fill(TASK);
        await team.programs.click();
        await expect(codex).toHaveText('not signed in', { timeout: 60_000 });
        await stepShot(page, 'codex-signed-out-programs');
        await back();
        const teamAgain = await open('New team');
        values.brief = await teamAgain.brief.inputValue();
        expect.soft(values.brief, 'the first task of the team').toBe(TASK);
        await close();

        // 5. The same for an agent, Codex being signed in meanwhile.
        const agent = await open('New agent');
        await agent.name.fill(NAME);
        await agent.task.fill(TASK);
        await agent.programs.click();
        await expect(codex).toHaveText('not signed in', { timeout: 60_000 });
        fs.writeFileSync(path.join(bin, 'signed-in'), '');
        await askCodex();
        await expect(codex).toHaveText('ready · 0.163.0', { timeout: 30_000 });
        await back();
        const agentAgain = await open('New agent');
        values.kept = { name: await agentAgain.name.inputValue(), task: await agentAgain.task.inputValue() };
        expect.soft(values.kept, 'what was written').toEqual({ name: NAME, task: TASK });
        await expect.soft(agentAgain.send).toBeEnabled({ timeout: 30_000 });
        await expect.soft(agentAgain.reason).toHaveCount(0);
        await stepShot(page, 'codex-signed-in-kept');
        await close();

        // 6.
        const next = await open('New agent');
        values.next = { name: await next.name.inputValue(), task: await next.task.inputValue() };
        expect.soft(values.next, 'the next one').toEqual({ name: '', task: '' });
        await close();

        // 7.
        fs.rmSync(path.join(bin, 'signed-in'));
        await askCodex();
        const last = await open('New agent');
        await expect(last.reason).toHaveText(SIGNED_OUT, { timeout: 30_000 });
        await last.task.fill(TASK);
        fs.writeFileSync(path.join(bin, 'signed-in'), '');
        await askCodex();
        await expect.soft(last.reason).toHaveCount(0, { timeout: 30_000 });
        await expect.soft(last.send).toBeEnabled();
        expect.soft(await last.task.inputValue(), 'the task, the form being still open').toBe(TASK);
        await close();
      }
      values.errors = errors;
      recordValues(values);
      expect(errors).toEqual([]);
    } finally {
      await app.close();
      await removeHome(home);
    }
  });
}

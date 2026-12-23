// E2E: each program says itself whether it is signed in (3.0.0): the setup assistant's list, read from the real main
// process, which asks stand-ins of the programs. No real program, account or sign-in file is touched.
//
// How it can fail (the spec was written after the code, and has never been run yet):
// 1. Codex, Antigravity or Pi, signed in, is said "installed" alone, as one Tars cannot ask; or signed out, it is said
//    anything but "not signed in".
// 2. A program with no way to say it (OpenCode here) is said signed out, or ready.
// 3. The list waits for the slowest program: one that never answers holds back the others, or Continue.
// 4. A sign-in made while the page is open, a key set or cleared, is not seen without a reload.
// 5. A word of the account reaches the window: an address, a piece of a key.
// 6. A stand-in is run with something else than its version or its one question.
// Its artefact: values.json (each list the window was given, each question asked) and one picture per state. Expected red
// on the parent 13f791ef2d: electronAPI has no `programs`, and the codex row says "installed · 0.163.0".
// One command: npx playwright test e2e/program-sign-ins.spec.ts
import { test, expect, _electron as electron, type Page } from '@playwright/test';
import fs from 'node:fs';
import path from 'node:path';
import { launchSandboxed, recordValues, writeNodeCli } from './fixture.mjs';
import { computer, seed } from './first-start-home';
import { DEV_URL, apiPort } from './ports.mjs';
import type { ProgramSignIn } from '../src/types/electron';

const ADDRESS = 'new.user@example.com';

/** Its version, then what `says` (a file, read at each question) holds: the words and the exit code, or nothing at all. */
function program(bin: string, name: string, version: string): string {
  return writeNodeCli(path.join(bin, name), `
const fs = require('fs');
const args = process.argv.slice(2);
if (args.includes('--version')) { console.log(${JSON.stringify(version)}); process.exit(0); }
fs.appendFileSync(${JSON.stringify(path.join(bin, 'questions.jsonl'))}, JSON.stringify([${JSON.stringify(name)}, ...args]) + '\\n');
const { out, code } = JSON.parse(fs.readFileSync(${JSON.stringify(path.join(bin, `${name}.says`))}, 'utf8'));
if (out === undefined) setInterval(() => {}, 60000);
else { console.log(out); process.exit(code || 0); }
`);
}

test('each program says whether it is signed in, and the list follows it', async () => {
  test.setTimeout(6 * 60_000);
  const { home, bin } = seed('sign-ins', () => {}, [], { signedIn: false });
  const says = (name: string, out?: string, code = 0) => fs.writeFileSync(path.join(bin, `${name}.says`), JSON.stringify({ out, code }));
  const settingsFile = path.join(home, '.tars', 'app-settings.json');
  const settings = JSON.parse(fs.readFileSync(settingsFile, 'utf8')) as { cliPaths: Record<string, string> };
  const paths = {
    ...settings.cliPaths,
    codex: program(bin, 'codex', 'codex-cli 0.163.0'), antigravity: program(bin, 'agy', '1.6.3'), pi: program(bin, 'pi', '1.11.0'),
    opencode: program(bin, 'opencode', '2.6.7'),
  };
  fs.writeFileSync(settingsFile, JSON.stringify({ ...settings, cliPaths: paths }, null, 2));
  fs.mkdirSync(path.join(home, '.pi', 'agent'), { recursive: true });
  fs.writeFileSync(path.join(home, '.pi', 'agent', 'settings.json'), JSON.stringify({ defaultProvider: 'openai' }));
  says('codex', 'Not logged in', 1);
  says('agy', `Signed in as ${ADDRESS}`);
  says('pi');
  const questions = () => fs.readFileSync(path.join(bin, 'questions.jsonl'), 'utf8').trim().split('\n').map(l => JSON.parse(l) as string[]);

  const values: Record<string, unknown> = {};
  const app = await launchSandboxed(electron, home, {
    newTars: true,
    env: { NODE_ENV: 'development', DOROTHY_DEV_URL: DEV_URL, DOROTHY_API_PORT: apiPort(32067), DOROTHY_E2E: '1' },
  });
  try {
    const page: Page = await app.firstWindow();
    await computer(app, { paths });
    await page.reload({ waitUntil: 'domcontentloaded' });
    const agents = page.getByRole('region', { name: 'Agents', exact: true });
    const state = (id: string) => agents.locator(`[data-agent="${id}"] [data-agent-state]`);
    const list = (refresh?: string) => page.evaluate(id => {
      const { programs } = (window as unknown as { electronAPI: { programs: { signIns(): Promise<unknown>; refresh(id: string): Promise<unknown> } } }).electronAPI;
      return id ? programs.refresh(id) : programs.signIns();
    }, refresh) as Promise<ProgramSignIn[]>;
    const shot = (name: string) => page.screenshot({ path: test.info().outputPath(`${name}.png`) });
    await page.getByRole('button', { name: 'Start' }).click({ timeout: 300_000 });

    // 1, 2. Pi never answers: it is not known.
    await expect(state('antigravity')).toHaveText('ready · 1.6.3', { timeout: 60_000 });
    await expect(state('codex')).toHaveText('not signed in');
    await expect(state('claude')).toHaveText('not signed in');
    await expect(state('opencode')).toHaveText('installed · 2.6.7');
    await expect(state('pi')).toHaveText('installed · 1.11.0', { timeout: 60_000 });
    await expect(agents.getByRole('button', { name: 'Continue' })).toBeEnabled();
    await shot('pi-does-not-answer');
    values.first = await list();
    expect((values.first as ProgramSignIn[]).filter(p => p.state !== 'not-installed')).toEqual([
      { id: 'claude', state: 'not-signed-in', version: '2.1.345' },
      { id: 'codex', state: 'not-signed-in', version: '0.163.0' },
      { id: 'antigravity', state: 'ready', version: '1.6.3', by: 'account' },
      { id: 'opencode', state: 'unknown', version: '2.6.7' },
      { id: 'pi', state: 'unknown', version: '1.11.0' },
      // Linked by the seed to a port nobody listens on, and not on this computer.
      { id: 'hermes', state: 'unknown', version: null, noAnswer: true },
    ]);

    // 3. All of them asked again: the change of one is seen while Pi is still waited for.
    says('agy', 'Not signed in', 1);
    await page.evaluate(() => {
      const w = window as unknown as { allAnswered: boolean; electronAPI: { programs: { refresh(): Promise<unknown> } } };
      w.allAnswered = false;
      void w.electronAPI.programs.refresh().then(() => { w.allAnswered = true; });
    });
    const allAnswered = () => page.evaluate(() => (window as unknown as { allAnswered: boolean }).allAnswered);
    await expect(state('antigravity')).toHaveText('not signed in', { timeout: 15_000 });
    values.piStillWaitedFor = !(await allAnswered());
    expect(values.piStillWaitedFor).toBe(true);
    await expect.poll(allAnswered, { timeout: 40_000 }).toBe(true);
    says('agy', `Signed in as ${ADDRESS}`);
    await list('antigravity');

    // 4. Signed in in a terminal, with the page open; then the key, set and cleared.
    says('codex', `Logged in using ChatGPT (${ADDRESS})`);
    values.signedIn = (await list('codex')).find(p => p.id === 'codex');
    expect(values.signedIn).toEqual({ id: 'codex', state: 'ready', version: '0.163.0', by: 'account' });
    await expect(state('codex')).toHaveText('ready · 0.163.0');
    says('codex', 'Not logged in', 1);
    await list('codex');
    await expect(state('codex')).toHaveText('not signed in');
    await agents.locator('[data-agent="codex"]').getByRole('button', { name: 'Sign in' }).click();
    await agents.getByLabel('Codex API key').fill('not-a-real-key');
    await agents.getByRole('button', { name: 'Save' }).click();
    await expect(agents.locator('[data-program-step]').nth(1)).toHaveAttribute('data-mark', 'done', { timeout: 30_000 });
    await agents.getByRole('button', { name: 'All agents' }).click();
    await expect(state('codex')).toHaveText('ready · 0.163.0 · key set');
    await shot('codex-key');
    await page.evaluate(() => (window as unknown as { electronAPI: { cliKeys: { set(id: string, patch: object): Promise<unknown> } } }).electronAPI.cliKeys.set('codex', { key: null }));
    await expect(state('codex')).toHaveText('not signed in', { timeout: 30_000 });

    // 1. Pi, once it answers.
    says('pi', '{"status":"ready","provider":"openai","authType":"api_key"}');
    await list('pi');
    await expect(state('pi')).toHaveText('ready · 1.11.0 · key set');
    values.last = await list();
    await shot('all-answered');

    // 5.
    expect(JSON.stringify(values)).not.toMatch(/example\.com|not-a-real-key/);
    await expect(page.locator('body')).not.toContainText(ADDRESS);
    // 6.
    values.questions = questions();
    expect([...new Set(questions().map(q => q.join(' ')))].sort()).toEqual([
      'agy login --status', 'codex login status', 'pi auth check --provider openai --json --no-refresh',
    ]);
  } finally {
    recordValues(values);
    await app.close().catch(() => {});
  }
});

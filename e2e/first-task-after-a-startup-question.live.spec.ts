// Opt-in live E2E: E2E_LIVE=1 E2E_CLAUDE=<a claude> npx playwright test e2e/first-task-after-a-startup-question.live.spec.ts
//
// The twin of first-task-after-a-startup-question.spec.ts on the real Claude Code, whose question it is: in a home it
// never saw, it asks "Adding a new directory" about each folder handed with --add-dir that its ~/.claude.json does
// not trust, before its session. No account: an invented key against the fake Messages API.
// Two workers, started from the window with no task, then each handed one by its orchestrator (run-task):
// 1. `fresh`, handed Tars's own folder alone: nothing is asked. Red before the fix: ~/.tars is asked about.
// 2. `asked`, with a secondary project: the question is answered in its panel, with an arrow and Enter.
// Asserted for both: the task reaches the model. Red before the fix: neither task ever does.
// Its artefact: values.json (the screens, the requests), screenshots, main.log.
import { test, expect, _electron as electron } from '@playwright/test';
import type { ElectronApplication } from '@playwright/test';
import { spawn } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { launchSandboxed, markWhatsNewSeen, recordValues, removeHome, stepShot } from './fixture.mjs';
import { DEV_URL, PORT_OFFSET, apiPort } from './ports.mjs';
import { LATEST_RELEASE, WHATS_NEW_STORAGE_KEY } from '@/data/changelog';

const KEY = `sk-ant-api03-e2e-live-${'0'.repeat(80)}-AAAAAAAA`;
const CLAUDE = process.env.E2E_CLAUDE ?? '';
/** Claude Code's question on the screen, and the option its mark is on. */
const QUESTION = /Adding a new directory/i;
const MARKED_YES = /^\s*[❯>]\s.*\byes\b/im;

type Agent = { id: string; currentSessionId?: string };
type Api = { electronAPI: { agent: { start(p: { id: string; prompt: string }): Promise<unknown>; list(): Promise<Agent[]> } } };

for (const newInterface of [false, true]) {
  test(`the real claude takes its first task after the question it asked at its start (${newInterface ? 'new' : 'classic'} interface)`, async () => {
    test.skip(process.env.E2E_LIVE !== '1' || !CLAUDE, 'live: E2E_LIVE=1 and E2E_CLAUDE');
    test.setTimeout(6 * 60_000);
    const OUT = test.info().outputPath();
    fs.mkdirSync(OUT, { recursive: true });
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'tars-first-task-'));
    const project = path.join(home, 'projects', 'demo');
    const other = path.join(home, 'projects', 'other');
    for (const dir of [path.join(home, '.claude'), path.join(home, '.tars'), project, other]) fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(home, '.claude', 'settings.json'), JSON.stringify({ skipDangerousModePermissionPrompt: true }));
    // Past its first run and its key accepted, and nothing trusted: the folders are Tars's to settle, or the person's.
    fs.writeFileSync(path.join(home, '.claude.json'), JSON.stringify({
      numStartups: 5, installMethod: 'npm', autoUpdates: false, hasCompletedOnboarding: true, bypassPermissionsModeAccepted: true,
      lastOnboardingVersion: '2.1.347', lastReleaseNotesSeen: '2.1.347', customApiKeyResponses: { approved: [KEY.slice(-20)], rejected: [] }, projects: {},
    }));
    const agent = (id: string, name: string, role: string, over: Record<string, unknown> = {}) => ({
      id, name, character: 'robot', provider: 'claude', status: 'idle', role, projectPath: project, skills: [], output: [],
      permissionMode: 'bypass', cliPath: CLAUDE, lastActivity: new Date().toISOString(), ...over,
    });
    fs.writeFileSync(path.join(home, '.tars', 'agents.json'), JSON.stringify([
      agent('lead', 'Lead', 'orchestrator'), agent('fresh', 'Fresh', 'worker'), agent('asked', 'Asked', 'worker', { secondaryProjectPath: other }),
    ], null, 2));
    fs.writeFileSync(path.join(home, '.tars', 'projects.json'), JSON.stringify([project]));
    fs.writeFileSync(path.join(home, '.tars', 'app-settings.json'), JSON.stringify({ autoStartAgentsOnLaunch: false, ollamaBaseUrl: 'http://127.0.0.1:9', cliPaths: { claude: CLAUDE }, newInterface }));

    const port = apiPort(newInterface ? 31668 : 31667);
    const stubPort = (newInterface ? 31983 : 31982) + PORT_OFFSET;
    const FAKE_LOG = path.join(OUT, 'fake.log');
    const stub = spawn(process.execPath, [path.resolve('e2e', 'live', 'fake-messages-api.mjs')], {
      env: { PATH: process.env.PATH, FAKE_PORT: String(stubPort), FAKE_LOG }, stdio: 'ignore',
    });
    process.once('exit', () => stub.kill());
    const reached = (words: string) => fs.existsSync(FAKE_LOG) && fs.readFileSync(FAKE_LOG, 'utf8').includes(words);
    const seen: Record<string, unknown> = { newInterface, claude: CLAUDE };
    let app: ElectronApplication | undefined;
    try {
      app = await launchSandboxed(electron, home, {
        env: {
          NODE_ENV: 'development', DOROTHY_DEV_URL: DEV_URL, DOROTHY_API_PORT: port, DOROTHY_E2E: '1',
          ANTHROPIC_BASE_URL: `http://127.0.0.1:${stubPort}`, ANTHROPIC_API_KEY: KEY,
          CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1', DISABLE_AUTOUPDATER: '1', DISABLE_TELEMETRY: '1', DISABLE_ERROR_REPORTING: '1',
        },
      });
      const mainLog = path.join(OUT, 'main.log');
      app.process().stdout?.on('data', (d: Buffer) => fs.appendFileSync(mainLog, d));
      app.process().stderr?.on('data', (d: Buffer) => fs.appendFileSync(mainLog, d));
      const page = await app.firstWindow();
      await page.setViewportSize({ width: 1600, height: 1000 }).catch(() => {});
      await markWhatsNewSeen(page, WHATS_NEW_STORAGE_KEY, String(LATEST_RELEASE.id));
      await page.goto(`${DEV_URL}/`, { waitUntil: 'domcontentloaded' });
      await page.waitForFunction(() => !!(window as unknown as Partial<Api>).electronAPI, null, { timeout: 120_000 });
      const token = await app.evaluate((_e, { dist }) => {
        const req = process.mainModule!.require;
        return req(`${dist}/core/agent-tokens.js`).mintAgentToken('lead') as string;
      }, { dist: path.resolve('electron', 'dist') });
      const registered = async (id: string) => !!(await page.evaluate(() => (window as unknown as Api).electronAPI.agent.list())).find((a) => a.id === id)?.currentSessionId;
      const screen = async (id: string) => (await page.locator(`[data-agent-panel="${id}"] .xterm-rows`).innerText().catch(() => '')).replace(/ /g, ' ');

      for (const id of ['fresh', 'asked']) {
        await page.evaluate((who) => { void (window as unknown as Api).electronAPI.agent.start({ id: who, prompt: '' }); }, id);
        const questions: string[] = [];
        for (const end = Date.now() + 60_000; Date.now() < end && !(await registered(id));) {
          if (QUESTION.test(await screen(id))) {
            await page.waitForTimeout(600);
            questions.push(await screen(id));
            await stepShot(page, `${id}-question-${questions.length}-${newInterface ? 'new' : 'classic'}`);
            await page.locator(`[data-agent-panel="${id}"] .xterm-screen`).click();
            // As a person answers: an arrow at least, the mark on yes, Enter.
            for (let i = 0; i < 6; i++) {
              await page.keyboard.press(i % 2 ? 'ArrowUp' : 'ArrowDown');
              await page.waitForTimeout(400);
              if (MARKED_YES.test(await screen(id))) break;
            }
            await page.keyboard.press('Enter');
            await page.waitForTimeout(1_500);
          }
          await page.waitForTimeout(250);
        }
        const up = await registered(id);
        const task = `LINES 1 ${id}-first-task`;
        const handed = await fetch(`http://127.0.0.1:${port}/api/agents/${id}/run-task`, {
          method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` }, body: JSON.stringify({ task, answer: 'started' }),
          signal: AbortSignal.timeout(60_000),
        }).then((r) => r.json(), (err: Error) => ({ error: err.message }));
        const arrived = await expect.poll(() => reached(`${id}-first-task`), { timeout: 40_000 }).toBe(true).then(() => true, () => false);
        await stepShot(page, `${id}-after-its-task-${newInterface ? 'new' : 'classic'}`);
        seen[id] = { questions, up, handed, arrived, screen: await screen(id) };
        expect.soft(up, `${id}: its session started`).toBe(true);
        if (id === 'fresh') expect.soft(questions, 'claude asks about a folder Tars itself hands it').toEqual([]);
        else expect.soft(questions.length, 'claude asks about the secondary project').toBeGreaterThanOrEqual(1);
        expect.soft(arrived, `${id}: its first task reached the model`).toBe(true);
      }
    } finally {
      recordValues(seen);
      await app?.close().catch(() => undefined);
      stub.kill();
      await removeHome(home);
    }
  });
}

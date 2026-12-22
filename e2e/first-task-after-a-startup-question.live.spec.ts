// Opt-in live E2E: E2E_LIVE=1 E2E_CLAUDE=<a claude> npx playwright test e2e/first-task-after-a-startup-question.live.spec.ts
//
// The twin of first-task-after-a-startup-question.spec.ts on the real Claude Code, whose question it is: in a home it
// never saw, it asks "Adding a new directory" about each folder handed with --add-dir that its ~/.claude.json does
// not trust, before its session. No account: an invented key against the fake Messages API.
// Four workers, started from the window, then each handed a task by its orchestrator (run-task):
// 1. `fresh`, handed Tars's own folder alone: nothing is asked. Red before the fix: ~/.tars is asked about.
// 2. `asked`, with a secondary project: the question is answered in its panel, with an arrow and Enter.
// 3. `back`, the same, which had a first turn: Tars quits and starts again, its conversation is resumed, and the
//    question is asked and answered again (its answer holds for one session).
// 4. `words`, whose person types at the question, sends it (refused), then answers. Claude Code says it keeps that
//    text: the task waits while it is in the field, and once it is sent, it reaches the model without the task, then
//    the task does. Red when the Enter that answered is taken to have emptied the field.
// Asserted for each: the task reaches the model. Red before the fix: none ever does.
// Its artefact: values.json (the screens, the field as Tars has it after each step), screenshots, main.log.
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
    test.setTimeout(10 * 60_000);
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
      agent('back', 'Back', 'worker', { secondaryProjectPath: other }),
      agent('words', 'Words', 'worker', { secondaryProjectPath: other }),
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
    const dist = path.resolve('electron', 'dist');
    /** The app on this home, its window ready: opened twice, the second time as after a quit. */
    const open = async () => {
      const opened = await launchSandboxed(electron, home, {
        env: {
          NODE_ENV: 'development', DOROTHY_DEV_URL: DEV_URL, DOROTHY_API_PORT: port, DOROTHY_E2E: '1',
          ANTHROPIC_BASE_URL: `http://127.0.0.1:${stubPort}`, ANTHROPIC_API_KEY: KEY,
          CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1', DISABLE_AUTOUPDATER: '1', DISABLE_TELEMETRY: '1', DISABLE_ERROR_REPORTING: '1',
        },
      });
      app = opened;
      const mainLog = path.join(OUT, 'main.log');
      opened.process().stdout?.on('data', (d: Buffer) => fs.appendFileSync(mainLog, d));
      opened.process().stderr?.on('data', (d: Buffer) => fs.appendFileSync(mainLog, d));
      const page = await opened.firstWindow();
      await page.setViewportSize({ width: 1600, height: 1000 }).catch(() => {});
      await markWhatsNewSeen(page, WHATS_NEW_STORAGE_KEY, String(LATEST_RELEASE.id));
      await page.goto(`${DEV_URL}/`, { waitUntil: 'domcontentloaded' });
      await page.waitForFunction(() => !!(window as unknown as Partial<Api>).electronAPI, null, { timeout: 120_000 });
      const token = await opened.evaluate((_e, { dist }) => {
        const req = process.mainModule!.require;
        return req(`${dist}/core/agent-tokens.js`).mintAgentToken('lead') as string;
      }, { dist });
      const screen = async (id: string) => (await page.locator(`[data-agent-panel="${id}"] .xterm-rows`).innerText().catch(() => '')).replace(/\u00a0/g, ' ');
      const registered = async (id: string) => !!(await page.evaluate(() => (window as unknown as Api).electronAPI.agent.list())).find((a) => a.id === id)?.currentSessionId;
      const fields: Array<{ after: string; draft: unknown }> = [];
      /** The field as Tars has it. */
      const field = async (id: string, after: string) => {
        const draft = await opened.evaluate((_e, { dist, id }) => {
          const req = process.mainModule!.require;
          const { ptyProcesses, draftOf } = req(`${dist}/core/pty-manager.js`);
          const terminal = ptyProcesses.get(req(`${dist}/core/agent-manager.js`).agents.get(id)?.ptyId);
          return terminal ? draftOf(terminal) as unknown : null;
        }, { dist, id });
        fields.push({ after, draft });
      };
      /** Started from the window, its questions answered as a person does until its session is up: what each showed. */
      const startAndAnswer = async (id: string, prompt = '', words = ''): Promise<string[]> => {
        await page.evaluate((p) => { void (window as unknown as Api).electronAPI.agent.start(p); }, { id, prompt });
        const questions: string[] = [];
        for (const end = Date.now() + 60_000; Date.now() < end && !(await registered(id));) {
          if (QUESTION.test(await screen(id))) {
            await page.waitForTimeout(600);
            questions.push(await screen(id));
            await stepShot(page, `${id}-question-${questions.length}-${newInterface ? 'new' : 'classic'}`);
            await page.locator(`[data-agent-panel="${id}"] .xterm-screen`).click();
            await field(id, 'the question shown');
            if (words && questions.length === 1) {
              await page.keyboard.type(words, { delay: 20 });
              await page.keyboard.press('Enter');
              await page.waitForTimeout(600);
              questions.push(await screen(id));
              await field(id, 'words typed at the question, and sent');
            }
            // An arrow at least, the mark on yes, Enter.
            for (let i = 0; i < 6; i++) {
              await page.keyboard.press(i % 2 ? 'ArrowUp' : 'ArrowDown');
              await page.waitForTimeout(400);
              if (MARKED_YES.test(await screen(id))) break;
            }
            await field(id, 'the arrow');
            await page.keyboard.press('Enter');
            await page.waitForTimeout(50);
            await field(id, 'the Enter that answered');
            await page.waitForTimeout(1_500);
          }
          await page.waitForTimeout(250);
        }
        await field(id, 'the session registered');
        return questions;
      };
      /** A task from its orchestrator, and whether it reached the model. */
      const firstTask = async (id: string, questions: string[]) => {
        const up = await registered(id);
        const handed = await fetch(`http://127.0.0.1:${port}/api/agents/${id}/run-task`, {
          method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` }, body: JSON.stringify({ task: `LINES 1 ${id}-first-task`, answer: 'started' }),
          signal: AbortSignal.timeout(60_000),
        }).then((r) => r.json(), (err: Error) => ({ error: err.message }));
        const arrived = await expect.poll(() => reached(`${id}-first-task`), { timeout: 40_000 }).toBe(true).then(() => true, () => false);
        await field(id, 'the task handed');
        await stepShot(page, `${id}-after-its-task-${newInterface ? 'new' : 'classic'}`);
        seen[id] = { questions, up, handed, arrived, fields: fields.splice(0), screen: await screen(id) };
        expect.soft(up, `${id}: its session started`).toBe(true);
        if (id !== 'fresh') expect.soft(questions.length, `${id}: claude asks about the secondary project`).toBeGreaterThanOrEqual(1);
        expect.soft(arrived, `${id}: its first task reached the model`).toBe(true);
      };
      /** A task handed while words typed at the question are in the field: they go first, and alone. */
      const behindWords = async (id: string, questions: string[], words: string) => {
        const handed = fetch(`http://127.0.0.1:${port}/api/agents/${id}/run-task`, {
          method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` }, body: JSON.stringify({ task: `LINES 1 ${id}-first-task`, answer: 'started' }),
          signal: AbortSignal.timeout(90_000),
        }).then((r) => r.json(), (err: Error) => ({ error: err.message }));
        await page.waitForTimeout(12_000);
        await field(id, 'the task handed');
        const held = { screen: await screen(id), wordsSent: reached(words), taskSent: reached(`${id}-first-task`) };
        await stepShot(page, `${id}-held-${newInterface ? 'new' : 'classic'}`);
        await page.keyboard.press('Enter');
        const arrived = await expect.poll(() => reached(`${id}-first-task`), { timeout: 40_000 }).toBe(true).then(() => true, () => false);
        const requests = fs.readFileSync(FAKE_LOG, 'utf8').trim().split('\n').map((l) => JSON.parse(l) as { full?: string; stream?: boolean; side?: boolean }).filter((r) => r.stream && !r.side);
        const first = requests.find((r) => r.full?.includes(words));
        seen[id] = { questions, held, arrived, first: first?.full, handed: await handed, fields: fields.splice(0) };
        expect.soft(held.screen, 'claude kept the words typed at its question').toContain(words);
        expect.soft({ words: held.wordsSent, task: held.taskSent }, 'something was sent while the words were in the field').toEqual({ words: false, task: false });
        expect.soft(first?.full, "the person's words reached the model").toContain(words);
        expect.soft(first?.full, "the person's words went with the task").not.toContain(`${id}-first-task`);
        expect.soft(arrived, 'the task reached the model after them').toBe(true);
      };
      return { startAndAnswer, firstTask, behindWords, close: () => opened.close() };
    };
    try {
      let tars = await open();
      const fresh = await tars.startAndAnswer('fresh');
      expect.soft(fresh, 'claude asks about a folder Tars itself hands it').toEqual([]);
      await tars.firstTask('fresh', fresh);
      await tars.firstTask('asked', await tars.startAndAnswer('asked'));
      const WORDS = 'keep these words of mine';
      await tars.behindWords('words', await tars.startAndAnswer('words', '', WORDS), WORDS);
      // A first turn, on the command line, so that there is a conversation to resume.
      await tars.startAndAnswer('back', 'LINES 1 back-boot');
      await expect.poll(() => reached('back-boot'), { timeout: 40_000 }).toBe(true);
      await new Promise((r) => setTimeout(r, 3_000));
      await tars.close();
      tars = await open();
      await tars.firstTask('back', await tars.startAndAnswer('back'));
      expect.soft(fs.readFileSync(path.join(OUT, 'main.log'), 'utf8'), 'the conversation was resumed').toMatch(/agent_id=back, .*source=resume/);
    } finally {
      recordValues(seen);
      await app?.close().catch(() => undefined);
      stub.kill();
      await removeHome(home);
    }
  });
}

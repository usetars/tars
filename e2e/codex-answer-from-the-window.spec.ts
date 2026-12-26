import { test, expect, _electron as electron, type Locator, type Page } from '@playwright/test';
import * as fs from 'fs';
import * as http from 'http';
import type { AddressInfo } from 'net';
import * as os from 'os';
import * as path from 'path';
import { execFileSync } from 'child_process';
import { launchSandboxed, listenForErrors, recordValues, removeHome, stepShot } from './fixture.mjs';
import { DEV_URL, apiPort } from './ports.mjs';

/**
 * An answer clicked in Tars reaches Codex: allow runs the command, deny stops it. In the
 * real app, with the real codex-cli 0.178.0 (E2E_REAL_CODEX names it; skipped without it). No account and no key: its
 * model is a stand-in on the loopback, which asks for one command outside the sandbox, that leaves a file.
 *
 * Two questions: a long one, and `npm test`, a dozen rows. Each is answered yes and no in the agent's
 * window, then on the page of its chat once that window was opened and closed. The long one is answered on the Dashboard
 * too, opened whole over its panel (show all).
 *
 * What is asserted is read from what happened: every key the app gives codex (the pty's own write, wrapped in the main
 * process), the file the command leaves, the size of its terminal, and what its model received.
 *
 * How it can fail, written before the code:
 * 1. a click gives codex no key, or another than the choice clicked: its own number, once, no Enter;
 * 2. an allow runs nothing, or a deny runs the command or lets codex go on with it;
 * 3. a place that shows the question gives codex's terminal another size while it is open, or the window leaves it one
 *    when it closes;
 * 4. the question is not shown whole where it is answered, or is written there twice;
 * 5. an uncaught error in the page.
 * The artefact: values.json (each look at the terminal, each key, the text of the question, the file, the model's
 * requests), a screenshot of each step, app.log.
 */

const REAL_CODEX = process.env.E2E_REAL_CODEX;
const DIST = path.resolve('electron', 'dist');
const CHAT = 'c0ffee00-0000-4000-8000-0000000000b1';
const SPLASH = 'div.fixed.inset-0.z-\\[200\\]';

type Ask = 'long' | 'npm test';
type Place = "the agent's window" | "its chat's page, that window closed" | 'the Dashboard';
type Look = { at: number; step: string; cols: number; rows: number; asks: boolean; whole: boolean; screen: string };

const CASES: Array<{ ask: Ask; decision: 'allow' | 'deny'; place: Place; port: number }> = [
  { ask: 'long', decision: 'allow', place: "the agent's window", port: 32096 },
  { ask: 'long', decision: 'deny', place: "the agent's window", port: 32099 },
  { ask: 'npm test', decision: 'allow', place: "the agent's window", port: 32102 },
  { ask: 'npm test', decision: 'deny', place: "the agent's window", port: 32105 },
  { ask: 'long', decision: 'allow', place: "its chat's page, that window closed", port: 32108 },
  { ask: 'long', decision: 'deny', place: "its chat's page, that window closed", port: 32111 },
  { ask: 'npm test', decision: 'allow', place: "its chat's page, that window closed", port: 32114 },
  { ask: 'npm test', decision: 'deny', place: "its chat's page, that window closed", port: 32117 },
  { ask: 'long', decision: 'allow', place: 'the Dashboard', port: 32120 },
];

const TITLE = 'Would you like to run the following command?';
const flat = (text: string) => text.replace(/\s+/g, ' ');
const tight = (text: string) => text.replace(/\s+/g, '');

/** What a chunk holds that is a key: the answers a terminal gives by itself taken out. */
const keysIn = (text: string) => text
  .replace(/\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g, '')
  .replace(/\x1bP[^\x1b]*\x1b\\/g, '')
  .replace(/\x1b\[[0-9;?<>=:$]*[A-Za-z]/g, '');

/** Codex's model over Responses, as 0.178 calls it: asks for `command` on the turn that says RUN, else a word. */
function modelAsking(command: string, why: string, asked: string[]): http.Server {
  const text = (c: unknown): string => typeof c === 'string' ? c : Array.isArray(c) ? c.map((x) => (x as { text?: string })?.text ?? '').join('\n') : '';
  const id = (p: string) => p + Math.random().toString(16).slice(2, 14);
  type Tool = { name?: string; parameters?: { properties?: Record<string, { type?: string }> } };
  return http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      const url = (req.url ?? '').split('?')[0];
      if (/\/models$/.test(url)) {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ object: 'list', data: [{ id: 'stand-in-coder', object: 'model', owned_by: 'x' }] }));
        return;
      }
      if (req.method !== 'POST' || !/\/responses$/.test(url)) { res.writeHead(404); res.end('{}'); return; }
      let body: { input?: Array<Record<string, unknown>>; tools?: Tool[]; model?: string } = {};
      try { body = JSON.parse(Buffer.concat(chunks).toString() || '{}'); } catch { /* not JSON */ }
      const last = (body.input ?? []).at(-1) ?? {};
      const said = last.role === 'user' ? text(last.content) : '';
      asked.push(said.slice(0, 200) || `[${String(last.type ?? last.role)}] ${JSON.stringify(last.output ?? '').slice(0, 200)}`);
      const sh = (body.tools ?? []).find((t) => /^(exec_command|shell|local_shell|shell_command)$/.test(String(t.name ?? '')));
      let item: Record<string, unknown> = { type: 'message', id: id('msg_'), role: 'assistant', status: 'completed', content: [{ type: 'output_text', text: 'done', annotations: [] }] };
      if (said.includes('RUN') && sh) {
        const p = sh.parameters?.properties ?? {};
        const out = p.sandbox_permissions ? { sandbox_permissions: 'require_escalated', justification: why }
          : p.with_escalated_permissions ? { with_escalated_permissions: true, justification: why } : {};
        const args = p.cmd ? { cmd: command } : p.command?.type === 'array' ? { command: ['sh', '-c', command] } : { command };
        item = { type: 'function_call', id: id('fc_'), call_id: id('call_'), status: 'completed', name: sh.name, arguments: JSON.stringify({ ...args, ...out }) };
      }
      const r = { id: id('resp_'), object: 'response', created_at: Math.floor(Date.now() / 1000), model: body.model, status: 'completed', output: [item],
        usage: { input_tokens: 10, output_tokens: 1, total_tokens: 11, input_tokens_details: { cached_tokens: 0 }, output_tokens_details: { reasoning_tokens: 0 } } };
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      const send = (type: string, d: Record<string, unknown>) => res.write(`event: ${type}\ndata: ${JSON.stringify({ type, ...d })}\n\n`);
      send('response.created', { response: { ...r, status: 'in_progress', output: [] } });
      send('response.output_item.added', { output_index: 0, item: { ...item, status: 'in_progress' } });
      send('response.output_item.done', { output_index: 0, item });
      send('response.completed', { response: r });
      res.end();
    });
  });
}

test.describe('codex 0.178, answered in Tars', () => {
  test.skip(!REAL_CODEX, 'E2E_REAL_CODEX names no codex-cli 0.178.0');
  test.describe.configure({ timeout: 300_000 });

  for (const { ask, decision, place, port } of CASES) {
    test(`${decision} on ${ask}, in ${place}`, async () => {
      const home = fs.mkdtempSync(path.join(os.tmpdir(), 'dorothy-e2e-answer-'));
      const project = path.join(home, 'projects', 'harbor');
      const dir = path.join(home, '.tars');
      for (const d of [project, dir, path.join(home, '.codex')]) fs.mkdirSync(d, { recursive: true });
      execFileSync('git', ['init', '-q', project]);
      const file = path.join(project, 'ran.txt');
      fs.writeFileSync(path.join(project, 'package.json'), JSON.stringify({ name: 'harbor', version: '1.0.0', scripts: { test: 'echo ran > ran.txt' } }));
      const command = ask === 'long' ? `echo ran > ${file} && ${'echo the tide tables of the harbor are read again && '.repeat(24)}echo QUESTION-ENDS-HERE` : 'npm test';
      const asked: string[] = [];
      const model = modelAsking(command, ask === 'long' ? 'it leaves one file in the harbor project, outside of what this session may write by itself' : 'it runs the tests', asked);
      await new Promise<void>((resolve) => model.listen(0, '127.0.0.1', resolve));
      fs.writeFileSync(path.join(home, '.codex', 'config.toml'), [
        'model = "stand-in-coder"', 'model_provider = "standin"', 'check_for_update_on_startup = false', '',
        '[model_providers.standin]', 'name = "Stand-in"', `base_url = "http://127.0.0.1:${(model.address() as AddressInfo).port}/v1"`, 'wire_api = "responses"', '',
        `[projects.${JSON.stringify(fs.realpathSync(project))}]`, 'trust_level = "trusted"', ''].join('\n'));
      const at = '2026-12-24T08:00:00.000Z';
      // The orchestrator of its project, so that the chat of that project is its own.
      fs.writeFileSync(path.join(dir, 'agents.json'), JSON.stringify([{
        id: 'w', name: 'Harbor Orchestrator', character: 'robot', provider: 'codex', status: 'idle', role: 'orchestrator', orchestratorMode: true,
        permissionMode: 'normal', projectPath: project, skills: [], createdAt: at, lastActivity: at,
      }], null, 2));
      fs.writeFileSync(path.join(dir, 'projects.json'), JSON.stringify([project]));
      fs.writeFileSync(path.join(dir, 'chats.json'), JSON.stringify({ version: 1, numbers: { [project]: 1 }, chats: [{
        id: CHAT, projectPath: project, number: 1, title: 'Main', titleSource: 'user', runnerId: 'w',
        sessionIds: [], pinned: false, snoozedUntil: null, settledAt: null, inbox: true, createdAt: at, updatedAt: at, lastActivityAt: at,
      }] }, null, 2));
      fs.writeFileSync(path.join(dir, 'hermes-connection.json'), JSON.stringify({ mode: 'local', localPort: 9, authMode: 'token' }));
      fs.writeFileSync(path.join(dir, 'app-settings.json'), JSON.stringify({ autoStartAgentsOnLaunch: false, ollamaBaseUrl: 'http://127.0.0.1:9', cliPaths: { codex: REAL_CODEX } }));

      const values: Record<string, unknown> = { ask, decision, place, command };
      const looks: Look[] = [];
      const errors: string[] = [];
      const app = await launchSandboxed(electron, home, { env: { NODE_ENV: 'development', DOROTHY_DEV_URL: DEV_URL, DOROTHY_API_PORT: apiPort(port), DOROTHY_E2E: '1' } });
      const appLog = test.info().outputPath('app.log');
      const heard = (d: Buffer) => fs.appendFileSync(appLog, d);
      app.process().stdout?.on('data', heard);
      app.process().stderr?.on('data', heard);
      const keys = async () => ((await app.evaluate(() => ((globalThis as unknown as { givenToW?: string[] }).givenToW ?? []).slice())) as string[]).map(keysIn).filter(Boolean);
      try {
        const page: Page = await app.firstWindow();
        listenForErrors(page, errors);
        await page.setViewportSize({ width: 1440, height: 900 });
        await page.goto(`${DEV_URL}/`, { waitUntil: 'domcontentloaded' });
        await page.waitForFunction(() => !!window.electronAPI);

        const look = async (step: string): Promise<Look> => {
          const now = await app.evaluate((_e, dist) => {
            const req = process.mainModule!.require;
            const pty = req(`${dist}/core/pty-manager.js`).ptyProcesses.get(req(`${dist}/core/agent-manager.js`).agents.get('w')?.ptyId);
            const mirror = req(`${dist}/core/terminal-mirror.js`);
            return { cols: (pty?.cols as number) ?? 0, rows: (pty?.rows as number) ?? 0, whole: !!pty && !!mirror.codexDialogWhole(pty), screen: pty ? (mirror.screenText(pty) as string | undefined) ?? '' : '' };
          }, DIST);
          const one = { at: Date.now(), step, ...now, asks: /No, and tell Codex/.test(flat(now.screen)) };
          looks.push(one);
          return one;
        };
        const size = (l: Look) => ({ cols: l.cols, rows: l.rows });

        await page.evaluate(() => window.electronAPI!.agent!.start({ id: 'w', prompt: 'Please RUN it' }));
        await expect.poll(async () => (await look('waiting for the question')).asks, { message: 'codex asks its question', timeout: 150_000 }).toBe(true);
        await expect.poll(() => page.evaluate(async () => !!(await window.electronAPI!.agent!.get('w'))?.permissionAsk), { message: 'Tars holds the question', timeout: 30_000 }).toBe(true);
        await page.waitForTimeout(4_000);
        const first = await look('asked');
        expect(flat(first.screen), 'the question is whole on its screen, else this proves nothing').toContain(TITLE);
        expect(fs.existsSync(file), 'nothing ran before the answer').toBe(false);
        await app.evaluate((_e, dist) => {
          const req = process.mainModule!.require;
          const pty = req(`${dist}/core/pty-manager.js`).ptyProcesses.get(req(`${dist}/core/agent-manager.js`).agents.get('w').ptyId);
          const kept: string[] = [];
          (globalThis as unknown as { givenToW: string[] }).givenToW = kept;
          const write = pty.write.bind(pty);
          pty.write = (data: string) => { kept.push(String(data)); return write(data); };
        }, DIST);

        // The question, where it is answered.
        let shownIn: Page | Locator = page;
        if (place === 'the Dashboard') {
          shownIn = page.locator('[data-agent-panel="w"]');
          await shownIn.getByRole('button', { name: 'show all', exact: true }).click({ timeout: 30_000 });
        } else {
          await page.goto(`${DEV_URL}/agents`, { waitUntil: 'domcontentloaded' });
          await page.locator('[data-agent-card="w"]').getByRole('button', { name: 'open', exact: true }).click({ timeout: 60_000 });
          const view = page.getByRole('dialog');
          await expect(view.locator('.xterm-screen').first()).toBeVisible({ timeout: 60_000 });
          shownIn = view;
          if (place === "its chat's page, that window closed") {
            await page.waitForTimeout(4_000);
            values.whileItsWindowWasOpen = size(await look('its window, open'));
            await stepShot(page, '0-window');
            await view.getByRole('button', { name: 'close', exact: true }).click();
            await expect(page.getByRole('dialog')).toHaveCount(0);
            await page.evaluate(() => window.electronAPI!.appSettings!.save({ newInterface: true }));
            await page.goto(`${DEV_URL}/chats/?chat=${CHAT}`, { waitUntil: 'domcontentloaded' });
            await expect(page.locator(SPLASH)).toHaveCount(0, { timeout: 90_000 });
            shownIn = page.getByRole('main');
          }
        }
        const notice = shownIn.locator('[data-permission-ask="w"]').first();
        const button = (name: string) => notice.getByRole('button', { name, exact: true });
        await expect(notice.locator('[data-ask-details]')).toBeVisible({ timeout: 30_000 });
        await page.waitForTimeout(5_000);
        const before = await look('right before the click');
        const shown = await notice.innerText();
        const offered = await expect(button(decision)).toBeEnabled({ timeout: 15_000 }).then(() => true, () => false);
        const key = new RegExp(decision === 'allow' ? '(\\d)\\. Yes, proceed' : '(\\d)\\. No, and tell Codex').exec(flat(first.screen))?.[1];
        Object.assign(values, { sizes: { asked: size(first), beforeTheClick: size(before) }, shown, offered, key });
        await stepShot(page, '1-before');

        expect.soft(size(before), 'the size of its terminal while the question is open').toEqual(size(first));
        const times = tight(shown).split(tight(TITLE)).length - 1;
        expect.soft(times, 'times the question is written').toBe(1);
        expect.soft(tight(shown), 'the question is shown whole').toContain(tight(ask === 'long' ? 'QUESTION-ENDS-HERE' : '$ npm test'));
        expect(offered, `${decision} is offered`).toBe(true);
        await button(decision).click();
        // A deny first offers a line for the reason, left empty here.
        if (decision === 'deny') await button('deny').click();

        // What the window says meanwhile, each change of it.
        const said: Array<{ after: number; text: string }> = [];
        const since = Date.now();
        while (Date.now() - since < 12_000) {
          const text = (await shownIn.locator('[data-ask-said]').allInnerTexts().catch(() => [])).join(' ');
          if (text !== (said.at(-1)?.text ?? '')) said.push({ after: Date.now() - since, text });
          await page.waitForTimeout(250);
        }
        Object.assign(values, { said, typed: await keys(), ran: fs.existsSync(file) });
        await look('12 s after the click');
        await stepShot(page, '2-clicked');
        expect(await keys(), `what ${decision} types into codex`).toEqual([key]);
        if (decision === 'allow') {
          await expect.poll(() => fs.existsSync(file), { message: 'the command runs once allowed', timeout: 60_000 }).toBe(true);
          await expect.poll(() => asked.some((a) => a.startsWith('[function_call_output]')), { message: 'its output goes back to the model', timeout: 60_000 }).toBe(true);
        } else {
          await page.waitForTimeout(8_000);
          expect(fs.existsSync(file), 'the command ran on a deny').toBe(false);
          expect(asked.filter((a) => a.startsWith('[function_call_output]')), 'codex goes on after a deny').toEqual([]);
        }
        expect((await look('answered')).asks, 'the question is still on its screen').toBe(false);
        await stepShot(page, '3-answered');
        expect(errors).toEqual([]);
      } finally {
        recordValues({ ...values, looks, typed: await keys().catch(() => null), ran: fs.existsSync(file), asked, errors });
        await app.close();
        model.close();
        await removeHome(home);
      }
    });
  }
});

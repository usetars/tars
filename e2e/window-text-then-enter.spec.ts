import { test, expect, _electron as electron, type ElectronApplication, type Page } from '@playwright/test';
import * as fs from 'fs';
import * as http from 'http';
import type { AddressInfo } from 'net';
import * as os from 'os';
import * as path from 'path';
import { execFileSync } from 'child_process';
import { LATEST_RELEASE, WHATS_NEW_STORAGE_KEY } from '@/data/changelog';
import { launchSandboxed, listenForErrors, markWhatsNewSeen, recordValues, removeHome, stepShot, writeNodeCli } from './fixture.mjs';
import { DEV_URL, apiPort } from './ports.mjs';

/**
 * A text and its Enter go together, and nothing stays in the agent's field, on Codex as on Claude Code (BAC-1162).
 *
 * codex takes an Enter that follows a burst of characters for a new line of it (120 ms, measured on 0.178.0). The window
 * sent two texts with their line end in one string: a skill dropped on a panel (TerminalsView/index.tsx) and a second
 * project's `/add-dir` (AgentTerminalDialog.tsx). They call agent.sendLine now, which sends the Enter apart.
 *
 * How it can fail, written before the window's code:
 * 1. a word and Enter typed while Tars writes a message stay in the field;
 * 2. a dropped skill's text stays in the field;
 * 3. a skill dropped while the agent asks something answers its question, or is lost without a word;
 * 4. a second project added in the agent's window does not reach Claude Code, or its folder is not kept;
 * 5. `/add-dir` is typed into codex, which has no such command and keeps it in its field: whatever is typed next is glued
 *    to it. codex takes the folder on its command line, at its next start;
 * 6. an asleep agent is woken before its second project is kept, and wakes without it.
 *
 * The first test runs two stand-ins: e2e/fake-codex.mjs with codex's rule, and one for claude that logs its field. The
 * second runs the real codex-cli 0.178.0, the path in E2E_REAL_CODEX (skipped without it), no account, its model a
 * stand-in on the loopback.
 *
 * The board's panel with the skills to drag is opened by nothing since August 2026: the drop is played on the handler the
 * board gives its drag and drop, in the real page, and not with the mouse.
 *
 * The artefact: values.json (what each CLI was sent, what its field held after each read) and the screenshots.
 */

const REAL_CODEX = process.env.E2E_REAL_CODEX;
const HOOKS = path.resolve('hooks');
const DIST = path.resolve('electron', 'dist');
const SKILL = 'release-notes';
const SKILL_TEXT = `use this skill: ${SKILL}`;
const WORD = 'yes11';

type Agent = { id: string; status: string; cliRunning?: boolean; currentSessionId?: string; secondaryProjectPath?: string };
type Room = { id: string; kind: string; memberIds: string[] };
type Api = { electronAPI: {
  agent: {
    start(p: { id: string; prompt: string }): Promise<unknown>; stop(id: string): Promise<unknown>; list(): Promise<Agent[]>;
    sendInput(p: { id: string; input: string }): Promise<unknown>;
    sendLine(p: { id: string; text: string }): Promise<{ success: boolean; error?: string }>;
  };
  bus: { listRooms(): Promise<Room[] | { rooms: Room[] }>; postMessage(p: { roomId: string; text: string; mentions?: string[] }): Promise<unknown> };
} };

/** Claude Code, as far as its field goes: a marked paste is taken whole, an Enter sends. Tars's hooks say its session and its turns. */
const CLAUDE = String.raw`
const fs = require('fs'), path = require('path'), crypto = require('crypto');
const { spawnSync } = require('child_process');
if (process.argv.includes('--version')) { console.log('2.1.289 (Claude Code)'); process.exit(0); }
const log = (o) => fs.appendFileSync(LOG, JSON.stringify(o) + '\n');
log({ launch: true, argv: process.argv.slice(2) });
const session = crypto.randomUUID();
const hook = (script, event) => spawnSync('/bin/bash', [path.join(HOOKS, script)], {
  input: JSON.stringify({ session_id: session, cwd: process.cwd(), ...event }), env: process.env, timeout: 20000,
});
const turn = (text) => {
  log({ turn: true, text });
  hook('user-prompt-submit.sh', { hook_event_name: 'UserPromptSubmit', prompt: text });
  hook('on-stop.sh', { hook_event_name: 'Stop', stop_hook_active: false, last_assistant_message: 'done' });
};
hook('session-start.sh', { hook_event_name: 'SessionStart', source: 'startup' });
process.stdin.setRawMode(true);
process.stdout.write('stand-in ready\r\n> ');
let field = '', unread = '';
process.stdin.on('data', (d) => {
  unread += d.toString();
  if (unread.lastIndexOf('\x1b[200~') > unread.lastIndexOf('\x1b[201~')) return;
  for (const piece of unread.split(/(\x1b\[200~[\s\S]*?\x1b\[201~|\r)/).filter(Boolean)) {
    if (piece === '\r') { const text = field; field = ''; if (text.trim()) turn(text); }
    else field += piece.replace(/^\x1b\[200~|\x1b\[201~$/g, '');
  }
  unread = '';
  log({ field });
});
process.stdin.resume();
`;

type Entry = { launch?: boolean; argv?: string[]; turn?: boolean; text?: string; field?: string; unknownCommand?: string };
const entriesOf = (file: string): Entry[] => (fs.existsSync(file) ? fs.readFileSync(file, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l)) : []);

type Run = {
  home: string; project: string; other: string; page: Page; app: ElectronApplication;
  list: () => Promise<Agent[]>;
  /** Has the word and Enter typed as a person does, 20 ms after Tars writes a text that holds `mark`, then sends that text. */
  typeWhileTarsWrites: (id: string, mark: string) => Promise<void>;
  /** What the board does with a skill dropped on this agent's panel. */
  dropSkill: (id: string) => Promise<void>;
  addSecondProject: (id: string) => Promise<void>;
  /** The agent's screen, as Tars reads it. */
  screen: (id: string) => Promise<string>;
};

async function scenario(name: string, port: number, seed: (home: string, project: string) => { agents: Array<Record<string, unknown>>; codex: string }, body: (run: Run) => Promise<void>): Promise<void> {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), `dorothy-e2e-text-enter-${name}-`));
  const project = path.join(home, 'projects', 'harbor');
  const other = path.join(home, 'projects', 'pier');
  const dir = path.join(home, '.tars');
  for (const d of [project, other, dir, path.join(home, 'bin'), path.join(home, '.codex')]) fs.mkdirSync(d, { recursive: true });
  execFileSync('git', ['init', '-q', project]);
  const at = '2026-12-23T08:00:00.000Z';
  const { agents, codex } = seed(home, project);
  fs.writeFileSync(path.join(dir, 'agents.json'), JSON.stringify(agents.map((a) => ({
    character: 'robot', status: 'idle', role: 'worker', permissionMode: 'normal', projectPath: project, skills: [], createdAt: at, lastActivity: at, ...a,
  })), null, 2));
  fs.writeFileSync(path.join(dir, 'projects.json'), JSON.stringify([project]));
  fs.writeFileSync(path.join(dir, 'hermes-connection.json'), JSON.stringify({ mode: 'local', localPort: 9, authMode: 'token' }));
  fs.writeFileSync(path.join(dir, 'app-settings.json'), JSON.stringify({ autoStartAgentsOnLaunch: false, ollamaBaseUrl: 'http://127.0.0.1:9', cliPaths: { codex } }));
  const errors: string[] = [];
  const app = await launchSandboxed(electron, home, {
    env: { NODE_ENV: 'development', DOROTHY_DEV_URL: DEV_URL, DOROTHY_API_PORT: apiPort(port), DOROTHY_E2E: '1' },
  });
  const appLog = test.info().outputPath('app.log');
  app.process().stdout?.on('data', (d) => fs.appendFileSync(appLog, d));
  app.process().stderr?.on('data', (d) => fs.appendFileSync(appLog, d));
  try {
    const page = await app.firstWindow();
    listenForErrors(page, errors);
    await page.setViewportSize({ width: 1600, height: 1000 }).catch(() => {});
    await markWhatsNewSeen(page, WHATS_NEW_STORAGE_KEY, String(LATEST_RELEASE.id));
    await page.goto(`${DEV_URL}/`, { waitUntil: 'domcontentloaded' });
    await page.waitForFunction(() => !!(window as unknown as Partial<Api>).electronAPI, null, { timeout: 120_000 });
    // The person's keys, through the window's own channel, from the moment Tars writes the text armed for.
    await app.evaluate(({ ipcMain }) => {
      const g = globalThis as unknown as { __armed: { id: string; mark: string; word: string } | null };
      g.__armed = null;
      const input = (ipcMain as unknown as { _invokeHandlers: Map<string, (...a: unknown[]) => unknown> })._invokeHandlers.get('agent:input')!;
      const nodePty = process.mainModule!.require('node-pty') as { spawn: (...args: unknown[]) => { write(data: string): void } };
      const spawn = nodePty.spawn;
      nodePty.spawn = (...args: unknown[]) => {
        const term = spawn(...args);
        const write = term.write.bind(term);
        term.write = (data: string) => {
          write(data);
          const armed = g.__armed;
          if (!armed || !String(data).includes(armed.mark)) return;
          g.__armed = null;
          [...armed.word, '\r'].forEach((key, i) => setTimeout(() => { void input({}, { id: armed.id, input: key }); }, 20 + i * 25));
        };
        return term;
      };
    });
    const list = () => page.evaluate(() => (window as unknown as Api).electronAPI.agent.list());
    const run: Run = {
      home, project, other, page, app, list,
      typeWhileTarsWrites: async (id, mark) => {
        await app.evaluate((_e, armed) => { (globalThis as unknown as { __armed: unknown }).__armed = armed; }, { id, mark, word: WORD });
        const rooms = await page.evaluate(() => (window as unknown as Api).electronAPI.bus.listRooms());
        const room = (Array.isArray(rooms) ? rooms : rooms.rooms).find((r) => r.kind === 'project' && r.memberIds.includes(id))!;
        await page.evaluate((p) => (window as unknown as Api).electronAPI.bus.postMessage(p), { roomId: room.id, text: `${mark} the suite is green`, mentions: [id] });
        await expect.poll(() => app.evaluate(() => (globalThis as unknown as { __armed: unknown }).__armed === null), { timeout: 60_000, message: 'Tars never typed its message' }).toBe(true);
        await new Promise((r) => setTimeout(r, 3000));
      },
      dropSkill: async (id) => {
        await page.goto(`${DEV_URL}/`, { waitUntil: 'domcontentloaded' });
        const panel = page.getByRole('button', { name: 'Panel actions' }).first();
        await expect(panel).toBeVisible({ timeout: 90_000 });
        const dropped = await panel.evaluate((el, over) => {
          type Fiber = { memoizedProps?: { onDragEnd?: unknown }; return?: Fiber };
          let fiber = (el as unknown as Record<string, Fiber>)[Object.keys(el).find((k) => k.startsWith('__reactFiber$')) ?? ''] as Fiber | undefined;
          for (; fiber; fiber = fiber.return) {
            const onDragEnd = fiber.memoizedProps?.onDragEnd;
            if (typeof onDragEnd !== 'function') continue;
            onDragEnd({ active: { id: 'skill', data: { current: { type: 'skill', skillName: over.skill } } }, over: { id: 'panel', data: { current: { type: 'terminal-panel', agentId: over.id } } } });
            return true;
          }
          return false;
        }, { id, skill: SKILL });
        expect(dropped, "the board's drag and drop handler was not found").toBe(true);
        await new Promise((r) => setTimeout(r, 3000));
      },
      addSecondProject: async (id) => {
        await page.goto(`${DEV_URL}/agents`, { waitUntil: 'domcontentloaded' });
        await page.locator(`[data-agent-card="${id}"]`).getByRole('button', { name: 'open', exact: true }).click({ timeout: 60_000 });
        await page.getByRole('radiogroup', { name: 'Agent rail' }).getByRole('radio', { name: 'Memory' }).click();
        const field = page.getByPlaceholder('/path/to/project...');
        await field.fill(other);
        await field.locator('xpath=..').getByRole('button', { name: 'Add', exact: true }).click();
        await expect.poll(async () => (await list()).find((a) => a.id === id)?.secondaryProjectPath, { timeout: 30_000 }).toBe(other);
        await new Promise((r) => setTimeout(r, 3000));
        await stepShot(page, `second-project-${id}`);
      },
      screen: (id) => app.evaluate((_e, { dist, id }) => {
        const req = process.mainModule!.require;
        const agent = req(`${dist}/core/agent-manager.js`).agents.get(id);
        const term = agent?.ptyId ? req(`${dist}/core/pty-manager.js`).ptyProcesses.get(agent.ptyId) : undefined;
        return ((req(`${dist}/core/terminal-mirror.js`).terminalText(term) ?? []) as string[]).join('\n');
      }, { dist: DIST, id }),
    };
    await body(run);
    recordValues({ errors });
    expect(errors).toEqual([]);
  } finally {
    await app.close();
    await removeHome(home);
  }
}

test.describe('a text and its Enter (BAC-1162)', () => {
  test.describe.configure({ timeout: 420_000 });

  test('go together into codex and into claude, and leave nothing in the field', async () => {
    test.skip(process.platform === 'win32', 'the codex stand-in is started as a shebang script');
    const log = (home: string, id: string) => path.join(home, `${id}.jsonl`);
    await scenario('stand-ins', 31718, (home) => ({
      agents: [
        { id: 'cx', name: 'Codex Worker', provider: 'codex' },
        { id: 'cl', name: 'Claude Worker', provider: 'claude', cliPath: writeNodeCli(path.join(home, 'bin', 'claude'),
          `const HOOKS = ${JSON.stringify(HOOKS)};\nconst LOG = ${JSON.stringify(log(home, 'cl'))};\n${CLAUDE}`) },
      ],
      codex: writeNodeCli(path.join(home, 'bin', 'codex'), [
        `process.env.FAKE_CODEX_LOG = ${JSON.stringify(log(home, 'cx'))};`, "process.env.FAKE_CODEX_PASTE_BURST = '1';",
        `import(${JSON.stringify(path.resolve('e2e', 'fake-codex.mjs'))});`, ''].join('\n')),
    }), async (run) => {
      const { page, list } = run;
      const entries = (id: string) => entriesOf(log(run.home, id));
      const turns = (id: string) => entries(id).filter((e) => e.turn).map((e) => e.text!);
      const field = (id: string) => entries(id).filter((e) => e.field !== undefined).at(-1)?.field;
      const keep = () => recordValues({ cx: entries('cx'), cl: entries('cl') });

      // codex begins its session with a first turn; claude's registers by its hook.
      await page.evaluate(() => (window as unknown as Api).electronAPI.agent.start({ id: 'cx', prompt: 'ECHO ready' }));
      await page.evaluate(() => (window as unknown as Api).electronAPI.agent.start({ id: 'cl', prompt: '' }));
      await expect.poll(() => turns('cx').length, { timeout: 90_000 }).toBe(1);
      await expect.poll(async () => (await list()).filter((a) => a.currentSessionId && a.status === 'idle').length, { timeout: 60_000 }).toBe(2);

      try {
        // 1. A word and Enter, typed while Tars writes.
        for (const id of ['cx', 'cl']) {
          await run.typeWhileTarsWrites(id, `NOTE-${id}`);
          keep();
          const sent = turns(id);
          expect(sent.findIndex((t) => t.includes(`NOTE-${id}`)), `${id} got Tars's message`).toBeGreaterThanOrEqual(0);
          expect(sent.at(-1), `the word was sent to ${id}, by itself`).toBe(WORD);
          expect(field(id), `${id}'s field is empty`).toBe('');
        }

        // 2. A skill dropped on its panel.
        for (const id of ['cx', 'cl']) {
          await run.dropSkill(id);
          keep();
          expect(turns(id).at(-1), `the skill was sent to ${id}`).toBe(SKILL_TEXT);
          expect(field(id), `${id}'s field is empty`).toBe('');
        }

        // 3. The same while codex asks: nothing typed, and the board says why. The person's own answer still goes in.
        await page.evaluate(() => (window as unknown as Api).electronAPI.agent.sendLine({ id: 'cx', text: 'APPROVE pier' }));
        await expect.poll(() => run.screen('cx'), { timeout: 20_000 }).toContain('Would you like to run the following command?');
        const before = entries('cx').length;
        await run.dropSkill('cx');
        await expect(page.getByText('The agent asks a question: answer it first')).toBeVisible({ timeout: 10_000 });
        await stepShot(page, 'skill-refused-by-a-question');
        expect(await run.screen('cx')).toContain('Would you like to run the following command?');
        expect(entries('cx').length, 'codex read nothing').toBe(before);
        await page.evaluate(() => (window as unknown as Api).electronAPI.agent.sendInput({ id: 'cx', input: '1' }));
        await expect.poll(() => run.screen('cx'), { timeout: 20_000 }).toContain('ran echo pier');

        // 4. A second project, told to a running Claude Code.
        await run.addSecondProject('cl');
        keep();
        expect(turns('cl').at(-1)).toBe(`/add-dir ${run.other}`);
        expect(field('cl')).toBe('');

        // 5. Nothing of it typed into codex, which is given the folder at its next start.
        const read = entries('cx').length;
        await run.addSecondProject('cx');
        keep();
        expect(entries('cx').slice(read)).toEqual([]);
        await page.evaluate(() => (window as unknown as Api).electronAPI.agent.stop('cx'));
        await expect.poll(async () => (await list()).find((a) => a.id === 'cx')?.cliRunning ?? false, { timeout: 30_000 }).toBe(false);
        await page.evaluate(() => (window as unknown as Api).electronAPI.agent.start({ id: 'cx', prompt: 'ECHO again' }));
        await expect.poll(() => turns('cx').some((t) => t.includes('ECHO again')), { timeout: 60_000 }).toBe(true);
        const argv = entries('cx').filter((e) => e.launch && e.argv?.some((a) => a.includes('ECHO again'))).at(-1)?.argv ?? [];
        expect(argv[argv.indexOf(run.other) - 1]).toBe('--add-dir');
      } finally {
        keep();
      }
    });
  });

  test('go together into the real codex 0.178, which would keep a command it does not have', async () => {
    test.skip(!REAL_CODEX, 'E2E_REAL_CODEX names no codex-cli 0.178.0');
    const asked: string[] = [];
    // The stand-in model, over Responses: what the last user message said, and one answer.
    const model = http.createServer((req, res) => {
      let raw = '';
      req.on('data', (d) => { raw += d; });
      req.on('end', () => {
        if (req.method !== 'POST') { res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify({ object: 'list', data: [] })); return; }
        const input = (JSON.parse(raw || '{}').input ?? []) as Array<{ role?: string; content?: string | Array<{ text?: string }> }>;
        const last = input.filter((i) => i.role === 'user').at(-1)?.content ?? '';
        asked.push(typeof last === 'string' ? last : last.map((c) => c.text ?? '').join('\n'));
        const n = asked.length;
        const item = { type: 'message', id: `msg_${n}`, role: 'assistant', status: 'completed', content: [{ type: 'output_text', text: `answer ${n}`, annotations: [] }] };
        const response = { id: `resp_${n}`, object: 'response', created_at: Math.floor(Date.now() / 1000), model: 'stand-in-coder', status: 'completed', output: [item],
          usage: { input_tokens: 10, output_tokens: 1, total_tokens: 11, input_tokens_details: { cached_tokens: 0 }, output_tokens_details: { reasoning_tokens: 0 } } };
        res.writeHead(200, { 'content-type': 'text/event-stream' });
        const send = (type: string, d: Record<string, unknown>) => res.write(`event: ${type}\ndata: ${JSON.stringify({ type, ...d })}\n\n`);
        send('response.created', { response: { ...response, status: 'in_progress', output: [] } });
        send('response.output_item.added', { output_index: 0, item: { ...item, status: 'in_progress' } });
        send('response.output_item.done', { output_index: 0, item });
        send('response.completed', { response });
        res.end();
      });
    });
    await new Promise<void>((resolve) => model.listen(0, '127.0.0.1', resolve));
    try {
      await scenario('real', 31722, (home, project) => {
        fs.writeFileSync(path.join(home, '.codex', 'config.toml'), [
          'model = "stand-in-coder"', 'model_provider = "standin"', 'check_for_update_on_startup = false', '',
          '[model_providers.standin]', 'name = "Stand-in"', `base_url = "http://127.0.0.1:${(model.address() as AddressInfo).port}/v1"`, 'wire_api = "responses"', '',
          `[projects.${JSON.stringify(fs.realpathSync(project))}]`, 'trust_level = "trusted"', ''].join('\n'));
        return { agents: [{ id: 'cx', name: 'Codex Worker', provider: 'codex' }], codex: REAL_CODEX! };
      }, async (run) => {
        const { page, list } = run;
        const screens: Record<string, string> = {};
        const keep = () => recordValues({ asked, screens });
        await page.evaluate(() => (window as unknown as Api).electronAPI.agent.start({ id: 'cx', prompt: 'Say you are ready' }));
        await expect.poll(async () => asked.length > 0 && (await list()).find((a) => a.id === 'cx')?.status, { timeout: 120_000 }).toBe('idle');
        try {
          // 1.
          await run.typeWhileTarsWrites('cx', 'NOTE-real');
          await expect.poll(() => asked.at(-1), { timeout: 30_000 }).toBe(WORD);
          expect(asked.some((t) => t.includes('NOTE-real'))).toBe(true);
          await expect.poll(async () => (await list()).find((a) => a.id === 'cx')?.status, { timeout: 30_000 }).toBe('idle');
          // 2.
          await run.dropSkill('cx');
          await expect.poll(() => asked.at(-1), { timeout: 30_000 }).toBe(SKILL_TEXT);
          // 5. Nothing typed for the second project.
          const before = asked.length;
          await run.addSecondProject('cx');
          screens.afterSecondProject = await run.screen('cx');
          keep();
          expect(screens.afterSecondProject).not.toContain('/add-dir');
          expect(asked).toHaveLength(before);
          // Why: codex says it has no such command, and keeps the line in its field.
          await page.evaluate((text) => (window as unknown as Api).electronAPI.agent.sendLine({ id: 'cx', text }), `/add-dir ${run.other}`);
          await new Promise((r) => setTimeout(r, 3000));
          screens.afterAddDir = await run.screen('cx');
          keep();
          expect(screens.afterAddDir).toContain("Unrecognized command '/add-dir'");
          expect(asked).toHaveLength(before);
        } finally {
          keep();
        }
      });
    } finally {
      model.close();
    }
  });
});

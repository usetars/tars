import { test, expect, _electron as electron, type Locator } from '@playwright/test';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { execFileSync } from 'child_process';
import { pathToFileURL } from 'url';
import { launchSandboxed, listenForErrors, recordValues, removeHome, stepShot, writeNodeCli } from './fixture.mjs';
import { DEV_URL, apiPort } from './ports.mjs';

/**
 * The question of an agent keeps its place above the terminal, in the agent's window: the terminal keeps the size its
 * program drew the question at, and is shown behind the question's block, its last rows first. In the real app, for
 * each program a question comes from, played by a stand-in that writes down every size it is given and every key:
 * - codex (e2e/fake-codex.mjs), its question on its screen, answered by a key Tars types;
 * - Claude Code with the state mod, Qwen Code and Kilo, their question asked of Tars, answered by Tars;
 * - Claude Code at its own dialog, which Tars only knows to be open, answered by a person in the terminal.
 * Qwen Code's terminal is given 120 columns first, more than the window shows.
 * Frames: `Agent states (2.1.3) · agent window, a long question`, and its narrowest window.
 *
 * How it can fail, written before the code:
 * 1. the window opened on an open question gives the program another size, at 1440 by 900 or at 1200 by 800, or the
 *    window made smaller does; or the window draws other rows than the program's;
 * 2. the block writes the question twice, or a question read on a screen does not say how many lines it has;
 * 3. the block and the notices under it take more than 40 % of the column, or an answer is out of reach, or the end of
 *    the question cannot be scrolled to inside the block;
 * 4. the terminal's last rows, where a program puts its choices, are not the ones shown;
 * 5. while the question is open, the wheel does not reach the terminal's first row, the field under it takes no text,
 *    or a key typed in the terminal does not reach the program;
 * 6. the program is given a size between the answer and the moment it has it: it would draw its screen again under the key;
 * 7. once it is answered, the terminal does not take its place back, takes it more than once, or not all of it;
 * 8. an uncaught error in the page;
 * 9. on the Dashboard, the question opened whole over its panel (show all) gives the program another size.
 * The artefact: values.json (each size and key with its time, what the window showed) and a screenshot of each step.
 */

type Program = 'codex' | 'claude' | 'claude-dialog' | 'qwen-code' | 'kilo';
type Entry = { at: number; size?: [number, number]; key?: string; answered?: string };
type Size = { cols: number; rows: number };

const CASES: Array<{ program: Program; port: number; size?: Size }> = [
  { program: 'codex', port: 32081 },
  { program: 'claude', port: 32084 },
  { program: 'claude-dialog', port: 32087 },
  { program: 'qwen-code', port: 32090, size: { cols: 120, rows: 40 } },
  { program: 'kilo', port: 32093 },
];

const softly = expect.configure({ soft: true });

/** Long enough for its block to scroll. Letters only: the stand-in of codex reads one word. */
const TAG = `tide${'harbor'.repeat(70)}END`;
const COMMAND = `npm run build && ${'npm test && '.repeat(60)}echo QUESTION-ENDS-HERE`;
const FIRST = 'FIRST-ROW-OF-THE-SCREEN';
const LAST = 'LAST-ROW-OF-THE-SCREEN';

/** Every size the program is given, and every key, with their time. */
const WITNESS = (log: string) => [
  "const fs = require('fs');",
  `const note = (e) => fs.appendFileSync(${JSON.stringify(log)}, JSON.stringify({ at: Date.now(), ...e }) + '\\n');`,
  "if (process.stdout.isTTY && process.stdin.isTTY) {",
  "  note({ size: [process.stdout.columns, process.stdout.rows] });",
  "  process.stdout.on('resize', () => note({ size: [process.stdout.columns, process.stdout.rows] }));",
  "  process.stdin.on('data', d => note({ key: String(d) }));",
  "}",
];

function codexCli(home: string, log: string): string {
  const bin = path.join(home, 'bin');
  fs.mkdirSync(bin, { recursive: true });
  return writeNodeCli(path.join(bin, process.platform === 'win32' ? 'codex.cjs' : 'codex'), [
    ...WITNESS(log),
    `process.env.FAKE_CODEX_LOG = ${JSON.stringify(path.join(home, 'codex.jsonl'))};`,
    `import(${JSON.stringify(pathToFileURL(path.resolve('e2e', 'fake-codex.mjs')).href)});`,
    '',
  ].join('\n'));
}

/** A program that fills its screen, draws it again at each size it is given, and asks once: Tars, or in its own dialog. */
function standIn(home: string, log: string, dialog: boolean): string {
  return writeNodeCli(path.join(home, 'stand-in.cjs'), [
    "if (!process.stdout.isTTY || process.argv.includes('--version')) { console.log('2.1.312 (Claude Code)'); process.exit(0); }",
    ...WITNESS(log),
    "const session = require('crypto').randomUUID();",
    "let state = 'asking';",
    "const draw = () => {",
    "  const rows = process.stdout.rows;",
    `  const lines = ${JSON.stringify(dialog)} && state === 'asking'`,
    "    ? [' Bash command', '   npm run build', ' Do you want to proceed?', ' \\u276f 1. Yes', '   2. No', ' Esc to cancel'] : [state];",
    `  const all = [${JSON.stringify(FIRST)}, ...Array.from({ length: Math.max(rows - lines.length - 3, 0) }, (_, i) => 'row ' + (i + 2)), ...lines, ${JSON.stringify(LAST)}];`,
    "  process.stdout.write('\\x1b[2J\\x1b[3J\\x1b[H' + all.slice(-(rows - 1)).join('\\r\\n'));",
    "};",
    "const post = (route, body) => fetch(process.env.CLAUDE_MGR_API_URL + route, { method: 'POST',",
    "  headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + process.env.CLAUDE_MGR_API_TOKEN },",
    "  body: JSON.stringify({ agent_id: process.env.CLAUDE_AGENT_ID, session_id: session, ...body }) }).then(r => r.json());",
    "const pause = ms => new Promise(r => setTimeout(r, ms));",
    "process.stdin.setRawMode(true);",
    "process.stdout.on('resize', draw);",
    "(async () => {",
    "  draw();",
    "  await post('/api/hooks/status', { status: 'idle', source: 'startup' });",
    "  await post('/api/hooks/status', { status: 'running', event: 'UserPromptSubmit', current_task: 'Build it' });",
    ...(dialog ? [
      "  const taken = new Promise(r => process.stdin.on('data', d => { if (String(d) === '1') r(); }));",
      "  await post('/api/hooks/status', { status: 'waiting', waiting_reason: 'permission', tool_name: 'Bash', tool_input: { command: 'npm run build' } });",
      "  await taken;",
      "  note({ answered: '1' });",
    ] : [
      "  let answer;",
      `  do answer = await post('/api/hooks/permission', { tool: 'Bash', input: { command: ${JSON.stringify(COMMAND)} }, tool_use_id: 'toolu_1' });`,
      "  while (answer.decision === 'pending');",
      "  note({ answered: answer.decision });",
    ]),
    "  state = 'at work'; draw();",
    // A program goes on a moment after its answer, and only then says that it works.
    "  await pause(1500);",
    "  await post('/api/hooks/status', { status: 'running', event: 'PostToolUse' });",
    "})();",
    '',
  ].join('\n'));
}

/** Whether a row of the terminal holding `text` can be seen: nothing is drawn over it, nothing clips it. */
const rowShows = (view: Locator, text: string) => view.evaluate((el, wanted) => {
  const row = [...el.querySelectorAll('[data-agent-terminal] .xterm-rows > div')].reverse()
    .find((r) => (r.textContent ?? '').replace(/\s+/g, ' ').includes(wanted));
  if (!row) return false;
  const box = row.getBoundingClientRect();
  return !!document.elementFromPoint(box.left + 12, box.top + box.height / 2)?.closest('[data-agent-terminal]');
}, text);

/** Whether a click at the button's own middle reaches it. */
const inReach = (button: Locator) => button.evaluate((el) => {
  const box = el.getBoundingClientRect();
  return document.elementFromPoint(box.left + box.width / 2, box.top + box.height / 2)?.closest('button') === el;
});

for (const { program, port, size } of CASES) {
  test(`the question of an agent keeps its place above the terminal: ${program}`, async () => {
    test.setTimeout(240_000);
    const codex = program === 'codex';
    const dialog = program === 'claude-dialog';
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'dorothy-e2e-window-question-'));
    const project = path.join(home, 'projects', 'harbor');
    const dir = path.join(home, '.tars');
    for (const d of [project, dir, path.join(home, '.codex')]) fs.mkdirSync(d, { recursive: true });
    execFileSync('git', ['init', '-q', project]);
    const log = path.join(home, 'program.jsonl');
    const cli = codex ? codexCli(home, log) : standIn(home, log, dialog);
    fs.writeFileSync(path.join(dir, 'agents.json'), JSON.stringify([{
      id: 'w', name: 'Harbor Worker', character: 'robot', provider: dialog ? 'claude' : program, status: 'idle', role: 'worker', permissionMode: 'normal',
      projectPath: project, skills: [], ...(codex ? {} : { cliPath: cli }), createdAt: '2026-12-24T08:00:00.000Z', lastActivity: '2026-12-24T08:00:00.000Z',
    }], null, 2));
    fs.writeFileSync(path.join(dir, 'projects.json'), JSON.stringify([project]));
    fs.writeFileSync(path.join(dir, 'hermes-connection.json'), JSON.stringify({ mode: 'local', localPort: 9, authMode: 'token' }));
    fs.writeFileSync(path.join(dir, 'app-settings.json'), JSON.stringify({
      autoStartAgentsOnLaunch: false, ollamaBaseUrl: 'http://127.0.0.1:9', ...(codex ? { cliPaths: { codex: cli } } : {}),
    }));

    const entries = (): Entry[] => (fs.existsSync(log) ? fs.readFileSync(log, 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l) as Entry) : []);
    const sizes = (since: number) => entries().filter((e) => e.size && e.at >= since);
    const values: Record<string, unknown> = { program };
    const errors: string[] = [];
    const keep = (more: Record<string, unknown>) => { Object.assign(values, more); recordValues({ ...values, entries: entries(), errors }); };

    const app = await launchSandboxed(electron, home, {
      env: { NODE_ENV: 'development', DOROTHY_DEV_URL: DEV_URL, DOROTHY_API_PORT: apiPort(port), DOROTHY_E2E: '1' },
    });
    try {
      const page = await app.firstWindow();
      listenForErrors(page, errors);
      await page.setViewportSize({ width: 1440, height: 900 });
      // On the Dashboard its panel gives the terminal its size; on Settings nothing does but this test.
      await page.goto(`${DEV_URL}/${size ? 'settings' : ''}`, { waitUntil: 'domcontentloaded' });
      await page.waitForFunction(() => !!window.electronAPI);
      if (size) await page.evaluate((s) => window.electronAPI!.agent!.resize({ id: 'w', ...s }), size);
      await page.evaluate((prompt) => window.electronAPI!.agent!.start({ id: 'w', prompt }), codex ? `Please APPROVE ${TAG}` : 'Build it');

      const ptySize = () => app.evaluate((_e, dist) => {
        const req = process.mainModule!.require;
        const pty = req(`${dist}/core/pty-manager.js`).ptyProcesses.get(req(`${dist}/core/agent-manager.js`).agents.get('w')?.ptyId);
        return pty ? { cols: pty.cols as number, rows: pty.rows as number } : null;
      }, path.resolve('electron', 'dist'));
      const asks = () => page.evaluate(async () => {
        const a = await window.electronAPI!.agent!.get('w');
        return !!a && a.status === 'waiting' && (!!a.permissionAsk || !!a.waitingOn);
      });
      await expect.poll(asks, { message: 'the question is open', timeout: 90_000 }).toBe(true);
      await page.waitForTimeout(4_000);
      const asked = (await ptySize())!;
      const openedAt = Date.now();

      // 9. On the Dashboard, the question opened whole over its panel's terminal.
      if (!size && !dialog) {
        const panel = page.locator('[data-agent-panel="w"]');
        await panel.getByRole('button', { name: 'show all', exact: true }).click({ timeout: 30_000 });
        await expect(panel.locator('[data-ask-details]')).toBeVisible();
        await page.waitForTimeout(1_500);
        keep({ dashboard: { asked, given: sizes(openedAt), now: await ptySize() } });
        await stepShot(page, '0-dashboard-whole');
        expect.soft(sizes(openedAt), 'sizes given to the program by its panel').toEqual([]);
        expect.soft(await inReach(panel.getByRole('button', { name: 'allow', exact: true })), 'allow in reach on the Dashboard').toBe(true);
      }

      const openWindow = async (width: number, height: number): Promise<Locator> => {
        // Off the Dashboard first: its panel would give the terminal the size of the new window itself.
        await page.goto(`${DEV_URL}/agents`, { waitUntil: 'domcontentloaded' });
        await page.setViewportSize({ width, height });
        await page.locator('[data-agent-card="w"]').getByRole('button', { name: 'open', exact: true }).click({ timeout: 60_000 });
        const view = page.getByRole('dialog');
        await expect(view.locator('.xterm-screen').first()).toBeVisible({ timeout: 60_000 });
        await page.waitForTimeout(3_000);
        return view;
      };

      for (const [width, height] of [[1200, 800], [1440, 900]] as const) {
        const view = await openWindow(width, height);
        const at = `${width} by ${height}`;
        const seen = await view.evaluate((el) => {
          const terminal = el.querySelector<HTMLElement>('[data-agent-terminal]');
          const notices = el.querySelector<HTMLElement>('[data-agent-notices]');
          const details = el.querySelector<HTMLElement>('[data-ask-details]');
          const column = terminal?.parentElement;
          return {
            column: column?.clientHeight ?? 0, notices: notices?.offsetHeight ?? null,
            details: details ? { shown: details.clientHeight, whole: details.scrollHeight } : null,
            rows: el.querySelectorAll('[data-agent-terminal] .xterm-rows > div').length,
            question: el.querySelector<HTMLElement>('[data-permission-ask="w"]')?.innerText ?? null,
          };
        });
        const shown = { last: await rowShows(view, codex ? 'Press enter to confirm' : LAST) };
        keep({ [at]: { asked, now: await ptySize(), given: sizes(openedAt), seen, shown } });
        await stepShot(page, `1-open-${width}`);

        // 1.
        expect.soft(sizes(openedAt), `sizes given to the program by its window, ${at}`).toEqual([]);
        expect.soft(await ptySize(), `the terminal's size, ${at}`).toEqual(asked);
        expect.soft(seen.rows, `the rows drawn, ${at}`).toBe(asked.rows);
        // 4.
        expect.soft(shown.last, `the last row is shown, ${at}`).toBe(true);
        if (dialog) { expect.soft(seen.question, 'Tars holds no question of a dialog').toBeNull(); continue; }
        // 2.
        const question = (seen.question ?? '').replace(/\s+/g, codex ? '' : ' ');
        expect.soft(question.split(codex ? 'Wouldyouliketorun' : 'QUESTION-ENDS-HERE').length - 1, `times the question is written, ${at}`).toBe(1);
        if (codex) expect.soft(seen.question, `its number of lines, ${at}`).toMatch(/\d+ lines · asked at \d\d:\d\d/);
        // 3.
        expect.soft(seen.notices, `the block and the notices, ${at}`).not.toBeNull();
        expect.soft(seen.notices ?? Infinity, `at most 40 % of the column, ${at}`).toBeLessThanOrEqual(Math.ceil(seen.column * 0.4));
        const ask = view.locator('[data-permission-ask="w"]').first();
        for (const name of ['allow', 'deny', 'ask in terminal']) {
          expect.soft(await inReach(ask.getByRole('button', { name, exact: true })), `${name} in reach, ${at}`).toBe(true);
        }
        expect(seen.details!.whole, `the question is longer than its block, else this proves nothing, ${at}`).toBeGreaterThan(seen.details!.shown);
        const details = ask.locator('[data-ask-details]');
        await details.hover();
        await page.mouse.wheel(0, 20_000);
        await softly.poll(() => details.evaluate((el) => Math.round(el.scrollHeight - el.clientHeight - el.scrollTop)), { message: `its end scrolled to, ${at}`, timeout: 5_000 }).toBeLessThanOrEqual(1);
      }

      // 1, the window made smaller and larger again under the open question.
      for (const [width, height] of [[1200, 800], [1440, 900]] as const) {
        await page.setViewportSize({ width, height });
        await page.waitForTimeout(1_500);
      }
      const shrunk = sizes(openedAt);
      keep({ shrunk });
      expect.soft(shrunk, 'sizes given by the window made smaller').toEqual([]);

      // 5. In the window as it is, at 1440 by 900.
      const view = page.getByRole('dialog');
      const terminal = view.locator('[data-agent-terminal]');
      await expect(terminal, 'the place of the terminal').toBeVisible({ timeout: 10_000 });
      await terminal.hover({ position: { x: 40, y: 60 } });
      const top = codex ? 'OpenAI Codex' : FIRST;
      for (let i = 0; i < 20 && !(await rowShows(view, top)); i++) { await page.mouse.wheel(0, -200); await page.waitForTimeout(100); }
      const wheel = await rowShows(view, top);
      await stepShot(page, '2-scrolled-up');
      const field = view.getByPlaceholder('type to the agent, or paste a task');
      await field.fill('a draft');
      const draft = await field.inputValue();
      await field.fill('');
      // Not into codex: Tars then no longer knows that its question is the one it read, and allows nothing.
      if (!codex) {
        await terminal.locator('.xterm-helper-textarea').first().focus();
        await page.keyboard.press('x');
        await softly.poll(() => entries().some((e) => e.key === 'x'), { message: 'a key reaches the program', timeout: 10_000 }).toBe(true);
      }
      keep({ whileOpen: { wheel, draft, given: sizes(openedAt) } });
      expect.soft(wheel, 'the wheel reaches the first row').toBe(true);
      expect.soft(draft, 'the field takes text').toBe('a draft');
      expect.soft(sizes(openedAt), 'sizes given while the question was open').toEqual([]);

      // 6. Answered: from the window, or at the program's own dialog.
      const banner = await view.locator('[data-task-banner]').count();
      const answeredFrom = Date.now();
      if (dialog) {
        await terminal.locator('.xterm-helper-textarea').first().focus();
        await page.keyboard.press('1');
      } else {
        await view.locator('[data-permission-ask="w"]').first().getByRole('button', { name: 'allow', exact: true }).click();
      }
      const had = () => entries().find((e) => e.at >= answeredFrom && (codex ? e.key === '1' : !!e.answered));
      await expect.poll(() => !!had(), { message: 'the program has its answer', timeout: 60_000 }).toBe(true);
      await expect.poll(asks, { message: 'the question is over', timeout: 60_000 }).toBe(false);
      await page.waitForTimeout(6_000);
      const given = sizes(answeredFrom);
      const bannerWent = banner - await view.locator('[data-task-banner]').count();
      const after = await view.evaluate((el) => {
        const box = el.querySelector<HTMLElement>('[data-agent-terminal]');
        const screen = box?.querySelector<HTMLElement>('.xterm-screen');
        return { box: box?.clientHeight ?? 0, screen: screen?.offsetHeight ?? 0, rows: box?.querySelectorAll('.xterm-rows > div').length ?? 0, notices: el.querySelector<HTMLElement>('[data-agent-notices]')?.offsetHeight ?? null };
      });
      keep({ answered: { had: had(), given, bannerWent, after, now: await ptySize() } });
      await stepShot(page, '3-answered');
      expect.soft(given.filter((e) => e.at < had()!.at), 'sizes given before the program had its answer').toEqual([]);
      // 7. Codex's turn ends on its answer, and its task's banner gives its rows back then: one size more, and only then.
      expect.soft(given.length, 'the terminal takes its place back').toBeGreaterThan(0);
      expect.soft(given.length, 'and does it once').toBeLessThanOrEqual(1 + bannerWent);
      expect.soft(after.box - after.screen, 'the terminal fills its place, to a row').toBeLessThan(16 + 2 * (after.screen / Math.max(after.rows, 1)));
      expect.soft((await ptySize())!.rows, 'the program has the rows the window draws').toBe(after.rows);
      // 8.
      expect(errors).toEqual([]);
    } finally {
      await app.close();
      await removeHome(home);
    }
  });
}

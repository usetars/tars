import { test, expect, _electron as electron, type ElectronApplication, type Locator, type Page } from '@playwright/test';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import type { DatabaseSync as Database } from 'node:sqlite';
import { launchSandboxed, listenForErrors, recordValues, removeHome, stepShot } from './fixture.mjs';
import { DEV_URL, apiPort } from './ports.mjs';

/**
 * The past sessions of every CLI, on a project's page of the real app (8.07 and 8.08 of design/b/projects.pen;
 * electron/services/project-sessions.ts). Each CLI's files are written as its public code or Tars's measures say
 * (__tests__/electron/services/project-sessions.test.ts); no CLI runs. How it can fail:
 * 1. a CLI's sessions are missing, or are not said as the others': its row, its number in the tile, its filter;
 * 2. one opened to be read shows no words, or a tool's;
 * 3. a CLI Tars does not read is not named;
 * 4. something is read before a page asks: the list of projects knows a folder of codex's before the first page of it, or
 *    not after it;
 * 5. after a restart, what has not changed is read again: here, one whose words changed under an unchanged date and size
 *    keeps the title Tars knew.
 * Red on the build before (feat/v3-projects-page): no row but those of claude, codex and Tars's own pi agents, no tile.
 * The artefact: values.json (what each state says, the lists before and after the restart) and a screenshot per step.
 * Reproduce: npx playwright test e2e/sessions-every-cli.spec.ts --retries=0
 */

const SPLASH = 'div.fixed.inset-0.z-\\[200\\]';
const DAY = 86_400_000;
const NOON = Date.parse('2026-12-10T12:00:00Z');
const id = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const at = (daysAgo: number) => new Date(NOON - daysAgo * DAY).toISOString();
const words = async (where: Locator) => (await where.innerText()).replace(/\s+/g, ' ').trim();

/** Written with a whole second for date, so that it can be given back exactly. */
function write(file: string, records: unknown[], daysAgo: number): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, records.map(r => `${JSON.stringify(r)}\n`).join(''));
  fs.utimesSync(file, new Date(NOON), new Date(NOON - daysAgo * DAY));
}

/** OpenCode's own database, or Kilo's: the tables of OpenCode 2 when `two`, else those of OpenCode 1, which are Kilo's too. */
function database(file: string, folder: string, session: string, title: string, two: boolean): void {
  const { DatabaseSync } = process.getBuiltinModule('node:sqlite') as { DatabaseSync: typeof Database };
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const db = new DatabaseSync(file);
  const sessions = two ? 'session_v2' : 'session';
  db.exec(`CREATE TABLE ${sessions} (id text PRIMARY KEY, parent_id text, directory text NOT NULL, title text, time_created integer NOT NULL, time_updated integer NOT NULL)`);
  const when = NOON - 4 * DAY;
  db.prepare(`INSERT INTO ${sessions} VALUES (?, NULL, ?, ?, ?, ?)`).run(session, folder, title, when, when);
  if (two) {
    db.exec('CREATE TABLE session_message (id text PRIMARY KEY, session_id text, type text, seq integer, time_created integer, data text)');
    db.exec('CREATE TABLE session_part (message_id text, session_id text, ordinal integer, type text, data text)');
    db.prepare('INSERT INTO session_message VALUES (?, ?, ?, ?, ?, ?)').run('m0', session, 'user', 0, when, JSON.stringify({ text: 'Count the barrels.' }));
    db.prepare('INSERT INTO session_message VALUES (?, ?, ?, ?, ?, ?)').run('m1', session, 'assistant', 1, when, '{}');
    db.prepare('INSERT INTO session_part VALUES (?, ?, ?, ?, ?)').run('m1', session, 0, 'tool', JSON.stringify({ type: 'tool', text: 'a tool wrote this' }));
    db.prepare('INSERT INTO session_part VALUES (?, ?, ?, ?, ?)').run('m1', session, 1, 'text', JSON.stringify({ type: 'text', text: 'There are forty.' }));
  } else {
    db.exec('CREATE TABLE message (id text PRIMARY KEY, session_id text, time_created integer, time_updated integer, data text)');
    db.exec('CREATE TABLE part (id text PRIMARY KEY, message_id text, session_id text, time_created integer, time_updated integer, data text)');
    for (const [n, role, text] of [[0, 'user', 'Weigh the grain.'], [1, 'assistant', 'It weighs nine tons.']] as const) {
      db.prepare('INSERT INTO message VALUES (?, ?, ?, ?, ?)').run(`m${n}`, session, when + n, when + n, JSON.stringify({ role }));
      db.prepare('INSERT INTO part VALUES (?, ?, ?, ?, ?, ?)').run(`p${n}`, `m${n}`, session, when + n, when + n, JSON.stringify({ type: 'text', text }));
    }
  }
  db.close();
}

function seed() {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'dorothy-e2e-every-cli-'));
  const real = fs.realpathSync(home);
  const folder = (name: string) => path.join(real, 'projects', name);
  for (const name of ['atlas-demo', 'codex-only']) fs.mkdirSync(folder(name), { recursive: true });
  const atlas = folder('atlas-demo');
  const dir = path.join(home, '.tars');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'agents.json'), JSON.stringify([{
    id: 'amp', name: 'Scribe', character: 'robot', provider: 'amp', status: 'idle', role: 'worker', projectPath: atlas, skills: [], createdAt: at(9), lastActivity: at(9),
  }]));
  fs.writeFileSync(path.join(dir, 'projects.json'), JSON.stringify([atlas]));
  fs.writeFileSync(path.join(dir, 'hermes-connection.json'), JSON.stringify({ mode: 'local', localPort: 9, authMode: 'token' }));
  fs.writeFileSync(path.join(dir, 'app-settings.json'), JSON.stringify({ autoStartAgentsOnLaunch: false, ollamaBaseUrl: 'http://127.0.0.1:9' }));

  const dashed = (p: string) => p.replace(/[^a-zA-Z0-9]/g, '-');
  const claude = path.join(home, '.claude', 'projects', dashed(atlas), `${id(1)}.jsonl`);
  write(claude, [
    { type: 'user', uuid: 'u', sessionId: id(1), cwd: atlas, timestamp: at(1), message: { role: 'user', content: 'Plan the harvest.' } },
    { type: 'assistant', uuid: 'a', sessionId: id(1), cwd: atlas, timestamp: at(1), message: { role: 'assistant', model: 'claude-opus-5-5', content: [{ type: 'text', text: 'Three steps.' }] } },
  ], 1);
  const codex = (n: number, cwd: string, said: string, daysAgo: number) => write(path.join(home, '.codex', 'sessions', '2026', '12', '08', `rollout-2026-12-08T10-00-00-${id(n)}.jsonl`), [
    { timestamp: at(daysAgo), type: 'session_meta', payload: { id: id(n), cwd, source: 'cli', timestamp: at(daysAgo) } },
    { timestamp: at(daysAgo), type: 'event_msg', payload: { type: 'item_completed', item: { type: 'UserMessage', content: [{ type: 'text', text: said }] } } },
    { timestamp: at(daysAgo), type: 'event_msg', payload: { type: 'item_completed', item: { type: 'AgentMessage', content: [{ type: 'text', text: 'It is done.' }] } } },
  ], daysAgo);
  codex(2, atlas, 'Mend the fence.', 2);
  codex(3, folder('codex-only'), 'Paint the door.', 3);
  write(path.join(home, '.qwen', 'projects', dashed(process.platform === 'win32' ? atlas.toLowerCase() : atlas), 'chats', `${id(4)}.jsonl`), [
    { uuid: 'u', sessionId: id(4), timestamp: at(3), type: 'user', cwd: atlas, message: { role: 'user', parts: [{ text: 'Water the beans.' }] } },
    { uuid: 'a', sessionId: id(4), timestamp: at(3), type: 'assistant', cwd: atlas, message: { role: 'model', parts: [{ text: 'a thought', thought: true }, { text: 'They are watered.' }] } },
  ], 3);
  write(path.join(home, '.pi', 'agent', 'sessions', '--atlas--', `2026-12-05_${id(5)}.jsonl`), [
    { type: 'session', version: 3, id: id(5), timestamp: at(5), cwd: atlas },
    { type: 'message', timestamp: at(5), message: { role: 'user', content: 'Sharpen the tools.' } },
    { type: 'message', timestamp: at(5), message: { role: 'assistant', stopReason: 'stop', content: [{ type: 'text', text: 'They are sharp.' }] } },
  ], 5);
  const data = path.join(home, '.local', 'share');
  database(path.join(data, 'opencode', 'opencode.db'), atlas, 'ses_e2eOpencode2', 'Barrels in the cellar', true);
  database(path.join(data, 'kilo', 'kilo.db'), atlas, 'ses_e2eKilo00001', 'Grain in the barn', false);
  return { home, atlas, folder, claude, index: path.join(home, '.tars-private', 'sessions-index.json') };
}

async function launch(home: string, port: number, errors: string[]): Promise<{ app: ElectronApplication; page: Page; go: (route: string) => Promise<void> }> {
  const app = await launchSandboxed(electron, home, { env: { NODE_ENV: 'development', DOROTHY_DEV_URL: DEV_URL, DOROTHY_API_PORT: apiPort(port), DOROTHY_E2E: '1' } });
  const page = await app.firstWindow();
  listenForErrors(page, errors);
  await page.setViewportSize({ width: 1600, height: 1000 });
  const go = async (route: string) => {
    await page.goto(`${DEV_URL}${route}`, { waitUntil: 'domcontentloaded' });
    await expect(page.locator(SPLASH)).toHaveCount(0, { timeout: 60_000 });
  };
  return { app, page, go };
}

const projects = (page: Page) => page.evaluate(async () => (await window.electronAPI!.fs.listProjects()).map(p => p.path));
const list = (page: Page, projectPath: string) => page.evaluate(p => window.electronAPI!.sessions!.list({ projectPath: p }), projectPath);

/** What main knows once it has read and counted everything. */
async function settled(page: Page, projectPath: string) {
  await expect.poll(async () => { const l = await list(page, projectPath); return !l.reading && !l.counting; }, { timeout: 30_000 }).toBe(true);
  return list(page, projectPath);
}

test('a project says the sessions of every CLI alike, reads them once, and only when a page asks', async () => {
  test.setTimeout(300_000);
  const { home, atlas, folder, claude, index } = seed();
  const errors: string[] = [];
  const seen: Record<string, unknown> = {};
  const href = `/project?path=${encodeURIComponent(atlas)}`;
  try {
    const first = await launch(home, 32076, errors);
    try {
      const { page, go } = first;
      // 4. Tars has started and the window lists its projects: no session was looked at.
      await go('/agents');
      seen.projectsBefore = await projects(page);
      expect(seen.projectsBefore).not.toContain(folder('codex-only'));
      expect(fs.existsSync(index)).toBe(false);

      // 1. Every CLI in the tile, in the rows and in the filter, the last worked in first.
      await go(href);
      const kept = page.getByRole('region', { name: 'Sessions', exact: true });
      const tile = page.locator('[data-project-tile="Sessions"]');
      await expect(tile).toContainText('6', { timeout: 60_000 });
      await expect(kept.getByText('still reading')).toHaveCount(0, { timeout: 60_000 });
      seen.tile = await words(tile);
      expect((seen.tile as string).replace(/^Sessions 6 /, '').split(' · ').sort()).toEqual(['claude 1', 'codex 1', 'kilo 1', 'opencode 1', 'pi 1', 'qwen 1'].sort());
      const rows = kept.locator('[data-session-row]');
      await expect(rows).toHaveCount(5);
      await kept.getByRole('button', { name: 'Show 1 more', exact: true }).click();
      await expect(rows).toHaveCount(6);
      await expect(kept.getByText('2 messages')).toHaveCount(6, { timeout: 30_000 });
      seen.rows = await Promise.all((await rows.all()).map(words));
      expect((seen.rows as string[]).map(row => row.replace(/ 2 messages.*$/, '')).sort()).toEqual([
        'Barrels in the cellar opencode', 'Grain in the barn kilo', 'Mend the fence. codex', 'Plan the harvest. claude', 'Sharpen the tools. pi', 'Water the beans. qwen',
      ]);
      expect((seen.rows as string[])[0]).toMatch(/^Plan the harvest\./);
      // 3. The one Tars does not read.
      await expect(kept.getByText(/^Not read: .*\bamp\b/)).toBeVisible();
      await stepShot(page, '01-every-cli');

      // 2. One of a database, opened to be read, once the filter has left it alone.
      await kept.getByRole('radio', { name: 'opencode', exact: true }).click();
      await expect(rows).toHaveCount(1);
      await rows.getByRole('button').click();
      const reading = page.locator('[data-session]');
      await expect(reading).toContainText('Count the barrels.', { timeout: 30_000 });
      await expect(reading).toContainText('There are forty.');
      await expect(reading).not.toContainText('a tool wrote this');
      seen.reading = await words(reading);
      await stepShot(page, '02-read');

      // 4. The folder codex worked in is now one the list offers.
      await expect.poll(() => projects(page), { timeout: 30_000 }).toContain(folder('codex-only'));
      seen.before = await settled(page, atlas);
      await expect.poll(() => fs.existsSync(index) && fs.readFileSync(index, 'utf8').includes('Plan the harvest'), { timeout: 60_000 }).toBe(true);
      expect(fs.readFileSync(index, 'utf8')).not.toContain('Paint the door');
    } finally { await first.app.close(); }

    // 5. Other words, of the same length, under the same date: whoever reads the file again says them.
    const { mtime, atime, size } = fs.statSync(claude);
    const file = fs.openSync(claude, 'r+');
    const text = Buffer.from(fs.readFileSync(claude, 'utf8').replace('Plan the harvest.', 'Skip the harvest.'));
    fs.writeSync(file, text, 0, text.length, 0);
    fs.closeSync(file);
    fs.utimesSync(claude, atime, mtime);
    expect(fs.statSync(claude).size).toBe(size);

    const second = await launch(home, 32079, errors);
    try {
      const { page, go } = second;
      await go(href);
      seen.after = await settled(page, atlas);
      expect((seen.after as { sessions: unknown }).sessions).toEqual((seen.before as { sessions: unknown }).sessions);
      await stepShot(page, '03-after-a-restart');
    } finally { await second.app.close(); }
    seen.errors = errors;
    expect(errors).toEqual([]);
  } finally {
    recordValues(seen);
    await removeHome(home);
  }
});

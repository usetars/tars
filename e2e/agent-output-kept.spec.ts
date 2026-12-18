import { test, expect, _electron as electron, type ElectronApplication, type Page } from '@playwright/test';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { launchSandboxed, recordValues, removeHome, stepShot } from './fixture.mjs';
import { DEV_URL, apiPort } from './ports.mjs';

/**
 * An agent's kept output lives in its own file, ~/.tars/agent-output/<id>.json, out of agents.json, and a restart of
 * Tars reads it back (BAC-929, the Audit's M1 on #973).
 *
 * Seeded as an install before BAC-929 left it: agents.json at version 4, each agent's kept output in its record. Two
 * agents, the reader and one to remove. Then Tars starts twice on that home.
 *
 * Asserted. First start: each agent's output is in its own file, the chunks as seeded, and the Logs page shows the
 * reader's. Then a chunk reaches the reader's output (appendAgentOutput, the path every terminal chunk takes) and the
 * second agent is removed: its file goes with it, and agents.json holds no output. Tars quits. Second start: agents.json
 * still holds none, the reader's file holds the seeded chunks and the one of the first start, and the Logs page shows
 * both. The artefact: values.json (the files' chunks, the records' keys, at each step) and the Logs page's screenshots.
 *
 * Seen red on the build before the fix (d65206382b, the PR's tests alone): no agent-output folder, agents.json keeps
 * every record's output.
 */

const READER = { id: 'out-reader-1', name: 'Kept Output Reader' };
const GONE = { id: 'out-gone-2', name: 'Agent Removed' };
const SEEDED = ['BAC929 seeded line one\r\n', 'BAC929 seeded line two\r\n'];
const LIVE = 'BAC929 written in the first start\r\n';

type Api = { electronAPI: { agent: { remove(id: string): Promise<unknown>; list(): Promise<Array<{ id: string }>> } } };

function readJson(file: string): unknown {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return null; }
}

test("an agent's output is kept in its own file, out of agents.json, and a restart reads it back", async () => {
  test.setTimeout(4 * 60_000);
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'dorothy-e2e-output-kept-'));
  const project = path.join(home, 'projects', 'demo');
  const dir = path.join(home, '.tars');
  const outDir = path.join(dir, 'agent-output');
  for (const d of [project, dir]) fs.mkdirSync(d, { recursive: true });
  const record = (a: { id: string; name: string }, output: string[]) => ({
    id: a.id, name: a.name, character: 'robot', provider: 'claude', status: 'idle', role: 'worker', permissionMode: 'normal',
    projectPath: project, skills: [], output, createdAt: '2026-12-17T08:00:00.000Z', lastActivity: '2026-12-17T08:00:00.000Z',
  });
  fs.writeFileSync(path.join(dir, 'agents.json'), JSON.stringify({ version: 4, savedAt: '2026-12-17T08:00:00.000Z',
    agents: [record(READER, SEEDED), record(GONE, ['BAC929 the removed agent\r\n'])] }, null, 2));
  fs.writeFileSync(path.join(dir, 'projects.json'), JSON.stringify([project]));
  fs.writeFileSync(path.join(dir, 'hermes-connection.json'), JSON.stringify({ mode: 'local', localPort: 9, authMode: 'token' }));
  fs.writeFileSync(path.join(dir, 'app-settings.json'), JSON.stringify({ autoStartAgentsOnLaunch: false, ollamaBaseUrl: 'http://127.0.0.1:9' }));

  const kept = (id: string) => readJson(path.join(outDir, `${id}.json`));
  /** The keys of each record in agents.json that carry an output. */
  const recordsWithOutput = () => {
    const file = readJson(path.join(dir, 'agents.json')) as { agents?: Array<Record<string, unknown>> } | null;
    return (file?.agents ?? []).filter(a => 'output' in a).map(a => a.id);
  };
  const values: Record<string, unknown> = {};
  const keep = (more: Record<string, unknown>) => { Object.assign(values, more); recordValues(values); };
  const dist = path.resolve('electron', 'dist');
  const launch = () => launchSandboxed(electron, home, {
    env: { NODE_ENV: 'development', DOROTHY_DEV_URL: DEV_URL, DOROTHY_API_PORT: apiPort(31536), DOROTHY_E2E: '1' },
  });
  const logsShow = async (page: Page, shot: string) => {
    await page.goto(`${DEV_URL}/logs`, { waitUntil: 'domcontentloaded' });
    await page.getByRole('button', { name: new RegExp(READER.name) }).click();
    const tail = page.locator('pre').filter({ hasText: 'BAC929 seeded line one' });
    await expect.soft(tail, 'the Logs page shows the kept output').toBeVisible({ timeout: 30_000 });
    const text = await tail.innerText().catch(() => '');
    await stepShot(page, shot);
    return text;
  };

  let app: ElectronApplication | undefined = await launch();
  try {
    const page = await app.firstWindow();
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.waitForFunction(() => !!(window as unknown as Partial<Api>).electronAPI, undefined, { timeout: 60_000 });

    // 1. Moved out at the load, each agent to its file.
    await expect.soft.poll(() => kept(READER.id), { message: "the reader's output, in its own file", timeout: 30_000 }).toEqual(SEEDED);
    keep({ firstStart: { reader: kept(READER.id), gone: kept(GONE.id) } });
    expect.soft(kept(GONE.id), "the other agent's output, in its own file").toEqual(['BAC929 the removed agent\r\n']);
    const firstLogs = await logsShow(page, 'logs-first-start');

    // 2. A terminal chunk, and an agent removed.
    await app.evaluate((_e, { dist, id, chunk }) => {
      const manager = process.mainModule!.require(`${dist}/core/agent-manager.js`);
      manager.appendAgentOutput(manager.agents.get(id), chunk);
    }, { dist, id: READER.id, chunk: LIVE });
    await page.evaluate(id => (window as unknown as Api).electronAPI.agent.remove(id), GONE.id);
    await expect.soft.poll(() => fs.existsSync(path.join(outDir, `${GONE.id}.json`)), { message: 'the removed agent takes its file', timeout: 15_000 }).toBe(false);
    await expect.soft.poll(recordsWithOutput, { message: 'agents.json: records holding an output', timeout: 15_000 }).toEqual([]);
    keep({ firstStartLogs: firstLogs.split('\n'), afterRemoval: { recordsWithOutput: recordsWithOutput(), goneFile: fs.existsSync(path.join(outDir, `${GONE.id}.json`)),
      backupRecordsWithOutput: ((readJson(path.join(dir, 'agents.backup.json')) as { agents?: Array<Record<string, unknown>> } | null)?.agents ?? []).filter(a => 'output' in a).map(a => a.id) } });
  } finally {
    await app.close().catch(() => undefined);
    app = undefined;
  }

  // 3. The quit wrote what the autosave had not: the chunk of the first start is in the reader's file.
  keep({ afterQuit: { reader: kept(READER.id), recordsWithOutput: recordsWithOutput() } });
  expect.soft(kept(READER.id), "the reader's file after the quit").toEqual([...SEEDED, LIVE]);
  expect.soft(recordsWithOutput(), 'agents.json after the quit').toEqual([]);

  // 4. A second start reads it back.
  app = await launch();
  try {
    const page = await app.firstWindow();
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.waitForFunction(() => !!(window as unknown as Partial<Api>).electronAPI, undefined, { timeout: 60_000 });
    const ids = (await page.evaluate(() => (window as unknown as Api).electronAPI.agent.list())).map(a => a.id);
    const inMemory = await app.evaluate((_e, { dist, id }) => (process.mainModule!.require(`${dist}/core/agent-manager.js`).agents.get(id)?.output ?? []) as string[], { dist, id: READER.id });
    const secondLogs = await logsShow(page, 'logs-second-start');
    keep({ secondStart: { agents: ids, inMemory, logs: secondLogs.split('\n'), recordsWithOutput: recordsWithOutput() } });
    expect.soft(ids, 'the fleet after the restart').toEqual([READER.id]);
    expect.soft(inMemory, "the reader's output, read back").toEqual([...SEEDED, LIVE]);
    expect.soft(secondLogs, 'the Logs page after the restart').toContain('BAC929 seeded line two');
    expect.soft(secondLogs, 'the Logs page after the restart: the chunk of the first start').toContain('BAC929 written in the first start');
    expect.soft(recordsWithOutput(), 'agents.json after the second start').toEqual([]);
  } finally {
    await app.close().catch(() => undefined);
    await removeHome(home);
  }
});

import { test, expect, _electron as electron, type ElectronApplication } from '@playwright/test';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { launchSandboxed, recordValues } from './fixture.mjs';
import { DEV_URL, apiPort } from './ports.mjs';

/**
 * What the Projects and Search pages of 3.0.0 ask of the engine, asked from the window of the real app
 * (services/project-sessions.ts, project-remove.ts, removed-projects.ts).
 *
 * Asserted:
 * 1. the past sessions of Tars's projects, a year old included, with their agent and their number of messages; a
 *    secret in one is masked, in its title and in its messages; a folder that is no project is not read;
 * 2. a project removed: refused while it would delete its agents, then done with its agents stopped and its chat
 *    settled; its files stay; it does not come back through Claude Code's folder, after a restart either; it is no
 *    longer the default project; added again, it is back.
 * The artefact: values.json with every answer.
 */

const S1 = 'e2e00000-0000-4000-8000-00000000e001';
const S2 = 'e2e00000-0000-4000-8000-00000000e002';
const S3 = 'e2e00000-0000-4000-8000-00000000e003';
const MAIN_ID = 'c0ffee00-0000-4000-8000-0000000000e1';
const SECRET = 'sk-ant-api03-ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789';
type Api = { electronAPI: Record<string, Record<string, (...a: unknown[]) => unknown>> };
type Row = { key: string; title: string | null; projectPath: string; messages: number | null; agent: { id: string } | null };

function transcript(home: string, folder: string, id: string, at: string, words: string[]) {
  const dir = path.join(home, '.claude', 'projects', folder.replace(/[^a-zA-Z0-9]/g, '-'));
  fs.mkdirSync(dir, { recursive: true });
  const lines = words.map((text, i) => (i % 2 === 0
    ? { type: 'user', uuid: `${id}-${i}`, sessionId: id, cwd: folder, timestamp: at, message: { role: 'user', content: text } }
    : { type: 'assistant', uuid: `${id}-${i}`, sessionId: id, cwd: folder, timestamp: at, message: { role: 'assistant', content: [{ type: 'text', text }, { type: 'tool_use', id: 't', name: 'Bash', input: { command: 'ls' } }] } }));
  fs.writeFileSync(path.join(dir, `${id}.jsonl`), `${lines.map((l) => JSON.stringify(l)).join('\n')}\n`);
}

function seed(home: string) {
  const dir = path.join(home, '.tars');
  const folder = (name: string) => { fs.mkdirSync(path.join(home, 'projects', name), { recursive: true }); return fs.realpathSync(path.join(home, 'projects', name)); };
  const [demo, side, other] = [folder('demo'), folder('side'), folder('other')];
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(demo, 'mine.txt'), 'mine');
  const agent = (id: string, name: string, extra: Record<string, unknown> = {}) => ({
    id, name, character: 'robot', provider: 'claude', status: 'idle', role: 'worker', projectPath: demo, skills: [],
    createdAt: '2026-12-22T08:00:00.000Z', lastActivity: '2026-12-22T08:00:00.000Z', ...extra,
  });
  fs.writeFileSync(path.join(dir, 'agents.json'), JSON.stringify([agent('lead', 'Lead', { role: 'orchestrator', orchestratorMode: true }), agent('w1', 'Builder', { resumableSessionId: S1 })], null, 2));
  fs.writeFileSync(path.join(dir, 'projects.json'), JSON.stringify([demo, side]));
  // No Hermes: a closed port, or the window would ask the default one of the machine it runs on.
  fs.writeFileSync(path.join(dir, 'hermes-connection.json'), JSON.stringify({ mode: 'local', localPort: 9, authMode: 'token' }));
  fs.writeFileSync(path.join(dir, 'app-settings.json'), JSON.stringify({ autoStartAgentsOnLaunch: false, ollamaBaseUrl: 'http://127.0.0.1:9', defaultProjectPath: demo, hiddenProjects: [demo] }));
  fs.writeFileSync(path.join(dir, 'chats.json'), JSON.stringify({ version: 1, numbers: { [demo]: 1 }, chats: [{
    id: MAIN_ID, projectPath: demo, number: 1, title: 'Main', titleSource: 'user', runnerId: 'lead', sessionIds: [], pinned: false, snoozedUntil: null,
    settledAt: null, inbox: true, createdAt: '2026-12-22T08:00:00.000Z', updatedAt: '2026-12-22T08:00:00.000Z', lastActivityAt: '2026-12-22T08:00:00.000Z',
  }] }, null, 2));
  transcript(home, demo, S1, '2026-12-20T10:00:00.000Z', ['Rebuild the login page', 'Done', `the key is ${SECRET}`, 'Noted']);
  transcript(home, side, S2, '2025-11-02T10:00:00.000Z', ['An old question', 'An old answer']);
  transcript(home, other, S3, '2026-12-21T10:00:00.000Z', ['Not a project of Tars', 'Indeed']);
  return { demo, side, other };
}

const launch = async (home: string, port: number) => {
  const app: ElectronApplication = await launchSandboxed(electron, home, { env: { NODE_ENV: 'development', DOROTHY_DEV_URL: DEV_URL, DOROTHY_API_PORT: apiPort(port), DOROTHY_E2E: '1' } });
  const page = await app.firstWindow();
  await page.goto(`${DEV_URL}/agents`, { waitUntil: 'domcontentloaded' });
  await page.waitForFunction(() => !!(window as unknown as Partial<Api>).electronAPI);
  const call = <T,>(group: string, name: string, arg?: unknown) => page.evaluate(([g, c, a]) =>
    (window as unknown as Api).electronAPI[g as string][c as string](a), [group, name, arg] as const) as Promise<T>;
  return { app, call };
};

test('past sessions, and a project removed and added again, as the window asks for them', async () => {
  test.setTimeout(300_000);
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'tars-e2e-pages-engine-'));
  const { demo, side } = seed(home);
  const values: Record<string, unknown> = {};
  const paths = (list: Array<{ path: string }>) => list.map((p) => p.path);

  try {
    const first = await launch(home, 32070);
    try {
      const { call } = first;
      // 1. The sessions, their counts filled in as they are read.
      await expect.poll(async () => (await call<{ sessions: Row[] }>('sessions', 'list', {})).sessions.map((s) => s.messages), { timeout: 30_000 }).toEqual([4, 2]);
      const all = await call<{ sessions: Row[]; total: number; unread: unknown[] }>('sessions', 'list', {});
      values.sessions = all;
      expect(all).toMatchObject({ total: 2, unread: [], sessions: [
        { key: `claude:${S1}`, title: 'Rebuild the login page', projectPath: demo, agent: { id: 'w1', name: 'Builder' } },
        { key: `claude:${S2}`, title: 'An old question', projectPath: side, agent: null },
      ] });
      expect((await call<{ sessions: Row[] }>('sessions', 'list', { query: 'LOGIN builder' })).sessions).toHaveLength(1);
      const read = await call<{ success: boolean; messages: Array<{ who: string; text: string }> }>('sessions', 'read', { key: `claude:${S1}` });
      values.read = read;
      expect(read.messages.map((m) => m.who)).toEqual(['you', 'agent', 'you', 'agent']);
      expect(JSON.stringify(read)).not.toContain(SECRET);
      expect(await call('sessions', 'read', { key: `claude:${S3}` })).toMatchObject({ success: false, code: 'not-found' });

      // 2. The removal.
      expect(paths(await call('fs', 'listProjects'))).toContain(demo);
      values.refused = await call('projects', 'remove', { path: demo, agents: 'remove' });
      expect(values.refused).toMatchObject({ success: false, code: 'busy' });
      expect(await call('projects', 'removed')).toEqual([]);
      values.removed = await call('projects', 'remove', { path: demo, agents: 'stop' });
      expect(values.removed).toEqual({ success: true, path: demo, agents: 2, chats: 1, kept: [] });
      const fleet = await call<Array<{ id: string; status: string }>>('agent', 'list');
      expect(fleet.map((a) => [a.id, a.status]).sort()).toEqual([['lead', 'stopped'], ['w1', 'stopped']]);
      const { chats } = await call<{ chats: Array<{ settledAt: string | null }> }>('chat', 'list');
      expect(chats.every((c) => !!c.settledAt)).toBe(true);
      expect(fs.readFileSync(path.join(demo, 'mine.txt'), 'utf8')).toBe('mine');
      expect(await call('appSettings', 'get')).toMatchObject({ defaultProjectPath: '', hiddenProjects: [] });
    } finally { await first.app.close(); }

    const second = await launch(home, 32073);
    try {
      const { call } = second;
      expect(await call('projects', 'removed')).toEqual([demo]);
      const listed = paths(await call('fs', 'listProjects'));
      values.listedAfterRestart = listed;
      expect(listed).toContain(side);
      expect(listed).not.toContain(demo);
      expect((await call<{ sessions: Row[] }>('sessions', 'list', {})).sessions.map((s) => s.key)).toEqual([`claude:${S2}`]);
      expect(await call('fs', 'addCustomProject', demo)).toMatchObject({ success: true });
      expect(await call('projects', 'removed')).toEqual([]);
      expect(paths(await call('fs', 'listProjects'))).toContain(demo);
    } finally { await second.app.close(); }
  } finally {
    recordValues(values);
  }
});

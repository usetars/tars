import { test, expect, _electron as electron } from '@playwright/test';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { launchSandboxed, recordValues } from './fixture.mjs';
import { DEV_URL, apiPort } from './ports.mjs';

/**
 * Searching the chats' messages (3.0.0): the window's channel `search:messages`,
 * its index under ~/.tars-private/message-search.db, and its runtime
 * (services/message-search-runtime.ts), in the real app.
 *
 * A project's orchestrator ("Lead") is chat 1, Main; a chat runner ("Ops") is
 * chat 2. Their transcripts are written in the sandbox's ~/.claude/projects as
 * Claude Code writes them.
 *
 * Asserted:
 * 1. a word said in a chat is found, with its chat, item, speaker, excerpt and
 *    the marks of the words in the excerpt;
 * 2. a secret said in a chat is not found, and its bytes are not in the index;
 *    the words around it in the same message still are;
 * 3. a deleted chat is no longer found, and the other chat's hits stay;
 * 4. a broken index file never stops Tars from starting: the search answers
 *    that it is not available, the file is set aside, and the next start builds
 *    it again.
 * 5. (added before its fix, 2026-12-23) a chat renamed: its hits carry the new
 *    title without a turn of any chat;
 * 6. (the same day) a value of the project's .env, in a sub-folder, said in a
 *    chat is not found.
 * The artefact: values.json with every answer.
 */

const S1 = 'e2e00000-0000-4000-8000-00000000d001';
const S2 = 'e2e00000-0000-4000-8000-00000000d002';
const MAIN_ID = 'c0ffee00-0000-4000-8000-0000000000d1';
const OPS_ID = 'c0ffee00-0000-4000-8000-0000000000d2';
const SECRET = 'sk-ant-api03-ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789';
const SECRET_MIDDLE = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ';
const PASSWORD = 'hunter2secret';
const ENV_VALUE = 'Sub7Folder6Value';
type Api = { electronAPI: Record<string, Record<string, (...a: unknown[]) => unknown>> };
type Answer = { available: boolean; filling: boolean; hits: Array<Record<string, unknown>> };

const at = () => '2026-12-22T10:00:00.000Z';
const user = (sessionId: string, uuid: string, text: string) => ({ type: 'user', uuid, timestamp: at(), sessionId, version: '2.1.296', message: { role: 'user', content: text } });
const said = (sessionId: string, uuid: string, text: string) => ({ type: 'assistant', uuid, timestamp: at(), sessionId, version: '2.1.296', message: { role: 'assistant', content: [{ type: 'text', text }] } });
const jsonl = (lines: unknown[]) => lines.map((l) => JSON.stringify(l)).join('\n') + '\n';
const U1 = '00000000-0000-4000-8000-000000000001';
const A1 = '00000000-0000-4000-8000-000000000002';
const U2 = '00000000-0000-4000-8000-000000000003';
const U3 = '00000000-0000-4000-8000-000000000004';

function seed(home: string) {
  const project = path.join(home, 'projects', 'demo');
  const dir = path.join(home, '.tars');
  for (const d of [project, dir]) fs.mkdirSync(d, { recursive: true });
  const agent = (id: string, name: string, extra: Record<string, unknown> = {}) => ({
    id, name, character: 'robot', provider: 'claude', status: 'idle', role: 'worker', projectPath: project, skills: [],
    createdAt: '2026-12-22T08:00:00.000Z', lastActivity: '2026-12-22T08:00:00.000Z', ...extra,
  });
  fs.writeFileSync(path.join(dir, 'agents.json'), JSON.stringify([
    agent('lead', 'Lead', { role: 'orchestrator', orchestratorMode: true, resumableSessionId: S1 }),
    agent('w1', 'Ops runner', { kind: 'chat', chatId: OPS_ID, resumableSessionId: S2 }),
  ], null, 2));
  fs.writeFileSync(path.join(dir, 'projects.json'), JSON.stringify([project]));
  fs.writeFileSync(path.join(dir, 'hermes-connection.json'), JSON.stringify({ mode: 'local', localPort: 9, authMode: 'token' }));
  fs.writeFileSync(path.join(dir, 'app-settings.json'), JSON.stringify({ autoStartAgentsOnLaunch: false, ollamaBaseUrl: 'http://127.0.0.1:9', newInterface: true }));
  const record = (id: string, number: number, title: string, runnerId: string, sessionIds: string[], inbox: boolean) => ({
    id, projectPath: project, number, title, titleSource: 'user', runnerId, sessionIds, pinned: false,
    snoozedUntil: null, settledAt: null, inbox, createdAt: '2026-12-22T08:00:00.000Z', updatedAt: '2026-12-22T08:00:00.000Z', lastActivityAt: '2026-12-22T08:00:00.000Z',
  });
  fs.writeFileSync(path.join(dir, 'chats.json'), JSON.stringify({ version: 1, numbers: { [project]: 2 }, chats: [
    record(MAIN_ID, 1, 'Main', 'lead', [S1], true),
    record(OPS_ID, 2, 'Ops', 'w1', [S2], false),
  ] }, null, 2));

  fs.mkdirSync(path.join(project, 'apps', 'api'), { recursive: true });
  fs.writeFileSync(path.join(project, 'apps', 'api', '.env'), `API_VALUE=${ENV_VALUE}\n`);

  // The two sessions, where Claude Code files them: under the project's real path.
  const transcripts = path.join(home, '.claude', 'projects', fs.realpathSync(project).replace(/[^a-zA-Z0-9]/g, '-'));
  fs.mkdirSync(transcripts, { recursive: true });
  fs.writeFileSync(path.join(transcripts, `${S1}.jsonl`), jsonl([
    user(S1, U1, 'the deployment checklist lives in the wiki'),
    said(S1, A1, 'I will run the deployment now'),
  ]));
  fs.writeFileSync(path.join(transcripts, `${S2}.jsonl`), jsonl([
    user(S2, U2, 'the quarterly budget is fine'),
    user(S2, U3, `rotate the key ${SECRET} and password=${PASSWORD} before the quarterly review, not ${ENV_VALUE}`),
  ]));
  return { project, dir };
}

test('a word said in a chat is found, a secret is not, and a deleted chat is no longer found', async () => {
  test.setTimeout(300_000);
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'tars-e2e-message-search-'));
  seed(home);
  const values: Record<string, unknown> = {};
  const app = await launchSandboxed(electron, home, {
    env: { NODE_ENV: 'development', DOROTHY_DEV_URL: DEV_URL, DOROTHY_API_PORT: apiPort(31510), DOROTHY_E2E: '1' },
  });
  try {
    const page = await app.firstWindow();
    await page.goto(`${DEV_URL}/agents`, { waitUntil: 'domcontentloaded' });
    await page.waitForFunction(() => !!(window as unknown as Partial<Api>).electronAPI);
    const call = (group: string, name: string, arg?: unknown) => page.evaluate(([g, c, a]) =>
      (window as unknown as Api).electronAPI[g as string][c as string](a), [group, name, arg] as const) as Promise<Record<string, unknown>>;
    const search = async (query: string) => (await call('search', 'messages', { query })) as unknown as Answer;

    // The index fills after the start; the search answers with what is there and says it is filling.
    const first = await search('deployment');
    values.first = first;
    expect(first.available).toBe(true);
    await expect.poll(async () => {
      const answer = await search('deployment');
      return answer.available && !answer.filling && answer.hits.length >= 2;
    }, { timeout: 60_000 }).toBe(true);

    // 1. A word said in Main is found: the user's line and the runner's, with their speaker and marks.
    const found = await search('deployment');
    values.found = found;
    expect(found.available).toBe(true);
    expect(found.filling).toBe(false);
    const mainHits = found.hits.filter((h) => h.chatId === MAIN_ID);
    expect(mainHits).toHaveLength(2);
    expect(mainHits.find((h) => h.itemId === U1)).toMatchObject({ chatId: MAIN_ID, chatTitle: 'Main', speaker: 'You' });
    expect(mainHits.find((h) => h.itemId === A1)).toMatchObject({ chatId: MAIN_ID, chatTitle: 'Main', speaker: 'Lead' });
    for (const hit of mainHits) {
      const excerpt = String(hit.excerpt);
      const marks = hit.marks as Array<{ start: number; end: number }>;
      expect(excerpt).toContain('deployment');
      expect(marks.length).toBeGreaterThan(0);
      expect(excerpt.slice(marks[0].start, marks[0].end).toLowerCase()).toBe('deployment');
    }

    // 2. A secret said in Ops is not found; the words around it in the same message still are.
    const secretAnswer = await search(SECRET_MIDDLE);
    values.secret = secretAnswer;
    expect(secretAnswer.available).toBe(true);
    expect(secretAnswer.hits).toEqual([]);
    expect((await search(PASSWORD)).hits).toEqual([]);
    expect((await search(ENV_VALUE)).hits).toEqual([]);
    const around = await search('quarterly');
    values.around = around;
    expect(around.hits.filter((h) => h.chatId === OPS_ID).length).toBeGreaterThanOrEqual(2);
    expect(around.hits.map((h) => String(h.excerpt)).join('\n')).not.toContain(SECRET);
    expect(around.hits.map((h) => String(h.excerpt)).join('\n')).not.toContain(PASSWORD);
    // The raw secret is not in the index file, its WAL or its shared-memory file.
    const dbFile = path.join(home, '.tars-private', 'message-search.db');
    const bytes = [dbFile, `${dbFile}-wal`, `${dbFile}-shm`].filter((f) => fs.existsSync(f)).map((f) => fs.readFileSync(f)).reduce((a, b) => Buffer.concat([a, b]), Buffer.alloc(0));
    expect(bytes.includes(Buffer.from(SECRET))).toBe(false);
    expect(bytes.includes(Buffer.from(SECRET_MIDDLE))).toBe(false);
    expect(bytes.includes(Buffer.from(PASSWORD))).toBe(false);
    expect(bytes.includes(Buffer.from(ENV_VALUE))).toBe(false);

    // 5. Rename Ops: its hits carry the new title, with no turn of any chat.
    expect(await call('chat', 'rename', { chatId: OPS_ID, title: 'Finance' })).not.toHaveProperty('error');
    const titles = async () => [...new Set((await search('quarterly')).hits.filter((h) => h.chatId === OPS_ID).map((h) => h.chatTitle))];
    await expect.poll(titles, { timeout: 30_000 }).toEqual(['Finance']);
    values.renamed = await titles();

    // 3. Delete Ops: its messages leave the index, Main's stay.
    const deleted = await call('chat', 'delete', { chatId: OPS_ID });
    values.deleted = deleted;
    expect(deleted).toMatchObject({ success: true });
    await expect.poll(async () => {
      const answer = await search('quarterly');
      return answer.available && !answer.filling && answer.hits.filter((h) => h.chatId === OPS_ID).length === 0;
    }, { timeout: 60_000 }).toBe(true);
    const after = await search('quarterly');
    values.afterDelete = after;
    expect(after.hits.filter((h) => h.chatId === OPS_ID)).toEqual([]);
    expect((await search('deployment')).hits.filter((h) => h.chatId === MAIN_ID)).toHaveLength(2);
  } finally {
    recordValues(values);
    await app.close();
  }
});

test('a broken index file never stops Tars from starting, and the next start builds it again', async () => {
  test.setTimeout(300_000);
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'tars-e2e-message-search-broken-'));
  seed(home);
  const privateDir = path.join(home, '.tars-private');
  fs.mkdirSync(privateDir, { recursive: true });
  const dbFile = path.join(privateDir, 'message-search.db');
  fs.writeFileSync(dbFile, 'this is not a sqlite database\n'.repeat(100));
  const values: Record<string, unknown> = {};

  const first = await launchSandboxed(electron, home, {
    env: { NODE_ENV: 'development', DOROTHY_DEV_URL: DEV_URL, DOROTHY_API_PORT: apiPort(31511), DOROTHY_E2E: '1' },
  });
  try {
    const page = await first.firstWindow();
    await page.goto(`${DEV_URL}/agents`, { waitUntil: 'domcontentloaded' });
    await page.waitForFunction(() => !!(window as unknown as Partial<Api>).electronAPI);
    const call = (group: string, name: string, arg?: unknown) => page.evaluate(([g, c, a]) =>
      (window as unknown as Api).electronAPI[g as string][c as string](a), [group, name, arg] as const) as Promise<Record<string, unknown>>;
    const answer = (await call('search', 'messages', { query: 'deployment' })) as unknown as Answer;
    values.broken = answer;
    expect(answer).toEqual({ available: false, filling: false, hits: [] });
    // The window and the chats still work, and the broken file was set aside.
    const list = (await call('chat', 'list')) as unknown as { chats: unknown[] };
    expect(list.chats).toHaveLength(2);
    const aside = fs.readdirSync(privateDir).filter((name) => name.startsWith('message-search.db.corrupt-'));
    expect(aside.length).toBeGreaterThan(0);
  } finally {
    recordValues(values);
    await first.close();
  }

  // The next start builds a fresh file and fills it.
  const second = await launchSandboxed(electron, home, {
    env: { NODE_ENV: 'development', DOROTHY_DEV_URL: DEV_URL, DOROTHY_API_PORT: apiPort(31512), DOROTHY_E2E: '1' },
  });
  try {
    const page = await second.firstWindow();
    await page.goto(`${DEV_URL}/agents`, { waitUntil: 'domcontentloaded' });
    await page.waitForFunction(() => !!(window as unknown as Partial<Api>).electronAPI);
    const call = (group: string, name: string, arg?: unknown) => page.evaluate(([g, c, a]) =>
      (window as unknown as Api).electronAPI[g as string][c as string](a), [group, name, arg] as const) as Promise<Record<string, unknown>>;
    const search = async (query: string) => (await call('search', 'messages', { query })) as unknown as Answer;
    await expect.poll(async () => {
      const answer = await search('deployment');
      return answer.available && !answer.filling && answer.hits.length >= 2;
    }, { timeout: 60_000 }).toBe(true);
    const rebuilt = await search('deployment');
    values.rebuilt = rebuilt;
    expect(rebuilt.available).toBe(true);
    expect(rebuilt.hits.filter((h) => h.chatId === MAIN_ID)).toHaveLength(2);
  } finally {
    recordValues(values);
    await second.close();
  }
});

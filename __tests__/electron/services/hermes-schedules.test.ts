/**
 * What the pages Schedules and Kanban of 3.0.0 ask of Hermes and Tars did not: a schedule made, active or not, its past
 * runs, Hermes's profiles and its boards (electron/services/hermes-client.ts).
 *
 * The answers below are shaped as hermes-agent's public source writes them (v1.1.0: hermes_cli/web_server.py and the
 * kanban plugin's API), read and not measured: the test plan asks a real one.
 *
 * How it fails, written before the code:
 * 1. A schedule made off is on: Hermes does not read `enabled` in a creation, and has no word for "made, but paused".
 * 2. Hermes makes it and cannot pause it: it runs, and the window says it failed. It must go, and when it cannot be
 *    deleted either the window must be told it is there and active.
 * 3. A schedule for a profile is made, paused or deleted in the default one.
 * 4. A field left empty is sent, and Hermes's refusal says nothing a person can act on.
 * 5. Hermes answers nothing in time: the schedule may exist, and a second try would make two.
 * 6. The runs lose their dates (Hermes gives seconds, as numbers), or their end's word (in `execution_outcome`).
 *    An older gateway, with text dates and a `status`, still reads.
 * 7. More runs are asked for than Hermes takes, which it refuses.
 * 8. A profile's folder on the gateway reaches the window; or a board's archived cards are counted.
 * 9. A refusal, or no gateway at all, throws in the window instead of being an answer.
 * 10. A board's archived cards or its project's name is missing, empty or of another type, and the window is given a
 *    number or a name Hermes never said (a 0 for "not counted", "null", an object), or loses the board.
 */
import { describe, it, expect, vi, beforeAll, afterAll, beforeEach } from 'vitest';
import * as http from 'node:http';
import type { AddressInfo } from 'node:net';

const { TMP_DATA_DIR } = vi.hoisted(() => ({
  TMP_DATA_DIR: process.getBuiltinModule('node:path').join(process.getBuiltinModule('node:os').tmpdir(), `tars-hermes-schedules-${process.pid}-${Date.now()}`),
}));
vi.mock('../../../electron/constants', async importOriginal => ({
  ...(await importOriginal<typeof import('../../../electron/constants')>()),
  DATA_DIR: TMP_DATA_DIR,
}));

import { createHermesSchedule, fetchHermesBoards, fetchHermesCronRuns, fetchHermesProfiles } from '../../../electron/services/hermes-client';

let server: http.Server;
let port = 0;
let asked: Array<{ call: string; body: unknown }> = [];
/** By `METHOD /path` with no query: the status and the body answered; 'hang up' closes the connection. */
let answers: Record<string, [number, unknown] | 'hang up'> = {};

beforeAll(async () => {
  server = http.createServer((req, res) => {
    let raw = '';
    req.on('data', c => { raw += c; });
    req.on('end', () => {
      asked.push({ call: `${req.method} ${req.url}`, body: raw ? JSON.parse(raw) : undefined });
      const answer = answers[`${req.method} ${(req.url ?? '').split('?')[0]}`] ?? [404, { detail: 'Not Found' }];
      if (answer === 'hang up') { req.socket.destroy(); return; }
      res.writeHead(answer[0], { 'content-type': 'application/json' });
      res.end(JSON.stringify(answer[1]));
    });
  });
  await new Promise<void>(done => server.listen(0, '127.0.0.1', done));
  port = (server.address() as AddressInfo).port;
});
afterAll(async () => { await new Promise<void>(done => server.close(() => done())); });
beforeEach(() => { asked = []; answers = {}; });

const conn = () => ({ mode: 'local' as const, localPort: port, authMode: 'token' as const, token: 'tok' });
const draft = { name: 'Morning', schedule: '0 9 * * *', prompt: 'Say hello' };
const MADE = { id: 'j1', name: 'Morning', enabled: true, state: 'scheduled' };

describe('making a schedule', () => {
  it('an active one: one call, kept in Hermes unless told where', async () => {
    answers = { 'POST /api/cron/jobs': [200, MADE] };
    expect(await createHermesSchedule(conn(), draft)).toEqual({ success: true, job: MADE });
    expect(asked).toEqual([{ call: 'POST /api/cron/jobs', body: expect.objectContaining({ ...draft, deliver: 'local' }) }]);
  });

  it('1, 3. one made off is made, then paused, in its own profile', async () => {
    const paused = { ...MADE, enabled: false, state: 'paused' };
    answers = { 'POST /api/cron/jobs': [200, MADE], 'POST /api/cron/jobs/j1/pause': [200, paused] };
    expect(await createHermesSchedule(conn(), { ...draft, active: false, profile: 'night shift', deliver: 'telegram' })).toEqual({ success: true, job: paused });
    expect(asked.map(a => a.call)).toEqual(['POST /api/cron/jobs?profile=night%20shift', 'POST /api/cron/jobs/j1/pause?profile=night%20shift']);
    expect(asked[0].body).toMatchObject({ deliver: 'telegram' });
  });

  it('2, 3. one that cannot be paused is deleted again, and it is said', async () => {
    answers = { 'POST /api/cron/jobs': [200, MADE], 'POST /api/cron/jobs/j1/pause': [500, {}], 'DELETE /api/cron/jobs/j1': [200, { ok: true }] };
    const r = await createHermesSchedule(conn(), { ...draft, active: false, profile: 'p' });
    expect(r).toEqual({ success: false, error: expect.stringMatching(/not pause.*HTTP 500.*deleted/s) });
    expect(asked.at(-1)?.call).toBe('DELETE /api/cron/jobs/j1?profile=p');
  });

  it.each([['refused', [500, {}] as [number, unknown]], ['cut', 'hang up' as const]])('2. nor deleted (%s): it is there, active, and named', async (_how, answer) => {
    answers = { 'POST /api/cron/jobs': [200, MADE], 'POST /api/cron/jobs/j1/pause': answer, 'DELETE /api/cron/jobs/j1': answer };
    expect(await createHermesSchedule(conn(), { ...draft, active: false })).toEqual({ success: false, error: expect.stringContaining('active'), leftActive: 'j1' });
  });

  it('4. a field left empty asks nothing of Hermes', async () => {
    for (const wrong of [{ ...draft, name: ' ' }, { ...draft, schedule: '' }, { ...draft, prompt: undefined }, undefined, 'x']) {
      expect(await createHermesSchedule(conn(), wrong as never)).toEqual({ success: false, error: expect.stringMatching(/name|when|prompt/) });
    }
    expect(asked).toEqual([]);
  });

  it('9. Hermes\'s own words for a refusal, and whether to sign in', async () => {
    answers = { 'POST /api/cron/jobs': [400, { detail: 'Invalid schedule: soon' }] };
    expect(await createHermesSchedule(conn(), draft)).toEqual({ success: false, error: 'Invalid schedule: soon', needsSignIn: false });
    answers = { 'POST /api/cron/jobs': [401, { detail: 'Not signed in' }] };
    expect(await createHermesSchedule(conn(), draft)).toMatchObject({ success: false, needsSignIn: true });
  });

  it('5. no answer: it may have been made', async () => {
    answers = { 'POST /api/cron/jobs': 'hang up' };
    expect(await createHermesSchedule(conn(), { ...draft, active: false })).toEqual({ success: false, error: expect.stringMatching(/may have been created/) });
  });
});

describe('its past runs', () => {
  it('6. seconds and the end\'s word, as Hermes gives them; an older gateway\'s too', async () => {
    answers = { 'GET /api/cron/jobs/j1/runs': [200, { runs: [
      { id: 'cron_j1_2', title: 'Morning', preview: 'Hello', started_at: 1_796_000_000.5, ended_at: null, is_active: true },
      { id: 'cron_j1_1', title: null, started_at: 1_795_900_000, ended_at: 1_795_900_060, is_active: false, execution_outcome: { status: 'failed', delivery_outcome: null } },
      { id: 'cron_j1_0', status: 'ok', started_at: '2026-09-23T12:00:00Z' },
      { id: 'cron_j1_x', started_at: 'yesterday', ended_at: Number.NaN },
      { title: 'no id' }, null,
    ], limit: 20 }] };
    const r = await fetchHermesCronRuns(conn(), 'j1');
    if (!r.success) throw new Error(r.error);
    expect(JSON.parse(JSON.stringify(r.runs))).toEqual([
      { id: 'cron_j1_2', title: 'Morning', preview: 'Hello', startedAt: new Date(1_796_000_000_500).toISOString(), active: true },
      { id: 'cron_j1_1', status: 'failed', startedAt: new Date(1_795_900_000_000).toISOString(), finishedAt: new Date(1_795_900_060_000).toISOString(), active: false },
      { id: 'cron_j1_0', status: 'ok', startedAt: '2026-09-23T12:00:00Z' },
      { id: 'cron_j1_x' },
    ]);
  });

  it('7. a hundred at most, and whole numbers', async () => {
    answers = { 'GET /api/cron/jobs/j1/runs': [200, { runs: [] }] };
    await fetchHermesCronRuns(conn(), 'j1', { limit: 5000, profile: 'p' });
    await fetchHermesCronRuns(conn(), 'j1', { limit: 2.7 });
    await fetchHermesCronRuns(conn(), 'j1', { limit: -4 });
    expect(asked.map(a => a.call.split('?')[1])).toEqual(['limit=100&profile=p', 'limit=2', 'limit=1']);
  });
});

describe('Hermes\'s profiles and boards', () => {
  it('8. a profile\'s name, what to show and its model, never its folder', async () => {
    answers = { 'GET /api/profiles': [200, { profiles: [
      { name: 'default', path: '/srv/hermes', is_default: true, model: 'm1', display_name: null },
      { name: 'night', path: '/srv/hermes/profiles/night', is_default: false, model: null, display_name: 'Night shift' },
      { path: '/x' },
    ] }] };
    expect(await fetchHermesProfiles(conn())).toEqual({ success: true, profiles: [
      { name: 'default', label: 'default', isDefault: true, model: 'm1' },
      { name: 'night', label: 'Night shift', isDefault: false, model: null },
    ] });
  });

  it('8. a board\'s name and its cards, the archived ones left out', async () => {
    answers = { 'GET /api/plugins/kanban/boards': [200, { current: 'default', boards: [
      { slug: 'default', name: 'Default', counts: { todo: 2, done: 1, archived: 9 }, total: 12 },
      { slug: 'side', name: '', total: 4 }, { slug: 'new' }, { name: 'no slug' },
    ] }] };
    expect(await fetchHermesBoards(conn())).toEqual({ success: true, boards: [
      { slug: 'default', name: 'Default', total: 3, archived: 9, projectName: null },
      { slug: 'side', name: 'side', total: 4, archived: null, projectName: null },
      { slug: 'new', name: 'new', total: null, archived: null, projectName: null },
    ] });
  });

  it('10. a board\'s archived cards and its project, as Hermes says them', async () => {
    answers = { 'GET /api/plugins/kanban/boards': [200, { boards: [
      { slug: 'a', name: 'A', counts: { todo: 1, archived: 6 }, project_name: ' Atlas ' }, { slug: 'b', name: 'B', counts: { archived: 0 } },
    ] }] };
    expect(await fetchHermesBoards(conn())).toEqual({ success: true, boards: [
      { slug: 'a', name: 'A', total: 1, archived: 6, projectName: 'Atlas' }, { slug: 'b', name: 'B', total: 0, archived: 0, projectName: null },
    ] });
  });

  it.each<[string, Record<string, unknown>]>([
    ['missing', {}],
    ['null', { counts: null, project_name: null }],
    ['empty', { counts: {}, project_name: '  ' }],
    ['not counted', { counts: { todo: 2 }, project_name: '' }],
    ['of another type', { counts: { archived: '6' }, project_name: { name: 'Atlas' } }],
    ['a list and a number', { counts: [6], project_name: 7 }],
    ['no count of cards', { counts: { archived: -1 }, project_name: false }],
    ['half a card', { counts: { archived: 1.5 }, project_name: ['Atlas'] }],
  ])('10. %s: neither is made up, and the board stays', async (_what, fields) => {
    answers = { 'GET /api/plugins/kanban/boards': [200, { boards: [{ slug: 'a', name: 'A', ...fields }] }] };
    expect(await fetchHermesBoards(conn())).toMatchObject({ success: true, boards: [{ slug: 'a', name: 'A', archived: null, projectName: null }] });
  });

  it('9. a refusal, an older Hermes and no gateway are answers', async () => {
    answers = { 'GET /api/profiles': [401, {}], 'GET /api/plugins/kanban/boards': 'hang up' };
    expect(await fetchHermesProfiles(conn())).toMatchObject({ success: false, needsSignIn: true });
    expect(await fetchHermesBoards(conn())).toMatchObject({ success: false, error: expect.any(String) });
    answers = {};
    expect(await fetchHermesProfiles(conn())).toMatchObject({ success: false, needsSignIn: false });
  });
});

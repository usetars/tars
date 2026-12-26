// First: the home's guard, before anything loads electron/constants (throwaway-home.ts).
import '../../setup/throwaway-home';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import * as fs from 'fs';
import * as path from 'path';
import { randomBytes } from 'crypto';
import type { AppSettings } from '../../../electron/types';
import { APP_SETTINGS_FILE, DATA_DIR, PRIVATE_DIR } from '../../../electron/constants';
import { LocalTraceDb } from '../../../electron/services/trace-db-local';
import { limitsOf, savedLimits } from '../../../electron/services/trace-limits';
import { assertThrowaway } from '../../setup/throwaway-dirs';

/**
 * Keep every recorded session (BAC-1231): a choice of its own, under which Tars deletes no session by its days, and
 * what taking the choice back does. And whatever is chosen, the size of the store deletes nothing: only the days do.
 *
 * How it fails, written before the code:
 *  1. Every session is kept, and a sweep still deletes one past its days.
 *  2. The store is larger than the number of bytes in the settings, and new requests lose their messages, with only
 *     open sessions left or not.
 *  3. The choice is lost by another trace setting saved after it, or by the settings read again at the next start.
 *  4. The previous Tars (2.1.2), which knows only the two numbers, reads these settings and deletes at its start. Or it
 *     saves them, dropping what it does not know, and this one then takes its numbers for a limit.
 *  5. The choice taken back does not give the owner's two numbers back, or forgets one changed meanwhile.
 *  6. Taking it back, or lowering a number, deletes at once: no count is said, or the settings change before the
 *     confirmation.
 *  7. The count is not what the sweep then deletes: messages shared by several sessions, sessions sent and never sent.
 *  8. More would go than the count confirmed (a session passed its days meanwhile), and it goes unsaid.
 *  9. The settings file cannot be read, is gone, says nothing of the traces, or holds a choice or a number that is none:
 *     a sweep takes the default limits for the owner's, and deletes.
 * 10. The settings cannot be read at the start: the defaults, held in memory, are written with the next setting saved,
 *     and a later sweep deletes by them.
 * 11. The file on disk says a lower limit than the one held in memory, or the reverse: the lower one deletes, confirmed
 *     by nobody.
 * 12. The choice comes while a sweep is deleting: it goes on to its end.
 * 13. The window is not told (`traces:settings`, `traces:stats`), or a choice that is not on or off is taken.
 * 14. An owner who chose nothing sees another rule of days than before, 30, and a limit raised asks for a confirmation.
 * 15. The choice could not be written, and it is answered ok.
 * 16. The size deletes a session: over the 5 GiB of the settings, over a number an owner wrote in the file by hand, or
 *     over one lowered in the window. Or a lowered one asks to confirm a deletion that does not come, or the count of
 *     another change (7) holds sessions the size alone would have taken.
 * 17. A number of bytes written by hand is changed in the file: an earlier Tars opened later goes by it.
 */

assertThrowaway({ DATA_DIR, PRIVATE_DIR });
fs.mkdirSync(DATA_DIR, { recursive: true });

const handlers = new Map<string, (...args: unknown[]) => unknown>();
vi.mock('electron', () => ({
  ipcMain: { handle: (channel: string, fn: (...args: unknown[]) => unknown) => { handlers.set(channel, fn); } },
  dialog: { showOpenDialog: vi.fn() },
  BrowserWindow: { getAllWindows: () => [], getFocusedWindow: () => null },
}));
vi.mock('../../../electron/core/agent-manager', () => ({ agents: new Map() }));
// Each write reaches the disk, on a machine shared with other runs.
vi.setConfig({ testTimeout: 60_000, hookTimeout: 60_000 });

const DAY = 86_400_000;
const MIB = 1024 ** 2;
const GIB = 1024 ** 3;

type Answer = { ok: boolean; error?: string; settings?: Record<string, unknown>; wouldDelete?: { sessions: number; from: number; to: number } };
const call = async <T = Answer>(channel: string, ...args: unknown[]): Promise<T> => {
  const fn = handlers.get(channel);
  if (!fn) throw new Error(`no handler for ${channel}`);
  return await fn({}, ...args) as T;
};
const set = (patch: Record<string, unknown>) => call('traces:setSettings', patch);

/** What 2.1.2 reads of the same settings (its traceSettingsOf), and what it would write back. */
const readBy212 = (t: Record<string, unknown> | undefined) => ({
  record: t?.record === true,
  capBytes: typeof t?.capBytes === 'number' && t.capBytes > 0 ? t.capBytes : 5 * GIB,
  retentionDays: typeof t?.retentionDays === 'number' && t.retentionDays > 0 ? t.retentionDays : 30,
});

type Store = Pick<LocalTraceDb, 'openTrace' | 'ingest' | 'endTrace'>;
const said = (bytes: number) => ({ role: 'user', content: randomBytes(bytes / 2).toString('hex') });
/** A session started `daysAgo`, ended a minute later unless `open`, whose requests each resend `history`. */
function session(store: Store, traceId: string, daysAgo: number, o: { history?: unknown[]; bytes?: number; open?: boolean; requests?: number } = {}): void {
  const at = Date.now() - daysAgo * DAY;
  store.openTrace({ traceId, projectPath: '/p/one', agentId: 'a1', harness: 'codex', endpointId: 'ep-1', model: 'm', startedAt: at });
  const messages = [...(o.history ?? [])];
  for (let i = 0; i < (o.requests ?? 1); i++) {
    messages.push(said(o.bytes ?? 400));
    request(store, traceId, at + i * 20, messages);
  }
  if (!o.open) store.endTrace(traceId, at + 60_000);
}
function request(store: Store, traceId: string, at: number, messages: unknown[]): void {
  store.ingest({
    traceId, agentId: 'a1', surface: 'openai_chat', startedAt: at, firstByteAt: at + 5, endedAt: at + 10, status: 200, contentType: 'application/json',
    // Without tools it is a side request, which opens no turn.
    requestBody: Buffer.from(JSON.stringify({ model: 'm', tools: [{ type: 'function', function: { name: 'sh', parameters: {} } }], messages: [{ role: 'system', content: 'You are an agent.' }, ...messages] })),
    responseBody: Buffer.from(JSON.stringify({ choices: [{ message: { role: 'assistant', content: `done ${traceId} ${at}` }, finish_reason: 'stop' }], usage: { prompt_tokens: 3, completion_tokens: 1 } })),
    attempts: 1, heldMs: 0,
  });
}

describe('the limits read from the settings', () => {
  it('14. nothing chosen: 5 GiB and 30 days, and the owner\'s own numbers when there are some', () => {
    expect(limitsOf(undefined)).toEqual({ keepAll: false, capBytes: 5 * GIB, retentionDays: 30 });
    expect(limitsOf({ record: true })).toEqual({ keepAll: false, capBytes: 5 * GIB, retentionDays: 30 });
    expect(limitsOf({ capBytes: 2 * GIB, retentionDays: 9 })).toEqual({ keepAll: false, capBytes: 2 * GIB, retentionDays: 9 });
  });

  it('9. what is there and is no choice, or no number, keeps every session', () => {
    for (const t of [{ keepAll: 'yes' }, { keepAll: null }, { keepAll: 1 }, { capBytes: 0 }, { capBytes: null }, { capBytes: '5' }, { retentionDays: -1 }, { retentionDays: null }, { keepAll: false, retentionDays: 'x' }]) {
      expect(limitsOf(t).keepAll, JSON.stringify(t)).toBe(true);
    }
  });

  it('9. a settings file with no answer in it gives none', () => {
    for (const text of [null, '', 'not json {', '[]', 'null', '{}', '{"traces":null}', '{"traces":[]}', '{"traces":"on"}']) {
      expect(savedLimits(text), String(text)).toBeNull();
    }
    expect(savedLimits('{"traces":{"retentionDays":9}}')).toEqual({ keepAll: false, capBytes: 5 * GIB, retentionDays: 9 });
  });
});

describe('the store', () => {
  let dir: string;
  let store: LocalTraceDb;
  beforeEach(() => { dir = fs.mkdtempSync(path.join(DATA_DIR, 'keep-every-')); store = new LocalTraceDb(path.join(dir, 'traces.db'), () => false); });
  afterEach(() => { store.close(); fs.rmSync(dir, { recursive: true, force: true }); });
  const kept = () => store.list({ limit: 200 }).sessions.map(s => s.traceId).sort();

  it('1, 16. every session kept: none goes past its days; without the choice, the days alone take one, never the size', () => {
    session(store, 'old', 400);
    session(store, 'new', 1, { bytes: 20_000 });
    expect(store.sweep({ keepAll: true, capBytes: 1, retentionDays: 1, now: Date.now() }).deleted).toBe(0);
    expect(kept()).toEqual(['new', 'old']);
    // The same limits without the choice: the one past its days goes, the other stays in a store far over one byte.
    expect(store.sweep({ keepAll: false, capBytes: 1, retentionDays: 1, now: Date.now() }).deleted).toBe(1);
    expect(kept()).toEqual(['new']);
  });

  it('2. in a store larger than the number of the settings, a request keeps its messages, only open sessions left or not', () => {
    const from = Date.now();
    session(store, 'live', 0, { open: true });
    const past = { keepAll: false, capBytes: 1, retentionDays: 30, now: Date.now() };
    expect(store.sweep(past).deleted, 'an open session only').toBe(0);
    request(store, 'live', from + 10_000, [said(400)]);
    session(store, 'ended', 1);
    expect(store.sweep(past).deleted, 'an ended one too').toBe(0);
    request(store, 'live', from + 20_000, [said(400)]);
    const requests = store.session('live')!.turns.flatMap(t => t.requests);
    expect(requests.map(r => r.bodiesDropped)).toEqual([false, false, false]);
    for (const r of requests) expect(store.requestMessages(r.requestId)!.raw.input.length, 'its messages').toBeGreaterThan(0);
  });

  it('12. the choice said while a sweep deletes: no session goes after it', () => {
    for (let i = 0; i < 5; i++) session(store, `old-${i}`, 100 + i);
    const sweep = store.sweeping({ keepAll: false, capBytes: GIB, retentionDays: 30, now: Date.now() });
    while (kept().length === 5) expect(sweep.next().done).toBe(false);
    expect(kept()).toHaveLength(4);
    store.keepEvery(true);
    let end = sweep.next();
    while (!end.done) end = sweep.next();
    expect(end.value).toMatchObject({ deleted: 1 });
    expect(kept()).toHaveLength(4);
  });

  it('7, 16. the count is what the sweep then deletes, by the days and never by the size', () => {
    const shared = Array.from({ length: 40 }, () => said(2000));
    session(store, 'expired-1', 50, { history: shared });
    session(store, 'expired-2', 45, { bytes: 9000 });
    for (let i = 0; i < 6; i++) session(store, `share-${i}`, 20 - i, { history: shared, requests: 3 });
    for (let i = 0; i < 6; i++) session(store, `own-${i}`, 10 - i, { bytes: 30_000 });
    session(store, 'live', 0, { history: shared.slice(0, 10), open: true });
    store.close();
    const file = path.join(dir, 'traces.db');
    const counts: number[] = [];
    for (const days of [47, 30, 16.5, 7.5, 1.5]) {
      const copy = path.join(dir, `copy-${days}.db`);
      fs.copyFileSync(file, copy);
      const db = new LocalTraceDb(copy, () => false);
      // One byte: far under what the store holds, each time.
      const o = { keepAll: false, capBytes: 1, retentionDays: days, now: Date.now() };
      const before = new Map(db.list({ limit: 200 }).sessions.map(s => [s.traceId, s.startedAt]));
      const would = db.wouldDelete(o);
      expect(db.list({ limit: 200 }).sessions, 'the count deletes nothing').toHaveLength(before.size);
      const { deleted } = db.sweep(o);
      expect(would.sessions, `${days} days`).toBe(deleted);
      for (const s of db.list({ limit: 200 }).sessions) before.delete(s.traceId);
      const starts = [...before.values()];
      expect([would.from, would.to], `the first and last start of what went, at ${days} days`).toEqual([Math.min(...starts), Math.max(...starts)]);
      counts.push(deleted);
      db.close();
    }
    expect(counts, 'the sessions past each number of days, and no other').toEqual([1, 2, 6, 11, 14]);
    store = new LocalTraceDb(file, () => false);
  });

  it('7. nothing to delete is counted as nothing', () => {
    session(store, 'new', 1);
    expect(store.wouldDelete({ keepAll: false, capBytes: GIB, retentionDays: 30, now: Date.now() })).toEqual({ sessions: 0, from: 0, to: 0 });
  });
});

describe('the choice, from the window to the sweep', () => {
  let runtime: typeof import('../../../electron/services/traces-runtime');
  let memory: AppSettings;
  let refuseWrite: boolean;
  const write = (s: AppSettings) => {
    if (refuseWrite) throw Object.assign(new Error('no space left on device'), { code: 'ENOSPC' });
    fs.writeFileSync(APP_SETTINGS_FILE, JSON.stringify(s));
  };
  const onDisk = () => (JSON.parse(fs.readFileSync(APP_SETTINGS_FILE, 'utf8')) as { traces: Record<string, unknown> }).traces;
  const deps = () => ({ getSettings: () => memory, setSettings: (s: AppSettings) => { memory = s; }, writeSettings: write, getAgent: () => undefined, emit: () => {} });
  const settings = (traces: Record<string, unknown>) => ({ traces: { record: true, ...traces } }) as unknown as AppSettings;
  const held = (s: AppSettings) => { memory = s; write(s); };
  const kept = () => (runtime.traceStore() as unknown as LocalTraceDb).list({ limit: 200 }).sessions.map(s => s.traceId).sort();
  const seed = (id: string, daysAgo: number, o?: Parameters<typeof session>[3]) => session(runtime.traceStore() as unknown as LocalTraceDb, id, daysAgo, o);

  beforeEach(async () => {
    handlers.clear();
    refuseWrite = false;
    runtime = await import('../../../electron/services/traces-runtime');
    held(settings({}));
    runtime.configureTraces(deps());
    const { registerTracesHandlers } = await import('../../../electron/handlers/traces-handlers');
    registerTracesHandlers({ getAppSettings: () => memory, setAppSettings: (s) => { memory = s; }, writeAppSettings: write });
    vi.spyOn(console, 'error').mockImplementation(() => {});
  });
  afterEach(() => {
    vi.restoreAllMocks();
    runtime.stopTracesRuntime();
    fs.rmSync(APP_SETTINGS_FILE, { force: true });
    fs.rmSync(path.dirname(runtime.TRACES_DB_FILE), { recursive: true, force: true });
  });

  it('1, 3, 13. chosen in the window: kept by the sweep, through another setting saved and a new start', async () => {
    seed('old', 400);
    expect(await set({ keepAll: true })).toMatchObject({ ok: true, settings: { keepAll: true, limitsBefore: { capBytes: 5 * GIB, retentionDays: 30 } } });
    expect(kept(), 'the sweep after the choice').toEqual(['old']);
    expect(await set({ record: false })).toMatchObject({ ok: true, settings: { keepAll: true } });
    memory = JSON.parse(fs.readFileSync(APP_SETTINGS_FILE, 'utf8')) as AppSettings;
    await runtime.sweepTraces();
    expect(kept()).toEqual(['old']);
    expect(await call('traces:settings')).toMatchObject({ keepAll: true, limitsBefore: { capBytes: 5 * GIB, retentionDays: 30 } });
    expect(await call('traces:stats')).toMatchObject({ keepAll: true, sessions: 1 });
  });

  it('13. a choice that is not on or off is refused, and nothing changes', async () => {
    for (const keepAll of ['yes', 1, null]) {
      expect(await set({ keepAll }), String(keepAll)).toMatchObject({ ok: false });
      expect(memory).toEqual(settings({}));
    }
  });

  it('4. the previous Tars reads two numbers that delete nothing, and its own save does not end the choice', async () => {
    seed('old', 3000);
    await set({ keepAll: true });
    const read = readBy212(onDisk());
    // A store opened apart, told of no choice: the two numbers alone.
    const store = new LocalTraceDb(runtime.TRACES_DB_FILE, () => false);
    expect(store.sweep({ ...read, now: Date.now() }).deleted, 'its sweep').toBe(0);
    store.close();
    // It writes back what it knows, and nothing else.
    held(settings(read));
    await runtime.sweepTraces();
    expect(kept()).toEqual(['old']);
    expect(await call('traces:settings')).toMatchObject({ keepAll: true });
  });

  it('5, 6. taken back: the count first and nothing changed, then, confirmed, the owner\'s numbers and the deletion', async () => {
    held(settings({ capBytes: 2 * GIB, retentionDays: 9 }));
    await set({ keepAll: true });
    for (const [id, days] of [['a', 40], ['b', 20], ['c', 2]] as const) seed(id, days);
    const before = structuredClone(memory);
    const asked = await set({ keepAll: false });
    expect(asked).toMatchObject({ ok: false, wouldDelete: { sessions: 2 } });
    expect(asked.error).toMatch(/2 recorded sessions/);
    expect(asked.wouldDelete!.from).toBeLessThan(asked.wouldDelete!.to);
    expect(memory, 'in memory').toEqual(before);
    expect(onDisk(), 'on disk').toMatchObject({ keepAll: true });
    await runtime.sweepTraces();
    expect(kept(), 'nothing deleted by the count, nor by a sweep after it').toEqual(['a', 'b', 'c']);

    const done = await set({ keepAll: false, confirmDeletes: 2 });
    expect(done).toMatchObject({ ok: true, settings: { keepAll: false, capBytes: 2 * GIB, retentionDays: 9 } });
    expect(done.settings).not.toHaveProperty('limitsBefore');
    expect(kept()).toEqual(['c']);
  });

  it('5. a number changed while every session is kept is the one that comes back', async () => {
    await set({ keepAll: true });
    seed('old', 400);
    expect(await set({ retentionDays: 90 }), 'it deletes nothing, so it asks nothing').toMatchObject({ ok: true, settings: { keepAll: true, limitsBefore: { retentionDays: 90 } } });
    expect(readBy212(onDisk()).retentionDays, 'the previous Tars still deletes nothing').toBeGreaterThan(3650);
    expect(kept()).toEqual(['old']);
    expect(await set({ keepAll: false, confirmDeletes: 1 })).toMatchObject({ ok: true, settings: { capBytes: 5 * GIB, retentionDays: 90 } });
  });

  it('6, 14. a number lowered asks the same way; one raised, or one that deletes nothing, does not', async () => {
    seed('old', 20);
    expect(await set({ retentionDays: 10 })).toMatchObject({ ok: false, wouldDelete: { sessions: 1 } });
    expect(kept()).toEqual(['old']);
    expect(await set({ capBytes: 64 * MIB })).toMatchObject({ ok: true });
    expect(await set({ retentionDays: 25 })).toMatchObject({ ok: true });
    expect(await set({ retentionDays: 60 })).toMatchObject({ ok: true });
    expect(kept()).toEqual(['old']);
    expect(await set({ retentionDays: 10, confirmDeletes: 1 })).toMatchObject({ ok: true });
    expect(kept()).toEqual([]);
  });

  it('8. more would go than what was confirmed: asked again with the new count, nothing deleted', async () => {
    await set({ keepAll: true });
    seed('a', 40);
    expect(await set({ keepAll: false })).toMatchObject({ wouldDelete: { sessions: 1 } });
    seed('b', 41);
    expect(await set({ keepAll: false, confirmDeletes: 1 })).toMatchObject({ ok: false, wouldDelete: { sessions: 2 } });
    expect(kept()).toEqual(['a', 'b']);
    expect(memory).toMatchObject({ traces: { keepAll: true } });
    for (const confirmDeletes of [true, '2', -1, null]) expect(await set({ keepAll: false, confirmDeletes }), String(confirmDeletes)).toMatchObject({ ok: false });
    expect(kept()).toEqual(['a', 'b']);
  });

  it('6. a count that could not be made changes nothing', async () => {
    await set({ keepAll: true });
    seed('a', 40);
    vi.spyOn(runtime.traceStore(), 'wouldDelete').mockImplementation(() => { throw new Error('the store is locked'); });
    const answer = await set({ keepAll: false, confirmDeletes: 1 });
    expect(answer.ok).toBe(false);
    expect(answer.error).toMatch(/the store is locked.*nothing was changed/i);
    expect(kept()).toEqual(['a']);
    expect(memory).toMatchObject({ traces: { keepAll: true } });
  });

  it('9. settings that cannot be read delete nothing, and the same ones read delete', async () => {
    seed('old', 400);
    const broken: Array<[string, () => void]> = [
      ['gone', () => fs.rmSync(APP_SETTINGS_FILE)],
      ['not JSON', () => fs.writeFileSync(APP_SETTINGS_FILE, '{"traces":{"record":tr')],
      ['empty', () => fs.writeFileSync(APP_SETTINGS_FILE, '')],
      ['a folder in its place', () => { fs.rmSync(APP_SETTINGS_FILE, { force: true }); fs.mkdirSync(APP_SETTINGS_FILE); }],
      ['nothing of the traces', () => { fs.rmdirSync(APP_SETTINGS_FILE); fs.writeFileSync(APP_SETTINGS_FILE, '{"theme":"dark"}'); }],
      ['a choice that is none', () => fs.writeFileSync(APP_SETTINGS_FILE, '{"traces":{"keepAll":"yes"}}')],
      ['a number that is none', () => fs.writeFileSync(APP_SETTINGS_FILE, '{"traces":{"retentionDays":null}}')],
    ];
    for (const [what, make] of broken) {
      make();
      await runtime.sweepTraces();
      expect(kept(), what).toEqual(['old']);
    }
    write(memory);
    await runtime.sweepTraces();
    expect(kept(), 'read again').toEqual([]);
  });

  it('10. a start whose settings cannot be read keeps every session, and says so in what it saves next', async () => {
    seed('old', 400);
    runtime.stopTracesRuntime();
    fs.writeFileSync(APP_SETTINGS_FILE, 'not json {');
    memory = {} as AppSettings;
    runtime.startTracesRuntime(deps());
    expect(await set({ record: true })).toMatchObject({ ok: true, settings: { record: true, keepAll: true } });
    expect(onDisk()).toMatchObject({ record: true, keepAll: true });
    await runtime.sweepTraces();
    expect(kept()).toEqual(['old']);
  });

  it('10, 14. a start whose settings are read, or that recorded nothing yet, changes no choice', () => {
    runtime.stopTracesRuntime();
    fs.rmSync(APP_SETTINGS_FILE);
    fs.rmSync(path.dirname(runtime.TRACES_DB_FILE), { recursive: true, force: true });
    memory = {} as AppSettings;
    runtime.startTracesRuntime(deps());
    expect(runtime.traceSettingsOf(memory).keepAll, 'a new install').toBe(false);
    // A store the window opened, which holds no session yet, and settings that name no limit.
    void runtime.traceStore().stats();
    runtime.stopTracesRuntime();
    expect(fs.existsSync(runtime.TRACES_DB_FILE)).toBe(true);
    fs.rmSync(APP_SETTINGS_FILE, { force: true });
    memory = {} as AppSettings;
    runtime.startTracesRuntime(deps());
    expect(runtime.traceSettingsOf(memory).keepAll, 'nothing recorded yet').toBe(false);
    seed('old', 1);
    runtime.stopTracesRuntime();
    held(settings({ retentionDays: 9 }));
    runtime.startTracesRuntime(deps());
    expect(runtime.traceSettingsOf(memory)).toMatchObject({ keepAll: false, retentionDays: 9 });
  });

  it('11. a limit lower on the disk than in memory, or the reverse, deletes nothing until both say it', async () => {
    seed('old', 20);
    write(settings({ retentionDays: 1 }));
    await runtime.sweepTraces();
    expect(kept(), 'the disk alone').toEqual(['old']);
    held(settings({}));
    memory = settings({ retentionDays: 1 });
    await runtime.sweepTraces();
    expect(kept(), 'the memory alone').toEqual(['old']);
    write(settings({ keepAll: true }));
    await runtime.sweepTraces();
    expect(kept(), 'every session kept, by the disk alone').toEqual(['old']);
    write(memory);
    await runtime.sweepTraces();
    expect(kept(), 'both').toEqual([]);
  });

  it('14. nothing chosen: 30 days, as before', async () => {
    seed('past', 31);
    seed('within', 29);
    await runtime.sweepTraces();
    expect(kept()).toEqual(['within']);
  });

  it('16, 17. a number of bytes far under what is recorded, by hand in the file or lowered in the window: nothing goes', async () => {
    held(settings({ capBytes: 1000, retentionDays: 9 }));
    seed('ended', 5, { bytes: 20_000 });
    seed('live', 0, { open: true, bytes: 20_000 });
    expect((await call<{ bytes: number }>('traces:stats')).bytes).toBeGreaterThan(10_000);
    await runtime.sweepTraces();
    expect(kept()).toEqual(['ended', 'live']);
    expect(onDisk(), 'the file as the owner left it').toEqual({ record: true, capBytes: 1000, retentionDays: 9 });

    // Lowered in the window, with a session past its days not swept yet: it changes no deletion, so it asks nothing.
    held(settings({ capBytes: 2 * GIB, retentionDays: 9 }));
    seed('past', 12);
    expect(await set({ capBytes: 64 * MIB })).toMatchObject({ ok: true, settings: { capBytes: 64 * MIB } });
    await runtime.sweepTraces();
    expect(kept(), 'the days alone').toEqual(['ended', 'live']);
    // The days lowered still ask, and count the days alone.
    expect(await set({ retentionDays: 3 })).toMatchObject({ ok: false, wouldDelete: { sessions: 1 } });
    expect(kept()).toEqual(['ended', 'live']);
  });

  it('15. a choice that could not be written is answered no, and is not held', async () => {
    refuseWrite = true;
    const answer = await set({ keepAll: true });
    expect(answer.ok).toBe(false);
    expect(answer.error).toMatch(/ENOSPC/);
    expect(memory).toEqual(settings({}));
  });
});

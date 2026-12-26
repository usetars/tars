import '../../setup/throwaway-home';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import * as fs from 'node:fs';
import * as path from 'node:path';
import Database from 'better-sqlite3';
import type { AppSettings } from '../../../electron/types';
import { DATA_DIR, PRIVATE_DIR } from '../../../electron/constants';
import { LocalTraceDb } from '../../../electron/services/trace-db-local';
import { removeLeftOut } from '../../../electron/services/trace-db';
import { registerTracesHandlers } from '../../../electron/handlers/traces-handlers';
import { TRACES_DB_FILE, configureTraces, stopTracesRuntime, traceStore } from '../../../electron/services/traces-runtime';
import { assertThrowaway } from '../../setup/throwaway-dirs';

/**
 * A model or a pair taken off the owner's list: the sessions already recorded stay, counted by model for the window,
 * and go only on the owner's word (HQ's ruling of 25/12).
 *
 * How it fails, written before the code:
 * 1. A session the list leaves out now is not counted, or one it lets through is; or it is counted under another model.
 * 2. A session whose agent runs on a model let through, one of whose requests asked for a model left out, or was served
 *    by one, is not counted.
 * 3. Counting changes something, or something is deleted without the owner's word: with no number, or when there are
 *    more by now than the number shown.
 * 4. A deletion takes the sessions of another model, or those let through; or the back-office is not asked to delete
 *    one that had been sent.
 * 5. The model is back on the list by then, and its sessions go all the same.
 * 6. The answer is not what the window needs: the counts again when refused, a request that names no model taken; or a
 *    user who never recorded gets a store made for the question.
 * 7. Asked several times at once, the sessions are read as many times at once; or an ask made after the list changed is
 *    answered by the list before.
 * 8. A deletion that could not be done, or not to its end, is answered as done, or in words that say otherwise.
 */

assertThrowaway({ DATA_DIR, PRIVATE_DIR, TRACES_DB_FILE });
fs.mkdirSync(DATA_DIR, { recursive: true });

const handlers = new Map<string, (...args: unknown[]) => unknown>();
vi.mock('electron', () => ({
  ipcMain: { handle: (channel: string, fn: (...args: unknown[]) => unknown) => { handlers.set(channel, fn); } },
  dialog: { showOpenDialog: vi.fn() },
  BrowserWindow: { getAllWindows: () => [], getFocusedWindow: () => null },
}));
vi.mock('../../../electron/core/agent-manager', () => ({ agents: new Map() }));
vi.setConfig({ testTimeout: 60_000, hookTimeout: 60_000 });

const T = Date.now() - 3 * 86_400_000;
const HOUR = 3_600_000;
type Store = Pick<LocalTraceDb, 'openTrace' | 'ingest' | 'endTrace'>;

function session(store: Store, traceId: string, at: number, harness: string, model: string, o: { asked?: string; served?: string } = {}): void {
  store.openTrace({ traceId, projectPath: '/p/one', agentId: 'a1', harness, endpointId: 'ep-1', model, startedAt: at });
  store.ingest({
    traceId, agentId: 'a1', surface: 'openai_chat', startedAt: at + 1000, firstByteAt: at + 1005, endedAt: at + 1010, status: 200, contentType: 'application/json',
    requestBody: Buffer.from(JSON.stringify({ model: o.asked ?? model, messages: [{ role: 'user', content: `the words of ${traceId}` }] })),
    responseBody: Buffer.from(JSON.stringify({ model: o.served ?? o.asked ?? model, choices: [{ message: { role: 'assistant', content: 'done' }, finish_reason: 'stop' }], usage: { prompt_tokens: 3, completion_tokens: 1 } })),
    attempts: 1, heldMs: 0,
  });
  store.endTrace(traceId, at + 60_000);
}
/** Six sessions: two of model-b, one of model-a another harness ran, one served by model-b, one closed, one let through. */
function seed(store: Store): void {
  session(store, 'b-1', T, 'codex', 'model-b');
  session(store, 'b-2', T + HOUR, 'codex', 'model-b');
  session(store, 'a-pi', T + 2 * HOUR, 'pi', 'model-a');
  session(store, 'a-served-by-b', T + 3 * HOUR, 'codex', 'model-a', { served: 'model-b' });
  session(store, 'closed', T + 4 * HOUR, 'codex', 'gpt-9');
  session(store, 'a-kept', T + 5 * HOUR, 'codex', 'model-a');
}
const RULES = { excludeClosedModels: true, pairs: [{ harness: 'codex', models: 'model-a' }] };
const B = { harness: 'codex', model: 'model-b', sessions: 3, from: T, to: T + 3 * HOUR };
const A_PI = { harness: 'pi', model: 'model-a', sessions: 1, from: T + 2 * HOUR, to: T + 2 * HOUR };
const CLOSED = { harness: 'codex', model: 'gpt-9', sessions: 1, from: T + 4 * HOUR, to: T + 4 * HOUR };
const ALL = ['a-kept', 'a-pi', 'a-served-by-b', 'b-1', 'b-2', 'closed'];

let dir: string;
let file: string;
let store: LocalTraceDb;
beforeEach(() => {
  dir = fs.mkdtempSync(path.join(DATA_DIR, 'left-out-'));
  file = path.join(dir, 'traces.db');
  store = new LocalTraceDb(file, () => false);
});
afterEach(() => { store.close(); fs.rmSync(dir, { recursive: true, force: true }); });
const kept = (s: Pick<LocalTraceDb, 'list'> = store) => s.list({ limit: 200 }).sessions.map(x => x.traceId).sort();
function everything(): Record<string, string[]> {
  const db = new Database(file, { readonly: true });
  try {
    const names = (db.prepare(`SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT IN ('store_totals', 'sqlite_sequence')`).all() as Array<{ name: string }>).map(r => r.name);
    return Object.fromEntries(names.map(n => [n, db.prepare(`SELECT * FROM "${n}"`).all().map(r => JSON.stringify(r)).sort()]));
  } finally { db.close(); }
}

describe('the sessions of what the list leaves out', () => {
  it('1, 2, 3. are counted by harness and model, the most sessions first, and nothing changes', () => {
    seed(store);
    const before = everything();
    expect(store.keptLeftOut(RULES)).toEqual([B, A_PI, CLOSED]);
    expect(everything()).toEqual(before);
  });

  it('1. follow the list as it is given: every pair let through, closed models too', () => {
    seed(store);
    expect(store.keptLeftOut({ excludeClosedModels: true, pairs: [] })).toEqual([CLOSED]);
    expect(store.keptLeftOut({ excludeClosedModels: false, pairs: [] })).toEqual([]);
  });

  it('3. stay when there are more by now than the number shown', async () => {
    seed(store);
    expect(await removeLeftOut(store, () => RULES, { harness: 'codex', model: 'model-b' }, 2)).toEqual({ deleted: 0, kept: [B, A_PI, CLOSED] });
    expect(kept()).toEqual(ALL);
  });

  it('4. go for the model named alone, the back-office asked for the one it holds', async () => {
    seed(store);
    store.markUploaded('b-1', 1, T);
    expect(await removeLeftOut(store, () => RULES, { harness: 'codex', model: 'model-b' }, 3)).toEqual({ deleted: 3, kept: [A_PI, CLOSED] });
    expect(kept()).toEqual(['a-kept', 'a-pi', 'closed']);
    const owed = everything().tombstones.map(r => JSON.parse(r) as { trace_id: string; owed: number }).filter(r => r.owed === 1).map(r => r.trace_id);
    expect(owed).toEqual(['b-1']);
  });

  it('5. stay when their model is let through again', async () => {
    seed(store);
    expect(await removeLeftOut(store, () => ({ excludeClosedModels: true, pairs: [] }), { harness: 'codex', model: 'model-b' }, 3)).toEqual({ deleted: 0, kept: [CLOSED] });
    expect(kept()).toEqual(ALL);
  });
});

describe('from the window', () => {
  let settings: AppSettings;
  const call = async <R>(channel: string, ...args: unknown[]) => {
    const fn = handlers.get(channel);
    if (!fn) throw new Error(`no handler for ${channel}`);
    return await fn({}, ...args) as R;
  };
  beforeEach(() => {
    stopTracesRuntime();
    for (const f of [TRACES_DB_FILE, `${TRACES_DB_FILE}-wal`, `${TRACES_DB_FILE}-shm`]) fs.rmSync(f, { force: true });
    settings = { traces: { record: true, pairs: [{ harness: 'codex', models: 'model-a' }, { harness: 'codex', models: 'model-b' }] } } as unknown as AppSettings;
    const setAppSettings = (s: AppSettings) => { settings = s; };
    registerTracesHandlers({ getAppSettings: () => settings, setAppSettings, writeAppSettings: () => {} } as never);
    configureTraces({ getSettings: () => settings, setSettings: setAppSettings, writeSettings: () => {}, getAgent: () => undefined, emit: () => {} });
  });
  afterEach(() => { stopTracesRuntime(); });

  it('6. a user who never recorded: nothing, and no store is made', async () => {
    expect(await call('traces:keptLeftOut')).toEqual([]);
    expect(await call('traces:removeLeftOut', { harness: 'codex', model: 'model-b' }, 1)).toEqual({ ok: true, deleted: 0, kept: [] });
    expect(fs.existsSync(TRACES_DB_FILE)).toBe(false);
  });

  it('1, 3, 6. a pair taken off: its sessions are counted at once, stay, and go for the number shown', async () => {
    const live = traceStore() as unknown as LocalTraceDb;
    session(live, 'b-1', T, 'codex', 'model-b');
    session(live, 'a-kept', T + HOUR, 'codex', 'model-a');
    expect(await call('traces:keptLeftOut'), 'on the list').toEqual([]);
    expect(await call('traces:removePair', { harness: 'codex', models: 'model-b' })).toMatchObject({ ok: true });
    const group = { harness: 'codex', model: 'model-b', sessions: 1, from: T, to: T };
    expect(await call('traces:keptLeftOut')).toEqual([group]);
    for (const shown of [undefined, 0, -1, Number.NaN, '1']) {
      expect(await call('traces:removeLeftOut', group, shown), String(shown)).toEqual({ ok: false, error: expect.stringContaining('Nothing was deleted'), kept: [group] });
    }
    for (const what of [undefined, 'model-b', {}, { harness: 'codex' }, { model: 'model-b' }]) {
      expect(await call('traces:removeLeftOut', what, 9), JSON.stringify(what)).toMatchObject({ ok: false });
    }
    expect(kept(live)).toEqual(['a-kept', 'b-1']);
    expect(await call('traces:removeLeftOut', group, 1)).toEqual({ ok: true, deleted: 1, kept: [] });
    expect(kept(live)).toEqual(['a-kept']);
  });

  it('7. asks made together share one reading, and one made after the list changed has its own', async () => {
    const live = traceStore() as unknown as LocalTraceDb;
    const readings: Array<{ pairs: number; answer(): void }> = [];
    vi.spyOn(live, 'keptLeftOut').mockImplementation((rules) => new Promise((resolve) => {
      const pairs = rules.pairs!.length;
      readings.push({ pairs, answer: () => resolve([{ ...B, sessions: pairs }]) });
    }) as never);
    const before = [call('traces:keptLeftOut'), call('traces:keptLeftOut')];
    await call('traces:removePair', { harness: 'codex', models: 'model-b' });
    const later = call('traces:keptLeftOut');
    expect(readings.map(r => r.pairs)).toEqual([2, 1]);
    for (const r of readings) r.answer();
    expect(await Promise.all([...before, later])).toMatchObject([[{ sessions: 2 }], [{ sessions: 2 }], [{ sessions: 1 }]]);
    void call('traces:keptLeftOut');
    expect(readings, 'read again once answered').toHaveLength(3);
  });

  it('8. a deletion that could not be done says what went and what did not', async () => {
    const live = traceStore() as unknown as LocalTraceDb;
    session(live, 'b-1', T, 'codex', 'model-b');
    session(live, 'b-2', T + HOUR, 'codex', 'model-b');
    await call('traces:removePair', { harness: 'codex', models: 'model-b' });
    const find = vi.spyOn(live, 'leftOutOf').mockImplementation(() => { throw new Error('disk I/O error'); });
    expect(await call('traces:removeLeftOut', B, 2)).toEqual({ ok: false, error: 'Tars could not read which sessions to delete. Nothing was deleted.' });
    find.mockRestore();
    expect(kept(live)).toEqual(['b-1', 'b-2']);
    const real = live.removeOneLeftOut.bind(live);
    vi.spyOn(live, 'removeOneLeftOut').mockImplementationOnce(real).mockImplementationOnce(() => { throw new Error('database is locked'); });
    expect(await call('traces:removeLeftOut', B, 2)).toEqual({ ok: false, error: 'Tars could not finish: 1 deleted before it stopped. Read the count again.' });
    expect(kept(live)).toEqual(['b-2']);
  });
});

// First: the home's guard, before anything loads electron/constants (throwaway-home.ts).
import '../../setup/throwaway-home';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import * as fs from 'fs';
import * as path from 'path';
import type { AgentStatus, AppSettings } from '../../../electron/types';
import { DATA_DIR, PRIVATE_DIR, TRACES_UPLOAD_URL } from '../../../electron/constants';
import { assertThrowaway } from '../../setup/throwaway-dirs';
import { resolveShell } from '../../../electron/platform/shell';

/**
 * The trace settings the window no longer shows, put back once (the owner's decision, series 2: all or nothing, no
 * advanced trace setting on screen; the Audit's B1 on #956 at 13:52Z). On an install that changed them (the 2.1.0 test
 * builds, the owner's Mac among them) they would stay in force unseen: a reader token already given still reads every
 * session; `excludeClosedModels: false` records and shares Claude, GPT, Gemini and Grok; an address of the owner's own,
 * or plain http to it, goes on unseen; an emptied address leaves the share switch refused. At the first start of this
 * build they go back to their defaults, once, as the consent was asked again in #959.
 *
 * How it fails, written before the code (18/12):
 * H1. After the first start, any of them is still as it was: the reader token still opens the reader's routes (or its
 *     file is still there), closed models are recorded, the address is not https://traces.tars.cloud, plain http is
 *     still allowed, the list of pairs is not empty.
 * H2. The reset takes more than these: a recorded session is removed, recording or sharing is switched, the retention
 *     or the cap changes.
 * H3. A consent given for another address is kept while the address becomes Tars's own: sessions would go to Tars's
 *     server under a consent the owner gave for another place. (A consent given for Tars's own address stays.)
 * H4. It runs again: a setting the owner changes after it (through the window's call) is put back at the next start.
 * H5. The settings cannot be written: it is marked done all the same (so it never runs again, and the old values come
 *     back at the next start), or the settings in memory differ from those on disk.
 * H6. The reader token's file can be neither removed nor emptied: it is marked done all the same, and the token opens
 *     the routes again after a restart.
 * H7. An install whose settings are the defaults already has anything written but the mark.
 * Added before its code (the Audit's B1 on #966, which takes the Windows shell row out of Settings, General):
 * H8. The shell a Windows user chose (`terminalShell`) is still set after the first start, so every terminal keeps a
 *     shell nobody sees, and none starts once that shell is gone; or it goes while the settings are not written, or
 *     the reset is marked done though they were not.
 */

assertThrowaway({ DATA_DIR, PRIVATE_DIR });

// H6: the reader token's file refused to unlink and to truncate, and nothing else (a spy on fs is refused in ESM).
const refusal = vi.hoisted(() => ({ file: null as string | null }));
vi.mock('fs', async (original) => {
  const fs = await original<typeof import('fs')>();
  const refuse = (file: unknown) => { if (refusal.file && file === refusal.file) throw Object.assign(new Error('permission denied'), { code: 'EACCES' }); };
  const unlinkSync = ((file: unknown) => { refuse(file); return fs.unlinkSync(file as string); }) as typeof fs.unlinkSync;
  const truncateSync = ((file: unknown, len?: number) => { refuse(file); return fs.truncateSync(file as string, len); }) as typeof fs.truncateSync;
  return { ...fs, default: { ...fs, unlinkSync, truncateSync }, unlinkSync, truncateSync };
});

const handlers = new Map<string, (...args: unknown[]) => unknown>();
vi.mock('electron', () => ({
  ipcMain: { handle: (channel: string, fn: (...args: unknown[]) => unknown) => { handlers.set(channel, fn); } },
  dialog: { showOpenDialog: vi.fn() },
  BrowserWindow: { getAllWindows: () => [], getFocusedWindow: () => null },
}));
vi.mock('../../../electron/core/agent-manager', () => ({ agents: new Map() }));

const call = (channel: string, ...args: unknown[]) => {
  const fn = handlers.get(channel);
  if (!fn) throw new Error(`no handler for ${channel}`);
  return fn({}, ...args) as Record<string, unknown>;
};

const P1 = path.join(DATA_DIR, '..', 'projects', 'one');
const EP = 'ep-0a0b3c';
const BASE = 'http://127.0.0.1:9/v1';
const OWN = 'http://203.0.113.9:8080';
const AT = '2026-12-18T12:00:00.000Z';
let memory: AppSettings;
let disk: AppSettings;
let refuseWrite: boolean;
let runtime: typeof import('../../../electron/services/traces-runtime');

/** What a 2.1.0 test build could leave: every hidden setting changed, recording on, a cap and retention of its own. */
const changed = (traces: Record<string, unknown> = {}): AppSettings => ({
  inferenceEndpoints: [{ id: EP, name: 'Local', baseUrl: BASE, approved: true, approvedBaseUrl: BASE, models: ['open-coder-1'] }],
  traces: {
    record: true, projects: [P1], capBytes: 2 * 1024 ** 3, retentionDays: 9, excludeClosedModels: false,
    pairs: [{ harness: 'codex', models: '*' }], uploadUrl: OWN, uploadAllowPlainHttp: true, ...traces,
  },
}) as unknown as AppSettings;

const seedReaderToken = (): string => runtime.rotateReaderToken();
const configure = () => {
  const write = (s: AppSettings) => { if (refuseWrite) throw Object.assign(new Error('no space left on device'), { code: 'ENOSPC' }); disk = structuredClone(s); };
  const getAgent = (_id: string) => undefined as AgentStatus | undefined;
  runtime.configureTraces({ getSettings: () => memory, setSettings: (s) => { memory = s; }, writeSettings: write, getAgent, emit: () => {} });
  return write;
};
const recordSession = (traceId: string) => {
  const startedAt = Date.now();
  runtime.traceStore().openTrace({ traceId, projectPath: P1, agentId: 'a1', agentName: 'A', harness: 'codex', endpointId: EP, endpointName: 'Local', endpointBaseUrl: BASE, model: 'open-coder-1', startedAt });
};
const MARK = () => runtime.HIDDEN_SETTINGS_RESET_FILE;

beforeEach(async () => {
  handlers.clear();
  refuseWrite = false;
  refusal.file = null;
  memory = changed();
  disk = structuredClone(memory);
  runtime = await import('../../../electron/services/traces-runtime');
  for (const f of [runtime.TRACES_CONSENT_FILE, runtime.TRACES_TRAINING_FILE, runtime.TRACES_TRAINING_ALLOWED_FILE, runtime.TRACES_INSTALL_FILE, runtime.TRACES_READER_TOKEN_FILE, MARK()]) fs.rmSync(f, { recursive: true, force: true });
  const write = configure();
  const { registerTracesHandlers } = await import('../../../electron/handlers/traces-handlers');
  registerTracesHandlers({ getAppSettings: () => memory, setAppSettings: (s) => { memory = s; }, writeAppSettings: write });
  vi.spyOn(console, 'error').mockImplementation(() => {});
});

afterEach(() => {
  vi.restoreAllMocks();
  runtime.stopTracesRuntime();
  for (const f of [runtime.TRACES_CONSENT_FILE, runtime.TRACES_TRAINING_FILE, runtime.TRACES_TRAINING_ALLOWED_FILE, runtime.TRACES_INSTALL_FILE, runtime.TRACES_READER_TOKEN_FILE, MARK()]) fs.rmSync(f, { recursive: true, force: true });
  fs.rmSync(path.dirname(runtime.TRACES_DB_FILE), { recursive: true, force: true });
});

describe('the hidden trace settings, put back once', () => {
  it('H1, H2. each goes back to its default, in memory and on disk; recording, sharing, cap, retention and sessions stay', () => {
    const token = seedReaderToken();
    expect(runtime.isReaderToken(token)).toBe(true);
    recordSession('kept-1');
    runtime.resetHiddenSettings();
    for (const [where, s] of [['memory', memory], ['disk', disk]] as const) {
      const t = runtime.traceSettingsOf(s);
      expect(t, where).toMatchObject({ excludeClosedModels: true, uploadUrl: TRACES_UPLOAD_URL, pairs: [], record: true, capBytes: 2 * 1024 ** 3, retentionDays: 9, projects: [P1] });
      expect(t.uploadAllowPlainHttp, where).toBeUndefined();
    }
    expect(runtime.isReaderToken(token), 'the reader token').toBe(false);
    expect(runtime.readerTokenStatus().exists).toBe(false);
    expect(fs.existsSync(runtime.TRACES_READER_TOKEN_FILE) ? fs.readFileSync(runtime.TRACES_READER_TOKEN_FILE, 'utf8') : '', "the token's file").toBe('');
    expect(runtime.traceStore().list({}).sessions.map(s => s.traceId), 'the sessions recorded').toEqual(['kept-1']);
    expect(fs.existsSync(MARK())).toBe(true);
  });

  it('H3. a consent given for the owner\'s own address goes with it; one given for Tars\'s address stays', () => {
    runtime.recordConsent(AT);
    memory = changed({ uploadConsentAt: AT });
    runtime.resetHiddenSettings();
    expect(runtime.uploadConsentAt(), 'a consent for another address').toBeUndefined();
    expect(runtime.traceSettingsOf(disk).uploadConsentAt).toBeUndefined();

    fs.rmSync(MARK(), { force: true });
    runtime.recordConsent(AT);
    memory = changed({ uploadConsentAt: AT, uploadUrl: TRACES_UPLOAD_URL, uploadAllowPlainHttp: false });
    runtime.resetHiddenSettings();
    expect(runtime.uploadConsentAt(), "a consent for Tars's address").toBe(AT);
  });

  it('H1. an emptied address is Tars\'s again, so the share switch can be turned on', () => {
    memory = changed({ uploadUrl: '', uploadAllowPlainHttp: false });
    runtime.resetHiddenSettings();
    expect(runtime.traceSettingsOf(memory).uploadUrl).toBe(TRACES_UPLOAD_URL);
    expect(call('traces:giveUploadConsent')).toMatchObject({ ok: true });
  });

  it('H4. once: a setting changed after it is kept at the next start', () => {
    runtime.resetHiddenSettings();
    expect(call('traces:setSettings', { excludeClosedModels: false })).toMatchObject({ ok: true });
    runtime.resetHiddenSettings();
    expect(runtime.traceSettingsOf(memory).excludeClosedModels).toBe(false);
  });

  it('H5. settings that cannot be written: nothing marked, nothing changed, and the next start puts them back', () => {
    const before = structuredClone(memory);
    refuseWrite = true;
    runtime.resetHiddenSettings();
    expect(fs.existsSync(MARK()), 'marked').toBe(false);
    expect(memory, 'in memory').toEqual(before);
    expect(disk, 'on disk').toEqual(before);
    refuseWrite = false;
    runtime.resetHiddenSettings();
    expect(runtime.traceSettingsOf(disk)).toMatchObject({ excludeClosedModels: true, uploadUrl: TRACES_UPLOAD_URL, pairs: [] });
    expect(fs.existsSync(MARK())).toBe(true);
  });

  it('H6. a reader token whose file stays: refused now, and not marked, so the next start removes it', () => {
    const token = seedReaderToken();
    refusal.file = runtime.TRACES_READER_TOKEN_FILE;
    try {
      runtime.resetHiddenSettings();
    } finally {
      refusal.file = null;
    }
    expect(runtime.isReaderToken(token), 'refused in this run').toBe(false);
    expect(fs.existsSync(MARK()), 'marked').toBe(false);
    runtime.resetHiddenSettings();
    expect(fs.existsSync(runtime.TRACES_READER_TOKEN_FILE) ? fs.readFileSync(runtime.TRACES_READER_TOKEN_FILE, 'utf8') : '').toBe('');
    expect(fs.existsSync(MARK())).toBe(true);
  });

  it('H8. the Windows shell chosen in the row that went is cleared: a terminal gets the detected shell again', () => {
    const gone = 'C:\\Program Files\\Git\\bin\\bash.exe';
    const pwsh = 'C:\\Program Files\\PowerShell\\7\\pwsh.exe';
    const machine = { env: { PATH: 'C:\\Program Files\\PowerShell\\7', SystemRoot: 'C:\\Windows' }, platform: 'win32' as const, fs: { isFile: (p: string) => p === pwsh, readFile: () => { throw new Error('none'); } } };
    memory = { ...changed(), terminalShell: gone } as AppSettings;
    disk = structuredClone(memory);
    expect(resolveShell({ ...machine, setting: memory.terminalShell }), 'before: the shell that is gone').toBe(gone);
    refuseWrite = true;
    runtime.resetHiddenSettings();
    expect(memory.terminalShell, 'kept while the settings are not written').toBe(gone);
    expect(fs.existsSync(MARK())).toBe(false);
    refuseWrite = false;
    runtime.resetHiddenSettings();
    for (const [where, s] of [['memory', memory], ['disk', disk]] as const) expect((s as AppSettings).terminalShell, where).toBeUndefined();
    expect(resolveShell({ ...machine, setting: memory.terminalShell }), 'after: the detected one').toBe(pwsh);
    expect(fs.existsSync(MARK())).toBe(true);
  });

  it('H7. an install on the defaults already: only the mark is written', () => {
    memory = { traces: { record: false } } as unknown as AppSettings;
    disk = structuredClone(memory);
    const before = structuredClone(memory);
    runtime.resetHiddenSettings();
    expect(disk).toEqual(before);
    expect(memory).toEqual(before);
    expect(fs.existsSync(MARK())).toBe(true);
  });
});

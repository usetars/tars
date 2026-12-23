/**
 * The window's channel for searching the chats' messages (handlers/message-search-handlers.ts).
 *
 * How it fails, written before the code:
 *  1. `search:messages` is not registered, or answers with anything but
 *     `{ available, filling, hits }`.
 *  2. A hit carries the full indexed text or a path instead of the public
 *     shape: chatId, chatTitle, itemId, at, speaker, excerpt, marks.
 *  3. A missing or non-string query throws instead of answering no hits, or a
 *     limit outside 1..200 is not clamped.
 *  4. The answer says the index is available when its file is broken.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { encodeProjectDirName } from '../../../electron/utils/resume-session';
import type { Chat } from '../../../electron/services/chats';

const state = vi.hoisted(() => ({ chats: [] as Chat[] }));
const handlers = new Map<string, (...args: unknown[]) => unknown>();

vi.mock('electron', () => ({
  ipcMain: { handle: (channel: string, fn: (...args: unknown[]) => unknown) => { handlers.set(channel, fn); } },
  dialog: { showOpenDialog: vi.fn() },
  BrowserWindow: { getAllWindows: () => [], getFocusedWindow: () => null },
}));
vi.mock('../../../electron/services/chat-runners', () => ({
  allChats: () => state.chats,
  runnerOf: () => undefined,
  chatsWorking: () => 0,
}));

import { registerMessageSearchHandlers, MESSAGE_SEARCH_CHANNELS } from '../../../electron/handlers/message-search-handlers';

const AT = '2026-12-22T10:00:00.000Z';
let tmp: string;
let homeDir: string;
let projectPath: string;
let dbFile: string;
let runtime: ReturnType<typeof registerMessageSearchHandlers> | null = null;

beforeEach(() => {
  handlers.clear();
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'tars-message-search-handlers-'));
  homeDir = path.join(tmp, 'home');
  projectPath = path.join(tmp, 'project');
  fs.mkdirSync(homeDir, { recursive: true });
  fs.mkdirSync(projectPath, { recursive: true });
  dbFile = path.join(tmp, 'message-search.db');
  state.chats = [];
});

afterEach(() => {
  runtime?.stop();
  runtime = null;
  fs.rmSync(tmp, { recursive: true, force: true });
});

function appendLine(sessionId: string, line: unknown): void {
  const dir = path.join(homeDir, '.claude', 'projects', encodeProjectDirName(fs.realpathSync(projectPath)));
  fs.mkdirSync(dir, { recursive: true });
  fs.appendFileSync(path.join(dir, `${sessionId}.jsonl`), `${JSON.stringify(line)}\n`);
}

function chatOf(id: string, sessionIds: string[], title: string): Chat {
  return {
    id, projectPath, number: 1, title, titleSource: 'user', runnerId: 'lead', sessionIds,
    pinned: false, snoozedUntil: null, settledAt: null, inbox: false, createdAt: AT, updatedAt: AT, lastActivityAt: AT,
  };
}

function register(startDelayMs = 60_000) {
  runtime = registerMessageSearchHandlers({
    nameOf: () => 'Lead',
    scrub: () => ({}),
    dbFile,
    homeDir,
    sliceMs: 5,
    startDelayMs,
    debounceMs: 5,
  });
  return runtime;
}

describe('search:messages handler', () => {
  it('is declared and answers available, filling and the public shape of each hit', async () => {
    appendLine('s1', { type: 'user', uuid: 'u1', timestamp: AT, message: { role: 'user', content: 'the deployment checklist' } });
    appendLine('s1', { type: 'assistant', uuid: 'a1', timestamp: AT, message: { role: 'assistant', content: [{ type: 'text', text: 'running the deployment' }] } });
    state.chats = [chatOf('c1', ['s1'], 'Ops')];
    expect(MESSAGE_SEARCH_CHANNELS).toContain('search:messages');
    const r = register();
    const handler = handlers.get('search:messages');
    expect(handler).toBeTypeOf('function');

    // The index is filling until the first sync ends.
    const during = handler!({}, { query: 'deployment' }) as { available: boolean; filling: boolean; hits: unknown[] };
    expect(during).toEqual({ available: true, filling: true, hits: [] });
    await r.syncNow();
    const answer = handler!({}, { query: 'deployment' }) as { available: boolean; filling: boolean; hits: Array<Record<string, unknown>> };
    expect(answer.available).toBe(true);
    expect(answer.filling).toBe(false);
    expect(answer.hits).toHaveLength(2);
    expect(answer.hits[0]).toEqual({
      chatId: 'c1',
      chatTitle: 'Ops',
      itemId: 'u1',
      at: AT,
      speaker: 'You',
      excerpt: expect.stringContaining('deployment'),
      marks: [{ start: expect.any(Number), end: expect.any(Number) }],
    });
    expect(Object.keys(answer.hits[0]).sort()).toEqual(['at', 'chatId', 'chatTitle', 'excerpt', 'itemId', 'marks', 'speaker']);
    expect(JSON.stringify(answer)).not.toContain(tmp);
  });

  it('answers no hits for a missing or non-string query, and clamps the limit', async () => {
    for (let i = 0; i < 4; i += 1) appendLine('s1', { type: 'user', uuid: `u${i}`, timestamp: AT, message: { role: 'user', content: `needleword in message ${i}` } });
    state.chats = [chatOf('c1', ['s1'], 'Ops')];
    const r = register();
    await r.syncNow();
    const handler = handlers.get('search:messages')!;
    expect((handler({}, {}) as { hits: unknown[] }).hits).toEqual([]);
    expect((handler({}, { query: 42 }) as { hits: unknown[] }).hits).toEqual([]);
    expect((handler({}, { query: '   ' }) as { hits: unknown[] }).hits).toEqual([]);
    expect((handler({}, { query: 'needleword', limit: 2 }) as { hits: unknown[] }).hits).toHaveLength(2);
    expect((handler({}, { query: 'needleword', limit: 0 }) as { hits: unknown[] }).hits).toHaveLength(4);
    expect((handler({}, { query: 'needleword', limit: 9999 }) as { hits: unknown[] }).hits).toHaveLength(4);
  });

  it('says the search is not available when the index file is broken', () => {
    fs.writeFileSync(dbFile, 'not a database\n');
    register();
    const answer = handlers.get('search:messages')!({}, { query: 'anything' });
    expect(answer).toEqual({ available: false, filling: false, hits: [] });
  });
});

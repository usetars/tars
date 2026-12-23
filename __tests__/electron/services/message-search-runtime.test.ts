/**
 * The runtime of the chats' message search (electron/services/message-search-runtime.ts).
 *
 * It owns the index file under ~/.tars-private/message-search.db, fills it
 * once after the start when Tars is at rest and after a chat's turn ends, and
 * answers the window while it fills.
 *
 * How it fails, written before the code:
 *  1. A missing index file is not built at the start, or the search does not
 *     say it is filling while the first sync runs.
 *  2. A broken index file stops Tars from starting, or the search does not
 *     answer that it is not available, or the file is not set aside so the
 *     next start builds it again.
 *  3. A search made while the index fills does not answer with what is already
 *     there, or does not say that it is filling.
 *  4. A chat's turn ending does not start a sync; a runner still working does.
 *  5. A hit does not carry its speaker, a short excerpt and the marks of the
 *     query's words in that excerpt.
 *  6. A secret read at sync time (the scrub getter) is indexed; one in the
 *     text is not.
 *  7. Many changes in a row start many syncs instead of one.
 *  8. A chat deleted and a sync requested still answers with its messages.
 *  9. stop() leaves the search answering instead of saying it is not available.
 *
 * Added before the fixes of the Audit's reading of #1075 (2026-12-23):
 * 10. A search that meets very long messages holds the main thread until every
 *     one of them is looked through: nothing else runs before its answer.
 * 11. The word is at the end of a very long message, or where one piece of it
 *     ends and the next begins, or after a long run with no space in it: the
 *     excerpt is the message's start, with no mark, or its marks are beside
 *     the word.
 * 12. Tars stops while a search is under way: it answers from a closed index,
 *     or throws, instead of saying it is not available.
 * 13. Tars stops while a sync is under way: the console says a sync failed.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { encodeProjectDirName } from '../../../electron/utils/resume-session';
import { excerptOf, startMessageSearchRuntime, type MessageSearchRuntime } from '../../../electron/services/message-search-runtime';
import type { Chat } from '../../../electron/services/chats';
import type { AgentStatus } from '../../../electron/types';

const AT = '2026-12-22T10:00:00.000Z';

let tmp: string;
let homeDir: string;
let projectPath: string;
let dbFile: string;
let runtime: MessageSearchRuntime | null = null;

beforeEach(() => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'tars-message-search-runtime-'));
  homeDir = path.join(tmp, 'home');
  projectPath = path.join(tmp, 'project');
  fs.mkdirSync(homeDir, { recursive: true });
  fs.mkdirSync(projectPath, { recursive: true });
  dbFile = path.join(tmp, 'message-search.db');
});

afterEach(() => {
  runtime?.stop();
  runtime = null;
  fs.rmSync(tmp, { recursive: true, force: true });
});

function transcriptFile(sessionId: string): string {
  const dir = path.join(homeDir, '.claude', 'projects', encodeProjectDirName(fs.realpathSync(projectPath)));
  fs.mkdirSync(dir, { recursive: true });
  return path.join(dir, `${sessionId}.jsonl`);
}

function appendLine(sessionId: string, line: unknown): void {
  fs.appendFileSync(transcriptFile(sessionId), `${JSON.stringify(line)}\n`);
}

function userLine(uuid: string, text: string): unknown {
  return { type: 'user', uuid, timestamp: AT, message: { role: 'user', content: text } };
}

function assistantLine(uuid: string, text: string): unknown {
  return { type: 'assistant', uuid, timestamp: AT, message: { role: 'assistant', content: [{ type: 'text', text }] } };
}

function chatOf(id: string, sessionIds: string[], title = id, runnerId: string | null = 'lead'): Chat {
  return {
    id, projectPath, number: 1, title, titleSource: 'user', runnerId, sessionIds,
    pinned: false, snoozedUntil: null, settledAt: null, inbox: false, createdAt: AT, updatedAt: AT, lastActivityAt: AT,
  };
}

function runnerOf(status: AgentStatus['status'], name = 'Lead'): (chat: Chat) => AgentStatus | undefined {
  return () => ({ id: 'lead', name, status, projectPath, createdAt: AT, lastActivity: AT } as unknown as AgentStatus);
}

async function until(check: () => boolean | Promise<boolean>, ms = 3000): Promise<void> {
  const end = Date.now() + ms;
  while (!(await check())) {
    if (Date.now() > end) throw new Error('condition not met in time');
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

describe('message search runtime', () => {
  it('builds a missing index file at the start, and says it is filling until the first sync ends', async () => {
    appendLine('s1', userLine('u1', 'the deployment checklist lives in the wiki'));
    const chats = [chatOf('c1', ['s1'], 'Ops')];
    runtime = startMessageSearchRuntime({
      chats: () => chats,
      runnerOf: runnerOf('idle'),
      nameOf: () => 'Lead',
      dbFile,
      homeDir,
      startDelayMs: 5,
      debounceMs: 5,
    });
    expect(fs.existsSync(dbFile)).toBe(true);
    runtime.start();
    const during = await runtime.search('deployment');
    expect(during.available).toBe(true);
    expect(during.filling).toBe(true);
    await until(() => !runtime!.status().filling);
    const answer = await runtime.search('deployment');
    expect(answer.available).toBe(true);
    expect(answer.filling).toBe(false);
    expect(answer.hits.map((h) => h.itemId)).toEqual(['u1']);
  });

  it('never throws on a broken index file: answers not available, sets it aside, and the next start builds it again', async () => {
    appendLine('s1', userLine('u1', 'rebuildneedle lives here'));
    fs.writeFileSync(dbFile, 'this is not a sqlite database\n'.repeat(50));
    const chats = [chatOf('c1', ['s1'])];
    expect(() => {
      runtime = startMessageSearchRuntime({ chats: () => chats, runnerOf: runnerOf('idle'), nameOf: () => 'Lead', dbFile, homeDir, startDelayMs: 5, debounceMs: 5 });
    }).not.toThrow();
    runtime!.start();
    await runtime!.syncNow();
    expect(await runtime!.search('rebuildneedle')).toEqual({ available: false, filling: false, hits: [] });
    const aside = fs.readdirSync(tmp).filter((name) => name.startsWith('message-search.db.corrupt-'));
    expect(aside.length).toBe(1);
    expect(fs.existsSync(dbFile)).toBe(false);
    runtime!.stop();
    runtime = startMessageSearchRuntime({ chats: () => chats, runnerOf: runnerOf('idle'), nameOf: () => 'Lead', dbFile, homeDir, startDelayMs: 5, debounceMs: 5 });
    runtime.start();
    await runtime.syncNow();
    expect((await runtime.search('rebuildneedle')).hits.map((h) => h.itemId)).toEqual(['u1']);
  });

  it('answers with what is already indexed while it fills, and says it is filling', async () => {
    appendLine('s1', userLine('u1', 'alpha one is in the first chat'));
    appendLine('s2', userLine('u2', 'bravo two is in the second chat'));
    let chats = [chatOf('c1', ['s1'], 'One')];
    runtime = startMessageSearchRuntime({ chats: () => chats, runnerOf: runnerOf('idle'), nameOf: () => 'Lead', dbFile, homeDir, startDelayMs: 5, debounceMs: 5 });
    await runtime.syncNow();
    expect((await runtime.search('bravo')).hits).toEqual([]);
    chats = [chatOf('c1', ['s1'], 'One'), chatOf('c2', ['s2'], 'Two')];
    const pending = runtime.syncNow();
    const during = await runtime.search('alpha');
    expect(during.filling).toBe(true);
    expect(during.hits.map((h) => h.itemId)).toEqual(['u1']);
    await pending;
    expect(runtime.status().filling).toBe(false);
    expect((await runtime.search('bravo')).hits.map((h) => h.itemId)).toEqual(['u2']);
  });

  it('syncs when a chat runner ends its turn, and not while it is still running', async () => {
    appendLine('s1', userLine('u1', 'the first turn'));
    let status: AgentStatus['status'] = 'idle';
    let listener: ((agentId: string) => void) | null = null;
    const chats = [chatOf('c1', ['s1'])];
    runtime = startMessageSearchRuntime({
      chats: () => chats,
      runnerOf: () => ({ id: 'lead', name: 'Lead', status, projectPath, createdAt: AT, lastActivity: AT } as unknown as AgentStatus),
      nameOf: () => 'Lead',
      dbFile,
      homeDir,
      startDelayMs: 5,
      debounceMs: 5,
      onFleetChange: (fn) => { listener = fn; return () => { listener = null; }; },
    });
    runtime.start();
    await until(() => !runtime!.status().filling);
    expect(listener).toBeTypeOf('function');

    appendLine('s1', userLine('u2', 'runningneedle is not over yet'));
    status = 'running';
    listener!('lead');
    await new Promise((resolve) => setTimeout(resolve, 40));
    expect(runtime.status().filling).toBe(false);
    expect((await runtime.search('runningneedle')).hits).toEqual([]);

    appendLine('s1', userLine('u3', 'turnendedneedle is now in the transcript'));
    status = 'completed';
    listener!('lead');
    await until(async () => (await runtime!.search('turnendedneedle')).hits.length === 1);
  });

  it('gives each hit its speaker, a short excerpt and the marks of the words in it', async () => {
    appendLine('s1', userLine('u1', 'the deployment checklist lives in the wiki, and the deployment is on friday'));
    appendLine('s1', assistantLine('a1', 'I will run the deployment now'));
    const chats = [chatOf('c1', ['s1'], 'Ops')];
    runtime = startMessageSearchRuntime({ chats: () => chats, runnerOf: runnerOf('idle', 'Lead'), nameOf: () => 'Lead', dbFile, homeDir, startDelayMs: 5, debounceMs: 5 });
    await runtime.syncNow();
    const hits = (await runtime.search('deployment')).hits;
    expect(hits).toHaveLength(2);
    expect(hits[0]).toMatchObject({ chatId: 'c1', chatTitle: 'Ops', itemId: 'u1', speaker: 'You' });
    expect(hits[1]).toMatchObject({ chatId: 'c1', chatTitle: 'Ops', itemId: 'a1', speaker: 'Lead' });
    for (const hit of hits) {
      expect(hit.excerpt.length).toBeLessThanOrEqual(200);
      expect(hit.marks.length).toBeGreaterThan(0);
      for (const mark of hit.marks) {
        expect(hit.excerpt.slice(mark.start, mark.end).toLowerCase()).toBe('deployment');
      }
    }
  });

  it('scrubs the secrets read at sync time and never indexes one in the text', async () => {
    appendLine('s1', userLine('u1', 'markerword is here'));
    let known: string[] = [];
    const chats = [chatOf('c1', ['s1'])];
    runtime = startMessageSearchRuntime({
      chats: () => chats,
      runnerOf: runnerOf('idle'),
      nameOf: () => 'Lead',
      scrub: () => ({ knownSecrets: known }),
      dbFile,
      homeDir,
      startDelayMs: 5,
      debounceMs: 5,
    });
    await runtime.syncNow();
    expect((await runtime.search('dynsecretvalue123')).hits).toEqual([]);
    known = ['dynsecretvalue123'];
    appendLine('s1', userLine('u2', 'later dynsecretvalue123 markerword and sk-ant-api03-ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789'));
    await runtime.syncNow();
    expect((await runtime.search('dynsecretvalue123')).hits).toEqual([]);
    const marker = (await runtime.search('markerword')).hits.find((h) => h.itemId === 'u2');
    expect(marker).toBeDefined();
    expect(marker!.excerpt).not.toContain('dynsecretvalue123');
    expect(marker!.excerpt).toContain('[redacted]');
    expect((await runtime.search('ABCDEFGHIJKLMNOPQRSTUVWXYZ')).hits).toEqual([]);
  });

  it('coalesces many requests into one sync, and removes a deleted chat', async () => {
    appendLine('s1', userLine('u1', 'goneafterdelete is here'));
    let chats = [chatOf('c1', ['s1'])];
    let reads = 0;
    runtime = startMessageSearchRuntime({
      chats: () => { reads += 1; return chats; },
      runnerOf: runnerOf('idle'),
      nameOf: () => 'Lead',
      dbFile,
      homeDir,
      startDelayMs: 5,
      debounceMs: 20,
    });
    await runtime.syncNow();
    expect((await runtime.search('goneafterdelete')).hits).toHaveLength(1);
    const before = reads;
    runtime.requestSync();
    runtime.requestSync();
    runtime.requestSync();
    await until(() => !runtime!.status().filling);
    expect(reads - before).toBe(1);
    chats = [];
    runtime.requestSync();
    await until(() => !runtime!.status().filling);
    expect((await runtime.search('goneafterdelete')).hits).toEqual([]);
  });

  it('says it is not available after stop', async () => {
    appendLine('s1', userLine('u1', 'beforestop is here'));
    runtime = startMessageSearchRuntime({ chats: () => [chatOf('c1', ['s1'])], runnerOf: runnerOf('idle'), nameOf: () => 'Lead', dbFile, homeDir, startDelayMs: 5, debounceMs: 5 });
    await runtime.syncNow();
    expect((await runtime.search('beforestop')).hits).toHaveLength(1);
    runtime.stop();
    expect(await runtime.search('beforestop')).toEqual({ available: false, filling: false, hits: [] });
  });

  const start = async (over: Partial<Parameters<typeof startMessageSearchRuntime>[0]> = {}) => {
    runtime = startMessageSearchRuntime({ chats: () => [chatOf('c1', ['s1'])], runnerOf: runnerOf('idle'), nameOf: () => 'Lead', dbFile, homeDir, startDelayMs: 5, debounceMs: 5, ...over });
    return runtime;
  };
  /** Accented words, so that a folded letter and its place in the text are not the same. */
  const long = (units: number) => 'déjà vérifié, '.repeat(Math.ceil(units / 14)).slice(0, units);

  it('10: lets the main thread run while it looks through very long messages', async () => {
    for (let i = 0; i < 4; i += 1) appendLine('s1', userLine(`u${i}`, `${long(2_000_000)} longneedle`));
    const r = await start();
    await r.syncNow();
    let ran = 0;
    let on = true;
    const ticker = () => { ran += 1; if (on) setImmediate(ticker); };
    setImmediate(ticker);
    const answer = await r.search('longneedle');
    on = false;
    expect(ran, 'other work ran before the answer').toBeGreaterThan(4);
    expect(answer.hits).toHaveLength(4);
    for (const hit of answer.hits) {
      expect(hit.marks).toHaveLength(1);
      expect(hit.excerpt.slice(hit.marks[0].start, hit.marks[0].end)).toBe('longneedle');
      expect(hit.excerpt.length).toBeLessThanOrEqual(200);
    }
  }, 60_000);

  it('11: marks the word wherever it is in a long message', async () => {
    const wordOf = async (text: string) => {
      const { excerpt, marks } = await excerptOf(text, 'éclair');
      return marks.map((mark) => excerpt.slice(mark.start, mark.end));
    };
    // Around every place where a piece of 32 768 units can end.
    for (let shift = -8; shift <= 2; shift += 1) {
      const text = `${long(32_768 + shift - 1)} Éclair ${long(500)}`;
      expect(await wordOf(text), `the word begins at ${32_768 + shift}`).toEqual(['Éclair']);
    }
    expect(await wordOf(`${'a1'.repeat(60_000)} éclair`), 'after a run with no space').toEqual(['éclair']);
    // The run ends just after a piece does: what follows it is the end of a longer word, not the word.
    expect(await wordOf(`${'a1'.repeat(16_384)}éclair, ${long(500)} éclair`)).toEqual(['éclair']);
    // A message that does not hold the word: its start, and no mark.
    expect(await excerptOf(long(100_000), 'éclair')).toEqual({ excerpt: long(100_000).slice(0, 180), marks: [] });
  });

  it('12: says it is not available when Tars stops during a search', async () => {
    for (let i = 0; i < 4; i += 1) appendLine('s1', userLine(`u${i}`, `${long(2_000_000)} longneedle`));
    const r = await start();
    await r.syncNow();
    const answer = r.search('longneedle');
    r.stop();
    expect(await answer).toEqual({ available: false, filling: false, hits: [] });
  }, 60_000);

  it('13: stops quietly during a sync', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    try {
      appendLine('s1', userLine('u1', 'stoppedneedle'));
      let release = () => {};
      const asked = new Promise<void>((resolve) => { release = resolve; });
      let reached = false;
      const r = await start({ scrub: async () => { reached = true; await asked; return {}; } });
      const sync = r.syncNow();
      await until(() => reached);
      r.stop();
      release();
      await sync;
      expect(warn.mock.calls).toEqual([]);
    } finally {
      warn.mockRestore();
    }
  });
});

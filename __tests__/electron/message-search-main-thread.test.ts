import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { execFileSync, spawnSync } from 'child_process';
import * as fs from 'fs';
import * as path from 'path';

/**
 * The chats' message search never holds Tars's main thread more than 50 ms
 * (3.0.0). On a HOME with 200 chats and 500 MB of transcripts, the compiled
 * runtime runs in a process of its own: it opens the index, fills it once
 * after the start, searches, and syncs after a chat's turn ends. A 2 ms timer
 * measures how late it runs, and each search is timed.
 *
 *   npx vitest run __tests__/electron/message-search-main-thread.test.ts       200 chats, 500 MB (the gate)
 *   MESSAGE_SEARCH_CHATS=8 MESSAGE_SEARCH_MB=4 npx vitest run ...              a quick run
 *
 * How it fails, written before the code:
 *  1. Opening the index, the initial fill, a search or a turn-end sync holds
 *     the main thread more than 50 ms.
 *  2. A search takes 0.5 s or more.
 *  3. The fill is not done: the words seeded are not found, or the new line
 *     after the turn is not.
 *  4. The bench measured nothing: it did not run its steps, or the transcripts
 *     are not the size said.
 *
 * Added before the fixes of the Audit's reading of #1075 (2026-12-23), each
 * out of this bench's sight until then:
 *  5. The .env files of ten projects of 1,500 folders are looked for in one go
 *     at the start and at each turn's end (the bench gave no secrets to mask).
 *  6. A search that meets twenty messages of 3 MB holds the main thread, or
 *     its excerpts miss the word at their end (it seeded 500 bytes a message).
 *  7. The fill leaves in memory what it read of every chat (it measured the
 *     time alone).
 * Written in the result and not judged: `huge-fill`, the sync that indexes
 * those twenty messages. SQLite inserts a message's row whole.
 */

const LIMIT_MS = 50;
const SEARCH_LIMIT_MS = 500;
/** What the fill may leave in memory. The transcripts of the gate are 500 MB. */
const KEPT_LIMIT_MB = 100;
const CHATS = Number(process.env.MESSAGE_SEARCH_CHATS) || 200;
const MB = Number(process.env.MESSAGE_SEARCH_MB) || 500;
const ROOT = process.cwd();
const FIXTURES = path.join(ROOT, '__tests__', 'fixtures', 'message-search-main-thread');
const WORK = path.join(ROOT, 'node_modules', '.cache', `message-search-main-thread-${process.pid}`);
const DIST = path.join(WORK, 'dist');
const HOME = path.join(WORK, 'home');
const DB = path.join(HOME, '.tars-private', 'message-search.db');
const CHATS_FILE = path.join(WORK, 'chats.json');
const RESULT = process.env.MESSAGE_SEARCH_BENCH_OUT
  ? path.join(process.env.MESSAGE_SEARCH_BENCH_OUT, 'message-search-main-thread.json')
  : path.join(WORK, 'result.json');

interface Step { worstMs: number; over50: number; tookMs?: number }
interface Result {
  error?: string;
  worstMs: number;
  over50: number;
  steps: Record<string, Step>;
  facts: {
    availableAfterOpen: boolean;
    fillingAfterStart: boolean;
    searchRare: { ms: number; hits: number; filling: boolean };
    searchDigest: { ms: number; hits: number; filling: boolean };
    searchHuge: { ms: number; hits: number; marked: number };
    heapBeforeMb: number;
    heapAfterFillMb: number;
    turnFound: number;
    rareFound: number;
    envFound: number;
    envValueFound: number;
    dbBytes: number;
    walBytes: number;
    fileBytesAfterClose: number;
    walBytesAfterClose: number;
  };
}

let seeded: { chats: number; bytes: number; chatsFile: string };
let result: Result;

beforeAll(() => {
  fs.mkdirSync(WORK, { recursive: true });
  if (process.env.MESSAGE_SEARCH_BENCH_OUT) fs.mkdirSync(process.env.MESSAGE_SEARCH_BENCH_OUT, { recursive: true });
  execFileSync(process.execPath, [path.join(ROOT, 'node_modules', 'typescript', 'bin', 'tsc'), '-p', path.join(ROOT, 'electron', 'tsconfig.json'), '--outDir', DIST, '--sourceMap', 'false'], { cwd: ROOT, stdio: 'pipe' });
  seeded = JSON.parse(execFileSync(process.execPath, [path.join(FIXTURES, 'seed.cjs'), HOME, String(CHATS), String(MB), WORK], { cwd: ROOT, encoding: 'utf8', maxBuffer: 1 << 20 }));
  const env = { ...process.env, HOME, USERPROFILE: HOME, XDG_CONFIG_HOME: path.join(HOME, '.config'), BENCH_CHATS: CHATS_FILE, BENCH_DB: DB, NODE_OPTIONS: '' };
  const ran = spawnSync(process.execPath, ['--expose-gc', path.join(FIXTURES, 'main.cjs'), DIST, RESULT], { cwd: ROOT, env, encoding: 'utf8', maxBuffer: 1 << 24 });
  if (ran.status !== 0 && !fs.existsSync(RESULT)) throw new Error(`the bench did not run: ${ran.stderr || ran.stdout}`);
  result = JSON.parse(fs.readFileSync(RESULT, 'utf8')) as Result;
  if (ran.status !== 0) throw new Error(`the bench failed: ${result.error ?? ran.stderr}`);
}, 10 * 60_000);

afterAll(() => { fs.rmSync(WORK, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 }); });

describe(`the message search, on ${CHATS} chats and ${MB} MB`, () => {
  it('1, 5: no step holds the main thread more than 50 ms', () => {
    expect(result.error).toBeUndefined();
    const held = Object.entries(result.steps).filter(([name, step]) => name !== 'huge-fill' && step.worstMs > LIMIT_MS).map(([name, step]) => `${name}: ${step.worstMs} ms`);
    expect(held).toEqual([]);
    expect(result.worstMs).toBeLessThanOrEqual(LIMIT_MS);
    expect(result.over50).toBe(0);
  });

  it('2: a search answers in less than half a second', () => {
    expect(result.facts.searchRare.ms).toBeLessThan(SEARCH_LIMIT_MS);
    expect(result.facts.searchDigest.ms).toBeLessThan(SEARCH_LIMIT_MS);
    expect(result.facts.searchRare.filling).toBe(false);
  });

  it('3: the fill is done: the seeded words are found, and the line after a turn', () => {
    const f = result.facts;
    expect(f.availableAfterOpen).toBe(true);
    expect(f.rareFound).toBe(2);
    expect(f.searchDigest.hits).toBeGreaterThan(0);
    expect(f.turnFound).toBe(1);
    expect(f.fileBytesAfterClose).toBeGreaterThan(0);
  });

  it('4: the bench ran every step, on transcripts of the size said, and the index is of the chats', () => {
    expect(Object.keys(result.steps).sort()).toEqual(['close', 'fill', 'huge-fill', 'open', 'search-digest', 'search-huge', 'search-rare', 'start', 'turn']);
    expect(seeded.chats).toBe(CHATS);
    expect(seeded.bytes).toBeGreaterThanOrEqual(Math.round(MB * 1024 * 1024 * 0.98));
    const indexBytes = result.facts.dbBytes + result.facts.walBytes;
    expect(indexBytes).toBeGreaterThan(seeded.bytes * 0.5);
    expect(indexBytes).toBeLessThan(seeded.bytes * 3);
  });

  it('5: the projects\' .env values are masked: the message is found, the value is not', () => {
    expect(result.facts.envFound).toBe(1);
    expect(result.facts.envValueFound).toBe(0);
  });

  it('6: every very long message is found, its word marked, and the search did not hold the main thread', () => {
    expect(result.facts.searchHuge).toMatchObject({ hits: 20, marked: 20 });
    expect(result.steps['search-huge'].worstMs).toBeLessThanOrEqual(LIMIT_MS);
  });

  it(`7: the fill leaves less than ${KEPT_LIMIT_MB} MB in memory`, () => {
    expect(result.facts.heapAfterFillMb - result.facts.heapBeforeMb).toBeLessThan(KEPT_LIMIT_MB);
  });
});

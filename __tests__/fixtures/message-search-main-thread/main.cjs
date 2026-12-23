/* eslint-disable @typescript-eslint/no-require-imports -- run by Node as it is */
'use strict';
/**
 * Tars's main process as the message search sees it: the compiled runtime
 * (electron/services/message-search-runtime.ts) with the secrets it masks as
 * the app gathers them (electron/services/message-search-secrets.ts), driven
 * on a HOME whose chats and transcripts are seeded by seed.cjs. Only
 * `electron` is stood in for. Measured from the outside: a timer asks to run
 * every 2 ms, and how late it runs is how long something held the main thread.
 *
 *   node --expose-gc main.cjs <compiled electron folder> <result.json>
 *     (HOME, BENCH_CHATS, BENCH_DB set)
 */
const path = require('path');
const fs = require('fs');
const Module = require('module');
const { performance } = require('perf_hooks');

const [dist, resultFile] = [path.resolve(process.argv[2]), process.argv[3]];
const HOME = process.env.HOME;
const dbFile = process.env.BENCH_DB;
const chats = JSON.parse(fs.readFileSync(process.env.BENCH_CHATS, 'utf8'));

const anything = () => new Proxy(function stub() {}, {
  get: (_t, k) => (k === Symbol.toPrimitive ? () => '' : k === 'then' ? undefined : anything()),
  apply: () => anything(),
  construct: () => anything(),
});
const electron = new Proxy({
  ipcMain: { handle() {}, on() {}, removeHandler() {} },
  BrowserWindow: { getAllWindows: () => [], getFocusedWindow: () => null },
  app: { getPath: () => HOME, getName: () => 'Tars', getVersion: () => '0.0.0-bench', isPackaged: false, on() {}, once() {}, whenReady: () => new Promise(() => {}) },
}, { get: (t, k) => (k in t ? t[k] : anything()) });

const load = Module._load;
Module._load = function (request, ...rest) {
  if (request === 'electron') return electron;
  return load.call(this, request, ...rest);
};

// ── how long the main thread is held ─────────────────────────────────
const TICK = 2;
let step = 'loading';
const steps = new Map();
let last = performance.now();
let timer = null;
const tick = () => {
  const now = performance.now();
  const held = now - last - TICK;
  const s = steps.get(step) ?? { worstMs: 0, over50: 0 };
  s.worstMs = Math.max(s.worstMs, held);
  if (held > 50) s.over50 += 1;
  steps.set(step, s);
  last = performance.now();
  timer = setTimeout(tick, TICK);
};
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
async function during(name, work) {
  await wait(10);
  step = name;
  const began = performance.now();
  const answer = await work();
  steps.get(name) ?? steps.set(name, { worstMs: 0, over50: 0 });
  steps.get(name).tookMs = Math.round(performance.now() - began);
  await wait(30);
  return answer;
}

async function main() {
  const runtimeModule = require(path.join(dist, 'services', 'message-search-runtime.js'));
  const { messageSearchSecrets } = require(path.join(dist, 'services', 'message-search-secrets.js'));
  const facts = {};
  const heapMb = () => { global.gc(); return Math.round(process.memoryUsage().heapUsed / 1048576); };
  facts.heapBeforeMb = heapMb();
  await wait(50);
  tick();
  await wait(50);

  const runtime = await during('open', () => runtimeModule.startMessageSearchRuntime({
    chats: () => chats,
    runnerOf: () => undefined,
    scrub: () => messageSearchSecrets(chats.map((chat) => chat.projectPath)),
    nameOf: () => 'Lead',
    dbFile,
    homeDir: HOME,
    sliceMs: 35,
    startDelayMs: 50,
    debounceMs: 50,
  }));
  facts.availableAfterOpen = runtime.status().available;
  await during('start', () => { runtime.start(); });
  facts.fillingAfterStart = runtime.status().filling;

  await during('fill', async () => {
    const until = Date.now() + 9 * 60_000;
    for (;;) {
      const status = runtime.status();
      if (!status.available) throw new Error('the index became unavailable while filling');
      if (!status.filling) return;
      if (Date.now() > until) throw new Error('the index did not finish filling in 9 minutes');
      await wait(20);
    }
  });
  step = 'gc';
  facts.heapAfterFillMb = heapMb();

  facts.searchRare = await during('search-rare', async () => {
    const began = performance.now();
    const answer = await runtime.search('v3needleword');
    return { ms: performance.now() - began, hits: answer.hits.length, filling: answer.filling };
  });
  facts.searchDigest = await during('search-digest', async () => {
    const began = performance.now();
    const answer = await runtime.search('weeklydigest');
    return { ms: performance.now() - began, hits: answer.hits.length, filling: answer.filling };
  });

  // A chat's turn ends: a line is appended to its transcript, and one sync follows.
  const summary = JSON.parse(fs.readFileSync(path.join(path.dirname(process.env.BENCH_CHATS), 'summary.json'), 'utf8'));
  await during('turn', async () => {
    const line = `${JSON.stringify({
      type: 'user',
      uuid: '00000000-0000-4000-8000-00000000ffff',
      timestamp: '2026-12-22T11:00:00.000Z',
      sessionId: summary.chat0Session,
      message: { role: 'user', content: 'turnneedleword just arrived at the end of the turn' },
    })}\n`;
    fs.appendFileSync(summary.chat0Transcript, line);
    await runtime.syncNow();
  });
  facts.turnFound = (await runtime.search('turnneedleword')).hits.length;
  facts.rareFound = (await runtime.search('v3needleword')).hits.length;
  facts.envFound = (await runtime.search('envneedleword')).hits.length;
  facts.envValueFound = (await runtime.search(summary.envValue)).hits.length;

  // Twenty messages of 3 MB, a pasted log each, the word at their end.
  await during('huge-fill', async () => {
    const log = 'deploy step finished, status ok, next one starts\n'.repeat(65_000);
    for (let i = 0; i < 20; i += 1) {
      fs.appendFileSync(summary.chat0Transcript, `${JSON.stringify({
        type: 'user',
        uuid: `00000000-0000-4000-8000-0000000e${String(i).padStart(4, '0')}`,
        timestamp: '2026-12-22T12:00:00.000Z',
        sessionId: summary.chat0Session,
        message: { role: 'user', content: `${log}hugeneedleword` },
      })}\n`);
    }
    await runtime.syncNow();
  });
  facts.searchHuge = await during('search-huge', async () => {
    const began = performance.now();
    const answer = await runtime.search('hugeneedleword');
    return { ms: performance.now() - began, hits: answer.hits.length, marked: answer.hits.filter((h) => h.marks.length === 1).length };
  });

  const sizeOf = (file) => { try { return fs.statSync(file).size; } catch { return 0; } };
  facts.dbBytes = sizeOf(dbFile);
  facts.walBytes = sizeOf(`${dbFile}-wal`);
  await during('close', () => { runtime.stop(); });
  facts.fileBytesAfterClose = sizeOf(dbFile);
  facts.walBytesAfterClose = sizeOf(`${dbFile}-wal`);

  clearTimeout(timer);
  let worstMs = 0;
  let over50 = 0;
  const out = {};
  for (const [name, s] of steps) {
    // The bench's own collection.
    if (name === 'loading' || name === 'gc') continue;
    out[name] = { worstMs: Math.round(s.worstMs * 10) / 10, over50: s.over50, tookMs: s.tookMs };
    // Written, not judged (the test says why).
    if (name === 'huge-fill') continue;
    worstMs = Math.max(worstMs, s.worstMs);
    over50 += s.over50;
  }
  fs.writeFileSync(resultFile, JSON.stringify({ worstMs: Math.round(worstMs * 10) / 10, over50, steps: out, facts }, null, 2));
}

main().catch((err) => {
  clearTimeout(timer);
  fs.writeFileSync(resultFile, JSON.stringify({ error: String(err && err.stack ? err.stack : err), steps: Object.fromEntries(steps) }, null, 2));
  process.exitCode = 1;
});

/* eslint-disable @typescript-eslint/no-require-imports -- run by Node as they are */
'use strict';
/**
 * Tars's main process as the traces see it: the compiled traces runtime, its endpoint proxy, the window's handlers
 * and the reader's routes, on a HOME whose trace store is the one seeded, driven as a day of work drives them. Only
 * `electron` itself is stood in for. Nothing here knows which Tars it runs: 2.1.0's compiled folder goes through the
 * same steps.
 *
 *   node main.cjs <compiled electron folder> <result.json>      (HOME, DOROTHY_API_PORT and BENCH_STORE_BYTES set)
 *
 * Measured from the outside: a timer asks to run every 2 ms, and how late it runs is how long something held the main
 * thread. Counted too: each statement the main thread runs itself on the trace store.
 */
const path = require('path');
const fs = require('fs');
const Module = require('module');
const { fork } = require('child_process');
const { performance } = require('perf_hooks');

const [dist, resultFile] = [path.resolve(process.argv[2]), process.argv[3]];
const HOME = process.env.HOME;
const storeBytes = Number(process.env.BENCH_STORE_BYTES);
const inDist = (p) => require(path.join(dist, p));

// ── electron, stood in for ───────────────────────────────────────────
const handlers = new Map();
const exportFile = path.join(HOME, 'export.jsonl');
const anything = () => new Proxy(function stub() {}, {
  get: (_t, k) => (k === Symbol.toPrimitive ? () => '' : k === 'then' ? undefined : anything()),
  apply: () => anything(), construct: () => anything(),
});
const electron = new Proxy({
  ipcMain: { handle: (name, fn) => handlers.set(name, fn), on() {}, removeHandler() {} },
  dialog: { showSaveDialog: async () => ({ canceled: false, filePath: exportFile }) },
  BrowserWindow: { getAllWindows: () => [], getFocusedWindow: () => null },
  app: { getPath: () => HOME, getName: () => 'Tars', getVersion: () => '0.0.0-bench', isPackaged: false, on() {}, once() {}, whenReady: () => new Promise(() => {}), getAppPath: () => process.cwd() },
}, { get: (t, k) => (k in t ? t[k] : anything()) });

// Nothing here leaves the computer: an address that is not the bench's own is refused, and said.
const ownFetch = globalThis.fetch;
globalThis.fetch = (url, ...rest) => {
  if (new URL(String(url)).hostname !== '127.0.0.1') throw new Error(`the bench calls no address but its own, not ${url}`);
  return ownFetch(url, ...rest);
};

// ── what the main thread runs itself on the trace store ──────────────
const ownSql = new Map();
const note = (db, sql) => {
  if (!String(db.name).endsWith('traces.db')) return;
  const key = String(sql).replace(/\s+/g, ' ').trim().slice(0, 100);
  ownSql.set(key, (ownSql.get(key) ?? 0) + 1);
};
const load = Module._load;
let watched = false;
Module._load = function (request, ...rest) {
  if (request === 'electron') return electron;
  const loaded = load.call(this, request, ...rest);
  if (request === 'better-sqlite3' && !watched) {
    watched = true;
    for (const name of ['prepare', 'exec']) {
      const own = loaded.prototype[name];
      loaded.prototype[name] = function (sql, ...args) { note(this, sql); return own.call(this, sql, ...args); };
    }
  }
  return loaded;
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
  const s = steps.get(step) ?? { worstMs: 0, over100: 0, over50: 0 };
  s.worstMs = Math.max(s.worstMs, held);
  if (held > 100) s.over100++;
  if (held > 50) s.over50++;
  steps.set(step, s);
  last = performance.now();
  timer = setTimeout(tick, TICK);
};
const wait = (ms) => new Promise(r => setTimeout(r, ms));
/** One step of the day: its work, then a moment for what it left running, all under its name. */
async function during(name, work) {
  // The tick first, so a wait of the step before is not this one's.
  await wait(10);
  step = name;
  const began = performance.now();
  const answer = await work();
  steps.get(name) ?? steps.set(name, { worstMs: 0, over100: 0, over50: 0 });
  steps.get(name).tookMs = Math.round(performance.now() - began);
  await wait(30);
  return answer;
}

async function main() {
  const peer = fork(path.join(__dirname, 'peer.cjs'), [], { stdio: 'inherit' });
  const told = (did) => new Promise((resolve, reject) => {
    const on = (m) => { if (m.did !== did) return; peer.off('message', on); if (m.error) reject(new Error(m.error)); else resolve(m); };
    peer.on('message', on);
  });
  const ask = (m) => { const answer = told(m.do); peer.send(m); return answer; };
  const ports = await told('listen');

  const runtime = inDist('services/traces-runtime.js');
  const { registerTracesHandlers } = inDist('handlers/traces-handlers.js');
  const { registerEndpointRoutes } = inDist('services/api-routes/endpoint-routes.js');
  const base = `http://127.0.0.1:${ports.endpoint}/v1`;
  const project = path.join(HOME, 'project');
  fs.mkdirSync(project, { recursive: true });
  // The one-time resets 2.1.0 does at its first start, done already: one puts Tars's own back-office address back.
  const asked = JSON.stringify({ at: new Date().toISOString() });
  fs.mkdirSync(path.join(HOME, '.tars-private'), { recursive: true, mode: 0o700 });
  for (const f of ['hidden-settings-reset.json', 'traces-two-switches-asked.json', 'traces-endpoint-no-asked.json']) fs.writeFileSync(path.join(HOME, '.tars-private', f), asked, { mode: 0o600 });
  const agents = new Map(['q', 'r'].map(id => [id, {
    id, name: id.toUpperCase(), status: 'idle', provider: 'qwen-code', model: 'open-model-1', endpointId: 'ep-aaaaaa', projectPath: project, skills: [], output: [], lastActivity: '',
  }]));
  let settings = {
    inferenceEndpoints: [{ id: 'ep-aaaaaa', name: 'Bench', baseUrl: base, approved: true, approvedBaseUrl: base, models: ['open-model-1'], holdMaxSeconds: 5 }],
    // Room for the first requests, then past the cap: what the owner's store meets at 5 GB.
    traces: { record: true, projects: [], capBytes: storeBytes + 4 * 1024 ** 2, retentionDays: 30, pairs: [], excludeClosedModels: true, uploadUrl: `http://127.0.0.1:${ports.backOffice}`, uploadDeletedAt: Number(process.env.BENCH_SHARE_SINCE) },
  };
  const deps = {
    getSettings: () => settings, setSettings: (s) => { settings = s; }, writeSettings: (s) => { fs.writeFileSync(path.join(HOME, '.tars', 'app-settings.json'), JSON.stringify(s)); },
    getAgent: (id) => agents.get(id), emit() {}, clientVersion: '0.0.0-bench',
  };
  // A sweep reads the limits from the disk too: none is deleted by limits that are nowhere written (BAC-1231).
  deps.writeSettings(settings);
  registerTracesHandlers({ getAppSettings: deps.getSettings, setAppSettings: deps.setSettings, writeAppSettings: deps.writeSettings });
  const invoke = (name, ...args) => Promise.resolve(handlers.get(name)({}, ...args));
  const routes = [];
  registerEndpointRoutes({ get: (p, fn) => routes.push([p, fn]), post() {}, put() {}, delete() {}, patch() {} }, { getAppSettings: deps.getSettings });
  const read = async (url) => {
    const u = new URL(url, 'http://127.0.0.1');
    for (const [p, fn] of routes) {
      const m = typeof p === 'string' ? (p === u.pathname ? [u.pathname] : null) : p.exec(u.pathname);
      if (!m) continue;
      let out;
      await fn({ traceReader: true, url: u, params: { id: m[1] }, body: {} }, (data, status = 200) => { out = { data, status }; });
      return out;
    }
    throw new Error(`no route for ${url}`);
  };

  const facts = {};
  await wait(50);
  tick();
  await wait(50);

  await during('start', async () => { runtime.startTracesRuntime(deps); await wait(300); });
  const token = await during('a session opens', async () => runtime.openEndpointSession('q').token);
  const live = runtime.liveTraceOf('q');
  if (!token || !live) throw new Error('the bench opened no traced session');
  const requests = (count, everyMs, more) => ask({ do: 'requests', proxy: runtime.PROXY_BASE, token, count, everyMs, more });
  await during('requests recorded', async () => { facts.history = (await requests(12, 150)).bytes; });
  facts.sent = 12;
  // Longer than the 5 s better-sqlite3 waits: a request refused at the lock must be taken after it, not lost.
  await during('requests recorded while another program holds the store', async () => {
    await ask({ do: 'hold', file: path.join(HOME, '.tars', 'traces', 'traces.db'), ms: 7000 });
    await requests(4, 150);
    await wait(7500);
  });
  facts.sent += 4;
  await during('the size', async () => { facts.first = await invoke('traces:stats'); });
  await during('the size again', () => invoke('traces:stats'));
  const page = await during('the list', () => invoke('traces:list', {}));
  await during('the list, next page', () => invoke('traces:list', { cursor: page.nextCursor }));
  await during('a search', () => invoke('traces:list', { project: '/seed/project-3', harness: 'qwen-code' }));
  const opened = await during('a session read', () => invoke('traces:session', live));
  facts.requestsInSession = opened.session.requestCount;
  const all = opened.turns.flatMap(t => t.requests);
  const shown = await during('a request read', () => invoke('traces:requestMessages', all[all.length - 1].requestId));
  facts.messagesShown = shown.input.length;
  const old = page.sessions.find(s => s.agentId.startsWith('seed-'));
  await during('an old session read', () => invoke('traces:session', old.traceId));
  await during("the reader's list", () => read('/api/traces/sessions?limit=200'));
  facts.readerStatus = (await during("the reader's session", () => read(`/api/traces/sessions/${live}`))).status;
  await during('the share state', async () => { facts.shareBefore = await invoke('traces:uploadState'); });
  await during('an upload previewed', async () => { const p = await runtime.previewUpload(live); facts.previewed = { batches: p.document.batches.length, requests: p.document.batches.flatMap(b => b.body.requests).length, blobs: Object.keys(p.document.blobs).length }; });
  await during('an export', async () => { facts.exported = await invoke('traces:exportTo', { agentId: 'seed-7', from: page.sessions[page.sessions.length - 1].startedAt - 30 * 60_000 }); });
  await during('sharing turned on, and a pass', async () => {
    facts.consent = await invoke('traces:giveUploadConsent');
    facts.pass = await runtime.traceUploader().runOnce();
    facts.shareAfter = await invoke('traces:uploadState');
  });
  await during('a session deleted', async () => { facts.removed = await invoke('traces:remove', { traceIds: [old.traceId] }); });
  await during('requests recorded past the cap', async () => { await requests(12, 150, 400_000); await wait(1500); });
  facts.sent += 12;
  await during('the cap lowered', async () => {
    facts.atCap = await invoke('traces:stats');
    const capBytes = Math.max(64 * 1024 ** 2, facts.atCap.bytes - 24 * 1024 ** 2);
    facts.capSet = capBytes;
    facts.set = await invoke('traces:setSettings', { capBytes });
    // A cap that deletes is asked twice: with the count it gave (BAC-1231).
    if (facts.set.wouldDelete) facts.set = await invoke('traces:setSettings', { capBytes, confirmDeletes: facts.set.wouldDelete.sessions });
    for (let i = 0; i < 1200; i++) {
      facts.last = await invoke('traces:stats');
      if (facts.last.bytes <= capBytes) break;
      await wait(100);
    }
  });
  await during('the session ends', async () => {
    runtime.closeEndpointSession(token);
    for (let i = 0; i < 100; i++) {
      if ((await invoke('traces:session', live)).session.endedAt) break;
      await wait(100);
    }
    facts.ended = await invoke('traces:session', live).then(s => ({ requests: s.session.requestCount, endedAt: s.session.endedAt, status: s.session.finalStatus }));
  });
  facts.storeSize = await invoke('traces:stats').then(s => s.bytes);
  facts.peer = (await ask({ do: 'stop' })).uploads;
  // The quit is measured too: its writes go out, then the store closes.
  await during('the quit', async () => { if (runtime.flushTraces) await runtime.flushTraces(5000); runtime.stopTracesRuntime(); await wait(200); });
  clearTimeout(timer);

  const out = { steps: Object.fromEntries([...steps].map(([k, v]) => [k, { ...v, worstMs: Math.round(v.worstMs * 10) / 10 }])), ownSql: Object.fromEntries(ownSql), facts };
  out.worstMs = Math.max(...Object.values(out.steps).map(s => s.worstMs));
  fs.writeFileSync(resultFile, JSON.stringify(out, null, 2));
  process.exit(0);
}

main().catch((err) => {
  fs.writeFileSync(resultFile, JSON.stringify({ error: String(err && err.stack || err), steps: Object.fromEntries(steps), ownSql: Object.fromEntries(ownSql) }, null, 2));
  process.exit(1);
});

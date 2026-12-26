import { test, expect, _electron as electron, type ElectronApplication, type Page } from '@playwright/test';
import * as fs from 'fs';
import * as net from 'net';
import * as path from 'path';
import { execFileSync } from 'child_process';
import { launchSandboxed, recordValues, removeHome } from './fixture.mjs';
import { writeFakeClis } from './fake-clis.mjs';
import { DEV_URL, apiPort } from './ports.mjs';

/**
 * The network is cut while a model request is under way, then comes back: the model server has received that request
 * once. The real app, a stand-in Qwen Code (Q), and a model server on the far side of a network link. The cut is a real
 * one: the interface of the machine Tars runs in goes down, and every error comes from the system. e2e/network-cut.sh
 * makes the two sides, and is the only way to play this spec: it is skipped otherwise.
 *
 * How it fails, written before it was ever played (25/12). The server's own log has two arrivals of one request:
 * 1. cut once the server has the whole request, before the first byte of its answer;
 * 2. cut in the middle of the answer;
 * 3. cut as the request leaves: the server has it whole, and Tars's system never heard so. Linux then gives the
 *    connection up with the route's own error (no network, no host), which also names a connection never made.
 * And it proves nothing if the link was not down, or if the connection outlived the cut: both are checked.
 * The artefact: values.json (arrivals, what the system answered while the link was down, each connection's error and
 * when), arrived.jsonl (the server's log), the stand-in's log, the app's log.
 */

const SERVER = process.env.E2E_CUT_SERVER ?? '';
const SERVER_LOG = process.env.E2E_CUT_LOG ?? '';
const Q = 'eeee5555-0000-4000-8000-0000000000c4';
const EP = 'ep-0e2ec4';
const MODEL_ID = 'stand-in-coder';
type Api = { electronAPI: Record<string, Record<string, (...a: unknown[]) => Promise<unknown>>> };
type Entry = Record<string, unknown>;
type Broken = { code?: string; at: number };

const wait = (ms: number) => new Promise(r => setTimeout(r, ms));
const lines = (file: string) => (fs.existsSync(file) ? fs.readFileSync(file, 'utf8').trim().split('\n').filter(Boolean).map(l => JSON.parse(l)) : []) as Entry[];
const ip = (...args: string[]) => execFileSync('ip', args, { encoding: 'utf8' });
/** What the system answers to a new connection to the model server. */
const reach = () => new Promise<string>(resolve => {
  const [host, port] = SERVER.split(':');
  const socket = net.connect({ host, port: Number(port), timeout: 5_000 });
  const say = (what: string) => { socket.destroy(); resolve(what); };
  socket.on('connect', () => say('connected'));
  socket.on('timeout', () => say('no answer'));
  socket.on('error', (err: NodeJS.ErrnoException) => say(err.code ?? 'error'));
});

const CASES = [
  { name: '1: before the first byte of the answer', words: 'CUT BEFORE', request: 'BEFORE ask', ready: (e: Entry) => e.arrived === 'BEFORE ask', limitS: 60 },
  { name: '2: in the middle of the answer', words: 'CUT MIDDLE', request: 'MIDDLE ask', ready: (e: Entry) => e.answering === 'MIDDLE ask', limitS: 60 },
  { name: '3: as the request leaves', words: 'CUT LEAVING', request: 'LEAVING result', ready: (e: Entry) => e.arrived === 'LEAVING result', limitS: 240 },
];

test.describe('the network cut during a model request: the server received it once', () => {
  test.skip(!SERVER || !fs.existsSync('/.dockerenv'), 'its two sides are made by e2e/network-cut.sh');

  for (const c of CASES) {
    test(c.name, async () => {
      test.setTimeout(8 * 60_000);
      const home = fs.mkdtempSync('/tmp/dorothy-e2e-network-cut-');
      const project = path.join(home, 'projects', 'project-a');
      const dir = path.join(home, '.tars');
      for (const d of [project, dir]) fs.mkdirSync(d, { recursive: true });
      execFileSync('git', ['init', '-q', project]);
      const fakes = writeFakeClis(home, ['qwen-code']);
      const fakeLog = path.join(home, 'fake-cli.jsonl');
      const appLog = test.info().outputPath('app.log');
      const baseUrl = `http://${SERVER}/v1`;
      const from = lines(SERVER_LOG).length;
      const log = () => lines(SERVER_LOG).slice(from);
      const arrivals = () => log().filter(e => e.arrived === c.request);

      fs.writeFileSync(path.join(dir, 'agents.json'), JSON.stringify([{
        id: Q, name: 'Q', character: 'robot', status: 'idle', permissionMode: 'bypass', projectPath: project, skills: [],
        provider: 'qwen-code', model: MODEL_ID, endpointId: EP, cliPath: fakes['qwen-code'],
        createdAt: '2026-12-01T08:00:00.000Z', lastActivity: '2026-12-01T08:00:00.000Z',
      }], null, 2));
      fs.writeFileSync(path.join(dir, 'projects.json'), JSON.stringify([project]));
      fs.writeFileSync(path.join(dir, 'hermes-connection.json'), JSON.stringify({ mode: 'local', localPort: 9, authMode: 'token' }));
      // Ten minutes of hold, so that a request that may be tried again is, however long the system took to give it up.
      fs.writeFileSync(path.join(dir, 'app-settings.json'), JSON.stringify({
        autoStartAgentsOnLaunch: false, ollamaBaseUrl: 'http://127.0.0.1:9', cliPaths: { qwencode: fakes['qwen-code'] },
        inferenceEndpoints: [{ id: EP, name: 'Remote host', baseUrl, models: [MODEL_ID], approved: true, approvedBaseUrl: baseUrl, holdMaxSeconds: 600, extraHeaders: {}, approvedExtraHeaders: {} }],
      }, null, 2));

      let app: ElectronApplication | undefined;
      let down = false;
      const routes = ip('route', 'show', 'default').trim().split(/\s+/).filter(Boolean);
      const link = (state: 'up' | 'down') => {
        ip('link', 'set', 'eth0', state);
        down = state === 'down';
        if (!down && routes.length) ip('route', 'replace', ...routes);
      };
      try {
        app = await launchSandboxed(electron, home, { env: { NODE_ENV: 'development', DOROTHY_DEV_URL: DEV_URL, DOROTHY_API_PORT: apiPort(32140), DOROTHY_E2E: '1' } });
        app.process().stdout?.on('data', (d) => fs.appendFileSync(appLog, d));
        app.process().stderr?.on('data', (d) => fs.appendFileSync(appLog, d));
        const page: Page = await app.firstWindow();
        const api = (group: string, name: string, ...args: unknown[]) =>
          page.evaluate(({ group, name, args }) => ((window as unknown as Api).electronAPI[group][name] as (...a: unknown[]) => Promise<unknown>)(...args), { group, name, args });
        // Each error of a connection to the server, as Tars's own system gave it: listened to, nothing changed.
        await app.evaluate((_e, host) => {
          const broken: Broken[] = [];
          (globalThis as unknown as { e2eBroken: Broken[] }).e2eBroken = broken;
          const channel = process.getBuiltinModule('node:diagnostics_channel');
          channel.subscribe('http.client.request.created', (message) => {
            const { request } = message as { request: import('http').ClientRequest };
            if (request.host !== host) return;
            request.once('socket', socket => socket.once('error', (err: NodeJS.ErrnoException) => broken.push({ code: err.code, at: Date.now() })));
          });
        }, SERVER.split(':')[0]);
        const broken = () => app!.evaluate(() => (globalThis as unknown as { e2eBroken: Broken[] }).e2eBroken);
        await api('agent', 'start', { id: Q, prompt: '' });
        await expect.poll(() => lines(fakeLog).filter(e => e.hook === 'SessionStart' && e.agent === Q).length, { timeout: 60_000 }).toBeGreaterThan(0);

        await api('agent', 'sendInput', { id: Q, input: c.words });
        await wait(300);
        await api('agent', 'sendInput', { id: Q, input: '\r' });
        await expect.poll(() => log().some(c.ready), { timeout: 60_000, intervals: [50], message: 'the server has the request' }).toBe(true);
        // For 1, the server's system has said it has the request; for 3, it never will.
        if (c.words === 'CUT BEFORE') await wait(500);

        const cutAt = Date.now();
        link('down');
        const whileDown = await reach();
        await expect.poll(async () => (await broken()).length, { timeout: c.limitS * 1000, message: 'the cut breaks the connection' }).toBeGreaterThan(0);
        await wait(5_000);
        link('up');
        const upAt = Date.now();
        await expect.poll(reach, { timeout: 30_000, message: 'the network is back' }).toBe('connected');
        // A request sent again leaves within a few seconds: the waits between tries are 2, 4, then 8 s.
        await wait(30_000);

        const seen = {
          cut: c.words, arrivals: arrivals().length, whileDown, cutForS: Math.round((upAt - cutAt) / 1000),
          broken: (await broken()).map(b => ({ code: b.code, afterS: Math.round((b.at - cutAt) / 1000) })),
          agent: lines(fakeLog).filter(e => e.model && e.agent === Q).map(e => e.status ?? 'cut'),
        };
        recordValues(seen);
        console.log(`network-cut: ${JSON.stringify(seen)}`);
        expect(whileDown, 'the link was down').not.toBe('connected');
        expect(seen.arrivals, 'the server received the request once').toBe(1);
      } finally {
        if (down) link('up');
        await app?.close().catch(() => {});
        fs.writeFileSync(test.info().outputPath('arrived.jsonl'), log().map(e => JSON.stringify(e)).join('\n'));
        if (fs.existsSync(fakeLog)) fs.copyFileSync(fakeLog, test.info().outputPath('fake-cli.jsonl'));
        await removeHome(home);
      }
    });
  }
});

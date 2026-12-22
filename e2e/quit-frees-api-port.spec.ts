import { test, expect, _electron as electron } from '@playwright/test';
import { execFileSync, type ChildProcess } from 'child_process';
import * as fs from 'fs';
import * as http from 'http';
import * as net from 'net';
import * as os from 'os';
import * as path from 'path';
import { launchSandboxed, listenForErrors, recordValues, removeHome } from './fixture.mjs';
import { DEV_URL, apiPort } from './ports.mjs';

/**
 * Quitting Tars ends the main process in seconds and frees the local API port (BAC-963).
 *
 * Measured on the signed 2.1.0 (2026-12-18): after Quit the main process stayed alive for more than 90 s and
 * kept API_PORT bound, so a Tars started again too soon could not take its port.
 *
 * How it can fail, written before the code:
 * E1. The local API never answers 200 before the quit (the app did not start it), so the measurement is empty.
 * E2. The main process does not exit within BUDGET_MS after Quit: a ref'd handle remains (the listening API
 *     server, the interrupt watch interval, a pending timer, a trace store or agent-watch delivery timer).
 * E3. The local API port stays bound after Quit, or is still bound when Quit reaches will-quit: stopApiServer
 *     is never called, or a retry timer binds again. On Linux Electron exits without draining the Node loop,
 *     so the old build looks fast there; a child node that binds API_PORT synchronously inside will-quit
 *     catches the still-listening server on every platform, and on macOS that same handle keeps the process
 *     alive. The bridge (API_PORT + 1) and the endpoint proxy (API_PORT + 2) are probed the same way.
 * E4. An idle keep-alive connection or a partial HTTP request delays the close past the budget:
 *     server.close() alone waits for them (keepAliveTimeoutBuffer is 55 s, headersTimeout is 60 s), so
 *     closeAllConnections is needed.
 * E5. The OpenAI bridge (API_PORT + 1) or the endpoint proxy (API_PORT + 2) is left listening after Quit.
 * E6. The process exits with a non-zero code or a signal instead of a clean 0.
 * E7. Trace runtime or agent-watch work started just before the quit reopens a store or keeps a timer alive.
 * E8. Playwright's inspector or this spec's cleanup masks the exit timing: the quit goes through app.close()
 *     (app.quit(), which drops the inspector), values are recorded before assertions, and a process still
 *     alive past the budget is killed by its own PID only after the measurement.
 * Platform: the app runs on macOS, Linux and Windows. On Windows the direct child is cmd.exe, so the cleanup
 * kills its tree with taskkill /pid <pid> /T /F; elsewhere it sends SIGKILL to the main process PID.
 *
 * Red on d518e5e2de (2.1.0): stopApiServer and stopAgentWatch are never called on quit, so the listening
 * server and the 2 s interrupt watch keep the process alive and the port bound; the will-quit probe answers
 * EADDRINUSE for API_PORT and lists a listening server. Green once the second before-quit pass closes the
 * API and bridge servers with all their connections, stops the agent watch and the update check timer no
 * longer holds the loop.
 * Artefact: values.json (timings, socket closes, health before quit, will-quit probes, exit code and signal).
 *
 *   E2E_PORT_OFFSET=50 npx playwright test e2e/quit-frees-api-port.spec.ts
 */

const BUDGET_MS = 10_000;
const COMMAND = 'E2E_PORT_OFFSET=50 npx playwright test e2e/quit-frees-api-port.spec.ts';
const PROBE_SOURCE = [
  "const net=require('net');const s=net.createServer();",
  "s.once('error',(e)=>{process.stdout.write('ERR:'+e.code);process.exit(2);});",
  "s.listen(Number(process.argv[1]),'127.0.0.1',()=>{process.stdout.write('FREE');s.close(()=>process.exit(0));});",
].join('');

type WillQuitProbe = {
  probes?: Array<{ port: number; status: number | null; stdout?: string; signal?: string | null; error?: string }>;
  listeningServers?: Array<number | null>;
  resources?: string[] | null;
};

function health(port: number): Promise<{ status: number; body: string }> {
  return new Promise((resolve, reject) => {
    const req = http.get({ host: '127.0.0.1', port, path: '/api/health', agent: false, timeout: 2_000 }, (res) => {
      let body = '';
      res.setEncoding('utf8');
      res.on('data', (chunk) => { body += chunk; });
      res.on('end', () => resolve({ status: res.statusCode ?? 0, body }));
    });
    req.on('timeout', () => req.destroy(new Error('health request timed out')));
    req.on('error', reject);
  });
}

function portIsFree(port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const probe = net.createServer();
    probe.once('error', () => resolve(false));
    probe.once('listening', () => probe.close(() => resolve(true)));
    probe.listen(port, '127.0.0.1');
  });
}

async function openKeepAlive(port: number): Promise<net.Socket> {
  const socket = net.connect({ host: '127.0.0.1', port });
  await new Promise<void>((resolve, reject) => {
    socket.once('connect', resolve);
    socket.once('error', reject);
  });
  socket.write(`GET /api/health HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\nConnection: keep-alive\r\n\r\n`);
  await new Promise<void>((resolve, reject) => {
    let received = '';
    const onData = (chunk: Buffer) => {
      received += chunk.toString('utf8');
      if (received.includes('\r\n\r\n')) {
        socket.off('data', onData);
        resolve();
      }
    };
    socket.on('data', onData);
    socket.once('error', reject);
    socket.once('close', () => reject(new Error('keep-alive socket closed before the response')));
  });
  socket.resume();
  return socket;
}

async function openPartialRequest(port: number): Promise<net.Socket> {
  const socket = net.connect({ host: '127.0.0.1', port });
  await new Promise<void>((resolve, reject) => {
    socket.once('connect', resolve);
    socket.once('error', reject);
  });
  socket.write(`GET /api/health HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\n`);
  await new Promise((resolve) => setTimeout(resolve, 150));
  return socket;
}

test('Quit ends the main process in seconds and frees the local API port', async () => {
  test.setTimeout(180_000);
  const port = Number(apiPort(31680));
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'dorothy-e2e-quit-port-'));
  const project = path.join(home, 'projects', 'demo');
  const dir = path.join(home, '.tars');
  fs.mkdirSync(project, { recursive: true });
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'projects.json'), JSON.stringify([project]));
  fs.writeFileSync(path.join(dir, 'hermes-connection.json'), JSON.stringify({ mode: 'local', localPort: 9, authMode: 'token' }));
  fs.writeFileSync(path.join(dir, 'app-settings.json'), JSON.stringify({
    autoStartAgentsOnLaunch: false,
    autoCheckUpdates: false,
    ollamaBaseUrl: 'http://127.0.0.1:9',
  }));

  const values: Record<string, unknown> = { command: COMMAND, port, budgetMs: BUDGET_MS };
  const keep = (more: Record<string, unknown>) => { Object.assign(values, more); recordValues(values); };
  const errors: string[] = [];
  let keepAlive: net.Socket | undefined;
  let partial: net.Socket | undefined;
  let cleanupStarted = false;
  let exitAt = 0;
  let closing: Promise<void> = Promise.resolve();
  const willQuitFile = path.join(home, 'will-quit.json');
  let willQuit: WillQuitProbe | null = null;

  let child: ChildProcess | undefined;
  let pid: number | undefined;
  try {
    const app = await launchSandboxed(electron, home, {
      env: { NODE_ENV: 'development', DOROTHY_DEV_URL: DEV_URL, DOROTHY_API_PORT: String(port), DOROTHY_E2E: '1' },
    });
    const proc = app.process();
    child = proc;
    pid = proc.pid!;
    proc.once('exit', () => { exitAt = Date.now(); });

    const page = await app.firstWindow();
    listenForErrors(page, errors);

    // E1: the app's local API is up and answers before Quit.
    await expect.poll(async () => health(port).then((r) => r.status).catch(() => 0), {
      timeout: 60_000,
      intervals: [100, 250, 500],
      message: 'the local API answers /api/health before Quit',
    }).toBe(200);
    const before = await health(port);
    keep({ healthBeforeQuit: before.status, healthBodyBeforeQuit: before.body });
    expect(before.status).toBe(200);

    // E3 before the process is gone: at will-quit, a fresh process must be able to bind the API port. The
    // probe is synchronous so it runs while the main process still owns whatever it forgot to close.
    await app.evaluate(({ app: running }, { dump, nodePath, probe, ports }) => {
      const req = process.mainModule!.require;
      const fs = req('fs');
      const cp = req('child_process');
      running.once('will-quit', () => {
        const record: Record<string, unknown> = {};
        record.probes = ports.map((p: number) => {
          try {
            const r = cp.spawnSync(nodePath, ['-e', probe, String(p)], { encoding: 'utf8', timeout: 3_000, windowsHide: true });
            return { port: p, status: r.status, stdout: String(r.stdout || '').trim(), signal: r.signal };
          } catch (err) {
            return { port: p, status: null, stdout: '', error: String(err) };
          }
        });
        try {
          const handles = (process as unknown as { _getActiveHandles(): unknown[] })._getActiveHandles();
          record.listeningServers = handles
            .map((h) => h as { listening?: boolean; address?: () => { port?: number } | null })
            .filter((h) => !!h && h.listening === true)
            .map((h) => { try { return h.address?.()?.port ?? null; } catch { return null; } });
        } catch (err) { record.handlesError = String(err); }
        try {
          record.resources = typeof process.getActiveResourcesInfo === 'function' ? process.getActiveResourcesInfo() : null;
        } catch (err) { record.resourcesError = String(err); }
        try { fs.writeFileSync(dump, JSON.stringify(record)); } catch { /* reported as a missing file */ }
      });
    }, { dump: willQuitFile, nodePath: process.execPath, probe: PROBE_SOURCE, ports: [port, port + 1, port + 2] });

    // Two connections that keep server.close() waiting unless all connections are closed: an idle
    // keep-alive socket after a complete request, and a socket that never finishes its headers.
    keepAlive = await openKeepAlive(port);
    partial = await openPartialRequest(port);
    let keepAliveClosedAt = 0;
    let partialClosedAt = 0;
    keepAlive.once('close', () => { if (!cleanupStarted) keepAliveClosedAt = Date.now(); });
    partial.once('close', () => { if (!cleanupStarted) partialClosedAt = Date.now(); });
    const connectionsOpen = { keepAlive: !keepAlive.destroyed, partial: !partial.destroyed };
    keep({ connectionsOpenBeforeQuit: connectionsOpen });
    expect(connectionsOpen, 'both raw connections are held open before Quit').toEqual({ keepAlive: true, partial: true });

    // Quit through app.close(), which sends app.quit() and drops Playwright's inspector session.
    const quitAt = Date.now();
    closing = app.close().catch((err) => { keep({ closeError: String(err) }); });
    let portFreeAt = 0;
    const until = quitAt + BUDGET_MS + 5_000;
    while (Date.now() < until && (!exitAt || !portFreeAt)) {
      if (!portFreeAt && await portIsFree(port)) portFreeAt = Date.now();
      if (!exitAt || !portFreeAt) await new Promise((resolve) => setTimeout(resolve, 25));
    }
    if (fs.existsSync(willQuitFile)) {
      try { willQuit = JSON.parse(fs.readFileSync(willQuitFile, 'utf8')) as WillQuitProbe; } catch (err) { keep({ willQuitReadError: String(err) }); }
    }
    keep({
      quitAt,
      exitMs: exitAt ? exitAt - quitAt : null,
      portFreeMs: portFreeAt ? portFreeAt - quitAt : null,
      keepAliveClosedMs: keepAliveClosedAt ? keepAliveClosedAt - quitAt : null,
      partialClosedMs: partialClosedAt ? partialClosedAt - quitAt : null,
      exitCode: proc.exitCode,
      exitSignal: proc.signalCode,
      pageErrors: errors,
      willQuitAtQuit: willQuit,
    });

    // E2 and E6: the main process ends cleanly within the budget.
    expect(exitAt, 'the main process did not exit after Quit').toBeGreaterThan(0);
    expect(exitAt - quitAt, 'the main process took too long to exit after Quit').toBeLessThanOrEqual(BUDGET_MS);
    expect(proc.exitCode, 'the main process did not exit with code 0').toBe(0);
    expect(proc.signalCode, 'the main process was killed by a signal').toBeNull();

    // E3: the local API port is free within the budget.
    expect(portFreeAt, 'the local API port stayed bound after Quit').toBeGreaterThan(0);
    expect(portFreeAt - quitAt, 'the local API port took too long to free after Quit').toBeLessThanOrEqual(BUDGET_MS);

    // E3 at Quit: the ports are already free and no server is left listening when will-quit runs.
    expect(willQuit, 'will-quit did not record the port probe').not.toBeNull();
    const probeOf = (p: number) => willQuit?.probes?.find((x) => x.port === p);
    for (const [p, what] of [[port, 'the local API port'], [port + 1, 'the OpenAI bridge port'], [port + 2, 'the endpoint proxy port']] as const) {
      const probe = probeOf(p);
      expect(probe?.status, `${what} could not be probed at will-quit`).toBe(0);
      expect(probe?.stdout, `${what} was still bound when Quit reached will-quit`).toBe('FREE');
    }
    expect(willQuit?.listeningServers ?? null, 'a server was still listening when Quit reached will-quit').toEqual([]);

    // E4: both held connections ended within the budget, so server.close() was not left waiting on them.
    expect(keepAliveClosedAt, 'the idle keep-alive connection stayed open after Quit').toBeGreaterThan(0);
    expect(keepAliveClosedAt - quitAt, 'the idle keep-alive connection delayed Quit').toBeLessThanOrEqual(BUDGET_MS);
    expect(partialClosedAt, 'the partial HTTP request stayed open after Quit').toBeGreaterThan(0);
    expect(partialClosedAt - quitAt, 'the partial HTTP request delayed Quit').toBeLessThanOrEqual(BUDGET_MS);

    // E5: the bridge and the endpoint proxy do not keep their loopback ports bound after Quit.
    expect(await portIsFree(port + 1), 'the OpenAI bridge port is still bound after Quit').toBe(true);
    expect(await portIsFree(port + 2), 'the endpoint proxy port is still bound after Quit').toBe(true);
    expect(errors).toEqual([]);
  } finally {
    cleanupStarted = true;
    keepAlive?.destroy();
    partial?.destroy();
    if (!exitAt && pid) {
      // Kill only the process this test started, by its own PID (the tree on Windows).
      try {
        if (process.platform === 'win32') {
          execFileSync('taskkill', ['/pid', String(pid), '/T', '/F'], { stdio: 'ignore' });
        } else {
          process.kill(pid, 'SIGKILL');
        }
      } catch { /* already gone */ }
      await new Promise<void>((resolve) => {
        if (exitAt) { resolve(); return; }
        const timer = setTimeout(resolve, 5_000);
        child?.once('exit', () => { clearTimeout(timer); resolve(); });
      });
    }
    await Promise.race([closing, new Promise<void>((resolve) => setTimeout(resolve, 5_000))]);
    try {
      await removeHome(home);
    } catch (err) {
      console.warn(`[quit-frees-api-port] the sandbox could not be removed: ${err}`);
    }
  }
});

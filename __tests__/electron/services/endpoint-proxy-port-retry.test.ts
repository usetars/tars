import { describe, it, expect, afterEach, vi } from 'vitest';
import * as http from 'http';
import * as net from 'net';
import {
  endpointProxyEmitter,
  getEndpointProxyState,
  isEndpointProxyListening,
  startEndpointProxy,
  stopEndpointProxy,
  type EndpointProxyState,
  type ProxyDeps,
} from '../../../electron/services/endpoint-proxy';
import { retryDelaysMs } from '../../../electron/services/api-server';

/**
 * The endpoint proxy when its loopback port (API_PORT + 2) is already taken.
 *
 * Every agent on an inference endpoint is pointed at this proxy with a token of its terminal's, and its prompts and
 * token go wherever that address leads. Until now the proxy set itself running before it knew the bind worked, logged
 * one line on EADDRINUSE and stayed dead for the rest of the run: every endpoint agent got Connection refused, the
 * window said nothing, and another program holding the port received whatever an agent sent.
 *
 * How it can fail, written before the code:
 *  1. The port is held and released two seconds later: the proxy does not retry, or never reaches listening.
 *  2. The port stays held: the proxy never gives up, or keeps retrying past its budget.
 *  3. The bind fails for a reason other than EADDRINUSE: the proxy retries anyway instead of failing at once.
 *  4. Two endpoint terminals start during one attempt: two servers or two attempt budgets run.
 *  5. An endpoint terminal starts after the final give-up: no fresh schedule runs, so a freed port is not taken.
 *  6. Tars stops during an attempt: the retry timer stays armed and tries again later.
 *  7. The proxy is stopped and started again: the second start does not listen.
 *  8. The test delay is read without DOROTHY_E2E (including DOROTHY_E2E=0), or the 200 ms floor is not kept.
 */

const deps: ProxyDeps = {
  sessionOf: () => undefined,
  targetOf: () => ({ refused: { status: 403, type: 'test', message: 'no endpoint here' } }),
};

let port = 0;
let squatter: http.Server | null = null;

function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const probe = net.createServer();
    probe.once('error', reject);
    probe.listen(0, '127.0.0.1', () => {
      const { port: picked } = probe.address() as net.AddressInfo;
      probe.close(() => resolve(picked));
    });
  });
}

function occupyPort(): Promise<void> {
  return new Promise((resolve) => {
    squatter = http.createServer((_req, res) => res.end('busy'));
    squatter.listen(port, '127.0.0.1', resolve);
  });
}

function releasePort(): Promise<void> {
  return new Promise((resolve) => {
    if (!squatter) return resolve();
    const held = squatter;
    squatter = null;
    held.close(() => resolve());
  });
}

function waitForPhase(phases: EndpointProxyState['phase'][], timeoutMs: number): Promise<EndpointProxyState> {
  return new Promise((resolve, reject) => {
    const cleanup = () => {
      clearTimeout(timer);
      endpointProxyEmitter.off('state', check);
    };
    const check = (state: EndpointProxyState) => {
      if (!phases.includes(state.phase)) return;
      cleanup();
      resolve(state);
    };
    const timer = setTimeout(() => {
      cleanup();
      reject(new Error(`timed out waiting for ${phases.join(' or ')}; state is ${JSON.stringify(getEndpointProxyState())}`));
    }, timeoutMs);
    const now = getEndpointProxyState();
    if (phases.includes(now.phase)) {
      cleanup();
      resolve(now);
      return;
    }
    endpointProxyEmitter.on('state', check);
  });
}

function getStatus(address: string): Promise<number> {
  return new Promise((resolve, reject) => {
    const req = http.get(address, (res) => {
      res.resume();
      res.on('end', () => resolve(res.statusCode ?? 0));
    });
    req.on('error', reject);
  });
}

afterEach(async () => {
  vi.useRealTimers();
  stopEndpointProxy();
  await releasePort();
  delete process.env.DOROTHY_E2E;
  delete process.env.DOROTHY_API_RETRY_MS;
});

describe('the endpoint proxy when its port is taken', () => {
  it('1. retries a held port and listens once it is freed two seconds later', async () => {
    process.env.DOROTHY_E2E = '1';
    process.env.DOROTHY_API_RETRY_MS = '500';
    port = await freePort();
    await occupyPort();

    const server = startEndpointProxy(port, deps);
    await waitForPhase(['retrying'], 5_000);
    await new Promise((resolve) => setTimeout(resolve, 2_000));
    await releasePort();

    const listening = await waitForPhase(['listening'], 10_000);
    expect(listening.phase).toBe('listening');
    expect(listening.port).toBe(port);
    expect(listening.attempts).toBeGreaterThan(1);
    expect(listening.lastError).toBeNull();
    expect(listening.listeningSince).toEqual(expect.any(Number));
    expect(isEndpointProxyListening()).toBe(true);
    expect(server.listening).toBe(true);
    expect(await getStatus(`http://127.0.0.1:${port}/v1/models`)).toBe(401);
  }, 20_000);

  it('2. gives up after the full budget when the port stays held, and stops trying', async () => {
    process.env.DOROTHY_E2E = '1';
    process.env.DOROTHY_API_RETRY_MS = '200';
    port = await freePort();
    await occupyPort();

    startEndpointProxy(port, deps);
    const failed = await waitForPhase(['failed'], 10_000);
    expect(failed.attempts).toBe(failed.maxAttempts);
    expect(failed.maxAttempts).toBe(8);
    expect(failed.lastError).toMatch(/EADDRINUSE|in use/i);
    expect(failed.nextRetryInMs).toBeNull();
    expect(failed.listeningSince).toBeNull();
    expect(isEndpointProxyListening()).toBe(false);

    await new Promise((resolve) => setTimeout(resolve, 600));
    expect(getEndpointProxyState().attempts).toBe(failed.maxAttempts);
    expect(getEndpointProxyState().phase).toBe('failed');
  }, 15_000);

  it('3. does not retry an error other than EADDRINUSE', async () => {
    process.env.DOROTHY_E2E = '1';
    process.env.DOROTHY_API_RETRY_MS = '200';

    startEndpointProxy(70000, deps);
    const failed = await waitForPhase(['failed'], 5_000);
    expect(failed.attempts).toBe(1);
    expect(failed.maxAttempts).toBeGreaterThan(1);
    expect(failed.lastError).toBeTruthy();
    expect(failed.nextRetryInMs).toBeNull();

    await new Promise((resolve) => setTimeout(resolve, 500));
    expect(getEndpointProxyState().attempts).toBe(1);
    expect(getEndpointProxyState().phase).toBe('failed');
  }, 10_000);

  it('4. keeps one server and one attempt budget when two terminals start during an attempt', async () => {
    process.env.DOROTHY_E2E = '1';
    process.env.DOROTHY_API_RETRY_MS = '1000';
    port = await freePort();
    await occupyPort();

    const first = startEndpointProxy(port, deps);
    await waitForPhase(['retrying'], 5_000);
    expect(getEndpointProxyState().attempts).toBe(1);
    const second = startEndpointProxy(port, deps);
    expect(second).toBe(first);
    expect(getEndpointProxyState().attempts).toBe(1);

    await releasePort();
    const listening = await waitForPhase(['listening'], 5_000);
    expect(listening.attempts).toBe(2);
    await new Promise((resolve) => setTimeout(resolve, 1_200));
    expect(getEndpointProxyState().attempts).toBe(2);
    expect(first.listening).toBe(true);
  }, 15_000);

  it('5. starts a fresh schedule when an endpoint terminal comes after the give-up', async () => {
    process.env.DOROTHY_E2E = '1';
    process.env.DOROTHY_API_RETRY_MS = '200';
    port = await freePort();
    await occupyPort();

    const first = startEndpointProxy(port, deps);
    await waitForPhase(['failed'], 10_000);
    await releasePort();

    const second = startEndpointProxy(port, deps);
    expect(second).not.toBe(first);
    const listening = await waitForPhase(['listening'], 5_000);
    expect(listening.phase).toBe('listening');
    expect(listening.attempts).toBe(1);
    expect(listening.maxAttempts).toBe(8);
    expect(second.listening).toBe(true);
  }, 20_000);

  it('6. clears the retry timer when stopped during an attempt', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    process.env.DOROTHY_E2E = '1';
    process.env.DOROTHY_API_RETRY_MS = '5000';
    port = await freePort();
    await occupyPort();

    startEndpointProxy(port, deps);
    await waitForPhase(['retrying'], 5_000);
    expect(vi.getTimerCount()).toBeGreaterThan(0);

    stopEndpointProxy();
    const stopped = getEndpointProxyState();
    expect(stopped.phase).toBe('stopped');
    expect(stopped.attempts).toBe(0);
    expect(stopped.nextRetryInMs).toBeNull();
    expect(vi.getTimerCount()).toBe(0);

    await vi.advanceTimersByTimeAsync(60_000);
    await releasePort();
    expect(getEndpointProxyState().phase).toBe('stopped');
    expect(getEndpointProxyState().attempts).toBe(0);
    expect(isEndpointProxyListening()).toBe(false);
  }, 10_000);

  it('7. listens again after being stopped and started again', async () => {
    process.env.DOROTHY_E2E = '1';
    process.env.DOROTHY_API_RETRY_MS = '200';
    port = await freePort();

    const first = startEndpointProxy(port, deps);
    await waitForPhase(['listening'], 5_000);
    expect(first.listening).toBe(true);
    expect(isEndpointProxyListening()).toBe(true);

    stopEndpointProxy();
    expect(getEndpointProxyState().phase).toBe('stopped');
    expect(first.listening).toBe(false);
    expect(isEndpointProxyListening()).toBe(false);

    const second = startEndpointProxy(port, deps);
    expect(second).not.toBe(first);
    const listening = await waitForPhase(['listening'], 5_000);
    expect(listening.phase).toBe('listening');
    expect(listening.attempts).toBe(1);
    expect(second.listening).toBe(true);
    expect(await getStatus(`http://127.0.0.1:${port}/v1/models`)).toBe(401);
  }, 10_000);

  it('8. reads the test delay only under DOROTHY_E2E=1 and keeps the 200 ms floor', () => {
    const defaults = retryDelaysMs({});
    expect(defaults).toHaveLength(7);
    expect(defaults.reduce((sum, ms) => sum + ms, 0)).toBeGreaterThanOrEqual(80_000);
    expect(retryDelaysMs({ DOROTHY_API_RETRY_MS: '300' })).toEqual(defaults);
    expect(retryDelaysMs({ DOROTHY_E2E: '0', DOROTHY_API_RETRY_MS: '300' })).toEqual(defaults);
    expect(retryDelaysMs({ DOROTHY_E2E: '', DOROTHY_API_RETRY_MS: '300' })).toEqual(defaults);
    expect(retryDelaysMs({ DOROTHY_E2E: '1', DOROTHY_API_RETRY_MS: '300' })).toEqual(defaults.map(() => 300));
    expect(retryDelaysMs({ DOROTHY_E2E: '1', DOROTHY_API_RETRY_MS: '50' })).toEqual(defaults.map(() => 200));
    expect(retryDelaysMs({ DOROTHY_E2E: '1', DOROTHY_API_RETRY_MS: 'soon' })).toEqual(defaults);
  });
});

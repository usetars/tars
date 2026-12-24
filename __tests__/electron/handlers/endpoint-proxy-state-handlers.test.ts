import { describe, it, expect } from 'vitest';
import { EventEmitter } from 'events';
import { registerEndpointProxyStateHandlers } from '../../../electron/handlers/endpoint-proxy-state-handlers';

/**
 * The endpoint proxy's state in the window, so it can show that the proxy is retrying or gave up on its port.
 *
 * How it can fail, written before the code:
 * P1. `endpointProxy:state` is missing, or answers without the port the proxy is trying to bind.
 * P2. A change of state is not pushed to the window (`endpointProxy:state-changed`), so a notice never clears.
 */

type State = {
  phase: string;
  port: number;
  attempts: number;
  maxAttempts: number;
  lastError: string | null;
  nextRetryInMs: number | null;
  listeningSince: number | null;
};

function harness(initial: State) {
  const handlers = new Map<string, (...a: unknown[]) => unknown>();
  const ipc = { handle: (ch: string, fn: (...a: unknown[]) => unknown) => { handlers.set(ch, fn); } };
  const emitter = new EventEmitter();
  const sent: Array<[string, unknown]> = [];
  registerEndpointProxyStateHandlers({
    ipc,
    getState: () => ({ ...initial }),
    subscribe: (fn) => { emitter.on('state', fn); },
    send: (channel, payload) => { sent.push([channel, payload]); },
  });
  return { handlers, sent, emitter };
}

describe('the endpoint proxy state in the window', () => {
  it('P1. endpointProxy:state answers the state with its port', async () => {
    const initial: State = { phase: 'retrying', port: 31417, attempts: 2, maxAttempts: 8, lastError: 'listen EADDRINUSE: address already in use 127.0.0.1:31417', nextRetryInMs: 2000, listeningSince: null };
    const h = harness(initial);
    expect(await h.handlers.get('endpointProxy:state')!({})).toEqual(initial);
  });

  it('P2. every change of state is pushed to the window', () => {
    const initial: State = { phase: 'retrying', port: 31417, attempts: 1, maxAttempts: 8, lastError: 'in use', nextRetryInMs: 1000, listeningSince: null };
    const h = harness(initial);
    const next: State = { phase: 'listening', port: 31417, attempts: 2, maxAttempts: 8, lastError: null, nextRetryInMs: null, listeningSince: 123 };
    h.emitter.emit('state', next);
    expect(h.sent).toEqual([['endpointProxy:state-changed', next]]);
  });
});

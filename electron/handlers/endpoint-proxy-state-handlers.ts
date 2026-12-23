/**
 * The endpoint proxy's state in the window: `endpointProxy:state` answers the state (with the port it is bound to or
 * retrying), and every change is pushed as `endpointProxy:state-changed`, the same way as the local API's state
 * (handlers/api-state-handlers.ts). The window shows a warning while the proxy retries or after it gave up.
 */

export interface EndpointProxyStateHandlerDeps {
  ipc: { handle(channel: string, listener: (event: unknown, ...args: unknown[]) => unknown): void };
  /** services/endpoint-proxy.ts getEndpointProxyState. */
  getState: () => { phase: string; port: number };
  subscribe: (listener: (state: unknown) => void) => void;
  send: (channel: string, payload: unknown) => void;
}

export function registerEndpointProxyStateHandlers(deps: EndpointProxyStateHandlerDeps): void {
  deps.ipc.handle('endpointProxy:state', () => deps.getState());
  deps.subscribe((state) => deps.send('endpointProxy:state-changed', state));
}

import * as http from 'http';
import * as https from 'https';
import { EventEmitter } from 'events';
import { retryDelaysMs } from './port-retry';
import { firstContentEnd, surfaceOf, type Surface } from './trace-wire';
import type { RequestCancel, WireRecord } from './trace-store';
import { requestTiming, type RequestTiming } from './server-timing';

/**
 * The endpoint proxy (native traces): one loopback server between every harness on an inference
 * endpoint and that endpoint.
 *
 * - A harness is pointed at `http://127.0.0.1:<port>/v1` with a token of its terminal's as its API key, minted when
 *   the terminal is spawned and dead when it exits (core/agent-pty.ts). The proxy takes it as a Bearer or as
 *   `x-api-key`, and swaps it for the endpoint's real key in the same form. The key is read from the private folder
 *   per request: it never reaches a harness, an environment, a config file, a log or a record.
 * - When the endpoint asks for them (its "send session headers" option, off by default, since they name the agent and
 *   its session to the endpoint), it adds `X-Session-Id` (the trace id) and `X-Agent-Id`, overwriting any a harness
 *   sent; off, a harness's own go through as they are. Both are chosen as each try leaves, on its connection, never
 *   when the request came: it may have been held for minutes, and what the owner turned off meanwhile holds. With
 *   them, and only when the owner also turned on the endpoint's install header, `X-Install-Id`: the install's back-office id, while it is registered (never after a
 *   deletion), so that a deletion of the whole install can reach the endpoint's own copy. A harness's own X-Install-Id
 *   is always dropped. The endpoint's extra headers (a small fixed map the owner
 *   sets, never a credential: agents can read it) go with every request, over a harness's header of the same name;
 *   none may name the credential, the hop, the session headers or the install header (REFUSED_EXTRA_HEADERS). Nothing else changes:
 *   unknown params and response fields go through as they are, and a stream is relayed chunk by chunk as it comes. The
 *   one header it sets besides is `Accept-Encoding: identity`, so the copy it records is readable.
 * - **Pause, not fail**: before any byte of a response has reached the harness, a 503 (endpoint_busy) or a 429
 *   (rate_limited), which an endpoint answers before the request reaches its engine, or a connection that failed
 *   before one byte of the request left (refused, unreachable, timed out, cut in its TLS handshake, a name not
 *   resolved), is held and tried again, for any method. A 502, or any failure once a byte has left, is tried again
 *   for a GET only: either can come once a POST reached the engine (a 502 after it timed out there), and sending it
 *   again would run and bill the generation twice (the owner's decision of 26/11). Whether a byte has left is read on
 *   the connection (sendUpstream), never from the error's name. A connection has CONNECT_LIMIT_MS to be made.
 *   Whether it may still go, and where, is read again at each try, as the try leaves (targetOf): an endpoint the owner
 *   no longer approves gets nothing more, the harness is answered as if it had asked then, and nothing is recorded; one
 *   approved meanwhile at another address, with other headers or another key, gets the request there.
 *   The wait is as `Retry-After` says (at most 60 s a wait), up to the endpoint's `holdMaxSeconds`, where a last try
 *   goes. Past it, or when `Retry-After` asks for more than is left, the last error passes as it came. The window is
 *   told while a request is held (onHold). Once a response has started, everything passes through unchanged.
 * - Once a traced response has ended, a copy of both bodies goes to the recorder, off the response's path; a
 *   recorder that fails changes nothing for the harness. With it go the time of the first byte and the time of the
 *   first token: when the chunk holding the first stream event with text, reasoning or a tool call came (a chunk
 *   with only a role, or empty, is not one), found on the copy once the response has ended, never on the relay's
 *   path. A response that is not streamed has its first byte as its first token. With them go the number of traced
 *   sessions live on this computer when the request came, and the harness's own session id when it sends one (codex's
 *   `session-id`). No other header is recorded: codex's installation id header goes on to the endpoint as it came,
 *   and nowhere else. And the endpoint's Server-Timing, read with the times this proxy sent the answered attempt (its
 *   request written out whole) and got its headers: the round trip and the clocks' offset (server-timing.ts).
 * - **A cancel on each request cut before its end** (trace feature B3, 27/11): `{ by, cause, at, deliveredBytes }`.
 *   By the harness hanging up (before the first byte or mid-stream; its cause is the runtime's when it knows one, an
 *   Esc, a Ctrl-C or the CLI's own log, else `abandoned_while_held` or `unknown`), by Tars ending its terminal, by
 *   the proxy at its hold's ceiling (`hold_ceiling`, the endpoint's last answer passed), or by the endpoint cutting the
 *   stream (`stream_cut`, its error kept). A cut by the harness or Tars is no error of the endpoint's.
 *   `deliveredBytes` is what of the model's response was written to the harness before the cut.
 *
 * It speaks the three protocols the endpoints serve, chat completions, Responses and Anthropic Messages (with
 * count_tokens), plus `GET /v1/models`. Nothing else is forwarded.
 */

export interface ProxySession {
  token: string;
  traceId: string;
  agentId: string;
  endpointId: string;
  /** Whether this session is recorded (trace-gate.ts decided it at spawn). */
  traced: boolean;
}

export interface ProxyTarget {
  /** The approved base URL, ending before the routes (`.../v1`). */
  baseUrl: string;
  key: string | null;
  holdMaxSeconds: number;
  /** Add X-Session-Id and X-Agent-Id: while sharing is on, to an endpoint with traces allowed (endpointTarget). */
  sendSessionHeaders?: boolean;
  /**
   * The install's back-office id, sent as X-Install-Id with the session headers: present only with them, and while
   * the install is registered (inference-endpoints.ts endpointTarget).
   */
  installId?: string;
  /** The endpoint's extra headers, sent with every request (a refused name is skipped here too). */
  extraHeaders?: Record<string, string>;
}

export type HoldEvent =
  | { agentId: string; endpointId: string; since: number; attempts: number; lastStatus?: number; lastError?: string; nextTryAt: number; giveUpAt: number }
  | { agentId: string; endpointId: string; cleared: true };

export interface ProxyDeps {
  sessionOf(token: string): ProxySession | undefined;
  targetOf(endpointId: string): ProxyTarget | { refused: { status: number; type: string; message: string } };
  /**
   * What the endpoint may be told of a session, when its target asks for it (all, by default): its number
   * (X-Session-Id), and its agent with the install. Asked as each try leaves.
   */
  namesSession?(traceId: string): { session: boolean; agent: boolean };
  record?(rec: WireRecord): void;
  /** The traced sessions live on this computer now (traces-runtime.ts): counted when a request comes in. */
  liveSessions?(): number;
  /**
   * A request read whole, about to be forwarded: what a turn's workspace snapshot keys on (its `startedAt` is the
   * record's). Must return at once: nothing waits on it.
   */
  onRequest?(r: { traceId: string; agentId: string; surface: Surface; startedAt: number; body: Buffer }): void;
  onHold?(e: HoldEvent): void;
  /**
   * Why an agent's harness hung up on a request started at `startedAt`, cut at `at`, when Tars knows: it ended the
   * terminal (stop, restart, sleep, removal, quit, a terminal replaced), or an Esc or a Ctrl-C came from the window
   * during the request (traces-runtime.ts). Undefined when it knows of none.
   */
  cutOf?(agentId: string, startedAt: number, at: number): Pick<RequestCancel, 'by' | 'cause'> | undefined;
  /** A request of an agent's in flight (+1) from its arrival to the response's end or the harness's hang-up (-1). */
  inFlight?(agentId: string, delta: 1 | -1): void;
  sleep?(ms: number, signal: AbortSignal): Promise<void>;
  now?(): number;
  maxBodyBytes?: number;
  /** How long a connection to an endpoint may take to be made (CONNECT_LIMIT_MS). */
  connectLimitMs?: number;
}

/** The routes forwarded, by method. */
const ROUTES: Record<string, string> = {
  '/v1/models': 'GET',
  '/v1/chat/completions': 'POST',
  '/v1/responses': 'POST',
  '/v1/messages': 'POST',
  '/v1/messages/count_tokens': 'POST',
};

/** Statuses that mean "not now", answered before the request reaches the engine: held for any method. */
const PAUSE_STATUSES = new Set([429, 503]);
/** A 502 can come once the request reached the engine: held for a GET only, like a reset. */
const PAUSE_FOR_GET_STATUSES = new Set([502]);
/**
 * Failures of the network, not of the endpoint's settings (a certificate refused is none): held and tried again,
 * whatever the method, while no byte of the request has left. Once one has, for a GET only: a POST could already be
 * running, and sending it again would run and bill a generation twice (the Audit's L4 on #596). ENOTFOUND is one of
 * them: it is also what a look-up answers when the computer has no network.
 */
const NETWORK_ERRORS = new Set(['ECONNREFUSED', 'EHOSTUNREACH', 'EHOSTDOWN', 'ENETUNREACH', 'ENETDOWN', 'EADDRNOTAVAIL',
  'EAI_AGAIN', 'ENOTFOUND', 'ECONNRESET', 'EPIPE', 'ETIMEDOUT']);
/**
 * How long a connection may take to be made, its name looked up and its TLS handshake done: an endpoint that is away
 * gives its error at the hold's ceiling and this much more at most. Counted in ticks of the event loop's own timer, so
 * that a time Tars was held counts for one tick: a connection made meanwhile is kept.
 */
const CONNECT_LIMIT_MS = 30_000;
const CONNECT_TICKS = 30;
/**
 * How long a harness's idle kept-alive connection stays open past the `Keep-Alive: timeout=5` the proxy advertises,
 * which is unchanged: a minute in all, as the local API's (KEEP_ALIVE_GRACE_MS in api-server.ts says why).
 */
const KEEP_ALIVE_GRACE_MS = 55_000;
const MAX_WAIT_MS = 60_000;
const BACKOFF_S = [2, 4, 8, 30];
export const DEFAULT_MAX_BODY = 16 * 1024 * 1024;

/**
 * The install's back-office id (trace feature A4), sent as exactly `X-Install-Id`. Its value's contract: a lower-case
 * canonical uuid (8-4-4-4-12 hex), the only value the endpoint reads; any other id sends no header (trace-upload.ts
 * currentInstallId, CANONICAL_UUID). Set by Tars
 * alone, for an endpoint whose owner turned it on, while the install is registered. A harness's own is always dropped,
 * whatever the endpoint's switches: no harness names an install.
 */
export const INSTALL_HEADER = 'X-Install-Id';
/**
 * Request headers never forwarded as the harness sent them: the hop's own, its credential, and an install id. `Expect`
 * is the hop's too: Tars has the whole body, and Node writes a request that has it before its last headers are chosen.
 */
const DROP_REQUEST = new Set(['host', 'connection', 'keep-alive', 'proxy-authorization', 'proxy-connection', 'te', 'trailer',
  'transfer-encoding', 'upgrade', 'expect', 'authorization', 'x-api-key', 'content-length', 'accept-encoding', INSTALL_HEADER.toLowerCase()]);
/** Set by Tars when the endpoint asks for them, never a harness's then. */
const SESSION_HEADERS = new Set(['x-session-id', 'x-agent-id']);
/**
 * Never an extra header (the owner's decision of 26/11): the credential (Tars sets the key), the hop's own and the
 * framing of the body (Node and Tars set them), the encoding Tars asks for, and the session headers Tars sets. Any
 * `proxy-` header too. Checked where an endpoint is saved, and skipped here as well.
 */
export const REFUSED_EXTRA_HEADERS = new Set(['authorization', 'x-api-key', 'cookie', 'set-cookie', 'host', 'content-length',
  'content-type', 'content-encoding', 'transfer-encoding', 'connection', 'keep-alive', 'te', 'trailer', 'upgrade', 'expect',
  'accept-encoding', ...SESSION_HEADERS, INSTALL_HEADER.toLowerCase()]);
export const isRefusedExtraHeader = (name: string): boolean => {
  const lower = name.toLowerCase();
  return REFUSED_EXTRA_HEADERS.has(lower) || lower.startsWith('proxy-');
};
const DROP_RESPONSE = new Set(['connection', 'keep-alive', 'transfer-encoding', 'proxy-connection', 'upgrade']);

/**
 * How long to wait before the next try: Retry-After in seconds or as a date, else a backoff with jitter, which never
 * ends the hold early: one that would pass `giveUpAt` ends there, for a last try.
 */
export function retryDelayMs(retryAfter: string | undefined, attempt: number, now: number, giveUpAt = Infinity): number {
  if (retryAfter !== undefined && retryAfter.trim() !== '') {
    const raw = retryAfter.trim();
    if (/^\d+$/.test(raw)) return Math.min(MAX_WAIT_MS, Math.max(0, Number(raw) * 1000));
    const at = Date.parse(raw);
    if (!Number.isNaN(at)) return Math.min(MAX_WAIT_MS, Math.max(0, at - now));
  }
  const base = BACKOFF_S[Math.min(BACKOFF_S.length - 1, Math.max(0, attempt - 1))] * 1000;
  const wait = Math.round(base * (0.8 + Math.random() * 0.4));
  return giveUpAt > now ? Math.min(wait, giveUpAt - now) : wait;
}

const defaultSleep = (ms: number, signal: AbortSignal): Promise<void> => new Promise(resolve => {
  const timer = setTimeout(resolve, ms);
  signal.addEventListener('abort', () => { clearTimeout(timer); resolve(); }, { once: true });
});

/** The longest session id the back-office takes: a longer one is not kept, never cut (a cut id is another session's). */
export const MAX_SESSION_ID_CHARS = 128;

/** A harness's session id as a header gave it: one token of printable characters, MAX_SESSION_ID_CHARS at most; else none. */
function sessionIdOf(value: string | string[] | undefined): string | undefined {
  const v = (Array.isArray(value) ? value[0] : value)?.trim();
  return v && v.length <= MAX_SESSION_ID_CHARS && /^[\x21-\x7e]+$/.test(v) ? v : undefined;
}

function presentedToken(headers: http.IncomingHttpHeaders): { token: string; form: 'bearer' | 'x-api-key' } | null {
  const auth = headers.authorization;
  if (typeof auth === 'string' && auth.startsWith('Bearer ') && auth.length > 7) return { token: auth.slice(7).trim(), form: 'bearer' };
  const apiKey = headers['x-api-key'];
  if (typeof apiKey === 'string' && apiKey) return { token: apiKey.trim(), form: 'x-api-key' };
  return null;
}

function sendError(res: http.ServerResponse, surface: Surface | null, status: number, type: string, message: string): void {
  if (res.headersSent) { res.destroy(); return; }
  const body = surface === 'anthropic_messages'
    ? { type: 'error', error: { type, message } }
    : { error: { type, message } };
  res.writeHead(status, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify(body));
}

/** The endpoint's answer, with when the request was written out whole (t1) and when the answer's headers came (t4). */
interface UpstreamReply { res: http.IncomingMessage; sentAt: number; headersAt: number }

/**
 * `onConnected` is called once the connection is up, its TLS handshake included, and before the first byte of the
 * request leaves: until then Node keeps the request. A connection taken back from the pool is up from the start.
 * `lastHeaders` is read at that same moment, and its headers go over those of the same name; null: nothing leaves, and
 * the connection ends.
 */
function sendUpstream(url: URL, method: string, headers: http.OutgoingHttpHeaders, lastHeaders: () => Record<string, string> | null, body: Buffer, signal: AbortSignal, now: () => number, connectLimitMs: number, onConnected: () => void): Promise<UpstreamReply> {
  return new Promise((resolve, reject) => {
    const secure = url.protocol === 'https:';
    const lib = secure ? https : http;
    let sentAt: number | undefined;
    const req = lib.request(url, { method, headers, signal }, (res) => {
      const headersAt = now();
      resolve({ res, sentAt: sentAt ?? headersAt, headersAt });
    });
    // Written out whole, past any connection set-up: the round trip then holds the network and nothing of ours.
    req.on('finish', () => { sentAt = now(); });
    let ticks = 0;
    const limit = setInterval(() => {
      if (++ticks >= CONNECT_TICKS) req.destroy(Object.assign(new Error('The connection was not made in time'), { code: 'ETIMEDOUT' }));
    }, connectLimitMs / CONNECT_TICKS);
    const leave = () => {
      try {
        const last = lastHeaders();
        if (!last) { req.destroy(new Error('The request may not leave')); return; }
        for (const [name, value] of Object.entries(last)) req.setHeader(name, value);
      } catch (err) {
        // In a connection's event: thrown from here, it would end Tars.
        req.destroy(err as Error);
        return;
      }
      req.end(body.length ? body : undefined);
    };
    const connected = () => { clearInterval(limit); onConnected(); leave(); };
    req.on('socket', (socket) => {
      if (socket.connecting) socket.once(secure ? 'secureConnect' : 'connect', connected);
      else if (!socket.destroyed) connected();
      // One already destroyed failed before this request was written to it: written now, it says so.
      else leave();
    });
    req.on('error', (err) => { clearInterval(limit); reject(err); });
  });
}

function readAll(res: http.IncomingMessage): Promise<Buffer> {
  return new Promise((resolve) => {
    const chunks: Buffer[] = [];
    res.on('data', c => chunks.push(c as Buffer));
    res.on('end', () => resolve(Buffer.concat(chunks)));
    res.on('error', () => resolve(Buffer.concat(chunks)));
    res.on('aborted', () => resolve(Buffer.concat(chunks)));
  });
}

export function createEndpointProxy(deps: ProxyDeps): http.Server {
  const now = deps.now ?? Date.now;
  const sleep = deps.sleep ?? defaultSleep;
  const maxBody = deps.maxBodyBytes ?? DEFAULT_MAX_BODY;
  const connectLimitMs = deps.connectLimitMs ?? CONNECT_LIMIT_MS;

  return http.createServer(async (req, res) => {
    const startedAt = now();
    const url = new URL(req.url || '/', 'http://127.0.0.1');
    const pathname = url.pathname.replace(/\/+$/, '');
    const surface = surfaceOf(pathname);

    const presented = presentedToken(req.headers);
    const session = presented ? deps.sessionOf(presented.token) : undefined;
    if (!presented || !session) {
      sendError(res, surface, 401, 'unauthorized', 'Not a token Tars gave this terminal.');
      req.resume();
      return;
    }
    if (ROUTES[pathname] !== req.method) {
      sendError(res, surface, 404, 'not_found', `Tars forwards ${Object.keys(ROUTES).join(', ')}, not ${req.method} ${pathname}.`);
      req.resume();
      return;
    }

    const chunks: Buffer[] = [];
    let received = 0;
    try {
      for await (const chunk of req) {
        received += (chunk as Buffer).length;
        if (received > maxBody) {
          sendError(res, surface, 413, 'too_large', `A request body is ${maxBody} bytes at most.`);
          req.destroy();
          return;
        }
        chunks.push(chunk as Buffer);
      }
    } catch {
      return;
    }
    const body = Buffer.concat(chunks);
    // For the record: how many traced sessions were live when this request came, and the harness's own session id
    // (codex 0.170's session-id header, measured 26/11). Every header still goes on as the harness sent it.
    const liveSessions = session.traced ? deps.liveSessions?.() : undefined;
    const nativeSessionId = sessionIdOf(req.headers['session-id']);

    const target = deps.targetOf(session.endpointId);
    if ('refused' in target) {
      sendError(res, surface, target.refused.status, target.refused.type, target.refused.message);
      return;
    }

    if (surface && req.method === 'POST') {
      try { deps.onRequest?.({ traceId: session.traceId, agentId: session.agentId, surface, startedAt, body }); } catch { /* never the request's concern */ }
    }

    // As the request goes on: one that left while its session was not recorded is not recorded once it is.
    const recorded = session.traced;
    // What a try says of the session, as the owner's switches stand when it leaves.
    const sessionHeaders = (t: ProxyTarget): Record<string, string> => {
      if (!t.sendSessionHeaders) return {};
      const named = deps.namesSession?.(session.traceId) ?? { session: true, agent: true };
      return {
        ...(named.session ? { 'x-session-id': session.traceId } : {}),
        ...(named.agent ? { 'x-agent-id': session.agentId, ...(t.installId ? { [INSTALL_HEADER]: t.installId } : {}) } : {}),
      };
    };

    /** The request as it goes to the endpoint, at the address, with the key and the headers approved now. */
    const requestTo = (t: ProxyTarget): { url: URL; headers: http.OutgoingHttpHeaders } => {
      const headers: http.OutgoingHttpHeaders = {};
      for (const [name, value] of Object.entries(req.headers)) {
        const lower = name.toLowerCase();
        if (value !== undefined && !DROP_REQUEST.has(lower)) headers[name] = value;
      }
      // The endpoint's own extra headers, over a harness's header of the same name.
      for (const [name, value] of Object.entries(t.extraHeaders ?? {})) {
        if (isRefusedExtraHeader(name) || typeof value !== 'string') continue;
        for (const own of Object.keys(headers)) if (own.toLowerCase() === name.toLowerCase()) delete headers[own];
        headers[name] = value;
      }
      if (t.key) {
        if (presented.form === 'x-api-key') headers['x-api-key'] = t.key;
        else headers.authorization = `Bearer ${t.key}`;
      }
      headers['accept-encoding'] = 'identity';
      if (req.method !== 'GET') headers['content-length'] = String(body.length);
      return { url: new URL(`${t.baseUrl.replace(/\/+$/, '')}${pathname.slice('/v1'.length)}${url.search}`), headers };
    };
    /** What the owner approves of a target: where a request goes, and with what. */
    const approvalOf = (t: ProxyTarget): string => JSON.stringify([t.baseUrl, t.key, t.extraHeaders ?? {}]);

    const controller = new AbortController();
    // In flight from here to the response's end or the harness's hang-up, for the runtime to tell an Esc into an
    // answer from one at an idle prompt (trace feature B3).
    deps.inFlight?.(session.agentId, 1);
    /** When the harness hung up before the response's end, if it did. */
    let harnessGoneAt: number | undefined;
    /** What of the model's response was written to the harness. */
    let delivered = 0;
    res.on('close', () => {
      deps.inFlight?.(session.agentId, -1);
      if (!res.writableFinished) { harnessGoneAt = now(); controller.abort(); }
    });

    const giveUpAt = startedAt + Math.max(0, target.holdMaxSeconds) * 1000;
    let attempts = 0;
    let held = false;
    let heldMs = 0;
    let timing: RequestTiming | undefined;
    /** When the proxy stopped holding at its ceiling and let the endpoint's answer pass, if it did. */
    let ceilingAt: number | undefined;
    const clearHold = () => {
      if (held) deps.onHold?.({ agentId: session.agentId, endpointId: session.endpointId, cleared: true });
      held = false;
    };

    for (;;) {
      attempts++;
      let reply: UpstreamReply | undefined;
      let failure: NodeJS.ErrnoException | undefined;
      /** Whether a byte of the request may have left on this attempt. */
      let mayHaveLeft = false;
      /** Why this try did not leave: the endpoint is refused now, or it is approved otherwise than when the try began. */
      const withheld: { why?: { status: number; type: string; message: string } | 'changed' } = {};
      try {
        const to = deps.targetOf(session.endpointId);
        if ('refused' in to) {
          withheld.why = to.refused;
          throw new Error('The endpoint is refused');
        }
        const { url: upstreamUrl, headers } = requestTo(to);
        // Read again once the connection is up, which can take CONNECT_LIMIT_MS.
        const asItLeaves = (): Record<string, string> | null => {
          const t = deps.targetOf(session.endpointId);
          if ('refused' in t) { withheld.why = t.refused; return null; }
          if (approvalOf(t) !== approvalOf(to)) { withheld.why = 'changed'; return null; }
          return sessionHeaders(t);
        };
        reply = await sendUpstream(upstreamUrl, req.method!, headers, asItLeaves, body, controller.signal, now, connectLimitMs, () => { mayHaveLeft = true; });
      } catch (err) {
        failure = err as NodeJS.ErrnoException;
      }
      if (controller.signal.aborted) {
        reply?.res.destroy();
        // Gone before the endpoint answered: while the try after a hold was in flight (given up while held), or before
        // any hold (the harness gave up waiting for the first byte).
        const wasHeld = held;
        clearHold();
        recordGivenUp(wasHeld);
        return;
      }
      // Nothing of it left: it goes at once to what is approved now.
      if (withheld.why === 'changed') { attempts--; continue; }
      if (withheld.why) {
        clearHold();
        sendError(res, surface, withheld.why.status, withheld.why.type, withheld.why.message);
        return;
      }

      const code = failure?.code ?? '';
      const status = reply?.res.statusCode ?? 0;
      const pausing = reply
        ? PAUSE_STATUSES.has(status) || (req.method === 'GET' && PAUSE_FOR_GET_STATUSES.has(status))
        : NETWORK_ERRORS.has(code) && (!mayHaveLeft || req.method === 'GET');
      if (pausing) {
        const retryAfter = reply?.res.headers['retry-after'];
        // Read once: a millisecond later, a wait that ends at the ceiling would pass it.
        const failedAt = now();
        const delay = retryDelayMs(Array.isArray(retryAfter) ? retryAfter[0] : retryAfter, attempts, failedAt, giveUpAt);
        if (failedAt + delay <= giveUpAt) {
          const lastStatus = reply?.res.statusCode;
          if (reply) await readAll(reply.res);
          held = true;
          deps.onHold?.({
            agentId: session.agentId, endpointId: session.endpointId, since: startedAt, attempts,
            lastStatus, lastError: failure?.code, nextTryAt: now() + delay, giveUpAt,
          });
          const before = now();
          await sleep(delay, controller.signal);
          heldMs += now() - before;
          if (controller.signal.aborted) { clearHold(); recordGivenUp(true); return; }
          continue;
        }
        // A pause the hold's ceiling lets through: the proxy stops holding, the endpoint's answer passes as it came.
        if (target.holdMaxSeconds > 0) ceilingAt = now();
      }
      clearHold();
      const proxyCut = (): RequestCancel | undefined => (ceilingAt !== undefined ? { by: 'proxy', cause: 'hold_ceiling', at: ceilingAt, deliveredBytes: 0 } : undefined);

      if (!reply) {
        sendError(res, surface, 502, 'endpoint_unreachable', `The endpoint could not be reached (${failure?.code ?? failure?.message ?? 'no answer'}).`);
        record(null, Buffer.alloc(0), undefined, failure?.code ?? 'unreachable', undefined, [], proxyCut());
        return;
      }

      const upstream = reply.res;
      // The answer that reaches the harness: its round trip and the clocks' offset, from this attempt's own t1 and t4.
      timing = requestTiming(upstream.headers['server-timing'], reply.sentAt, reply.headersAt);
      const outHeaders: http.OutgoingHttpHeaders = {};
      for (const [name, value] of Object.entries(upstream.headers)) {
        if (value !== undefined && !DROP_RESPONSE.has(name.toLowerCase())) outHeaders[name] = value;
      }
      res.writeHead(upstream.statusCode ?? 502, outHeaders);
      // A copy of the response only for a session that is recorded: an untraced stream is relayed and not held
      // (the Audit's L3 on #596).
      const keepCopy = session.traced && !!surface && !!deps.record;
      const copy: Buffer[] = [];
      // For each chunk of the copy, where it ends in the body and when it came: the first token's time is read from
      // these once the response has ended (record), so nothing is parsed on the relay's path.
      const marks: number[] = [];
      let copied = 0;
      let firstByteAt: number | undefined;
      let broken: string | undefined;
      upstream.on('data', (chunk: Buffer) => {
        if (firstByteAt === undefined) firstByteAt = now();
        if (keepCopy) { copy.push(chunk); copied += chunk.length; marks.push(copied, now()); }
        if (harnessGoneAt === undefined) delivered += chunk.length;
        if (!res.write(chunk)) {
          upstream.pause();
          res.once('drain', () => upstream.resume());
        }
      });
      upstream.on('aborted', () => { broken = 'the endpoint closed the stream'; });
      upstream.on('error', (err) => { broken = err.message; });
      upstream.on('close', () => {
        if (!upstream.complete && !broken) broken = 'the endpoint closed the stream';
        const rid = upstream.headers['x-request-id'];
        const id = Array.isArray(rid) ? rid[0] : rid;
        // The harness hung up first: its cut, never the endpoint's error (the stream closes because Tars aborted it).
        if (harnessGoneAt !== undefined) {
          record(upstream, Buffer.concat(copy), firstByteAt, undefined, id, marks, harnessCut(harnessGoneAt, false));
          return;
        }
        if (broken) res.destroy(); else res.end();
        const cancel = broken ? { by: 'endpoint' as const, cause: 'stream_cut', at: now(), deliveredBytes: delivered } : proxyCut();
        record(upstream, Buffer.concat(copy), firstByteAt, broken, id, marks, cancel);
      });
      return;
    }

    /**
     * Why the harness hung up, at `at`: what the runtime knows (Tars ended its terminal, or an Esc or a Ctrl-C came
     * from the window during this request, cutOf), else given up while held (A3), else unknown (its own timeout, a
     * crash): never a guess.
     */
    function harnessCut(at: number, wasHeld: boolean): RequestCancel {
      const told = deps.cutOf?.(session!.agentId, startedAt, at);
      if (told) return { ...told, at, deliveredBytes: delivered };
      return { by: 'harness', cause: wasHeld ? 'abandoned_while_held' : 'unknown', at, deliveredBytes: delivered };
    }

    /**
     * A request the harness gave up before the endpoint answered: while it was held (the endpoint pausing), demand that
     * never reached the model (A3), or waiting for the first byte (B3). Recorded after the harness is gone, never on
     * its path: status 499, the de facto "client closed the request", with a structured cancel rather than free text.
     */
    function recordGivenUp(wasHeld: boolean): void {
      record(null, Buffer.alloc(0), undefined, undefined, undefined, [], harnessCut(harnessGoneAt ?? now(), wasHeld));
    }

    function record(upstream: http.IncomingMessage | null, responseBody: Buffer, firstByteAt: number | undefined, error?: string, upstreamRequestId?: string, marks: number[] = [], cancel?: WireRecord['cancel']): void {
      if (!recorded || !session!.traced || !surface || !deps.record) return;
      const gaveUp = cancel?.by === 'harness' || cancel?.by === 'tars';
      const rec: WireRecord = {
        traceId: session!.traceId, agentId: session!.agentId, surface, startedAt, firstByteAt, endedAt: now(),
        status: upstream?.statusCode ?? (gaveUp ? 499 : 502), contentType: upstream?.headers['content-type'], requestBody: body, responseBody,
        upstreamRequestId, attempts, heldMs, error, liveSessions, nativeSessionId, timing: upstream ? timing : undefined,
        ...(cancel ? { cancel } : {}),
      };
      setImmediate(() => {
        try {
          // The first token: the chunk that held the end of the first event with content (trace-wire.ts).
          const end = firstContentEnd(surface, rec.contentType, responseBody);
          if (end !== null) {
            for (let i = 0; i < marks.length; i += 2) if (marks[i] >= end) { rec.firstContentAt = marks[i + 1]; break; }
          }
          deps.record!(rec);
        } catch (err) { console.error(`[endpoint-proxy] not recorded: ${(err as Error).message}`); }
      });
    }
  });
}

/** Where the endpoint proxy is in its lifecycle. */
export type EndpointProxyPhase = 'stopped' | 'starting' | 'listening' | 'retrying' | 'failed';

export interface EndpointProxyState {
  phase: EndpointProxyPhase;
  /** The port it is serving, or the one it keeps failing to bind. */
  port: number;
  /** Bind attempts made so far, including the one in flight. */
  attempts: number;
  maxAttempts: number;
  /** Message of the last bind failure, null while healthy. */
  lastError: string | null;
  /** Milliseconds until the next attempt while retrying, null otherwise. */
  nextRetryInMs: number | null;
  /** Epoch ms of the moment it started listening, null when it is not. */
  listeningSince: number | null;
}

let running: http.Server | null = null;
let retryTimer: NodeJS.Timeout | null = null;
/** Epoch ms of the next attempt while one is scheduled. */
let retryAt = 0;
const waiters = new Set<() => void>();
let proxyState: EndpointProxyState = {
  phase: 'stopped',
  port: 0,
  attempts: 0,
  maxAttempts: retryDelaysMs().length + 1,
  lastError: null,
  nextRetryInMs: null,
  listeningSince: null,
};

/**
 * Emits 'state' with the new EndpointProxyState on every transition, so the window can warn while the proxy retries
 * its port or after it gave up, the same way it reads the local API's state (services/api-server.ts).
 */
export const endpointProxyEmitter = new EventEmitter();

/** The proxy's real state. Safe to call at any time, including before start. */
export function getEndpointProxyState(): EndpointProxyState {
  return { ...proxyState };
}

/** Whether the proxy is bound and serving its port right now: no endpoint agent starts while this is false. */
export function isEndpointProxyListening(): boolean {
  return proxyState.phase === 'listening' && running?.listening === true;
}

function setEndpointProxyState(patch: Partial<EndpointProxyState>): void {
  proxyState = { ...proxyState, ...patch };
  endpointProxyEmitter.emit('state', getEndpointProxyState());
  for (const look of [...waiters]) look();
}

/** The failed attempt from which a start is refused: the window's line shows from there (EndpointProxyNotice.tsx). */
const REFUSED_FROM_ATTEMPT = 3;
/** An attempt this close is waited for, whatever its number. */
const DUE_MS = 250;

/**
 * Whether a start may still wait for the proxy: during the first attempts, about 3 s, during any attempt in flight, and
 * when the next one is due. The local API tries its port at the same moments, its timer set first: when the Tars just
 * quit gives both ports back, the starts the API lets go come one tick before the proxy's own attempt.
 */
function mayStillListen(): boolean {
  const { phase, attempts, nextRetryInMs } = proxyState;
  if (phase === 'starting') return true;
  if (phase !== 'retrying') return false;
  return nextRetryInMs === null || attempts < REFUSED_FROM_ATTEMPT || retryAt - Date.now() <= DUE_MS;
}

/** Resolves once the proxy listens, or once a start has nothing left to wait for (mayStillListen). */
export function endpointProxySettled(): Promise<void> {
  if (!mayStillListen()) return Promise.resolve();
  return new Promise(resolve => {
    const look = () => {
      if (mayStillListen()) return;
      waiters.delete(look);
      resolve();
    };
    waiters.add(look);
  });
}

/**
 * The proxy on its loopback port. A port held by another program is retried on the local API's schedule (port-retry.ts)
 * and only marked listening once the bind succeeds; an error other than EADDRINUSE fails at once. After the final
 * give-up the next call starts a fresh schedule. Two calls while starting or retrying share the one server and budget.
 */
export function startEndpointProxy(port: number, deps: ProxyDeps): http.Server {
  if (running && proxyState.phase !== 'failed' && proxyState.phase !== 'stopped') return running;
  if (retryTimer) {
    clearTimeout(retryTimer);
    retryTimer = null;
  }
  if (running) {
    const previous = running;
    running = null;
    previous.close();
    previous.closeAllConnections?.();
  }

  const delays = retryDelaysMs();
  const maxAttempts = delays.length + 1;
  const server = createEndpointProxy(deps);
  running = server;
  // A request may last an hour (a remote host may allow that); Node's defaults would cut it at 5 minutes.
  server.requestTimeout = 0;
  server.headersTimeout = 60_000;
  // In Node 22 and 24, not yet in the @types/node 20 this repo pins.
  (server as http.Server & { keepAliveTimeoutBuffer: number }).keepAliveTimeoutBuffer = KEEP_ALIVE_GRACE_MS;
  proxyState = {
    phase: 'starting',
    port,
    attempts: 0,
    maxAttempts,
    lastError: null,
    nextRetryInMs: null,
    listeningSince: null,
  };

  const fail = (err: NodeJS.ErrnoException) => {
    if (running !== server) return;
    console.error(`Endpoint proxy error on port ${port}: ${err.message}`);
    if (!server.listening) {
      setEndpointProxyState({ phase: 'failed', lastError: err.message, nextRetryInMs: null, listeningSince: null });
    }
  };

  const attemptBind = () => {
    if (running !== server) return;
    const attempts = proxyState.attempts + 1;
    setEndpointProxyState({
      phase: attempts === 1 ? 'starting' : 'retrying',
      attempts,
      nextRetryInMs: null,
    });
    try {
      server.listen(port, '127.0.0.1');
    } catch (err) {
      fail(err as NodeJS.ErrnoException);
    }
  };

  server.on('listening', () => {
    if (running !== server) return;
    setEndpointProxyState({
      phase: 'listening',
      lastError: null,
      nextRetryInMs: null,
      listeningSince: Date.now(),
    });
    const retried = proxyState.attempts > 1 ? ` after ${proxyState.attempts} attempts` : '';
    console.log(`Endpoint proxy on http://127.0.0.1:${port}/v1${retried}`);
  });

  server.on('error', (err: NodeJS.ErrnoException) => {
    if (running !== server) return;
    if (err.code !== 'EADDRINUSE') {
      fail(err);
      return;
    }
    if (proxyState.attempts >= proxyState.maxAttempts) {
      console.error(
        `Port ${port} is in use: the endpoint proxy gave up after ${proxyState.attempts} attempts. ` +
        'No endpoint agent starts until it listens.',
      );
      setEndpointProxyState({ phase: 'failed', lastError: err.message, nextRetryInMs: null, listeningSince: null });
      return;
    }
    const delay = delays[proxyState.attempts - 1];
    console.warn(
      `[endpoint-proxy] Port ${port} is in use (attempt ${proxyState.attempts}/${proxyState.maxAttempts}). ` +
      `Retrying in ${Math.round(delay / 1000)}s.`,
    );
    retryAt = Date.now() + delay;
    setEndpointProxyState({
      phase: 'retrying',
      lastError: err.message,
      nextRetryInMs: delay,
      listeningSince: null,
    });
    retryTimer = setTimeout(() => {
      retryTimer = null;
      attemptBind();
    }, delay);
    // A pending retry must never be the reason the app cannot quit.
    retryTimer.unref?.();
  });

  attemptBind();
  return server;
}

export function stopEndpointProxy(): void {
  if (retryTimer) {
    clearTimeout(retryTimer);
    retryTimer = null;
  }
  if (running) {
    const stopping = running;
    running = null;
    stopping.close();
    stopping.closeAllConnections();
  }
  setEndpointProxyState({
    phase: 'stopped',
    attempts: 0,
    lastError: null,
    nextRetryInMs: null,
    listeningSince: null,
  });
}

import { describe, it, expect, vi, beforeAll, afterAll, beforeEach } from 'vitest';
import * as fs from 'node:fs';
import * as http from 'node:http';
import * as os from 'node:os';
import * as path from 'node:path';
import type { AddressInfo } from 'node:net';
import { startFakeRelay, type FakeRelay } from '../../fixtures/fake-tars-relay';

/**
 * An answer of Hermes that starts and never finishes (BAC-1098, found by reading in the Audit of #1031): the gateway
 * sends its headers and a part of its body, then closes the connection, or keeps it open and says nothing more.
 *
 * How this can fail, written before the fix:
 * 1. A round of the relay never ends: every round after it is skipped, so what waits never goes and no reply of the
 *    user's is taken, until Tars is started again. Whatever route the answer was cut on: status, projects, replies, ack.
 * 2. A send never answers its caller (ask_user, a report), who waits for ever; or the send after it does not go.
 * 3. The same two when the connection stays open and silent: it must end at the request's own timeout, 10 s.
 * 4. Half a body is taken for an answer, instead of an error.
 *
 * The real relay and the real client over real HTTP on the loopback: a gateway in front of the plugin's stand-in, which
 * passes a request on, reads its whole answer, and hands back a part of it. Nothing here reaches a real Hermes.
 */

type Relay = typeof import('../../../electron/services/hermes-relay');
type Fault = 'cut' | 'silent';
let relay: Relay;
let fake: FakeRelay;
let gateway: http.Server;
let port = 0;
/** The next answer of this route is the faulty one; the ones after it are whole. */
let fault: { route: string; kind: Fault } | null = null;

const T0 = Date.UTC(2026, 11, 22, 8, 0, 0);
const PROJECT = '/Users/someone/projects/tars';
const PENDING = 'never ended';

/** What a promise came to, or PENDING once `ms` have passed. */
async function within<T>(promise: Promise<T>, ms: number): Promise<T | typeof PENDING> {
  let timer: NodeJS.Timeout | undefined;
  const late = new Promise<typeof PENDING>(resolve => { timer = setTimeout(() => resolve(PENDING), ms); });
  try { return await Promise.race([promise, late]); } finally { clearTimeout(timer); }
}

beforeAll(async () => {
  fake = await startFakeRelay();
  gateway = http.createServer((req, res) => {
    const onward = http.request({ host: '127.0.0.1', port: fake.port, path: req.url, method: req.method, headers: req.headers }, answer => {
      const chunks: Buffer[] = [];
      answer.on('data', c => chunks.push(c));
      answer.on('end', () => {
        const body = Buffer.concat(chunks);
        res.writeHead(answer.statusCode ?? 500, { 'content-type': 'application/json', 'content-length': String(body.length) });
        if (!fault || !(req.url ?? '').includes(`/tars-relay/${fault.route}`)) { res.end(body); return; }
        const { kind } = fault;
        fault = null;
        res.write(body.subarray(0, 3));
        // Late enough for the headers to have reached Tars: a connection cut before them is another case, already handled.
        if (kind === 'cut') setTimeout(() => res.destroy(), 100);
      });
    });
    // The stand-in drops the connection in its mode 'down': the gateway drops Tars's too, as one that is off does.
    onward.on('error', () => res.destroy());
    req.pipe(onward);
  });
  await new Promise<void>(resolve => gateway.listen(0, '127.0.0.1', () => resolve()));
  port = (gateway.address() as AddressInfo).port;
});

afterAll(async () => {
  relay?.stopHermesRelay();
  gateway.closeAllConnections();
  await new Promise<void>(resolve => gateway.close(() => resolve()));
  await fake.close();
});

beforeEach(async () => {
  relay?.stopHermesRelay();
  fs.rmSync(path.join(os.homedir(), '.tars-private'), { recursive: true, force: true });
  fault = null;
  fake.mode = 'ok';
  fake.sends.length = 0;
  fake.replies.length = 0;
  fake.acks.length = 0;
  fake.projects = [];
  vi.resetModules();
  const config = await import('../../../electron/services/hermes-config');
  config.writeHermesConnection({ mode: 'local', localPort: port, authMode: 'token', token: fake.token });
  relay = await import('../../../electron/services/hermes-relay');
  relay.setRelayProjects(() => ['tars']);
  relay.startHermesRelay({ pollMs: 0 });
});

/** A question already sent, its reply held by the plugin, and a report that waits: what a round has to do. */
async function somethingToDo(): Promise<{ taken: string[] }> {
  const taken: string[] = [];
  relay.onRelayReply('question', reply => { taken.push(reply.text); });
  const question = await relay.relaySend({ text: 'May I?', kind: 'question', ref: 'question:q-1', projectPath: PROJECT }, T0);
  fake.mode = 'down';
  await relay.relaySend({ text: 'the report that waits', kind: 'report', ref: 'report:r-1', projectPath: PROJECT }, T0);
  fake.mode = 'ok';
  fake.reply({ messageId: (question as { messageId: string }).messageId }, 'Oui');
  return { taken };
}

const textsSent = () => fake.sends.map(s => s.text);

// Room for two bounded waits of 3 s: on the old client the values say what never ended, not the test's own timeout.
describe('an answer cut after its headers', { timeout: 15_000 }, () => {
  it.each(['status', 'projects', 'replies', 'ack'])('1. on /%s: the round ends, and the next one sends what waits and takes the reply once', async (route) => {
    const { taken } = await somethingToDo();
    fault = { route, kind: 'cut' };

    const round = await within(relay.relayTick(T0 + 5_000).then(() => 'ended'), 3_000);
    await within(relay.relayTick(T0 + 10_000), 3_000);

    expect({ round, sent: textsSent(), taken, held: fake.replies.length, waiting: relay.relayStatus().waiting, state: relay.relayStatus().state })
      .toEqual({ round: 'ended', sent: ['May I?', 'the report that waits'], taken: ['Oui'], held: 0, waiting: 0, state: 'ready' });
  });

  it('2. on /send: its caller is answered that it waits, and the next send goes', async () => {
    fault = { route: 'send', kind: 'cut' };

    const first = await within(relay.relaySend({ text: 'first', kind: 'question', ref: 'question:q-1', projectPath: PROJECT }, T0), 3_000);
    const second = await within(relay.relaySend({ text: 'second', kind: 'question', ref: 'question:q-2', projectPath: PROJECT }, T0), 3_000);

    expect({ first, second }).toEqual({
      first: { state: 'queued', reason: expect.stringContaining('Hermes did not answer') },
      second: { state: 'sent', messageId: expect.any(String) },
    });
  });

  it('1. on /send of what waits: the round ends, and the rounds go on', async () => {
    const { taken } = await somethingToDo();
    fault = { route: 'send', kind: 'cut' };

    const round = await within(relay.relayTick(T0 + 5_000).then(() => 'ended'), 3_000);
    await within(relay.relayTick(T0 + 10_000), 3_000);
    // The plugin had taken it before the cut, and Tars cannot know: how many times the user got it is recorded, not judged.
    console.log(`[BAC-1098] the report cut on /send reached Telegram ${textsSent().filter(t => t === 'the report that waits').length} time(s)`);

    expect({ round, taken, waiting: relay.relayStatus().waiting }).toEqual({ round: 'ended', taken: ['Oui'], waiting: 0 });
  });

  it('4. is an error of the request, never half a body', async () => {
    const { hermesRequest } = await import('../../../electron/services/hermes-client');
    fault = { route: 'status', kind: 'cut' };

    const outcome = await within(
      hermesRequest(`http://127.0.0.1:${port}`, '/api/plugins/tars-relay/status', { token: fake.token }).then(a => `answered ${JSON.stringify(a.body)}`, () => 'refused'),
      3_000,
    );

    expect(outcome).toBe('refused');
  });
});

describe('an answer that stops in the middle of its body, the connection left open', { timeout: 25_000 }, () => {
  it('3. ends the round at the request\'s timeout, and the next one sends what waits and takes the reply', async () => {
    const { taken } = await somethingToDo();
    fault = { route: 'status', kind: 'silent' };

    const began = Date.now();
    const round = await within(relay.relayTick(T0 + 5_000).then(() => 'ended'), 14_000);
    console.log(`[BAC-1098] a silent answer: the round ${round} after ${Date.now() - began} ms`);
    await within(relay.relayTick(T0 + 20_000), 3_000);

    expect({ round, sent: textsSent(), taken }).toEqual({ round: 'ended', sent: ['May I?', 'the report that waits'], taken: ['Oui'] });
  });
});

/**
 * Tars's plugin for Kilo CLI (hooks/kilo/tars-kilo.js and its core, tars-kilo-core.mjs): what kilo's events become
 * on Tars's hook routes. Kilo (7.9.0, a fork of OpenCode) has no hooks: a plugin it loads receives every event of its
 * bus and a client of its own API (read in its bundle on 17/12: `event({event})`, `client.session.messages`,
 * its route for a permission's answer). The events replayed here are the shapes its bundle defines; the measure M1 records the
 * real ones (reports/kilo-full-plan.md).
 *
 * Written before the plugin. The ways it can fail:
 *  1. A kilo started outside Tars (no agent id or token in its environment) posts to Tars.
 *  2. A subagent's session (one with a parentID) registers itself as the agent's session, or drives its status.
 *  3. The agent's session is never registered: no post with `source` for a new session (startup) or for one kilo
 *     continues (resume, `kilo -s`), which has no session.created.
 *  4. A turn starts and Tars never hears it (no running post with UserPromptSubmit), or hears it without the prompt,
 *     which carries the id of the request it answers.
 *  5. A turn ends and Tars never hears it, or without its final answer, or with the answer of another turn, or with
 *     the text of a reasoning part.
 *  6. The turn's tokens are lost, counted twice across its messages, or include another turn's.
 *  7. A turn that failed reads as a rest; one the person interrupted reads as a failure.
 *  8. A permission kilo asks is answered by Tars with a reply kilo does not take, or answered twice; one Tars hands
 *     back (`ask`) is answered anyway instead of staying on kilo's card.
 *  9. A post or a read that fails throws into kilo.
 * 10. The answer is posted whole, past the 4000 bytes the other hooks post.
 * 11. A field of what kilo asks about that is not text (a number, a list, an object) goes as its JSON without its name
 *     in `json_fields`, or a field with no value goes at all: the permission route takes either for a question it
 *     does not hold whole, and hands it back to kilo's card (the contract of hooks-routes.ts askedFields, which the
 *     state mod of Claude Code keeps).
 * 12. Kilo installed with npm runs the plugin in the platform binary, a child of the `bin/kilo` Node wrapper that the
 *     terminal's shell started. Reporting the plugin's own pid makes Tars refuse the session as another CLI's
 *     (kilo-real-2, 20/12): the wrapper's pid is reported instead. A nested kilo under an agent's tool shell must
 *     still be refused, so the climb stops after one step and Tars still checks the reported pid's parent.
 * 13. Kilo 7.9.0's SDK reads a session's messages with `{ path: { id } }`, not a flat `{ sessionID }`: the flat call
 *     answers `{ error: { name: 'UnknownError' } }` without throwing, which the plugin read as an empty turn, so the
 *     answer and its tokens were lost (kilo-real-3, 20/12; measured by the probe on the VM). An error answer is no
 *     messages, never a crash, and the rest is still posted.
 * 14. The instance proof is remembered: a port that stops proving it is the same Tars still gets the token, or one
 *     failed proof silences the plugin for good even after Tars is up.
 * 15. `session.idle` with no turn in progress posts the previous turn's answer and tokens again, or a second idle
 *     posts the turn twice.
 * 16. A turn interrupted by the person (`MessageAbortedError`) leaves Tars on `running`: it posts no idle status.
 * And for an answer given in Tars, written before the code (read in kilo 7.9.0's own binary, 24/12: the client a plugin
 * gets has no `permission`; its raw client posts `/permission/{requestID}/reply`, whose `true` is a settled question and
 * `false` one still open; `permission.replied` says a question closed, and how):
 * 18. The answer is given in a form kilo does not have, or by another way for a no than for a yes: kilo's card stays.
 * 19. A reply that failed (an error returned, one thrown, a `false`, no event after it) is read as taken: Tars is not
 *     told, or the question is not asked again.
 * 20. Tars is told the question closed on the plugin's own reply, before kilo's event; or with another answer than the
 *     one kilo took; or not at all when the person answers on kilo's card.
 * 17. Windows detection misses Kilo's install folder, `%USERPROFILE%\.kilo\bin` (the curl installer's `~/.kilo/bin`).
 */
import { describe, it, expect, vi, beforeAll, afterAll, beforeEach } from 'vitest';
import * as crypto from 'node:crypto';
import * as http from 'node:http';
import { createTarsKilo, tarsSender } from '../../hooks/kilo/tars-kilo-core.mjs';
import { kiloCliPid } from '../../hooks/tars-hook-lib.mjs';

type Post = { route: string; body: Record<string, unknown> };

const ROOT = 'ses_0123456789abcdefABCDEFghij';
const CHILD = 'ses_zyxwvutsrqponmlkjihgfedcba';
const ENV = { CLAUDE_AGENT_ID: 'agent-1', CLAUDE_MGR_API_TOKEN: 'tok' };

type Reply = { url: string; path: { requestID: string }; body: { reply: string; message?: string } };
function harness(opts: {
  env?: Record<string, string>; messages?: unknown[]; answer?: (route: string, body: Record<string, unknown>) => unknown; failSend?: boolean;
  /** What kilo does with a reply: takes it and says so with its event (the default), or this. */
  onReply?: (r: Reply) => unknown;
} = {}) {
  const posts: Post[] = [];
  const replies: Reply[] = [];
  const client = {
    // Kilo 7.9.0's shape, measured on the VM (probe, 20/12): only `{ path: { id } }` returns the messages; a flat
    // `{ sessionID }` returns an error object instead of throwing.
    session: {
      messages: vi.fn(async (args?: { path?: { id?: string } }) => (
        args?.path?.id
          ? { data: opts.messages ?? [] }
          : { error: { name: 'UnknownError', data: { message: 'Unexpected server error. Check server logs for details.' } }, request: {}, response: {} }
      )),
    },
    // No `permission`, as in the real client: a plugin that reaches for it throws there too.
    _client: {
      post: vi.fn(async (r: Reply) => {
        if (r.url !== '/permission/{requestID}/reply' || !r.path?.requestID || !['once', 'always', 'reject'].includes(r.body?.reply)) return { error: { name: 'BadRequest' } };
        replies.push(r);
        if (opts.onReply) return opts.onReply(r);
        void ev('permission.replied', { sessionID: ROOT, requestID: r.path.requestID, reply: r.body.reply });
        return { data: true };
      }),
    },
  };
  const send = vi.fn(async (route: string, body: Record<string, unknown>) => {
    if (opts.failSend) throw new Error('down');
    posts.push({ route, body });
    return opts.answer?.(route, body) ?? { success: true };
  });
  const plugin = createTarsKilo({ client, env: opts.env ?? ENV, send, pid: 4242, pollMs: 1, takenMs: 30 });
  function ev(type: string, properties: Record<string, unknown>) { return plugin.event?.({ event: { id: 'e', type, properties } }); }
  return { plugin, posts, replies, client, ev };
}

const user = (id: string, text: string) => ({ info: { id, role: 'user', sessionID: ROOT }, parts: [{ type: 'text', text }] });
const assistant = (id: string, parts: unknown[], over: Record<string, unknown> = {}) => ({
  info: { id, role: 'assistant', sessionID: ROOT, providerID: 'tars-endpoint', modelID: 'm1', cost: 0,
    tokens: { input: 100, output: 20, reasoning: 5, cache: { read: 7, write: 3 } }, finish: 'stop', ...over },
  parts,
});

describe('the plugin outside Tars (1)', () => {
  it('posts nothing without the agent\'s id and token', async () => {
    const { plugin, posts, ev } = harness({ env: {} });
    expect(Object.keys(plugin)).toEqual([]);
    await ev('session.created', { info: { id: ROOT } });
    expect(posts).toEqual([]);
  });
});

describe('the agent\'s session (2, 3)', () => {
  it('a new session registers as startup, with kilo\'s pid', async () => {
    const { posts, ev } = harness();
    await ev('session.created', { info: { id: ROOT } });
    expect(posts).toEqual([{ route: '/api/hooks/status', body: expect.objectContaining({ agent_id: 'agent-1', session_id: ROOT, source: 'startup', cli_pid: '4242' }) }]);
  });

  it('a session kilo continues registers as resume at its first event', async () => {
    const { posts, ev } = harness();
    await ev('session.status', { sessionID: ROOT, status: { type: 'busy' } });
    expect(posts[0]).toEqual({ route: '/api/hooks/status', body: expect.objectContaining({ session_id: ROOT, source: 'resume' }) });
  });

  it('a subagent\'s session neither registers nor drives the status', async () => {
    const { posts, ev } = harness();
    await ev('session.created', { info: { id: ROOT } });
    await ev('session.created', { info: { id: CHILD, parentID: ROOT } });
    await ev('session.status', { sessionID: CHILD, status: { type: 'busy' } });
    await ev('session.idle', { sessionID: CHILD });
    expect(posts.map((p) => p.body.session_id)).toEqual([ROOT]);
  });

  it('a second new session in the same terminal registers as clear', async () => {
    const { posts, ev } = harness();
    await ev('session.created', { info: { id: ROOT } });
    await ev('session.created', { info: { id: 'ses_aaaaaaaaaaaaaaaaaaaaaaaaaa' } });
    expect(posts.map((p) => p.body.source)).toEqual(['startup', 'clear']);
  });
});

describe('a turn (4, 5, 6, 10)', () => {
  it('its start is a running post with UserPromptSubmit and the prompt', async () => {
    const { posts, ev } = harness({ messages: [user('m1', 'do the thing [t-1a2b3c4d]')] });
    await ev('session.created', { info: { id: ROOT } });
    await ev('session.status', { sessionID: ROOT, status: { type: 'busy' } });
    expect(posts[1]).toEqual({ route: '/api/hooks/status', body: expect.objectContaining({ session_id: ROOT, status: 'running', event: 'UserPromptSubmit', current_task: 'do the thing [t-1a2b3c4d]' }) });
  });

  it('a second busy in the same turn is not a second start', async () => {
    const { posts, ev } = harness({ messages: [user('m1', 'x')] });
    await ev('session.created', { info: { id: ROOT } });
    await ev('session.status', { sessionID: ROOT, status: { type: 'busy' } });
    await ev('session.status', { sessionID: ROOT, status: { type: 'busy' } });
    expect(posts.filter((p) => p.body.event === 'UserPromptSubmit')).toHaveLength(1);
  });

  it('its end posts the last answer of this turn, its tokens, then the rest', async () => {
    const messages = [
      user('m1', 'old'), assistant('a1', [{ type: 'text', text: 'old answer' }]),
      user('m2', 'new'),
      assistant('a2', [{ type: 'reasoning', text: 'thinking' }, { type: 'tool', tool: 'bash' }]),
      assistant('a3', [{ type: 'reasoning', text: 'more thinking' }, { type: 'text', text: 'the answer' }]),
    ];
    const { posts, ev } = harness({ messages });
    await ev('session.created', { info: { id: ROOT } });
    await ev('session.status', { sessionID: ROOT, status: { type: 'busy' } });
    await ev('session.idle', { sessionID: ROOT });
    const routes = posts.map((p) => p.route);
    expect(routes.slice(2)).toEqual(['/api/hooks/output', '/api/hooks/turn-usage', '/api/hooks/status']);
    expect(posts[2].body.output).toBe('the answer');
    // Two messages of this turn, never the first turn's: 200 in, 50 out (output and reasoning), 14 read, 6 written.
    expect(posts[3].body.usage).toEqual({ model: 'm1', input_tokens: 200, output_tokens: 50, cache_read_input_tokens: 14, cache_creation_input_tokens: 6 });
    expect(posts[4].body).toEqual(expect.objectContaining({ session_id: ROOT, status: 'idle', event: 'Stop' }));
  });

  it('cuts the answer at 4000 bytes', async () => {
    const { posts, ev } = harness({ messages: [user('m1', 'x'), assistant('a1', [{ type: 'text', text: 'é'.repeat(3000) }])] });
    await ev('session.created', { info: { id: ROOT } });
    await ev('session.status', { sessionID: ROOT, status: { type: 'busy' } });
    await ev('session.idle', { sessionID: ROOT });
    const out = posts.find((p) => p.route === '/api/hooks/output')!.body.output as string;
    expect(Buffer.byteLength(out, 'utf8')).toBeLessThanOrEqual(4000);
  });

  it('reads the turn with the path parameter Kilo 7.9.0 takes, and posts its answer and tokens (13)', async () => {
    const messages = [user('m1', 'x'), assistant('a1', [{ type: 'text', text: 'the answer' }])];
    const { posts, client, ev } = harness({ messages });
    await ev('session.created', { info: { id: ROOT } });
    await ev('session.status', { sessionID: ROOT, status: { type: 'busy' } });
    await ev('session.idle', { sessionID: ROOT });
    expect(client.session.messages).toHaveBeenCalledWith({ path: { id: ROOT } });
    expect(posts.find((p) => p.route === '/api/hooks/output')?.body.output).toBe('the answer');
    expect(posts.find((p) => p.route === '/api/hooks/turn-usage')?.body.usage).toEqual(expect.objectContaining({ model: 'm1' }));
  });

  it('an SDK error answer reads as no messages: no output, no crash, and still the rest (13)', async () => {
    const { posts, client, ev } = harness({ messages: [user('m1', 'x'), assistant('a1', [{ type: 'text', text: 'the answer' }])] });
    client.session.messages.mockResolvedValue({ error: { name: 'UnknownError' }, request: {}, response: {} });
    await ev('session.created', { info: { id: ROOT } });
    await ev('session.status', { sessionID: ROOT, status: { type: 'busy' } });
    await ev('session.idle', { sessionID: ROOT });
    expect(posts.find((p) => p.route === '/api/hooks/output')).toBeUndefined();
    expect(posts.at(-1)!.body).toEqual(expect.objectContaining({ status: 'idle', event: 'Stop' }));
  });

  it('a turn with no answer text posts no output, and still its rest', async () => {
    const { posts, ev } = harness({ messages: [user('m1', 'x'), assistant('a1', [{ type: 'tool', tool: 'bash' }])] });
    await ev('session.created', { info: { id: ROOT } });
    await ev('session.status', { sessionID: ROOT, status: { type: 'busy' } });
    await ev('session.idle', { sessionID: ROOT });
    expect(posts.map((p) => p.route)).not.toContain('/api/hooks/output');
    expect(posts.at(-1)!.body.status).toBe('idle');
  });
});

describe('events without a turn, and an interruption (15, 16)', () => {
  it('ignores session.idle when no turn is in progress', async () => {
    const messages = [user('m1', 'old'), assistant('a1', [{ type: 'text', text: 'old answer' }])];
    const { posts, ev } = harness({ messages });
    await ev('session.created', { info: { id: ROOT } });
    await ev('session.idle', { sessionID: ROOT });
    expect(posts.map((p) => p.route)).toEqual(['/api/hooks/status']);
    expect(posts[0].body).toEqual(expect.objectContaining({ status: 'idle', source: 'startup' }));
  });

  it('ignores a second session.idle after the turn already ended', async () => {
    const messages = [user('m1', 'x'), assistant('a1', [{ type: 'text', text: 'the answer' }])];
    const { posts, ev } = harness({ messages });
    await ev('session.created', { info: { id: ROOT } });
    await ev('session.status', { sessionID: ROOT, status: { type: 'busy' } });
    await ev('session.idle', { sessionID: ROOT });
    const afterTurn = posts.length;
    await ev('session.idle', { sessionID: ROOT });
    expect(posts).toHaveLength(afterTurn);
  });

  it('an interruption by the person puts the status back to idle, not error', async () => {
    const { posts, ev } = harness();
    await ev('session.created', { info: { id: ROOT } });
    await ev('session.status', { sessionID: ROOT, status: { type: 'busy' } });
    await ev('session.error', { sessionID: ROOT, error: { name: 'MessageAbortedError', data: { message: 'Aborted' } } });
    expect(posts.filter((p) => p.body.status === 'error')).toEqual([]);
    expect(posts.at(-1)!.body).toEqual(expect.objectContaining({ session_id: ROOT, status: 'idle', event: 'Stop', hook: 'Stop' }));
  });
});

describe('a turn that did not end well (7)', () => {
  it('a failure kilo reports is an error with its message', async () => {
    const { posts, ev } = harness();
    await ev('session.created', { info: { id: ROOT } });
    await ev('session.error', { sessionID: ROOT, error: { name: 'APIError', data: { message: 'quota exceeded' } } });
    expect(posts.at(-1)!.body).toEqual(expect.objectContaining({ status: 'error', error_message: 'quota exceeded', error_kind: 'APIError' }));
  });

  it('an interruption by the person is a rest, not a failure', async () => {
    const { posts, ev } = harness();
    await ev('session.created', { info: { id: ROOT } });
    await ev('session.error', { sessionID: ROOT, error: { name: 'MessageAbortedError', data: { message: 'Aborted' } } });
    expect(posts.filter((p) => p.body.status === 'error')).toEqual([]);
  });
});

describe('a permission (8)', () => {
  const asked = { id: 'per_1', sessionID: ROOT, permission: 'bash', patterns: ['echo hi'], metadata: { command: 'echo hi' }, always: ['echo *'] };

  it('Tars\'s allow is kilo\'s once; its deny is reject, with the reason the model reads', async () => {
    for (const [decision, reply] of [['allow', 'once'], ['deny', 'reject']] as const) {
      const { replies, ev } = harness({ answer: (route) => (route === '/api/hooks/permission' ? { decision, reason: 'because' } : { success: true }) });
      await ev('session.created', { info: { id: ROOT } });
      await ev('permission.asked', asked);
      expect(replies, decision).toEqual([expect.objectContaining({ path: { requestID: 'per_1' }, body: { reply, ...(reply === 'reject' ? { message: 'because' } : {}) } })]);
    }
  });

  const told = (posts: Post[]) => posts.filter((p) => p.route === '/api/hooks/permission-taken').map((p) => p.body);
  /** Tars answers `decision` at the first ask, then holds the question. */
  const once = (decision: string) => { let n = 0; return (route: string) => (route === '/api/hooks/permission' ? (n++ ? { decision: 'ask' } : { decision }) : { success: true }); };

  it('Tars hears that a question closed from kilo\'s own event, with what kilo took (18, 20)', async () => {
    for (const decision of ['allow', 'deny']) {
      const { posts, ev } = harness({ answer: once(decision) });
      await ev('session.created', { info: { id: ROOT } });
      await ev('permission.asked', asked);
      expect(told(posts), decision).toEqual([expect.objectContaining({ session_id: ROOT, tool_use_id: 'per_1', decision })]);
    }
  });

  it('a reply kilo did not take is told to Tars with why, and the question asked again (19)', async () => {
    const failures: Array<[string, () => unknown, RegExp]> = [
      ['an error returned', () => ({ error: { name: 'PermissionNotFoundError' } }), /PermissionNotFoundError/],
      ['an error thrown', () => { throw new Error('socket closed'); }, /socket closed/],
      ['still open', () => ({ data: false }), /refused/],
      ['no event', () => ({ data: true }), /did not say/],
      ['no answer', () => new Promise(() => {}), /did not say/],
    ];
    for (const [name, onReply, why] of failures) {
      const { posts, ev } = harness({ answer: once('deny'), onReply });
      await ev('session.created', { info: { id: ROOT } });
      await ev('permission.asked', asked);
      expect(told(posts), name).toEqual([{ agent_id: 'agent-1', session_id: ROOT, tool_use_id: 'per_1', not_taken: expect.stringMatching(why) }]);
      const routes = posts.map((p) => p.route);
      expect(routes.lastIndexOf('/api/hooks/permission'), name).toBeGreaterThan(routes.indexOf('/api/hooks/permission-taken'));
    }
  });

  it('an answer on kilo\'s own card is told too, and one of a question Tars handed back is not (20)', async () => {
    const waiting = harness({ answer: (route) => (route === '/api/hooks/permission' ? { decision: 'pending' } : { success: true }) });
    await waiting.ev('session.created', { info: { id: ROOT } });
    const pending = waiting.ev('permission.asked', asked);
    await waiting.ev('permission.replied', { sessionID: ROOT, requestID: 'per_1', reply: 'always' });
    await pending;
    expect(told(waiting.posts)).toEqual([expect.objectContaining({ tool_use_id: 'per_1', decision: 'allow' })]);
    expect(waiting.replies).toEqual([]);

    const back = harness({ answer: (route) => (route === '/api/hooks/permission' ? { decision: 'ask' } : { success: true }) });
    await back.ev('session.created', { info: { id: ROOT } });
    await back.ev('permission.asked', asked);
    await back.ev('permission.replied', { sessionID: ROOT, requestID: 'per_1', reply: 'once' });
    expect(told(back.posts)).toEqual([]);
  });

  it('the question says that its answer is confirmed (20)', async () => {
    const { posts, ev } = harness({ answer: () => ({ decision: 'ask' }) });
    await ev('session.created', { info: { id: ROOT } });
    await ev('permission.asked', asked);
    expect(posts.find((p) => p.route === '/api/hooks/permission')!.body.confirms).toBe(true);
  });

  it('asks again while Tars says pending, then applies the answer once', async () => {
    let n = 0;
    const { posts, replies, ev } = harness({ answer: (route) => (route === '/api/hooks/permission' ? (++n < 3 ? { decision: 'pending' } : { decision: 'allow' }) : { success: true }) });
    await ev('session.created', { info: { id: ROOT } });
    await ev('permission.asked', asked);
    expect(posts.filter((p) => p.route === '/api/hooks/permission')).toHaveLength(3);
    expect(replies).toHaveLength(1);
  });

  it('ask leaves kilo\'s card, and the agent waits on it', async () => {
    const { posts, replies, ev } = harness({ answer: (route) => (route === '/api/hooks/permission' ? { decision: 'ask' } : { success: true }) });
    await ev('session.created', { info: { id: ROOT } });
    await ev('permission.asked', asked);
    expect(replies).toEqual([]);
    expect(posts.at(-1)!.body).toEqual(expect.objectContaining({ status: 'waiting', waiting_reason: 'permission' }));
  });

  it('the question goes with the session, kilo\'s request id, the permission and what it asks', async () => {
    const { posts, ev } = harness({ answer: () => ({ decision: 'ask' }) });
    await ev('session.created', { info: { id: ROOT } });
    await ev('permission.asked', asked);
    const q = posts.find((p) => p.route === '/api/hooks/permission')!.body;
    expect(q).toEqual(expect.objectContaining({ session_id: ROOT, tool_use_id: 'per_1', tool: 'bash' }));
    expect(q.input).toEqual(expect.objectContaining({ command: 'echo hi', patterns: 'echo hi' }));
    expect(q.json_fields, 'a question all in text names no json field').toBeUndefined();
  });

  it('a field that is not text goes as its JSON, named in json_fields; a field with no value is left out (11)', async () => {
    const { posts, ev } = harness({ answer: () => ({ decision: 'ask' }) });
    await ev('session.created', { info: { id: ROOT } });
    await ev('permission.asked', { ...asked, metadata: { command: 'ls', timeout: 5, files: ['a', 'b'], none: undefined, opts: { x: null } } });
    const q = posts.find((p) => p.route === '/api/hooks/permission')!.body;
    expect(q.input).toEqual({ patterns: 'echo hi', command: 'ls', timeout: '5', files: '["a","b"]', opts: '{"x":null}' });
    expect(q.json_fields).toEqual(['files', 'opts', 'timeout']);
  });

  it('a permission answered meanwhile in kilo (its card, or --auto) is not answered again', async () => {
    let release: () => void = () => {};
    const gate = new Promise<void>((r) => { release = r; });
    let first = true;
    const { replies, ev } = harness({ answer: (route) => {
      if (route !== '/api/hooks/permission') return { success: true };
      if (first) { first = false; return gate.then(() => ({ decision: 'pending' })); }
      return { decision: 'allow' };
    } });
    await ev('session.created', { info: { id: ROOT } });
    const pending = ev('permission.asked', asked);
    await ev('permission.replied', { sessionID: ROOT, requestID: 'per_1', reply: 'once' });
    release();
    await pending;
    expect(replies).toEqual([]);
  });
});

describe('failures around it (9)', () => {
  it('a post that fails throws nothing into kilo', async () => {
    const { ev } = harness({ failSend: true });
    await expect(ev('session.created', { info: { id: ROOT } })).resolves.toBeUndefined();
    await expect(ev('session.idle', { sessionID: ROOT })).resolves.toBeUndefined();
  });

  it('a read of the messages that fails still posts the rest', async () => {
    const { posts, client, ev } = harness();
    client.session.messages.mockRejectedValueOnce(new Error('gone'));
    await ev('session.created', { info: { id: ROOT } });
    await ev('session.status', { sessionID: ROOT, status: { type: 'busy' } });
    await ev('session.idle', { sessionID: ROOT });
    expect(posts.at(-1)!.body.status).toBe('idle');
  });
});

describe('the instance proof before a post (14)', () => {
  const INSTANCE = 'kilo-instance-for-the-proof';
  let server: http.Server;
  let baseUrl = '';
  let proves = true;
  let healthCalls = 0;
  const posts: { route: string; auth?: string; pid?: string }[] = [];

  beforeAll(async () => {
    server = http.createServer((req, res) => {
      req.resume();
      req.on('end', () => {
        const url = new URL(req.url ?? '/', 'http://x');
        res.setHeader('content-type', 'application/json');
        if (url.pathname === '/api/health') {
          healthCalls += 1;
          const challenge = url.searchParams.get('challenge') ?? '';
          const proof = crypto.createHash('sha256').update(`${INSTANCE}:${challenge}`).digest('hex');
          res.end(JSON.stringify(proves ? { ok: true, proof } : { ok: true, proof: 'not-tars' }));
          return;
        }
        posts.push({ route: url.pathname, auth: req.headers.authorization, pid: req.headers['x-tars-cli-pid'] as string | undefined });
        res.end('{"success":true}');
      });
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
    baseUrl = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  });

  afterAll(async () => {
    await new Promise<void>((resolve) => { server.close(() => resolve()); });
  });

  beforeEach(() => {
    proves = true;
    healthCalls = 0;
    posts.length = 0;
  });

  const env = () => ({ CLAUDE_AGENT_ID: 'agent-1', CLAUDE_MGR_API_TOKEN: 'tok-kilo', TARS_INSTANCE_ID: INSTANCE, CLAUDE_MGR_API_URL: baseUrl });

  it('does not send the token to a port that stops proving it is the same Tars', async () => {
    const send = tarsSender(env(), 4242);
    await send('/api/hooks/status', { session_id: ROOT, status: 'running' });
    expect(posts).toEqual([expect.objectContaining({ route: '/api/hooks/status', auth: 'Bearer tok-kilo', pid: '4242' })]);
    proves = false;
    const answer = await send('/api/hooks/status', { session_id: ROOT, status: 'idle' });
    expect(answer).toBeNull();
    expect(posts, 'the token must not go to a port that did not prove itself').toHaveLength(1);
    expect(healthCalls).toBe(2);
  });

  it('posts again once Tars proves itself after an earlier failure', async () => {
    proves = false;
    const send = tarsSender(env(), 4242);
    expect(await send('/api/hooks/status', { session_id: ROOT, status: 'running' })).toBeNull();
    expect(posts).toEqual([]);
    proves = true;
    await send('/api/hooks/status', { session_id: ROOT, status: 'running' });
    expect(posts).toHaveLength(1);
    expect(posts[0]).toEqual(expect.objectContaining({ route: '/api/hooks/status', auth: 'Bearer tok-kilo' }));
  });
});

describe('the pid Tars checks against the terminal (12)', () => {
  type Proc = { parent: string; words: string[] };
  const tree = (entries: Record<string, Proc>) => (pid: string) => entries[pid];

  it('an npm wrapper is reported in place of the platform binary it spawned', () => {
    const read = tree({
      '102130': { parent: '102106', words: ['node', '/home/agent/.npm-global/bin/kilo', '--model', 'm'] },
      '102106': { parent: '1', words: ['/bin/bash', '-l'] },
    });
    expect(kiloCliPid(102147, 102130, 'linux', read)).toBe('102130');
  });

  it('a native binary directly under the terminal shell keeps its own pid', () => {
    const read = tree({
      '102106': { parent: '1', words: ['/bin/bash', '-l'] },
    });
    expect(kiloCliPid(102147, 102106, 'linux', read)).toBe('102147');
  });

  it('a nested kilo reports its wrapper, whose parent is the tool shell, not the terminal', () => {
    const read = tree({
      '130': { parent: '120', words: ['node', '/home/agent/.npm-global/bin/kilo'] },
      '120': { parent: '111', words: ['/bin/bash', '-c', 'kilo --auto'] },
      '111': { parent: '110', words: ['/home/agent/.npm-global/bin/kilo'] },
      '110': { parent: '100', words: ['node', '/home/agent/.npm-global/bin/kilo'] },
    });
    expect(kiloCliPid(131, 130, 'linux', read)).toBe('130');
    expect(read('130')?.parent).toBe('120');
  });

  it('unreadable process info or Windows keeps the plugin pid', () => {
    expect(kiloCliPid(4242, 4241, 'linux', () => undefined)).toBe('4242');
    expect(kiloCliPid(4242, 4241, 'win32', () => ({ parent: '1', words: ['node', 'kilo'] }))).toBe('4242');
  });
});

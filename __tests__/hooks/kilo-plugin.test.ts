/**
 * Tars's plugin for Kilo CLI (hooks/kilo/tars-kilo.js and its core, tars-kilo-core.mjs): what kilo's events become
 * on Tars's hook routes. Kilo (7.9.0, a fork of OpenCode) has no hooks: a plugin it loads receives every event of its
 * bus and a client of its own API (read in its bundle on 17/12: `event({event})`, `client.session.messages`,
 * `client.permission.reply`). The events replayed here are the shapes its bundle defines; the measure M1 records the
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
 */
import { describe, it, expect, vi } from 'vitest';
import { createTarsKilo } from '../../hooks/kilo/tars-kilo-core.mjs';
import { kiloCliPid } from '../../hooks/tars-hook-lib.mjs';

type Post = { route: string; body: Record<string, unknown> };

const ROOT = 'ses_0123456789abcdefABCDEFghij';
const CHILD = 'ses_zyxwvutsrqponmlkjihgfedcba';
const ENV = { CLAUDE_AGENT_ID: 'agent-1', CLAUDE_MGR_API_TOKEN: 'tok' };

function harness(opts: { env?: Record<string, string>; messages?: unknown[]; answer?: (route: string) => unknown; failSend?: boolean } = {}) {
  const posts: Post[] = [];
  const replies: unknown[] = [];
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
    permission: { reply: vi.fn(async (r: unknown) => { replies.push(r); return { data: true }; }) },
  };
  const send = vi.fn(async (route: string, body: Record<string, unknown>) => {
    if (opts.failSend) throw new Error('down');
    posts.push({ route, body });
    return opts.answer?.(route) ?? { success: true };
  });
  const plugin = createTarsKilo({ client, env: opts.env ?? ENV, send, pid: 4242, pollMs: 1 });
  const ev = (type: string, properties: Record<string, unknown>) => plugin.event?.({ event: { id: 'e', type, properties } });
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
    client.session.messages.mockResolvedValueOnce({ error: { name: 'UnknownError' }, request: {}, response: {} });
    await ev('session.created', { info: { id: ROOT } });
    await ev('session.idle', { sessionID: ROOT });
    expect(posts.find((p) => p.route === '/api/hooks/output')).toBeUndefined();
    expect(posts.at(-1)!.body).toEqual(expect.objectContaining({ status: 'idle', event: 'Stop' }));
  });

  it('a turn with no answer text posts no output, and still its rest', async () => {
    const { posts, ev } = harness({ messages: [user('m1', 'x'), assistant('a1', [{ type: 'tool', tool: 'bash' }])] });
    await ev('session.created', { info: { id: ROOT } });
    await ev('session.idle', { sessionID: ROOT });
    expect(posts.map((p) => p.route)).not.toContain('/api/hooks/output');
    expect(posts.at(-1)!.body.status).toBe('idle');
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
      expect(replies, decision).toEqual([expect.objectContaining({ requestID: 'per_1', reply, ...(reply === 'reject' ? { message: 'because' } : {}) })]);
    }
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
    await ev('session.idle', { sessionID: ROOT });
    expect(posts.at(-1)!.body.status).toBe('idle');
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

// Tars's plugin for Kilo CLI, its core (2.1.2). Kilo (7.9.0, a fork of OpenCode) has no hooks: a plugin it loads gets
// every event of its bus and a client of its own API (read in its bundle on 17/12). This turns the events of the
// agent's own session into the posts Tars's hooks make (/api/hooks/*), and answers kilo's permission questions with
// Tars's decision, through kilo's API: nothing is typed into its terminal. tars-kilo.js is the plugin kilo loads; it
// exports one function, since kilo starts every function a plugin module exports.

import { askFirst } from '../ask-first.mjs';
import { apiUrl, bearer, curl, headBytes, tarsProvesInstance } from '../tars-hook-lib.mjs';

/** What the other hooks post of an answer (hooks/on-stop.sh). */
const ANSWER_BYTES = 4000;
/** How long one permission question is asked of Tars, at most, across its `pending` answers. */
const PERMISSION_ASK_MS = 70 * 60_000;
/** How long kilo has to say it took an answer: Tars waits 10 s for it (electron/services/permission-asks.ts CONFIRM_MS). */
const TAKEN_MS = 5000;

/**
 * The plugin's hooks for one kilo process. `send(route, body)` posts to Tars and resolves with its JSON answer, or
 * null; `pid` is kilo's, which Tars checks is its terminal's CLI.
 */
export function createTarsKilo({ client, env, send, pid, pollMs = 1000, takenMs = TAKEN_MS }) {
  const agentId = env.CLAUDE_AGENT_ID;
  if (!agentId || !env.CLAUDE_MGR_API_TOKEN) return {};

  const post = async (route, body) => {
    try {
      return await send(route, { agent_id: agentId, ...body });
    } catch {
      return null;
    }
  };
  /** Sessions of kilo's subagents (a parentID): never the agent's. */
  const children = new Set();
  /** Sessions this process created, as opposed to one it continues. */
  const created = new Set();
  let root = null;
  let busy = false;
  /** Permission questions kilo answered meanwhile (its card, or --auto in its TUI): never answered again. */
  const answered = new Set();
  /** Permission questions Tars holds: it is told how each one closed. */
  const asked = new Set();
  /** The answers given to kilo, each until its question closes. */
  const closing = new Map();

  async function register(id, source) {
    root = id;
    busy = false;
    await post('/api/hooks/status', { session_id: id, status: 'idle', source, hook: 'SessionStart', cli_pid: String(pid) });
  }

  /** Kilo 7.9.0's SDK takes the session id in `path` and answers `{ data }`; a flat `{ sessionID }` answers
   *  `{ error }` without throwing (measured on the VM, 20/12). */
  async function messagesOf(id) {
    try {
      const r = await client.session.messages({ path: { id } });
      const list = r?.data ?? r;
      return Array.isArray(list) ? list : [];
    } catch {
      return [];
    }
  }

  const textOf = (message) => (message?.parts ?? [])
    .filter((p) => p?.type === 'text' && typeof p.text === 'string' && !p.synthetic)
    .map((p) => p.text)
    .join('\n')
    .trim();

  /** The messages of the last turn: what follows its user message. */
  function lastTurn(messages) {
    let i = messages.length - 1;
    while (i >= 0 && messages[i]?.info?.role !== 'user') i -= 1;
    return { prompt: i >= 0 ? messages[i] : undefined, replies: messages.slice(i + 1).filter((m) => m?.info?.role === 'assistant') };
  }

  const count = (v) => (Number.isInteger(v) && v >= 0 ? v : 0);

  async function turnEnded(id) {
    // An idle without a turn in progress (a resumed session, a second idle) carries no answer of this turn: posting
    // it would replay the previous turn's output and tokens.
    if (!busy) return;
    busy = false;
    const { replies } = lastTurn(await messagesOf(id));
    const answer = textOf([...replies].reverse().find((m) => textOf(m)));
    if (answer) await post('/api/hooks/output', { session_id: id, output: headBytes(answer, ANSWER_BYTES) });
    const last = replies.at(-1)?.info;
    if (last?.modelID) {
      const sum = { input: 0, output: 0, read: 0, write: 0 };
      for (const m of replies) {
        const t = m.info?.tokens ?? {};
        sum.input += count(t.input);
        sum.output += count(t.output) + count(t.reasoning);
        sum.read += count(t.cache?.read);
        sum.write += count(t.cache?.write);
      }
      await post('/api/hooks/turn-usage', {
        session_id: id,
        usage: { model: last.modelID, input_tokens: sum.input, output_tokens: sum.output, cache_read_input_tokens: sum.read, cache_creation_input_tokens: sum.write },
      });
    }
    await post('/api/hooks/status', { session_id: id, status: 'idle', event: 'Stop', hook: 'Stop' });
  }

  async function turnStarted(id) {
    if (busy) return;
    busy = true;
    const prompt = textOf(lastTurn(await messagesOf(id)).prompt);
    await post('/api/hooks/status', { session_id: id, status: 'running', event: 'UserPromptSubmit', hook: 'UserPromptSubmit', ...(prompt ? { current_task: prompt } : {}) });
  }

  /**
   * Gives Tars's answer to kilo: undefined once kilo's own event said the question closed, else why it did not. The
   * client a plugin gets has no call for this route, the one that takes a refusal's reason; its raw client posts it
   * (read in kilo 7.9.0's binary, 24/12). An error comes back as `error`, a question still open as `false`.
   */
  async function giveToKilo(p, decision, reason) {
    let late;
    const closed = Promise.race([
      new Promise((r) => { closing.set(p.id, r); }),
      new Promise((r) => { late = setTimeout(r, takenMs, 'Kilo did not say that it took the answer'); }),
    ]);
    const reply = async () => {
      const r = await client._client.post({
        url: '/permission/{requestID}/reply',
        path: { requestID: p.id },
        body: decision === 'allow' ? { reply: 'once' } : { reply: 'reject', ...(reason ? { message: String(reason) } : {}) },
        headers: { 'Content-Type': 'application/json' },
      });
      if (r?.error) return `Kilo answered with an error: ${r.error.name ?? ''} ${r.error.message ?? r.error.data?.message ?? ''}`.trim();
      return r?.data === false ? 'Kilo refused the answer and still asks' : closed;
    };
    try {
      return await Promise.race([closed, reply()]);
    } catch (err) {
      return `Kilo could not be given the answer: ${err?.message ?? err}`;
    } finally {
      clearTimeout(late);
      closing.delete(p.id);
    }
  }

  async function permissionAsked(id, p) {
    // Every field as text, one that is not text as its JSON, named in json_fields; one with no value left out: the
    // route takes anything else for a question it does not hold whole, and hands it back (hooks-routes.ts askedFields).
    const fields = { patterns: (p.patterns ?? []).join('\n') };
    const json = [];
    for (const [k, v] of Object.entries(p.metadata ?? {})) {
      if (typeof v === 'string') { fields[k] = v; continue; }
      const text = JSON.stringify(v);
      if (text === undefined) continue;
      fields[k] = text;
      json.push(k);
    }
    const question = {
      session_id: id, tool: String(p.permission ?? ''), tool_use_id: String(p.id ?? ''), input: fields,
      ...(json.length ? { json_fields: json.sort() } : {}),
      confirms: true,
    };
    asked.add(p.id);
    const until = Date.now() + PERMISSION_ASK_MS;
    while (Date.now() < until) {
      const answer = await post('/api/hooks/permission', question);
      if (answered.has(p.id)) return;
      const decision = answer?.decision;
      if (decision === 'pending') {
        await new Promise((r) => setTimeout(r, pollMs));
        if (answered.has(p.id)) return;
        continue;
      }
      if (decision === 'allow' || decision === 'deny') {
        const why = await giveToKilo(p, decision, answer.reason);
        if (why === undefined || answered.has(p.id)) return;
        // Kilo still asks: Tars says so to whoever answered, and goes on holding the question.
        await post('/api/hooks/permission-taken', { session_id: id, tool_use_id: question.tool_use_id, not_taken: why.slice(0, 300) });
        await new Promise((r) => setTimeout(r, pollMs));
        if (answered.has(p.id)) return;
        continue;
      }
      // `ask`, or no Tars: kilo's own card, and the agent waits on it.
      asked.delete(p.id);
      await post('/api/hooks/status', { session_id: id, status: 'waiting', waiting_reason: 'permission', tool_name: question.tool, tool_input: fields });
      return;
    }
  }

  return {
    /** The rules of its terminal, over those an agent of the configuration has: kilo lays KILO_PERMISSION before them. */
    config: async (config) => {
      let rules;
      try { rules = JSON.parse(env.KILO_PERMISSION ?? ''); } catch { return; }
      askFirst(config, rules);
    },
    event: async ({ event }) => {
      try {
        const p = event?.properties ?? {};
        const info = p.info;
        if (info?.parentID && info.id) children.add(info.id);
        if (event.type === 'session.created') {
          if (!info?.id || info.parentID) return;
          created.add(info.id);
          if (info.id !== root) await register(info.id, root ? 'clear' : 'startup');
          return;
        }
        const id = p.sessionID ?? info?.sessionID ?? p.part?.sessionID;
        if (event.type === 'permission.replied') {
          // The one word that a question closed, whoever answered it: Tars closes its own on this, never on its answer.
          if (!p.requestID) return;
          answered.add(p.requestID);
          closing.get(p.requestID)?.();
          if (asked.delete(p.requestID)) {
            await post('/api/hooks/permission-taken', { session_id: id, tool_use_id: p.requestID, decision: p.reply === 'reject' ? 'deny' : 'allow' });
          }
          return;
        }
        if (!id || children.has(id)) return;
        if (id !== root) await register(id, created.has(id) ? 'startup' : 'resume');
        switch (event.type) {
          case 'session.status':
            if (p.status?.type === 'busy') await turnStarted(id);
            return;
          case 'session.idle':
            await turnEnded(id);
            return;
          case 'session.error': {
            busy = false;
            const name = p.error?.name ?? '';
            // The person's own Esc ends the turn: a rest, as Claude Code's interrupt is. Put the status back to idle
            // so Tars does not stay on `running`.
            if (name === 'MessageAbortedError') {
              await post('/api/hooks/status', { session_id: id, status: 'idle', event: 'Stop', hook: 'Stop' });
              return;
            }
            const message = p.error?.data?.message ?? p.error?.message ?? name;
            await post('/api/hooks/status', { session_id: id, status: 'error', hook: 'StopFailure', error_kind: name || 'error', error_message: String(message).slice(0, 2000) });
            return;
          }
          case 'permission.asked':
            await permissionAsked(id, p);
            return;
          default:
            return;
        }
      } catch {
        // Never into kilo.
      }
    },
  };
}

/**
 * Tars's posts, as the other hooks make them: the agent's token only once the port proved it is the Tars that started
 * this kilo (tarsProvesInstance), and kilo's pid as X-Tars-Cli-Pid.
 */
export function tarsSender(env, pid) {
  return async (route, body) => {
    // Prove the instance before every post: a port that stops proving it is this kilo's Tars (a restart, another
    // program on the port) never gets the token, and an early failure does not silence the plugin once Tars is up.
    if (!(await tarsProvesInstance(env))) return null;
    const text = await curl({
      method: 'POST',
      url: `${apiUrl(env)}${route}`,
      headers: { Authorization: bearer(env.CLAUDE_MGR_API_TOKEN), 'X-Tars-Cli-Pid': String(pid), 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
      // A permission is held by Tars up to 20 s before it answers `pending`.
      maxTimeMs: route === '/api/hooks/permission' ? 30_000 : 3000,
    });
    try {
      return JSON.parse(text);
    } catch {
      return null;
    }
  };
}

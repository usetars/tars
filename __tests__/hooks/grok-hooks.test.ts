import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest';
import * as crypto from 'node:crypto';
import * as fs from 'node:fs';
import * as http from 'node:http';
import * as os from 'node:os';
import * as path from 'node:path';
import { spawn } from 'node:child_process';

/**
 * grok's hooks for Tars (2.1.0): hooks/grok/tars-grok.sh <event> on macOS and Linux, the Node runner's `grok/<event>`
 * on Windows, as the hooks file Tars writes into $GROK_HOME/hooks names them. Fed what grok 2.0.21 sent its hooks,
 * measured on 2026-12-17 in the test sandbox (fixtures/grok-2.0.21-hooks.json): its own camelCase fields with Claude
 * Code's snake_case aliases beside them (`session_id`, `last_assistant_message`, `notification_type`), but not for
 * `backgroundTasks` and `sessionCrons`, and a session's source as `new` or `load`. Posted to a stand-in of Tars's API
 * that proves the instance as Tars does, and records every request.
 *
 * How it fails, written before the code:
 *  G1. SessionStart does not register the session, or registers it as neither a start nor a resume: grok says `new`
 *      and `load` where Claude Code says `startup` and `resume`.
 *  G2. A prompt does not open the turn with its text, cut at 200 bytes with no trailing newline (grok's hook does not
 *      echo one, where Claude Code's does).
 *  G3. A turn's end does not say the agent is at rest with its answer (`lastAssistantMessage`); or the second Stop grok
 *      sends when its session closes (`reason: shutdown`, no message) reads as a turn's end, with an empty answer
 *      over the real one.
 *  G4. Work left running in the background (a sub-agent, `backgroundTasks` with `status: running`, camelCase only)
 *      is not counted: the agent is put to sleep with it.
 *  G5. A sub-agent's own hooks (its own `sessionId`, a `subagentType`) open, end or answer the agent's turn.
 *  G6. A grok the user runs by hand, outside Tars (no agent id), posts anything.
 *  G7. A turn cut with Ctrl+C (StopCancelled) leaves the agent working for ever, or ends it with its half-written text
 *      as the task's answer.
 *  G8. grok's permission card (Notification `permission_prompt`) is not said to Tars.
 *  G9. The Node runner, what Windows runs, does not post what the .sh posts.
 */

const HOOKS = path.join(__dirname, '../../hooks');
const posix = process.platform !== 'win32';
const INSTANCE = 'tars-instance-for-grok-hooks';
const TOKEN = 'agent-token-grok-1';
const FX = JSON.parse(fs.readFileSync(path.join(__dirname, 'fixtures', 'grok-2.0.21-hooks.json'), 'utf8')) as Record<string, Record<string, unknown>>;

type Post = { url: string; method: string; body: Record<string, unknown> };
let server: http.Server;
let port = 0;
let posts: Post[] = [];
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'grok-hooks-'));

beforeAll(async () => {
  server = http.createServer((req, res) => {
    let raw = '';
    req.on('data', (c) => { raw += c; });
    req.on('end', () => {
      const url = req.url ?? '';
      if (url.startsWith('/api/health')) {
        const challenge = new URL(url, 'http://x').searchParams.get('challenge') ?? '';
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ proof: crypto.createHash('sha256').update(`${INSTANCE}:${challenge}`).digest('hex') }));
        return;
      }
      let body: Record<string, unknown> = {};
      try { body = JSON.parse(raw); } catch { body = { raw }; }
      posts.push({ url, method: req.method ?? '', body });
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end('{"success":true}');
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  port = (server.address() as { port: number }).port;
});
afterAll(() => {
  server.close();
  fs.rmSync(tmp, { recursive: true, force: true });
});
beforeEach(() => { posts = []; });

function grokEnv(agent: boolean): NodeJS.ProcessEnv {
  const h = fs.mkdtempSync(path.join(tmp, 'home-'));
  fs.mkdirSync(path.join(h, '.tars'), { recursive: true });
  const base: NodeJS.ProcessEnv = { PATH: `${path.dirname(process.execPath)}${path.delimiter}${process.env.PATH ?? ''}`, HOME: h, USERPROFILE: h };
  if (!agent) return base;
  return {
    ...base, DOROTHY_AGENT_ID: 'grok-agent', CLAUDE_AGENT_ID: 'grok-agent', CLAUDE_PROJECT_PATH: '/work/p', DOROTHY_PROJECT_PATH: '/work/p',
    CLAUDE_MGR_API_URL: `http://127.0.0.1:${port}`, CLAUDE_MGR_API_TOKEN: TOKEN, TARS_INSTANCE_ID: INSTANCE,
  };
}

function run(exe: string, args: string[], env: NodeJS.ProcessEnv, stdin: string): Promise<number | null> {
  return new Promise((resolve, reject) => {
    const child = spawn(exe, args, { env, windowsHide: true });
    child.on('error', reject);
    child.on('close', resolve);
    child.stdout.on('data', () => {});
    child.stderr.on('data', () => {});
    child.stdin.on('error', () => {});
    child.stdin.end(stdin);
  });
}

type GrokEvent = 'session-start' | 'user-prompt-submit' | 'on-stop' | 'stop-failure' | 'turn-cancelled' | 'notification';
type Runner = { name: string; run: (e: GrokEvent, env: NodeJS.ProcessEnv, payload: Record<string, unknown>) => Promise<number | null> };
const runners: Runner[] = [
  ...(posix ? [{ name: 'the .sh (macOS, Linux)', run: (e: GrokEvent, env: NodeJS.ProcessEnv, p: Record<string, unknown>) => run('/bin/bash', [path.join(HOOKS, 'grok', 'tars-grok.sh'), e], env, JSON.stringify(p)) }] : []),
  { name: 'the Node runner (Windows)', run: (e: GrokEvent, env: NodeJS.ProcessEnv, p: Record<string, unknown>) => run(process.execPath, [path.join(HOOKS, 'tars-hook.mjs'), `grok/${e}`], env, JSON.stringify(p)) },
];

const to = (url: string) => posts.filter((p) => p.url === url && p.method === 'POST').map((p) => p.body);

for (const runner of runners) {
  describe(`grok's hooks, ${runner.name}`, () => {
    it('G1: a new session registers as a start, a resumed one as a resume, under grok\'s session id', async () => {
      expect(await runner.run('session-start', grokEnv(true), FX.session_start_new)).toBe(0);
      const started = to('/api/hooks/status').find((b) => b.source);
      expect(started).toMatchObject({ agent_id: 'grok-agent', session_id: FX.session_start_new.sessionId, source: 'startup' });
      expect(started?.cli_pid ?? '').toBe('');
      posts = [];
      expect(await runner.run('session-start', grokEnv(true), FX.session_start_load)).toBe(0);
      expect(to('/api/hooks/status').find((b) => b.source)).toMatchObject({ session_id: FX.session_start_load.sessionId, source: 'resume' });
    });

    it('G2: a prompt opens the turn, with its text', async () => {
      expect(await runner.run('user-prompt-submit', grokEnv(true), FX.user_prompt_submit)).toBe(0);
      expect(to('/api/hooks/status')).toContainEqual(expect.objectContaining({
        agent_id: 'grok-agent', session_id: FX.user_prompt_submit.sessionId, status: 'running', event: 'UserPromptSubmit',
        current_task: FX.user_prompt_submit.prompt, turn_key: FX.user_prompt_submit.promptId,
      }));
    });

    it('G3: a turn\'s end says the agent rests, with its answer; the Stop of a closing session says nothing', async () => {
      expect(await runner.run('on-stop', grokEnv(true), FX.stop_end_turn)).toBe(0);
      expect(to('/api/hooks/output')).toContainEqual(expect.objectContaining({ agent_id: 'grok-agent', session_id: FX.stop_end_turn.sessionId, output: 'ok' }));
      expect(to('/api/hooks/status')).toContainEqual(expect.objectContaining({
        status: 'idle', hook: 'Stop', session_id: FX.stop_end_turn.sessionId, turn_key: FX.stop_end_turn.promptId,
      }));
      posts = [];
      expect(await runner.run('on-stop', grokEnv(true), FX.stop_shutdown)).toBe(0);
      expect(posts).toEqual([]);
    });

    it('G4: a sub-agent still running in the background is counted as pending', async () => {
      expect(await runner.run('on-stop', grokEnv(true), FX.stop_background_running)).toBe(0);
      expect(to('/api/hooks/status').find((b) => b.status === 'idle')?.pending).toEqual({ crons: 0, background: 1 });
      posts = [];
      expect(await runner.run('on-stop', grokEnv(true), FX.stop_end_turn)).toBe(0);
      expect(to('/api/hooks/status').find((b) => b.status === 'idle')?.pending).toEqual({ crons: 0, background: 0 });
    });

    it('G5: a sub-agent\'s own hooks post nothing', async () => {
      expect(await runner.run('user-prompt-submit', grokEnv(true), FX.subagent_user_prompt_submit)).toBe(0);
      expect(await runner.run('on-stop', grokEnv(true), { ...FX.subagent_stop, reason: 'end_turn' })).toBe(0);
      expect(posts).toEqual([]);
    });

    it('G6: a grok run by hand, with no agent id, posts nothing', async () => {
      for (const [e, p] of [['session-start', FX.session_start_new], ['user-prompt-submit', FX.user_prompt_submit], ['on-stop', FX.stop_end_turn], ['turn-cancelled', FX.stop_cancelled], ['notification', FX.notification_permission]] as const) {
        expect(await runner.run(e, grokEnv(false), p)).toBe(0);
      }
      expect(posts).toEqual([]);
    });

    it('G7: a turn cut with Ctrl+C ends the turn, with no answer', async () => {
      expect(await runner.run('turn-cancelled', grokEnv(true), FX.stop_cancelled)).toBe(0);
      expect(to('/api/hooks/status')).toEqual([expect.objectContaining({
        agent_id: 'grok-agent', session_id: FX.stop_cancelled.sessionId, status: 'idle', hook: 'StopCancelled', turn_key: FX.stop_cancelled.promptId,
      })]);
      expect(to('/api/hooks/output')).toEqual([]);
    });

    it('G8: the permission card is said to Tars', async () => {
      expect(await runner.run('notification', grokEnv(true), FX.notification_permission)).toBe(0);
      expect(to('/api/hooks/notification')).toContainEqual(expect.objectContaining({ agent_id: 'grok-agent', session_id: FX.notification_permission.sessionId, type: 'permission_prompt' }));
    });
  });
}

describe('G9: the Node runner posts what the .sh posts', () => {
  it.skipIf(!posix)('for every measured payload', async () => {
    const cases: Array<[GrokEvent, Record<string, unknown>]> = [
      ['session-start', FX.session_start_new], ['user-prompt-submit', FX.user_prompt_submit], ['on-stop', FX.stop_end_turn],
      ['on-stop', FX.stop_background_running], ['turn-cancelled', FX.stop_cancelled], ['notification', FX.notification_permission],
    ];
    for (const [e, p] of cases) {
      const seen: Post[][] = [];
      for (const r of runners) {
        posts = [];
        await r.run(e, grokEnv(true), p);
        const keys = ['agent_id', 'session_id', 'status', 'source', 'event', 'hook', 'current_task', 'output', 'pending', 'type', 'turn_key'];
        seen.push(posts.filter((x) => x.method === 'POST' && x.url.startsWith('/api/hooks/'))
          .map((x) => ({ url: x.url, body: Object.fromEntries(keys.filter((k) => x.body[k] !== undefined && x.body[k] !== '').map((k) => [k, x.body[k]])) })) as never);
      }
      expect(seen[1], `${e}`).toEqual(seen[0]);
    }
  });
});

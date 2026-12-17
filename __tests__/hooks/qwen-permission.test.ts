import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest';
import { spawn } from 'node:child_process';
import * as crypto from 'node:crypto';
import * as http from 'node:http';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { qwenHookTable } from '../../electron/services/qwen-code';

/**
 * Qwen Code's PermissionRequest, held by Tars and answered with its decision (BAC-906; hooks/qwen-permission.sh and
 * its twin in hooks/tars-hook.mjs, which Windows runs). Qwen Code 0.25.2 takes the decision a PermissionRequest hook
 * prints (hookSpecificOutput.decision.behavior, its docs/features/hooks.md), so the worker's lead, or the person, answers
 * it through Tars, and nobody answering, Tars refuses it at the delay.
 *
 * How it fails, written before the code:
 * 1. Tars's allow or deny is not printed as Qwen Code reads it, or its reason is lost (the model reads who refused);
 * 2. `pending` is not asked again, or asked again under another id, which Tars takes for another call;
 * 3. a field that is not text is dropped or sent as text: Tars binds the question to what it shows (json_fields);
 * 4. Tars hands it back (`ask`), or cannot be reached: Qwen Code's own dialog stays without Tars being told, as
 *    permission-request.sh tells it;
 * 5. with no agent id, it asks anyway;
 * 6. Qwen Code's hook table runs it for PermissionRequest with its default timeout (60 s), which would end it under
 *    every question: it needs the owner's longest delay and more, written in milliseconds as 0.25.2 reads a value of
 *    1000 or more.
 * Run with bash on macOS and Linux and with the Node runner everywhere, against a stand-in of Tars.
 */

const ROOT = path.resolve(__dirname, '../..');
const HOOKS_DIR = path.join(ROOT, 'hooks');
const INSTANCE = crypto.randomBytes(16).toString('hex');
type Seen = { path: string; auth?: string; body: Record<string, unknown> };
let server: http.Server;
let port = 0;
let seen: Seen[] = [];
let answers: Array<Record<string, unknown>> = [];

beforeAll(async () => {
  server = http.createServer((req, res) => {
    let raw = '';
    req.setEncoding('utf8');
    req.on('data', (c) => { raw += c; });
    req.on('end', () => {
      const url = new URL(req.url ?? '/', 'http://x');
      if (url.pathname === '/api/health' && url.searchParams.has('challenge')) {
        const proof = crypto.createHash('sha256').update(`${INSTANCE}:${url.searchParams.get('challenge')}`).digest('hex');
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: true, proof }));
        return;
      }
      let body: Record<string, unknown> = {};
      try { body = JSON.parse(raw); } catch { /* not JSON */ }
      seen.push({ path: url.pathname, auth: req.headers.authorization, body });
      const answer = url.pathname === '/api/hooks/permission' ? (answers.shift() ?? { decision: 'ask' }) : { success: true };
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(answer));
    });
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  port = (server.address() as { port: number }).port;
});
afterAll(async () => { await new Promise<void>((r) => server.close(() => r())); });
beforeEach(() => { seen = []; answers = []; });

function env(home: string, extra: Record<string, string | undefined> = {}): NodeJS.ProcessEnv {
  const e: NodeJS.ProcessEnv = {};
  for (const [k, v] of Object.entries(process.env)) if (!/^(CLAUDE_|DOROTHY_|GEMINI_|TARS_)/.test(k)) e[k] = v;
  Object.assign(e, { HOME: home, USERPROFILE: home, CLAUDE_MGR_API_URL: `http://127.0.0.1:${port}`, CLAUDE_AGENT_ID: 'q1', CLAUDE_MGR_API_TOKEN: 'tok-q', TARS_INSTANCE_ID: INSTANCE });
  for (const [k, v] of Object.entries(extra)) { if (v === undefined) delete e[k]; else e[k] = v; }
  return e;
}

function run(runner: 'sh' | 'node', stdin: string, extra: Record<string, string | undefined> = {}): Promise<string> {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'qwen-perm-'));
  const [cmd, args] = runner === 'sh' ? ['/bin/bash', [path.join(HOOKS_DIR, 'qwen-permission.sh')]] : [process.execPath, [path.join(HOOKS_DIR, 'tars-hook.mjs'), 'qwen-permission']];
  return new Promise((resolve, reject) => {
    const child = spawn(cmd as string, args as string[], { env: env(home, extra), windowsHide: true });
    let out = '';
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (d) => { out += d; });
    child.on('error', reject);
    child.on('close', () => { fs.rmSync(home, { recursive: true, force: true }); resolve(out); });
    child.stdin.end(stdin);
  });
}

const INPUT = JSON.stringify({
  session_id: 's-1', hook_event_name: 'PermissionRequest', tool_name: 'run_shell_command',
  tool_input: { command: 'npm publish', description: 'publish', is_background: false, timeout: 60000 },
});

for (const runner of process.platform === 'win32' ? ['node' as const] : ['sh' as const, 'node' as const]) {
  describe(`qwen-permission, ${runner}`, () => {
    it('1, 2, 3. asks Tars again while pending, under one id, and prints its decision as Qwen Code reads it', async () => {
      answers = [{ decision: 'pending' }, { decision: 'allow', reason: 'Your lead "Lead" allowed it in Tars', fingerprint: 'f' }];
      const out = await run(runner, INPUT);
      const asks = seen.filter((s) => s.path === '/api/hooks/permission');
      expect(asks).toHaveLength(2);
      expect(asks[0].auth).toBe('Bearer tok-q');
      expect(asks[0].body).toMatchObject({
        agent_id: 'q1', session_id: 's-1', tool: 'run_shell_command',
        input: { command: 'npm publish', description: 'publish', is_background: 'false', timeout: '60000' },
      });
      expect((asks[0].body.json_fields as string[]).sort()).toEqual(['is_background', 'timeout']);
      expect(asks[1].body.tool_use_id).toBe(asks[0].body.tool_use_id);
      expect(JSON.parse(out)).toEqual({ hookSpecificOutput: { hookEventName: 'PermissionRequest', decision: { behavior: 'allow', message: 'Your lead "Lead" allowed it in Tars' } } });
    });

    it('1. a deny keeps its reason', async () => {
      answers = [{ decision: 'deny', reason: 'Your lead "Lead" refused it in Tars: from CI only' }];
      const out = await run(runner, INPUT);
      expect(JSON.parse(out).hookSpecificOutput.decision).toEqual({ behavior: 'deny', message: 'Your lead "Lead" refused it in Tars: from CI only' });
    });

    it('4. handed back, Qwen Code\'s own dialog stays, and Tars is told of the wait', async () => {
      answers = [{ decision: 'ask' }];
      const out = await run(runner, INPUT);
      expect(out).toBe('{"continue":true,"suppressOutput":true}\n');
      expect(seen.map((s) => s.path)).toEqual(['/api/hooks/permission', '/api/hooks/status']);
      expect(seen[1].body).toMatchObject({ agent_id: 'q1', status: 'waiting', waiting_reason: 'permission', tool_name: 'run_shell_command' });
    });

    it('5. with no agent id it asks nothing', async () => {
      const out = await run(runner, INPUT, { CLAUDE_AGENT_ID: undefined });
      expect(seen.filter((s) => s.path === '/api/hooks/permission')).toEqual([]);
      expect(out).toBe('{"continue":true,"suppressOutput":true}\n');
    });
  });
}

describe("Qwen Code's hook table", () => {
  it('6. runs qwen-permission for PermissionRequest, past the longest delay, in milliseconds', () => {
    for (const platform of ['darwin', 'linux', 'win32'] as const) {
      const entry = qwenHookTable('/h', platform).PermissionRequest[0].hooks[0];
      expect(entry.command).toMatch(/qwen-permission/);
      expect(entry.timeout).toBeGreaterThan(60 * 60_000);
    }
  });
});

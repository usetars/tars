import { describe, it, expect } from 'vitest';
import { spawn } from 'node:child_process';
import * as fs from 'node:fs';
import * as http from 'node:http';
import * as net from 'node:net';
import * as os from 'node:os';
import * as path from 'node:path';

/**
 * Hook posts on a remote host when the link is down (2.0.7, part B, step 2; reports/remote-agents/PLAN.md): the
 * wrapper sets TARS_API_TUNNEL=1 and TARS_REMOTE_AGENT_DIR, and a post that cannot reach Tars through the tunnel is
 * kept in the agent's spool on the host, replayed in order by `tars-remote attach` when the link returns.
 *
 * How it fails, written before the code:
 * 1. A Stop on a host whose tunnel is down drops its output, its idle status or its agent-stopped post instead of
 *    keeping it; or keeps them out of order, or under a path that is not the hook route it was posting to.
 * 2. A session start or a prompt submission on such a host keeps its status twice (once per attempt).
 * 3. A local agent's failed post (no TARS_API_TUNNEL) is kept on this computer's disk.
 * 4. A post that reaches Tars (a 2xx answer) is kept as well, instead of sent once.
 */

const HOOKS = path.join(__dirname, '../../hooks');

// A port that is bound and refuses every connection at once (the socket is destroyed before any answer). It stays
// bound for the test, so no other test file's server can take the same port between the pick and the hook's post.
async function deadPort(): Promise<{ port: number; close: () => Promise<void> }> {
  const server = net.createServer((socket) => { socket.destroy(); });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = (server.address() as { port: number }).port;
  return { port, close: () => new Promise<void>((resolve) => server.close(() => resolve())) };
}

// Asynchronous, not spawnSync: the server in test 4 lives in this process, and a blocked event loop would never
// answer the hook's posts.
function runHook(file: string, input: unknown, env: Record<string, string>): Promise<{ status: number | null; stderr: string; stdout: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn('/bin/bash', [path.join(HOOKS, file)], { env: { ...process.env, ...env } });
    let stdout = '';
    let stderr = '';
    child.stdout.setEncoding('utf8').on('data', (c) => { stdout += c; });
    child.stderr.setEncoding('utf8').on('data', (c) => { stderr += c; });
    const timer = setTimeout(() => { child.kill('SIGKILL'); reject(new Error(`${file} timed out`)); }, 20_000);
    child.on('error', (e) => { clearTimeout(timer); reject(e); });
    child.on('close', (status) => { clearTimeout(timer); resolve({ status, stderr, stdout }); });
    child.stdin.end(JSON.stringify(input));
  });
}

function sandbox(): { home: string; agentDir: string; spool: string } {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'tars-remote-spool-'));
  const agentDir = path.join(home, '.tars-remote', 'agents', 'a1');
  fs.mkdirSync(agentDir, { recursive: true, mode: 0o700 });
  return { home, agentDir, spool: path.join(agentDir, 'spool.jsonl') };
}

function lines(file: string): Array<{ path: string; body: Record<string, unknown> }> {
  if (!fs.existsSync(file)) return [];
  return fs.readFileSync(file, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l));
}

describe('a hook post on a remote host when the tunnel is down', () => {
  it('1. Stop keeps its output, its idle status and agent-stopped, in order, under their own routes', async () => {
    const { home, agentDir, spool } = sandbox();
    const dead = await deadPort();
    try {
      const r = await runHook('on-stop.sh', { session_id: 's1', stop_hook_active: false, last_assistant_message: 'echo held' }, {
        HOME: home, CLAUDE_AGENT_ID: 'a1', CLAUDE_MGR_API_URL: `http://127.0.0.1:${dead.port}`, CLAUDE_MGR_API_TOKEN: 'tok-x',
        TARS_API_TUNNEL: '1', TARS_REMOTE_AGENT_DIR: agentDir,
      });
      expect(r.status, r.stderr).toBe(0);
      const kept = lines(spool);
      expect(kept.map((l) => l.path)).toEqual(['/api/hooks/output', '/api/hooks/status', '/api/hooks/agent-stopped']);
      expect(kept[0].body).toMatchObject({ agent_id: 'a1', session_id: 's1', output: 'echo held' });
      expect(kept[1].body).toMatchObject({ agent_id: 'a1', session_id: 's1', status: 'idle' });
      expect(kept[2].body).toMatchObject({ agent_id: 'a1', session_id: 's1' });
    } finally {
      await dead.close();
      fs.rmSync(home, { recursive: true, force: true });
    }
  });

  it('2. SessionStart and UserPromptSubmit keep their status once, not once per attempt', async () => {
    const { home, agentDir, spool } = sandbox();
    const dead = await deadPort();
    try {
      const env = {
        HOME: home, CLAUDE_AGENT_ID: 'a1', CLAUDE_MGR_API_URL: `http://127.0.0.1:${dead.port}`, CLAUDE_MGR_API_TOKEN: 'tok-x',
        TARS_API_TUNNEL: '1', TARS_REMOTE_AGENT_DIR: agentDir, CLAUDE_PROJECT_PATH: '/home/agent/work/project-a',
      };
      const started = await runHook('session-start.sh', { session_id: 's1', source: 'startup' }, env);
      expect(started.status, started.stderr).toBe(0);
      expect(lines(spool)).toHaveLength(1);
      expect(lines(spool)[0].path).toBe('/api/hooks/status');
      expect(lines(spool)[0].body).toMatchObject({ session_id: 's1', source: 'startup', hook: 'SessionStart' });
      fs.rmSync(spool, { force: true });
      const prompted = await runHook('user-prompt-submit.sh', { session_id: 's1', prompt: 'HOLD cut-1' }, env);
      expect(prompted.status, prompted.stderr).toBe(0);
      expect(lines(spool)).toHaveLength(1);
      expect(lines(spool)[0].path).toBe('/api/hooks/status');
      expect(lines(spool)[0].body).toMatchObject({ session_id: 's1', status: 'running', event: 'UserPromptSubmit' });
    } finally {
      await dead.close();
      fs.rmSync(home, { recursive: true, force: true });
    }
  });

  it("3. a local agent's failed post is not kept on disk", async () => {
    const { home, spool } = sandbox();
    const dead = await deadPort();
    try {
      const r = await runHook('on-stop.sh', { session_id: 's1', stop_hook_active: false, last_assistant_message: 'local' }, {
        HOME: home, CLAUDE_AGENT_ID: 'a1', CLAUDE_MGR_API_URL: `http://127.0.0.1:${dead.port}`, CLAUDE_MGR_API_TOKEN: 'tok-x',
        TARS_API_TUNNEL: '', TARS_REMOTE_AGENT_DIR: '',
      });
      expect(r.status, r.stderr).toBe(0);
      expect(fs.existsSync(spool)).toBe(false);
    } finally {
      await dead.close();
      fs.rmSync(home, { recursive: true, force: true });
    }
  });

  it('4. a post Tars answered is sent once and not kept', async () => {
    const { home, agentDir, spool } = sandbox();
    const received: Array<{ url: string; body: string }> = [];
    const server = http.createServer((req, res) => {
      let body = '';
      req.on('data', (c) => { body += c; });
      req.on('end', () => {
        received.push({ url: req.url ?? '', body });
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end('{"ok":true}');
      });
    });
    try {
      await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
      const port = (server.address() as { port: number }).port;
      const r = await runHook('on-stop.sh', { session_id: 's1', stop_hook_active: false, last_assistant_message: 'live' }, {
        HOME: home, CLAUDE_AGENT_ID: 'a1', CLAUDE_MGR_API_URL: `http://127.0.0.1:${port}`, CLAUDE_MGR_API_TOKEN: 'tok-x',
        TARS_API_TUNNEL: '1', TARS_REMOTE_AGENT_DIR: agentDir,
      });
      expect(r.status, r.stderr).toBe(0);
      expect(received.map((x) => x.url)).toEqual(['/api/hooks/output', '/api/hooks/status', '/api/hooks/agent-stopped']);
      expect(fs.existsSync(spool)).toBe(false);
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
      fs.rmSync(home, { recursive: true, force: true });
    }
  });
});

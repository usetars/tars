import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { spawn } from 'node:child_process';
import * as fs from 'node:fs';
import * as http from 'node:http';
import type { AddressInfo } from 'node:net';
import * as os from 'node:os';
import * as path from 'node:path';

/**
 * The project's instructions a local model is handed (electron/resources/local-agent-runner.js, BAC-1071): the real
 * script, started as Tars starts it, against a stand-in of the model server that keeps the request.
 *
 * How it fails, written before the code (2026-12-22):
 * R1. A project whose rules are in AGENTS.md: the model gets none of them.
 * R2. A project with only a CLAUDE.md, which worked, loses its rules.
 * R3. A project with both: one of the two is dropped, or a CLAUDE.md that leads to the AGENTS.md (a link, or the line
 *     @AGENTS.md) hands the same rules twice, or the bare line.
 */

const RUNNER = path.join(process.cwd(), 'electron', 'resources', 'local-agent-runner.js');
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'tars-local-runner-'));
let server: http.Server;
let endpoint = '';
let system = '';

beforeAll(async () => {
  server = http.createServer((req, res) => {
    let body = '';
    req.on('data', d => { body += d; });
    req.on('end', () => {
      system = (JSON.parse(body) as { messages: Array<{ role: string; content: string }> }).messages.find(m => m.role === 'system')?.content ?? '';
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.end('data: {"choices":[{"index":0,"delta":{"content":"OK"},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n');
    });
  });
  await new Promise<void>(r => server.listen(0, '127.0.0.1', r));
  endpoint = `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`;
});
afterAll(async () => {
  await new Promise(r => server.close(r));
  fs.rmSync(root, { recursive: true, force: true });
});

let n = 0;
async function handed(files: Record<string, string>, link = false): Promise<string> {
  const project = path.join(root, `p${++n}`);
  fs.mkdirSync(project);
  for (const [f, text] of Object.entries(files)) fs.writeFileSync(path.join(project, f), text);
  if (link) fs.symlinkSync('AGENTS.md', path.join(project, 'CLAUDE.md'));
  system = '';
  const child = spawn(process.execPath, [RUNNER, '--endpoint', endpoint, '--model', 'm', '--project', project, '--prompt', 'hello'], { stdio: ['pipe', 'ignore', 'pipe'] });
  child.stdin.end();
  await new Promise(r => child.on('close', r));
  return system;
}
const times = (text: string, word: string) => text.split(word).length - 1;

describe('the instructions a local model is handed', () => {
  it('R1. a project\'s AGENTS.md', async () => {
    const text = await handed({ 'AGENTS.md': 'RULE-A' });
    expect(text).toContain('Project instructions (AGENTS.md):\nRULE-A');
  });

  it('R2. a project\'s CLAUDE.md, when it is all it has', async () => {
    const text = await handed({ 'CLAUDE.md': 'RULE-C' });
    expect(text).toContain('Project instructions (CLAUDE.md):\nRULE-C');
    expect(text).not.toContain('AGENTS.md');
  });

  it('R3. both, each once; the same rules once when CLAUDE.md only leads to AGENTS.md', async () => {
    const both = await handed({ 'AGENTS.md': 'RULE-A', 'CLAUDE.md': 'RULE-C' });
    expect([times(both, 'RULE-A'), times(both, 'RULE-C')]).toEqual([1, 1]);
    const line = await handed({ 'AGENTS.md': 'RULE-A', 'CLAUDE.md': '@AGENTS.md\n' });
    expect(times(line, 'RULE-A')).toBe(1);
    expect(line).not.toContain('@AGENTS.md');
    const copy = await handed({ 'AGENTS.md': 'RULE-A', 'CLAUDE.md': 'RULE-A' });
    expect(times(copy, 'RULE-A')).toBe(1);
    if (process.platform !== 'win32') expect(times(await handed({ 'AGENTS.md': 'RULE-A' }, true), 'RULE-A')).toBe(1);
  });
});

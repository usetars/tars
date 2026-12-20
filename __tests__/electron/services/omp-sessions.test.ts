import { describe, it, expect, beforeEach } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

/**
 * omp's turns, read from its own session file and told to Tars the way pi's are (services/pi-sessions.ts).
 *
 * What omp 19.7.1 writes, measured on the VM: one JSONL file per session in `--session-dir`, its first physical line a
 * fixed 256-byte title slot `{"type":"title","v":1,"title":"","updatedAt":"...","pad":"<spaces>"}`, then the session
 * header `{"type":"session","version":3,"id":"<uuid>",...}`. Messages are pi's, roles in camelCase and the same
 * stopReason values. A session's id is in that second line, not the first.
 *
 * Every way it can fail, written before the code:
 *  O1. The session id is read from the first line (the title slot) or the file's name only: the agent is registered
 *      under no id, or under a name that is not the header's id.
 *  O2. A session file whose header names an id is not found in the agent's folder: resume and restart start fresh.
 *  O3. An error is posted as `pi_turn_failed`, or an omp failure is not told as omp's own.
 *  O4. A turn's answer is not posted when the last assistant line ends with stop or length.
 *  O5. The agent's folder is shared with another agent's, or lies outside Tars's data folder.
 */

import { PiSessionWatch, ompSessionDir, ompSessionFileOf, piSessionDir, type HookPost } from '../../../electron/services/pi-sessions';

let root: string;
let now: number;
let posts: Array<{ agentId: string } & HookPost>;
let watch: PiSessionWatch;

const SID = '0192f0aa-1111-7000-8000-000000000abc';
const dirOf = (agentId: string) => path.join(root, agentId);
const file = (agentId: string, name = `2026-12-20T10-00-00-000Z_${SID}.jsonl`) => path.join(dirOf(agentId), name);
const line = (o: unknown) => `${JSON.stringify(o)}\n`;
const title = (pad = ' '.repeat(100)) => line({ type: 'title', v: 1, title: '', updatedAt: '2026-12-20T10:00:00.000Z', pad });
const header = (sid = SID) => line({ type: 'session', version: 3, id: sid, timestamp: new Date(now).toISOString(), cwd: '/p' });
const user = (text: string) => line({ type: 'message', id: 'u1', parentId: null, timestamp: '', message: { role: 'user', content: text, timestamp: now } });
const assistant = (stopReason: string, text = '', more: Record<string, unknown> = {}) => line({
  type: 'message', id: 'a1', parentId: 'u1', timestamp: '',
  message: { role: 'assistant', content: text ? [{ type: 'text', text }] : [{ type: 'toolCall', id: 't', name: 'bash', arguments: {} }], stopReason, ...more, timestamp: now },
});
const write = (agentId: string, text: string, f = file(agentId)) => { fs.mkdirSync(path.dirname(f), { recursive: true }); fs.appendFileSync(f, text); };
const kinds = () => posts.map((p) => `${p.path.replace('/api/hooks/', '')}:${String(p.body.event ?? p.body.status ?? p.body.hook ?? '')}${p.body.source ? `/${String(p.body.source)}` : ''}`);

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'omp-sessions-'));
  now = Date.parse('2026-12-20T10:00:00.000Z');
  posts = [];
  watch = new PiSessionWatch({
    dirOf,
    now: () => now,
    post: async (agentId, post) => { posts.push({ agentId, ...post }); },
    errorKind: 'omp_turn_failed',
  });
});

describe('omp\'s session folder and file', () => {
  it('O5. keeps every agent in its own folder, in Tars\'s data folder', () => {
    const data = path.join(os.tmpdir(), 'tars-data');
    expect(ompSessionDir(data, 'a')).toBe(path.join(data, 'omp', 'sessions', 'a'));
    expect(ompSessionDir(data, 'a')).not.toBe(ompSessionDir(data, 'b'));
    expect(ompSessionDir(data, 'a')).not.toBe(piSessionDir(data, 'a'));
    expect(() => ompSessionDir(data, '../x')).toThrow();
  });

  it('O2. finds a session file by the header after the title slot, not by its name', () => {
    const dir = ompSessionDir(root, 'a');
    const sessionFile = path.join(dir, `2026-12-20T10-00-00-000Z_${SID}.jsonl`);
    write('a', title() + header() + user('hi'), sessionFile);
    expect(ompSessionFileOf(dir, SID)).toBe(sessionFile);
    expect(ompSessionFileOf(dir, '0192f0aa-2222-7000-8000-000000000fff')).toBeUndefined();
    expect(ompSessionFileOf(path.join(root, 'missing'), SID)).toBeUndefined();
  });
});

describe('an omp agent\'s session, followed', () => {
  it('O1, O4. registers under the header id after the title slot, then reads the answer', async () => {
    watch.noteLaunch('a');
    await watch.tick();
    now += 1000;
    write('a', title() + header() + user('say hello'), file('a', 'session.jsonl'));
    await watch.tick();
    write('a', assistant('stop', 'hello from omp'), file('a', 'session.jsonl'));
    await watch.tick();
    await watch.tick();
    expect(kinds()).toEqual(['status:running/startup', 'status:UserPromptSubmit', 'output:Stop', 'status:idle', 'agent-stopped:Stop']);
    expect(posts.every((p) => p.body.session_id === SID)).toBe(true);
    expect(posts.find((p) => p.path === '/api/hooks/output')?.body.output).toBe('hello from omp');
  });

  it('O3. an omp error is posted as omp_turn_failed once omp had time to retry', async () => {
    watch.noteLaunch('a');
    now += 1000;
    write('a', title() + header() + user('x') + assistant('error', '', { errorMessage: '503 overloaded' }));
    await watch.tick();
    now += 30_000;
    await watch.tick();
    const error = posts.find((p) => p.body.status === 'error');
    expect(error?.body.error_kind).toBe('omp_turn_failed');
    expect(error?.body.error_message).toBe('503 overloaded');
  });

  it('O1. another agent\'s folder is never followed as this one\'s', async () => {
    write('b', title() + header('11111111-2222-4333-8444-555555555555') + user('b\'s'));
    now += 60_000;
    watch.noteLaunch('a');
    await watch.tick();
    expect(posts).toEqual([]);
  });
});

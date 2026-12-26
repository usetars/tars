import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { execFileSync } from 'node:child_process';
import { createRequire } from 'node:module';
import * as fs from 'node:fs';
import * as path from 'node:path';
import type { TraceDb } from '../../electron/services/trace-db';

/**
 * What waits on the store's thread when recording is turned off is not written (the real thread, compiled).
 *
 * How it fails, written before the code:
 * 1. Calls that record, sent before the switch and not yet done, are written after it.
 * 2. The end of the session, asked before or after, is dropped with them, and the session stays open for good.
 * 3. A read, or a deletion, sent before the switch is dropped, or its caller waits for ever.
 * 4. A call that records, sent once recording is on again, is dropped.
 */

const ROOT = process.cwd();
const WORK = path.join(ROOT, 'node_modules', '.cache', `trace-db-worker-drop-${process.pid}`);
const DIST = path.join(WORK, 'dist');
let db: TraceDb | undefined;

beforeAll(() => {
  fs.mkdirSync(WORK, { recursive: true });
  execFileSync(process.execPath, [path.join(ROOT, 'node_modules', 'typescript', 'bin', 'tsc'), '-p', path.join(ROOT, 'electron', 'tsconfig.json'), '--outDir', DIST, '--sourceMap', 'false'], { cwd: ROOT, stdio: 'pipe' });
}, 180_000);
afterAll(async () => {
  await db?.close();
  fs.rmSync(WORK, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
});

describe('the trace store thread when recording is turned off', () => {
  it('drops what waits and records, and does the rest', async () => {
    const { openTraceDb } = createRequire(import.meta.url)(path.join(DIST, 'services', 'trace-db.js')) as typeof import('../../electron/services/trace-db');
    db = openTraceDb(path.join(WORK, 'traces.db'), { has: () => false, all: () => [] });
    const meta = { projectPath: ROOT, agentId: 'agent-1', harness: 'qwen-code', endpointId: 'ep-000001', model: 'm', startedAt: 1_000 };
    await db.openTrace({ traceId: 'tr-1', ...meta });
    await db.openTrace({ traceId: 'tr-2', ...meta });

    // Sent together, before the thread can take the first: a big file's version, then what waits behind it.
    const text = Array.from({ length: 400_000 }, (_, i) => `line ${i} ${(i * 7919) % 104_729}\n`).join('');
    const waiting = [
      db.addWorkspaceVersion('tr-1', 0, 'big.txt', { id: 'v1', text }),
      db.addEvent('tr-1', { at: 5, kind: 'sleep' }),
      db.addWorkspacePoint('tr-1', { index: 1, at: 5, kind: 'turn', head: null, tree: null, ms: 1, failed: false }),
      db.noteTypedInput({ agentId: 'agent-1', at: 5, author: 'user', text: 'typed', closed: false }),
    ];
    const read = db.session('tr-2');
    const removed = db.remove({ traceIds: ['tr-2'] });
    const ended = db.endTrace('tr-1', 9);
    db.dropWaiting();
    await Promise.all([...waiting, ended]);
    expect((await read)?.session.traceId, 'a read is answered').toBe('tr-2');
    expect((await removed).deleted, 'a deletion is done').toBe(1);

    const s = (await db.session('tr-1'))!.session;
    expect(s.endedAt, 'the end is written').toBe(9);
    expect(s.events ?? [], 'the event that waited').toEqual([]);
    expect(await db.workspacePoints('tr-1'), 'the checkout that waited').toEqual([]);

    // In a session of its own: an ended one takes no event (trace-session-environment.test.ts S3).
    await db.openTrace({ traceId: 'tr-3', ...meta });
    await db.addEvent('tr-3', { at: 11, kind: 'wake' });
    expect(((await db.session('tr-3'))?.session.events ?? []).map(e => e.kind), 'recorded again').toEqual(['wake']);
  }, 120_000);
});

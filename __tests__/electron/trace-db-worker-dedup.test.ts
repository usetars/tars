import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { execFileSync } from 'node:child_process';
import { createRequire } from 'node:module';
import * as fs from 'node:fs';
import * as path from 'node:path';
import type { TraceDb } from '../../electron/services/trace-db';

/**
 * A kept version is decoded once, and the same object reaches the main thread at every boundary it spans, through
 * the real worker of the trace store (the Audit of #1010, part 1 and "Trouvé"). Test 20 of turn-workspace.test.ts
 * checks the store in place; the application compiles it and reads it through openTraceDb's worker, whose structured
 * clone must keep the shared references inside its one answer.
 *
 * How it fails: each boundary decodes its own copy of the version (the state before #1009), so the main thread gets
 * STEPS * FILES distinct objects instead of two per file, and the heap grows with the boundaries again.
 */

const ROOT = process.cwd();
const WORK = path.join(ROOT, 'node_modules', '.cache', `trace-db-worker-dedup-${process.pid}`);
const DIST = path.join(WORK, 'dist');
const DB = path.join(WORK, 'traces.db');
const STEPS = 120;
const FILES = 3;
const V1 = 'a line kept across every boundary\n'.repeat(600);
const V2 = 'a line kept across every boundary\n'.repeat(600).replace(/a line/g, 'the line');

let db: TraceDb | undefined;

beforeAll(() => {
  fs.mkdirSync(WORK, { recursive: true });
  // Inside node_modules: the compiled files find better-sqlite3 there, and the worker is a .js beside trace-db.js.
  execFileSync(process.execPath, [path.join(ROOT, 'node_modules', 'typescript', 'bin', 'tsc'), '-p', path.join(ROOT, 'electron', 'tsconfig.json'), '--outDir', DIST, '--sourceMap', 'false'], { cwd: ROOT, stdio: 'pipe' });
}, 180_000);

afterAll(async () => {
  await db?.close();
  fs.rmSync(WORK, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
});

describe('the trace store worker', () => {
  it('sends one object per kept version, shared by every boundary it spans', async () => {
    const { openTraceDb } = createRequire(import.meta.url)(path.join(DIST, 'services', 'trace-db.js')) as typeof import('../../electron/services/trace-db');
    db = openTraceDb(DB, { has: () => false, all: () => [] });
    await db.openTrace({ traceId: 'tr-1', projectPath: ROOT, agentId: 'agent-1', harness: 'qwen-code', endpointId: 'ep-000001', model: 'm', startedAt: 1_000 });
    for (let i = 0; i < STEPS; i++) {
      await db.addWorkspacePoint('tr-1', { index: i, at: 1_000 + i, kind: 'turn', head: null, tree: null, ms: 1, failed: false });
    }
    for (let f = 0; f < FILES; f++) {
      const file = `file-${f}.txt`;
      await db.addWorkspaceVersion('tr-1', 0, file, { id: 'v1', text: V1 });
      await db.addWorkspaceVersion('tr-1', STEPS / 2, file, { id: 'v2', text: V2 });
    }
    const histories = await db.workspaceHistories('tr-1');
    expect(histories).toHaveLength(FILES);
    for (const h of histories) {
      expect(h.versions, `${h.path}: one version at every boundary`).toHaveLength(STEPS);
      expect(h.versions.slice(0, STEPS / 2).every(v => v?.id === 'v1' && v.text === V1)).toBe(true);
      expect(h.versions.slice(STEPS / 2).every(v => v?.id === 'v2' && v.text === V2)).toBe(true);
      expect(new Set(h.versions).size, `${h.path}: distinct objects received`).toBe(2);
    }
    const distinct = new Set(histories.flatMap(h => h.versions)).size;
    expect(distinct, 'distinct objects received by the main thread').toBe(FILES * 2);
    expect(distinct).toBeLessThan(FILES * STEPS / 2);
  }, 120_000);
});

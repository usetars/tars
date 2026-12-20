import { describe, it, expect, vi, beforeEach } from 'vitest';
import * as fs from 'fs';
import * as path from 'path';

/**
 * A grok session's tokens, read from `grok usage <id>` (2.1.0, grok 2.0.21): what task-cost.ts counts for a grok task.
 *
 * grok writes no token into its hooks (10-hooks.md:196), and the fields of its session files are not documented. Its
 * own command is: `grok usage <id>`, JSON with `session` and `turns[]`, each turn with its tokens per model (17-sessions
 * .md:319-336), measured on 2026-12-17 in the test sandbox (fixtures/grok-2.0.21-usage.json, one turn of grok-4.5:
 * inputTokens 16606, cachedReadTokens 1152, outputTokens 25, reasoningTokens 24, totalTokens 16631).
 *
 * How it fails, written before the code:
 *  U1. The cached part is counted twice: grok's inputTokens holds it (totalTokens is input plus output, measured), and
 *      Tars's counts keep the uncached input apart from the cached read, as Claude Code's do.
 *  U2. A resumed or forked session's history is billed to its new task: the `session` totals carry what it inherited
 *      (17:336). Only the turns are read, each with its own end.
 *  U3. Two models in one turn read as one, or a turn's model as the session's.
 *  U4. A model name that is a key of Object.prototype becomes a key downstream.
 *  U5. An answer that is no JSON, or an error grok printed, reads as a session with no tokens: null, never an empty
 *      list, so no failure turns into a smaller bill.
 *  U6. A count that is not a whole number of tokens, negative, missing or invalid is published as 0 instead of
 *      unknown; a model entry with every counter at zero is published as a zero line.
 *  U7. A cost is invented: none comes on a subscription (14-headless-mode.md:323), and Tars prices the tokens itself,
 *      or says the price is unknown.
 *  U8. Something else than a session id reaches grok's command line; or the command waits for ever.
 *  U9. Two turns of one session read as one: grok's own file, $GROK_HOME/agent-host/sessions/<id>/usage.json (the same
 *      JSON as `grok usage`, with a `turnId` per turn), lists a sub-agent's turn in its parent's session, numbered 1 as
 *      the parent's first turn and ended in the same second (measured: fixtures/grok-2.0.21-usage-file-with-subagent.json).
 *      A line's key is the turn's id where grok gives one, its number only where it gives none (`grok usage`).
 * U10. A fork or a resume lists the turns it inherits again, under their same turnId (measured: the parent 5a64cccd and
 *      its fork 25c2d7ee). task-cost.ts counts a reply once by its key across every file it reads: a key holding the
 *      session id counted those turns twice when parent and fork served the same task. The key is grok's and the
 *      turn's alone (Tars-Backend-2).
 */

const mockExec = vi.fn();
vi.mock('../../../electron/core/held-exec', () => ({ execFileHeld: (...args: unknown[]) => mockExec(...args) }));

import { grokUsageLines, readGrokUsage } from '../../../electron/services/grok-usage';

const MEASURED = fs.readFileSync(path.join(__dirname, 'fixtures', 'grok-2.0.21-usage.json'), 'utf8');
const WITH_SUBAGENT = fs.readFileSync(path.join(__dirname, 'fixtures', 'grok-2.0.21-usage-file-with-subagent.json'), 'utf8');
const SESSION = '5a64cccd-f221-489b-bc96-b8e007e7b14a';

const turn = (n: number, models: Record<string, Record<string, number>>, endedAt = `2026-12-17T07:4${n}:00Z`) => ({
  turnNumber: n, endedAt,
  modelUsage: Object.fromEntries(Object.entries(models).map(([model, u]) => [model, { cachedReadTokens: 0, cacheCreationTokens: 0, ...u }])),
});
const usage = (turns: unknown[], session: Record<string, unknown> = { inputTokens: 999999 }) => JSON.stringify({ sessionId: SESSION, session, turns });

beforeEach(() => { mockExec.mockReset(); });

describe('grokUsageLines', () => {
  it('reads the measured turn: the uncached input apart from the cached read, the output as grok counts it (U1, U7)', () => {
    expect(grokUsageLines(MEASURED, SESSION)).toEqual([{
      key: `grok:${SESSION}:1:grok-4.5`, model: 'grok-4.5', timestamp: '2026-12-17T07:40:16.812369+00:00',
      counts: { input: 16606 - 1152, output: 25, cacheRead: 1152, cacheWrite: 0, write1h: 0, write5m: 0, searches: 0 },
    }]);
  });

  it('reads the turns, never the session totals a resume or a fork carries (U2)', () => {
    const lines = grokUsageLines(usage([turn(3, { 'grok-4.5': { inputTokens: 100, outputTokens: 5 } })], { inputTokens: 50000, outputTokens: 900 }), SESSION)!;
    expect(lines.map((l) => l.counts.input + l.counts.cacheRead)).toEqual([100]);
    expect(lines[0].key).toBe(`grok:${SESSION}:3:grok-4.5`);
  });

  it('a line per model of a turn (U3)', () => {
    const lines = grokUsageLines(usage([turn(1, { 'grok-4.7': { inputTokens: 10, outputTokens: 1 }, 'grok-4.5': { inputTokens: 20, outputTokens: 2, cacheCreationTokens: 4 } })]), SESSION)!;
    expect(lines.map((l) => [l.model, l.counts.input, l.counts.cacheWrite])).toEqual([['grok-4.7', 10, 0], ['grok-4.5', 16, 4]]);
  });

  it('drops a model named after a key of Object.prototype (U4)', () => {
    const text = `{"turns":[{"turnNumber":1,"modelUsage":{"__proto__":{"inputTokens":1},"constructor":{"inputTokens":1},"prototype":{"inputTokens":1},"grok-4.5":{"inputTokens":1,"outputTokens":0,"cachedReadTokens":0,"cacheCreationTokens":0}}}]}`;
    const lines = grokUsageLines(text, SESSION)!;
    expect(lines.map((l) => l.model)).toEqual(['grok-4.5']);
  });

  it('null for what is not grok\'s answer, an empty list for a session with no turn (U5)', () => {
    expect(grokUsageLines('error: no such session', SESSION)).toBeNull();
    expect(grokUsageLines('{"sessionId":"x"}', SESSION)).toBeNull();
    expect(grokUsageLines('[]', SESSION)).toBeNull();
    expect(grokUsageLines(usage([]), SESSION)).toEqual([]);
  });

  it('invalid, negative or missing counters make the usage unknown, never zero (U6)', () => {
    expect(grokUsageLines(usage([turn(1, { 'grok-4.5': { inputTokens: -5, outputTokens: 2.5, cachedReadTokens: Number.NaN as never } })]), SESSION)).toBeNull();
    const missing = JSON.stringify({ turns: [{ turnNumber: 1, modelUsage: { 'grok-4.5': { inputTokens: 10 } } }] });
    expect(grokUsageLines(missing, SESSION)).toBeNull();
    expect(grokUsageLines(usage([turn(1, { 'grok-4.5': { cachedReadTokens: 50, inputTokens: 20, outputTokens: 0 } })]), SESSION)![0].counts).toMatchObject({ input: 0, cacheRead: 50 });
  });

  it('a model entry with every counter at zero is no usage line (U6)', () => {
    const zero = { inputTokens: 0, outputTokens: 0, cachedReadTokens: 0, cacheCreationTokens: 0 };
    expect(grokUsageLines(usage([turn(1, { 'grok-4.5': zero })]), SESSION)).toEqual([]);
  });
});

describe('grok\'s own usage file (U9)', () => {
  it('a sub-agent\'s turn and the parent\'s turn of the same number are two lines, each with its own tokens', () => {
    const lines = grokUsageLines(WITH_SUBAGENT, '9c229606-441d-464e-9288-a344179673bd')!;
    expect(lines).toHaveLength(3);
    expect(new Set(lines.map((l) => l.key)).size).toBe(3);
    expect(lines.map((l) => l.counts.input + l.counts.cacheRead)).toEqual([11525, 53424, 18833]);
    expect(lines[1].key).toBe('grok:4c591f3f-c7e1-48d7-a0ef-dcccc3473e54:grok-4.5');
  });

  it('U10: the turns a fork inherits keep their parent\'s keys; its own turn has its own', () => {
    const read = (id: string, file: string) => grokUsageLines(fs.readFileSync(path.join(__dirname, 'fixtures', file), 'utf8'), id)!;
    const parent = read('5a64cccd-f221-489b-bc96-b8e007e7b14a', 'grok-2.0.21-usage-file-5a64cccd.json');
    const fork = read('25c2d7ee-4156-4720-bd34-22299e0db269', 'grok-2.0.21-usage-file-25c2d7ee.json');
    expect(fork.slice(0, 2).map((l) => l.key)).toEqual(parent.map((l) => l.key));
    expect(parent.map((l) => l.key)).not.toContain(fork[2].key);
    expect(new Set([...parent, ...fork].map((l) => l.key)).size).toBe(3);
  });
});

describe('readGrokUsage', () => {
  it('runs `grok usage <id>` and nothing else, with a deadline (U8)', async () => {
    mockExec.mockImplementation((_f: string, _a: string[], _o: unknown, cb: (e: null, out: string) => void) => cb(null, MEASURED));
    expect(await readGrokUsage('/opt/grok', SESSION)).toHaveLength(1);
    const [file, args, options] = mockExec.mock.calls[0];
    expect([file, args]).toEqual(['/opt/grok', ['usage', SESSION]]);
    expect((options as { timeout: number }).timeout).toBeGreaterThan(0);
    for (const bad of ['', 'latest', '--help', `${SESSION} --json`]) {
      expect(await readGrokUsage('/opt/grok', bad)).toBeNull();
    }
    expect(mockExec).toHaveBeenCalledTimes(1);
  });

  it('null when grok fails or cannot be started (U5)', async () => {
    mockExec.mockImplementation((_f: string, _a: string[], _o: unknown, cb: (e: Error, out: string) => void) => cb(new Error('exit 1'), 'Not signed in'));
    expect(await readGrokUsage('/opt/grok', SESSION)).toBeNull();
    mockExec.mockImplementation(() => { throw new Error('ENOENT'); });
    expect(await readGrokUsage('/opt/grok', SESSION)).toBeNull();
  });
});

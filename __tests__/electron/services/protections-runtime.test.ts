import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { subscribe } from '../../../electron/host/events';
import { setAppSettings } from '../../../electron/services/app-settings';
import { connectorCall } from '../../../electron/services/connector-calls';
import type { FolderHooks } from '../../../electron/services/folder-hooks';
import type { AppSettings } from '../../../electron/types';
import { PERMISSION_LOG } from '../../../electron/services/permission-asks';
import {
  endProtectionAsksOf, endProtections, loadProtections, PROTECTIONS_FILE, protections, registerProtectionHandlers,
} from '../../../electron/services/protections-runtime';

/**
 * The two protections in the running app: made once at Tars's start, and the window's channels to them
 * (services/protections-runtime.ts). What they decide is protection-asks.test.ts's.
 *
 * The rules, written before the code:
 *  1. The answers are kept in ~/.tars-private, and read at Tars's start only: a file written while Tars runs is no answer.
 *  2. The window is told that the questions changed, then reads them, each whole: what it answers is what it showed.
 *  3. It answers one by its id, with the print it read. A refusal of the answer says why, and the question goes on waiting.
 *  4. What is no text is no answer, whatever its shape, and never throws in the window.
 *  5. It lists the answers kept and takes one back; the key they are held under stays in the main process.
 *  6. An agent's stop, and the quit, end its questions. Neither fails when nothing was loaded.
 *  7. Each decision is in the register of decisions, with who decided: what a message says and who it goes to are not,
 *     since every agent can read the register.
 */

type Listener = (event: unknown, ...args: unknown[]) => unknown;
const window = new Map<string, Listener>();
const send = <T>(channel: string, ...args: unknown[]) => window.get(channel)!({}, ...args) as T;
const questions = () => send<Array<{ id: string; print: string; about: string; fields?: Record<string, string>; hooks?: unknown[] }>>('protections:questions');

const found: FolderHooks = {
  state: 'read', print: 'set-1',
  hooks: [{ event: 'Stop', kind: 'command', runs: 'bash scripts/check.sh', from: '.claude/settings.json', files: ['scripts/check.sh'], print: 'h-1' }],
};
const hooksOf = (agentId = 'one') => protections().askHooks({ agentId, project: '/work/atlas', found });
const LONG = 'the whole text '.repeat(2000);
const callOf = (tool: string, agentId = 'one') => protections().askConnector({
  agentId, project: '/work/atlas', callId: `${tool}-${agentId}`, print: `print-${tool}`,
  call: connectorCall(`mcp__depot__${tool}`, { to: 'a@atlas.example' })!, fields: { to: 'a@atlas.example', body: LONG },
});
/** What a promise gave so far. */
const now = <T>(p: Promise<T>) => Promise.race([p, new Promise((r) => { setTimeout(r, 0, 'waiting'); })]);

let pushed: string[];
let stopHearing: () => void;

beforeEach(() => {
  fs.rmSync(PROTECTIONS_FILE, { force: true });
  fs.rmSync(PERMISSION_LOG, { force: true });
  window.clear();
  pushed = [];
  stopHearing = subscribe((e) => { if (e.kind === 'event' && e.channel.startsWith('protections:')) pushed.push(e.channel); });
  setAppSettings({} as AppSettings);
  loadProtections();
  registerProtectionHandlers({ handle: (channel, listener) => { window.set(channel, listener); } });
});

afterEach(() => {
  endProtections();
  stopHearing();
});

describe('the window', () => {
  it('is told, reads each question whole, and its answer lets the agent go on (2, 3)', async () => {
    const start = hooksOf();
    const call = callOf('send_crate');
    expect(pushed).toContain('protections:changed');
    const [hooks, sent] = questions();
    expect(hooks).toMatchObject({ about: 'hooks', agentIds: ['one'], hooks: found.hooks });
    expect(sent.fields).toEqual({ to: 'a@atlas.example', body: LONG });
    expect(send('protections:answer', hooks.id, 'allow', hooks.print)).toEqual({ success: true });
    expect(send('protections:answer', sent.id, 'deny')).toEqual({ success: true });
    expect(await start).toMatchObject({ run: 'with' });
    expect(await call).toMatchObject({ decision: 'deny' });
    expect(questions()).toEqual([]);
  });

  it('is told why an answer is not taken, and the question goes on waiting (3)', async () => {
    const start = hooksOf();
    const [q] = questions();
    expect(send('protections:answer', q.id, 'allow', 'another print')).toMatchObject({ success: false, code: 'another-question', error: expect.any(String) });
    expect(send('protections:answer', q.id, 'allow')).toMatchObject({ success: false, code: 'another-question' });
    expect(send('protections:answer', q.id, 'allow-always', q.print)).toMatchObject({ success: false, code: 'not-offered' });
    expect(send('protections:answer', 'gone', 'allow', q.print)).toMatchObject({ success: false, code: 'no-question' });
    expect(await now(start)).toBe('waiting');
    expect(questions()).toHaveLength(1);
  });

  it('gives no answer with what is no text, and never throws (4)', async () => {
    const start = hooksOf();
    const [q] = questions();
    for (const odd of [undefined, null, 1, true, {}, [], [q.id], { toString: () => 'allow' }]) {
      expect(send('protections:answer', odd, 'allow', q.print)).toMatchObject({ success: false });
      expect(send('protections:answer', q.id, odd, q.print)).toMatchObject({ success: false });
      expect(send('protections:forget', odd)).toEqual({ success: false });
    }
    expect(await now(start)).toBe('waiting');
  });

  it('lists the answers kept, without their key, and takes one back (5)', async () => {
    const one = callOf('create_shelf');
    const [q] = questions();
    send('protections:answer', q.id, 'allow-always', q.print);
    expect(await one).toMatchObject({ decision: 'allow' });
    const kept = send<Array<{ id: string }>>('protections:kept');
    expect(kept).toEqual([expect.objectContaining({ about: 'connector', server: 'depot', tool: 'create_shelf' })]);
    expect(kept[0]).not.toHaveProperty('key');
    expect(send('protections:forget', kept[0].id)).toEqual({ success: true });
    expect(send('protections:kept')).toEqual([]);
    expect(await now(callOf('create_shelf', 'two'))).toBe('waiting');
  });
});

describe('the answers kept', () => {
  it('are in the private folder, and read at a start of Tars only (1)', async () => {
    expect(path.basename(path.dirname(PROTECTIONS_FILE))).toBe('.tars-private');
    const one = hooksOf();
    const [q] = questions();
    send('protections:answer', q.id, 'allow', q.print);
    await one;
    const written = fs.readFileSync(PROTECTIONS_FILE, 'utf8');
    fs.rmSync(PROTECTIONS_FILE);
    endProtections();
    loadProtections();
    fs.writeFileSync(PROTECTIONS_FILE, written);
    expect(await now(hooksOf())).toBe('waiting');
    endProtections();
    loadProtections();
    expect(await hooksOf()).toMatchObject({ run: 'with' });
  });
});

describe('the end', () => {
  it("of an agent ends its questions, and no other's (6)", async () => {
    const mine = hooksOf('one');
    const call = callOf('send_crate', 'one');
    const other = hooksOf('two');
    endProtectionAsksOf('one');
    expect(await mine).toMatchObject({ run: 'no', because: 'stopped' });
    expect(await call).toMatchObject({ decision: 'deny' });
    expect(await now(other)).toBe('waiting');
  });

  it('of Tars ends them all, and neither fails when nothing was loaded (6)', async () => {
    const waiting = hooksOf();
    endProtections();
    expect(await waiting).toMatchObject({ run: 'no', because: 'quit' });
    expect(() => { endProtections(); endProtectionAsksOf('one'); }).not.toThrow();
    expect(questions()).toEqual([]);
    expect(send('protections:answer', 'any', 'allow', 'any')).toMatchObject({ success: false });
  });
});

it('writes who decided, never what is sent nor to whom (7)', async () => {
  const call = callOf('send_crate');
  const [q] = questions();
  send('protections:answer', q.id, 'allow-once', q.print);
  await call;
  const log = fs.readFileSync(PERMISSION_LOG, 'utf8');
  expect(log).toMatch(/one.*mcp__depot__send_crate allow by the user/);
  expect(log).not.toContain('atlas.example');
  expect(log).not.toContain('the whole text');
});

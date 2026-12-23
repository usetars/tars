import { describe, it, expect, beforeEach, vi } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

/**
 * What the window is told of each program (3.0.0): ready, not signed in, not installed, or not known, in one shape for all
 * of them. The programs are stand-ins on disk, asked for real; nothing here reads or runs a real one.
 *
 * How it fails, written before the code:
 * 1. A program is missing, is there twice, or has a field of its own.
 * 2. "Not signed in" said on a guess: of a program Tars has no way to ask, of one that failed, hung or said something else,
 *    or of one that answered for a single provider when another may do.
 * 3. "Ready" said of a program that is not installed, or for a key that reaches nobody.
 * 4. A key in Settings, and the program is asked all the same, or is not ready.
 * 5. A word of the account reaches the window: its address, its name, a piece of its key, a path.
 * 6. A version that has no such command is asked: it could take the words for a task, or open a sign-in.
 * 7. A command that can write, open a page or spend is run: the only ones allowed are listed below, and no other is seen.
 * 8. A slow program holds the others back, or is waited for past its time.
 * 9. A change is not said, or is said again when nothing changed; or an answer asked for before a sign-in, and given after
 *    it, is kept.
 * 10. The first list waits for the programs instead of answering what is known.
 * 11. Asked by every page and every focus: an answer of less than a minute is not asked again, a sign-in that was missing is.
 * 12. Programs are looked for before any page asked.
 * 13. A program linked on another machine, which does not answer, is said not to be installed; or `noAnswer` is said of one
 *     that is here, or beside another state than `unknown`.
 */

import { createProgramSignIns, PROGRAM_IDS, type ProgramSignIn } from '../../../electron/services/program-sign-ins';
import type { AppSettings } from '../../../electron/types';

// Each test runs its stand-ins for real: 5 s is short on a loaded machine.
vi.setConfig({ testTimeout: 30_000 });

const posix = process.platform !== 'win32';
let bin: string;
let home: string;
let settings: Partial<AppSettings>;
let said: ProgramSignIn[];
let clock: number;
let claudeAsked: number;
let claude: { signedIn: boolean | null; plan?: string | null } | 'no answer';
let hermes: { session: 'none' | 'signed-in' | 'signed-out' | 'unreachable'; version?: string } | undefined;

/** A stand-in that answers `--version`, then `answers` by its arguments; every call but the version is written down. */
function standIn(name: string, version: string, answers: Record<string, { out?: string; err?: string; code?: number; wait?: number }> = {}): void {
  const cases = Object.entries(answers).map(([args, a]) =>
    `  '${args}') ${a.wait ? `sleep ${a.wait}; ` : ''}printf '%s\\n' '${a.out ?? ''}'; printf '%s\\n' '${a.err ?? ''}' >&2; exit ${a.code ?? 0};;`).join('\n');
  fs.writeFileSync(path.join(bin, name), `#!/bin/sh
if [ "$1" = --version ]; then echo '${version}'; exit 0; fi
echo "${name} $*" >> '${path.join(home, 'asked')}'
case "$*" in
${cases}
  *) exit 0;;
esac
`, { mode: 0o755 });
}
const asked = () => { try { return fs.readFileSync(path.join(home, 'asked'), 'utf8').trim().split('\n'); } catch { return []; } };

const PATH_KEYS = { claude: 'claude', codex: 'codex', antigravity: 'agy', qwencode: 'qwen', opencode: 'opencode', kilo: 'kilo', pi: 'pi', grok: 'grok', amp: 'amp' };
let looks: boolean[];
function programs(limitMs = 10_000) {
  return createProgramSignIns({
    paths: async afresh => {
      looks.push(afresh);
      return Object.fromEntries(Object.entries(PATH_KEYS).map(([key, name]) => [key, fs.existsSync(path.join(bin, name)) ? path.join(bin, name) : '']));
    },
    env: () => ({ HOME: home, PATH: `${bin}:/usr/bin:/bin` }),
    home: () => home,
    codexHome: () => path.join(home, '.codex'),
    settings: () => settings,
    claude: async () => { claudeAsked++; return claude === 'no answer' ? new Promise<never>(() => {}) : claude; },
    hermes: () => hermes,
    announce: p => { said.push(p); },
    now: () => clock,
    limitMs,
  });
}
const of = (list: ProgramSignIn[], id: string) => list.find(p => p.id === id);
const one = async (id: ProgramSignIn['id'], limitMs?: number) => of(await programs(limitMs).refresh(id), id);

const PI_CHECK = 'auth check --provider openai --json --no-refresh';
const piProvider = (provider: unknown) => {
  fs.mkdirSync(path.join(home, '.pi', 'agent'), { recursive: true });
  fs.writeFileSync(path.join(home, '.pi', 'agent', 'settings.json'), JSON.stringify({ defaultProvider: provider }));
};

beforeEach(() => {
  home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'tars-program-sign-ins-')));
  bin = path.join(home, 'bin');
  fs.mkdirSync(bin);
  settings = {};
  said = [];
  looks = [];
  clock = 1_000_000;
  claudeAsked = 0;
  claude = { signedIn: null };
  hermes = undefined;
});

describe.skipIf(!posix)('one answer a program, in one shape', () => {
  it('lists every program once, and says each that is absent is not installed (1, 3)', async () => {
    const list = await programs().refresh();
    expect(list.map(p => p.id)).toEqual([
      'claude', 'codex', 'antigravity', 'qwen-code', 'opencode', 'kilo', 'pi', 'grok', 'amp', 'cursor', 'copilot', 'devin', 'vibe', 'hermes',
    ]);
    // The four Tars does not start and Hermes are looked for on the PATH alone, which holds nothing but the system's.
    for (const p of list) expect(p, p.id).toEqual({ id: p.id, state: 'not-installed', version: null });
  });

  it('says of a program there is no way to ask that its sign-in is not known, and runs nothing but its version (2, 7)', async () => {
    for (const name of ['qwen', 'opencode', 'kilo', 'grok', 'amp', 'cursor-agent', 'copilot', 'devin', 'vibe']) standIn(name, `${name} 9.8.7`);
    const list = await programs().refresh();
    for (const id of ['qwen-code', 'opencode', 'kilo', 'grok', 'amp', 'cursor', 'copilot', 'devin', 'vibe']) {
      expect(of(list, id), id).toEqual({ id, state: 'unknown', version: '9.8.7' });
    }
    expect(asked()).toEqual([]);
  });

  it('has no field but the six, whatever the program says (1, 5)', async () => {
    standIn('claude', '2.1.345 (Claude Code)');
    standIn('codex', 'codex-cli 0.163.0', { 'login status': { out: 'Logged in using ChatGPT (someone@example.com)' } });
    claude = { signedIn: true, plan: 'max' };
    const list = await programs().refresh();
    for (const p of list) expect(['id', 'state', 'version', 'by', 'plan', 'noAnswer'], p.id).toEqual(expect.arrayContaining(Object.keys(p)));
    expect(JSON.stringify([list, said])).not.toMatch(/someone|example\.com|ChatGPT/);
    expect(JSON.stringify([list, said])).not.toContain(home);
  });
});

describe.skipIf(!posix)('what each program answers', () => {
  it('Claude Code: its account, with its plan; signed out; or not known (2, 5)', async () => {
    standIn('claude', '2.1.345 (Claude Code)');
    claude = { signedIn: true, plan: 'max' };
    expect(await one('claude')).toEqual({ id: 'claude', state: 'ready', version: '2.1.345', by: 'account', plan: 'Max' });
    claude = { signedIn: true, plan: 'someone@example.com' };
    expect(await one('claude')).toEqual({ id: 'claude', state: 'ready', version: '2.1.345', by: 'account' });
    claude = { signedIn: false };
    expect(await one('claude')).toEqual({ id: 'claude', state: 'not-signed-in', version: '2.1.345' });
    claude = { signedIn: null };
    expect(await one('claude')).toEqual({ id: 'claude', state: 'unknown', version: '2.1.345' });
  });

  it.each([
    ['its account', { out: 'Logged in using ChatGPT' }, { state: 'ready', by: 'account' }],
    ['a key of its own', { err: 'Logged in using an API key - sk-proj-***ABCDE' }, { state: 'ready', by: 'key' }],
    ['signed out', { err: 'Not logged in', code: 1 }, { state: 'not-signed-in' }],
    ['a config it cannot read', { err: 'Error loading config.toml', code: 1 }, { state: 'unknown' }],
    ['another failure', { err: 'Not logged in', code: 2 }, { state: 'unknown' }],
  ])('Codex, %s (2, 5)', async (_what, answer, expected) => {
    standIn('codex', 'codex-cli 0.163.0', { 'login status': answer });
    expect(await one('codex')).toEqual({ id: 'codex', version: '0.163.0', ...expected });
    expect(asked()).toEqual(['codex login status']);
  });

  it('Codex is asked, whatever files its home holds: a file there proves no sign-in (2)', async () => {
    fs.mkdirSync(path.join(home, '.codex'));
    fs.writeFileSync(path.join(home, '.codex', 'auth.json'), '{}');
    standIn('codex', 'codex-cli 0.163.0', { 'login status': { err: 'Not logged in', code: 1 } });
    expect(await one('codex')).toMatchObject({ state: 'not-signed-in' });
  });

  it.each([
    ['signed in', '1.6.3', { out: 'Signed in as someone@example.com' }, { state: 'ready', by: 'account' }],
    ['signed out', '1.6.3', { out: 'Not signed in.', code: 1 }, { state: 'not-signed-in' }],
    ['a failure with the same code', '1.6.3', { err: 'could not reach the server', code: 1 }, { state: 'unknown' }],
  ])('Antigravity, %s (2, 5)', async (_what, version, answer, expected) => {
    standIn('agy', version, { 'login --status': answer });
    expect(await one('antigravity')).toEqual({ id: 'antigravity', version, ...expected });
    expect(asked()).toEqual(['agy login --status']);
  });

  it.each([
    ['its account', { out: '{"status":"ready","provider":"openai","authType":"oauth"}' }, { state: 'ready', by: 'account' }],
    ['a key', { out: '{"status":"ready","provider":"openai","authType":"api_key"}' }, { state: 'ready', by: 'key' }],
    ['not ready for this provider, when another may be', { out: '{"status":"not_ready","provider":"openai"}', code: 1 }, { state: 'unknown' }],
    ['a state it cannot read', { out: '{"status":"invalid","provider":"openai"}', code: 2 }, { state: 'unknown' }],
    ['words that are not its answer', { out: 'ready' }, { state: 'unknown' }],
  ])('Pi, %s (2)', async (_what, answer, expected) => {
    piProvider('openai');
    standIn('pi', '1.11.0', { [PI_CHECK]: answer });
    expect(await one('pi')).toEqual({ id: 'pi', version: '1.11.0', ...expected });
    expect(asked()).toEqual([`pi ${PI_CHECK}`]);
  });

  it.each([undefined, '', '--credentials', 'open ai', 7])('Pi is not asked for a provider that is not one: %s (6, 7)', async provider => {
    piProvider(provider);
    standIn('pi', '1.11.0');
    expect(await one('pi')).toEqual({ id: 'pi', state: 'unknown', version: '1.11.0' });
    expect(asked()).toEqual([]);
  });

  it.each([['agy', 'antigravity', '1.5.27'], ['agy', 'antigravity', 'dev'], ['pi', 'pi', '0.84.0'], ['pi', 'pi', 'dev']] as const)(
    'a version that has no such command is not asked: %s, %s %s (6)', async (name, id, version) => {
      piProvider('openai');
      standIn(name, version);
      expect(await one(id)).toMatchObject({ state: 'unknown' });
      expect(asked()).toEqual([]);
    });

  it.each(['2.1.40 (Claude Code)', '1.0.128 (Claude Code)', 'dev'])('Claude Code is not asked by a version before its command: %s (6)', async version => {
    standIn('claude', version);
    claude = { signedIn: true, plan: 'max' };
    expect(await one('claude')).toMatchObject({ id: 'claude', state: 'unknown' });
    expect(claudeAsked).toBe(0);
    standIn('claude', '2.1.41 (Claude Code)');
    expect(await one('claude')).toMatchObject({ state: 'ready', version: '2.1.41' });
    expect(claudeAsked).toBe(1);
  });

  it('Hermes, from the session Tars watches: here or on a linked machine (2, 3)', async () => {
    hermes = { session: 'signed-in', version: '0.23.4' };
    expect(await one('hermes')).toEqual({ id: 'hermes', state: 'ready', version: '0.23.4', by: 'account' });
    hermes = { session: 'signed-out', version: '0.23.4' };
    expect(await one('hermes')).toEqual({ id: 'hermes', state: 'not-signed-in', version: '0.23.4' });
    // One that asks for no sign-in, and answered.
    hermes = { session: 'none', version: '0.23.4' };
    expect(await one('hermes')).toEqual({ id: 'hermes', state: 'ready', version: '0.23.4' });
    // None here, none linked.
    hermes = { session: 'none' };
    expect(await one('hermes')).toEqual({ id: 'hermes', state: 'not-installed', version: null });
    expect(asked()).toEqual([]);
  });

  it('Hermes linked, and silent: not known, and said not to answer when it is not on this computer (13)', async () => {
    hermes = { session: 'unreachable' };
    expect(await one('hermes')).toEqual({ id: 'hermes', state: 'unknown', version: null, noAnswer: true });
    // The version it last answered.
    hermes = { session: 'unreachable', version: '0.23.4' };
    expect(await one('hermes')).toEqual({ id: 'hermes', state: 'unknown', version: '0.23.4', noAnswer: true });
    // It is here: its sign-in alone is not known.
    standIn('hermes', 'Hermes 0.23.4');
    hermes = { session: 'unreachable' };
    expect(await one('hermes')).toEqual({ id: 'hermes', state: 'unknown', version: '0.23.4' });
    hermes = { session: 'signed-in', version: '0.23.4' };
    expect(await one('hermes')).toEqual({ id: 'hermes', state: 'ready', version: '0.23.4', by: 'account' });
  });
});

describe.skipIf(!posix)('a key given in Settings', () => {
  it('makes its program ready, which is not asked (4)', async () => {
    standIn('codex', 'codex-cli 0.163.0', { 'login status': { err: 'Not logged in', code: 1 } });
    standIn('amp', '0.0.17');
    settings = { cliApiKeys: { codex: { key: 'not-a-real-key' }, amp: { key: 'not-a-real-key' } } };
    const list = await programs().refresh();
    expect(of(list, 'codex')).toEqual({ id: 'codex', state: 'ready', version: '0.163.0', by: 'key' });
    expect(of(list, 'amp')).toEqual({ id: 'amp', state: 'ready', version: '0.0.17', by: 'key' });
    expect(asked()).toEqual([]);
    expect(JSON.stringify(list)).not.toContain('not-a-real-key');
  });

  it('counts for nothing with no variable to go under, or no program (3)', async () => {
    standIn('opencode', '2.6.7');
    settings = { cliApiKeys: { opencode: { key: 'not-a-real-key' }, amp: { key: 'not-a-real-key' } } };
    const list = await programs().refresh();
    expect(of(list, 'opencode')).toEqual({ id: 'opencode', state: 'unknown', version: '2.6.7' });
    expect(of(list, 'amp')).toEqual({ id: 'amp', state: 'not-installed', version: null });
    settings = { cliApiKeys: { opencode: { key: 'not-a-real-key', envVar: 'OPENROUTER_API_KEY' } } };
    expect(await one('opencode')).toEqual({ id: 'opencode', state: 'ready', version: '2.6.7', by: 'key' });
  });
});

describe.skipIf(!posix)('when it is asked, and what is said of it', () => {
  it('answers the first list at once, then says each program as it is known (9, 10)', async () => {
    standIn('codex', 'codex-cli 0.163.0', { 'login status': { out: 'Logged in using ChatGPT' } });
    const p = programs();
    expect(p.signIns()).toEqual([]);
    await p.idle();
    expect(said.map(s => s.id).sort()).toEqual([...PROGRAM_IDS].sort());
    expect(of(p.signIns(), 'codex')).toMatchObject({ state: 'ready' });
  });

  it('does not wait for a slow program, which is not known at its time, its version kept (2, 8)', async () => {
    standIn('codex', 'codex-cli 0.163.0', { 'login status': { out: 'Logged in using ChatGPT', wait: 30 } });
    standIn('amp', '0.0.17');
    const p = programs(1_500);
    const from = Date.now();
    p.signIns();
    await expect.poll(() => said.some(s => s.id === 'amp'), { timeout: 1_400 }).toBe(true);
    expect(said.some(s => s.id === 'codex')).toBe(false);
    await p.idle();
    expect(Date.now() - from).toBeLessThan(8_000);
    expect(of(p.signIns(), 'codex')).toEqual({ id: 'codex', state: 'unknown', version: '0.163.0' });
  });

  it('gives up at its time on one whose own limit is longer, or that has none (8)', async () => {
    standIn('claude', '2.1.345 (Claude Code)');
    claude = 'no answer';
    expect(await one('claude', 1_500)).toEqual({ id: 'claude', state: 'unknown', version: '2.1.345' });
  });

  it('says a change once, and nothing when nothing changed (9)', async () => {
    standIn('codex', 'codex-cli 0.163.0', { 'login status': { err: 'Not logged in', code: 1 } });
    const p = programs();
    await p.refresh('codex');
    await p.refresh('codex');
    expect(said).toEqual([{ id: 'codex', state: 'not-signed-in', version: '0.163.0' }]);
    standIn('codex', 'codex-cli 0.163.0', { 'login status': { out: 'Logged in using ChatGPT' } });
    p.changed('codex');
    await p.idle();
    expect(said.slice(1)).toEqual([{ id: 'codex', state: 'ready', version: '0.163.0', by: 'account' }]);
  });

  it('asks again after a change that came while it was asking (9)', async () => {
    standIn('codex', 'codex-cli 0.163.0', { 'login status': { err: 'Not logged in', code: 1, wait: 1 } });
    const p = programs();
    const first = p.refresh('codex');
    await expect.poll(() => asked().length, { timeout: 5_000 }).toBe(1);
    // The key is set while the program is still answering.
    settings = { cliApiKeys: { codex: { key: 'not-a-real-key' } } };
    p.changed('codex');
    p.changed('codex');
    await first;
    await p.idle();
    expect(of(p.signIns(), 'codex')).toMatchObject({ state: 'ready', by: 'key' });
    expect(asked()).toHaveLength(1);
  });

  it('asks again after a minute, and sooner a sign-in that was missing (11)', async () => {
    standIn('codex', 'codex-cli 0.163.0', { 'login status': { err: 'Not logged in', code: 1 } });
    standIn('agy', '1.6.3', { 'login --status': { out: 'Signed in' } });
    const p = programs();
    p.signIns();
    await p.idle();
    p.signIns();
    p.whenShown();
    await p.idle();
    expect(asked().sort()).toEqual(['agy login --status', 'codex login status']);
    clock += 6_000;
    p.whenShown();
    await p.idle();
    expect(asked().filter(a => a.startsWith('codex'))).toHaveLength(2);
    expect(asked().filter(a => a.startsWith('agy'))).toHaveLength(1);
    clock += 61_000;
    p.signIns();
    await p.idle();
    expect(asked().filter(a => a.startsWith('agy'))).toHaveLength(2);
  });

  it('looks for the programs again when asked to, once for all of them, and after an install (9)', async () => {
    const p = programs();
    p.signIns();
    await p.idle();
    expect(looks).toEqual([false]);
    standIn('amp', '0.0.17');
    p.installed();
    await p.idle();
    expect(of(p.signIns(), 'amp')).toMatchObject({ state: 'unknown', version: '0.0.17' });
    looks = [];
    await p.refresh();
    expect(looks).toEqual([true]);
  });

  it('starts nothing before a page asked (12)', async () => {
    standIn('codex', 'codex-cli 0.163.0', { 'login status': { out: 'Logged in using ChatGPT' } });
    const p = programs();
    p.changed('codex');
    p.installed();
    p.whenShown();
    await p.idle();
    expect([asked(), said, looks]).toEqual([[], [], []]);
  });

  it('refuses a name that is no program, and ignores a key of one it does not list (1)', async () => {
    const p = programs();
    await expect(p.refresh('gemini' as never)).rejects.toThrow('No program');
    p.signIns();
    await p.idle();
    said = [];
    p.changed('cline');
    await p.idle();
    expect(said).toEqual([]);
  });
});

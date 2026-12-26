import { describe, it, expect, vi, beforeAll, beforeEach, afterEach } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { createRequire, syncBuiltinESMExports } from 'node:module';

/**
 * A CLI's settings file that Tars cannot read is the person's: left byte for byte, and said.
 *
 * Every way it can fail, written before the code:
 * K1. At each start of Tars, on macOS and Linux, a ~/.gemini/settings.json that is not strict JSON (a comma too many, a
 *     comment, half a file) is read as empty, and replaced by Tars's hooks alone: the person's servers, their sign-in
 *     and everything else in it are gone. On Windows it was left as it was.
 * K2. `gemini mcp add` fails, and Tars's own write reads the file the same way: replaced by that server alone.
 * K3. Settings > MCP: a server saved, or deleted, for Gemini replaces such a file, and says it was saved.
 * K4. The file is left, and nothing says why Tars's hooks or the server are not in it.
 * K5. The care goes too far: an empty file, or none, gets no hooks and no server; or a file Tars can read loses what the
 *     person has in it.
 * K6. Another CLI's file has the same fate: codex, grok, opencode, pi, antigravity, amp. A codex or grok config that does
 *     not parse is rewritten all the same when taking the server out makes it parse: what ran into that server's table
 *     (codex's own [tui], on its last line) goes with it.
 *
 * Before its first write in another program's file, Tars copies it beside itself, dated, once:
 * C1. No copy: a change that goes wrong costs the person their file.
 * C2. A copy at each write, or at each start: they pile up, or Tars's own version takes the place of the person's.
 * C3. The copy is open to more accounts than the file, which may hold a key.
 * C4. The copy cannot be made, and the file is written all the same.
 * C5. A copy cut short (Tars stopped, a full disk) bears the copy's name: it is taken for one, and none is ever made.
 * C6. The other program writes the file while it is copied: the copy holds neither what was there nor what is.
 * C7. The care goes too far: a copy of nothing (no file, an empty one), or of a file of Tars's own, in its data folder.
 * C8. The copy lands in a repository, where an agent's `git add -A` would publish it, keys and all: beside the file of a
 *     project, or a CLI's file kept in the person's dotfiles, by a link or because the home is itself a repository. It
 *     goes in Tars's private folder, under the file's own path; and it is made there once, with the file's mode, too.
 *     (Pieces of keys Tars takes out of ~/.claude.json, which a copy would keep: core/key-fragments-on-load.test.ts.)
 * C9. On Windows an antivirus holds the new copy for a moment, its rename is refused (EPERM) and not tried again: the
 *     file is not written, where 2.1.2 wrote it.
 *
 * The file is left, and the agent's terminal says so as it starts (the start itself: cli-updates-off.test.ts, 15):
 * N1. Nothing says that the agent has none of Tars's tools, nor why.
 * N2. It is said of an agent that has them: the file Tars cannot read already holds Tars's lines.
 * N3. It is said when nothing was left, or of another CLI's agent.
 * N4. It is said for gemini alone: codex and grok, refused the same way, say nothing.
 * N5. The reason is wrong: a copy that could not be made reads as a file that is not JSON.
 */

vi.mock('../../../electron/core/held-exec', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../electron/core/held-exec')>()),
  // No CLI here: every provider writes the file itself, as when `gemini mcp add` cannot run.
  execFileHeldAsync: async () => { throw Object.assign(new Error('spawn ENOENT'), { code: 'ENOENT' }); },
}));
type Handler = (event: unknown, params: Record<string, unknown>) => Promise<{ success?: boolean; error?: string }>;
const handlers = vi.hoisted(() => new Map<string, Handler>());
vi.mock('electron', () => ({ ipcMain: { handle: (channel: string, h: Handler) => { handlers.set(channel, h); } } }));

import { AmpProvider } from '../../../electron/providers/amp-provider';
import { AntigravityProvider } from '../../../electron/providers/antigravity-provider';
import { CodexProvider } from '../../../electron/providers/codex-provider';
import { GeminiProvider } from '../../../electron/providers/gemini-provider';
import { GrokProvider } from '../../../electron/providers/grok-provider';
import { OpenCodeProvider, mcpConfigFile as opencodeFile } from '../../../electron/providers/opencode-provider';
import { PiProvider, mcpConfigFile as piFile } from '../../../electron/providers/pi-provider';
import type { CLIProvider } from '../../../electron/providers/cli-provider';
import { agyMcpConfigPath } from '../../../electron/services/antigravity';
import { registerMcpConfigHandlers } from '../../../electron/handlers/mcp-config-handlers';
import { withoutToolsNote } from '../../../electron/providers/cli-tools-note';
import { updateSharedJsonSync } from '../../../electron/utils/shared-file';
import { DATA_DIR, privatePath } from '../../../electron/constants';
import { hasPosixModes } from '../../setup/platform-limits';
import { cannotSymlink } from '../../setup/symlink-privilege';
import { pinPlatform } from './win-fake-disk';

const inHome = (...parts: string[]) => path.join(os.homedir(), ...parts);
const geminiFile = () => inHome('.gemini', 'settings.json');
const seed = (file: string, text: string) => { fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, text); };
const read = (file: string) => fs.readFileSync(file, 'utf8');

const UNREADABLE = [
  ['a comma too many', '{\n  "mcpServers": { "mine": { "command": "my-server" } },\n  "theme": "Dracula",\n}\n'],
  ['a comment', '{\n  // kept by hand\n  "security": { "auth": { "selectedType": "oauth-personal" } }\n}\n'],
  ['half a file', '{\n  "mcpServers": { "mine": { "command": "my-ser'],
] as const;

let hooksDir: string;
let warned: () => string;

beforeAll(() => registerMcpConfigHandlers(async () => null));
beforeEach(() => {
  hooksDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tars-hooks-'));
  fs.mkdirSync(path.join(hooksDir, 'gemini'));
  for (const name of ['post-tool-use', 'on-stop', 'session-start', 'session-end', 'notification', 'user-prompt-submit']) {
    fs.writeFileSync(path.join(hooksDir, 'gemini', `${name}.sh`), '');
  }
  for (const dir of ['.gemini', '.codex', '.grok', '.pi', '.opencode', '.config']) fs.rmSync(inHome(dir), { recursive: true, force: true });
  vi.spyOn(console, 'log').mockImplementation(() => {});
  vi.spyOn(console, 'error').mockImplementation(() => {});
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
  warned = () => warn.mock.calls.map((call) => call.join(' ')).join('\n');
});
afterEach(() => {
  vi.restoreAllMocks();
  fs.rmSync(hooksDir, { recursive: true, force: true });
});

describe.each(UNREADABLE)("gemini's settings with %s", (_what, text) => {
  it.each(['darwin', 'linux', 'win32'] as const)('K1, K4. Tars starts on %s: the file is left, and the log names it', async (platform) => {
    seed(geminiFile(), text);
    await new GeminiProvider().configureHooks(hooksDir, platform);
    expect(read(geminiFile())).toBe(text);
    expect(warned()).toContain(geminiFile());
  });

  it('K2, K4. a server registered without the CLI: the file is left, and the call fails naming it', async () => {
    seed(geminiFile(), text);
    await expect(new GeminiProvider().registerMcpServer('docs', 'node', ['/docs.js'])).rejects.toThrow(geminiFile());
    expect(read(geminiFile())).toBe(text);
  });

  it('K3, K4. a server saved or deleted in Settings: the file is left, and the answer says so', async () => {
    seed(geminiFile(), text);
    const saved = await handlers.get('mcp:update')!({}, { provider: 'gemini', name: 'docs', command: 'node', args: ['/docs.js'], env: {} });
    const deleted = await handlers.get('mcp:delete')!({}, { provider: 'gemini', name: 'mine' });
    expect(read(geminiFile())).toBe(text);
    for (const answer of [saved, deleted]) expect(answer).toMatchObject({ success: false, error: expect.stringContaining('settings.json') });
  });
});

describe("K5. gemini's settings that Tars can read", () => {
  const MINE = { mcpServers: { mine: { command: 'my-server' } }, security: { auth: { selectedType: 'oauth-personal' } } };

  it.each([['none', undefined], ['an empty one', ''], ['a blank one', ' \n']] as const)('%s gets the hooks, then a server', async (_what, text) => {
    if (text !== undefined) seed(geminiFile(), text);
    const gemini = new GeminiProvider();
    await gemini.configureHooks(hooksDir, 'linux');
    await gemini.registerMcpServer('docs', 'node', ['/docs.js']);
    const now = JSON.parse(read(geminiFile()));
    expect(JSON.stringify(now.hooks.BeforeAgent)).toContain('user-prompt-submit.sh');
    expect(now.mcpServers).toEqual({ docs: { command: 'node', args: ['/docs.js'] } });
  });

  it('keeps what the person has in it, through the hooks, a server saved and one deleted', async () => {
    seed(geminiFile(), JSON.stringify(MINE));
    await new GeminiProvider().configureHooks(hooksDir, 'linux');
    expect(await handlers.get('mcp:update')!({}, { provider: 'gemini', name: 'docs', command: 'node', args: [], env: { A: 'b' } })).toEqual({ success: true });
    let now = JSON.parse(read(geminiFile()));
    expect(now.mcpServers).toEqual({ ...MINE.mcpServers, docs: { command: 'node', args: [], env: { A: 'b' } } });
    expect(now.security.auth).toEqual(MINE.security.auth);
    expect(now.hooks.BeforeAgent).toHaveLength(1);
    expect(await handlers.get('mcp:delete')!({}, { provider: 'gemini', name: 'docs' })).toEqual({ success: true });
    now = JSON.parse(read(geminiFile()));
    expect(now.mcpServers).toEqual(MINE.mcpServers);
    expect(now.hooks.BeforeAgent).toHaveLength(1);
  });
});

describe('K6. the other CLIs, a server registered then removed over a file Tars cannot read', () => {
  const JSON_BROKEN = UNREADABLE[0][1];
  const TOML_BROKEN = 'model = "x"\n[mcp_servers.mine]\nargs = ["w"][tui]\nnotice = true\n';
  it.each<[string, () => CLIProvider, () => string, string]>([
    ['codex', () => new CodexProvider(), () => inHome('.codex', 'config.toml'), TOML_BROKEN],
    ['grok', () => new GrokProvider(), () => inHome('.grok', 'config.toml'), TOML_BROKEN],
    ['opencode', () => new OpenCodeProvider(), opencodeFile, JSON_BROKEN],
    ['pi', () => new PiProvider(), piFile, JSON_BROKEN],
    ['antigravity', () => new AntigravityProvider(), () => agyMcpConfigPath(), JSON_BROKEN],
    ['amp', () => new AmpProvider(), () => inHome('.config', 'amp', 'settings.json'), JSON_BROKEN],
  ])('%s: left byte for byte', async (_name, provider, file, text) => {
    seed(file(), text);
    // Refused aloud or left with a word in the log, as each does: what counts here is the file.
    await provider().registerMcpServer('docs', 'node', ['/docs.js'], []).catch(() => undefined);
    await provider().removeMcpServer('mine').catch(() => undefined);
    expect(read(file())).toBe(text);
  });
});

/** copyFileSync replaced while `during` runs, by `by`, which is handed the real one. */
const nodeFs = createRequire(import.meta.url)('node:fs') as typeof fs;
async function whileCopying<T>(by: (real: typeof fs.copyFileSync, from: string, to: string) => void, during: () => T | Promise<T>): Promise<T> {
  const real = nodeFs.copyFileSync;
  nodeFs.copyFileSync = ((from: string, to: string) => by(real, from, to)) as typeof fs.copyFileSync;
  syncBuiltinESMExports();
  try { return await during(); } finally { nodeFs.copyFileSync = real; syncBuiltinESMExports(); }
}
const noCopy = () => { throw Object.assign(new Error('EACCES: permission denied'), { code: 'EACCES' }); };
const beside = (file: string) => fs.readdirSync(path.dirname(file)).filter((name) => name !== path.basename(file)).sort();

describe("the copy Tars makes before its first write in another program's file", () => {
  const MINE = '{ "theme": "Dracula",\n  "mcpServers": {} }';
  const add = (key: string, file = geminiFile()) => updateSharedJsonSync<Record<string, unknown>>(file, (now) => ({ ...now, [key]: 1 }));

  it('C1, C2. the file as it was, byte for byte, dated, and one only, whatever Tars writes after', async () => {
    seed(geminiFile(), MINE);
    await new GeminiProvider().configureHooks(hooksDir, 'linux');
    await new GeminiProvider().registerMcpServer('docs', 'node', ['/docs.js']);
    expect(add('later')).toBe('written');
    const copies = beside(geminiFile());
    expect(copies).toHaveLength(1);
    expect(copies[0]).toMatch(/^settings\.json\.tars-backup-\d{4}-\d\d-\d\d$/);
    expect(read(path.join(path.dirname(geminiFile()), copies[0]))).toBe(MINE);
  });

  it('C1. codex\'s config too, which is not JSON', async () => {
    const file = inHome('.codex', 'config.toml');
    seed(file, 'model = "x"\n');
    await new CodexProvider().registerMcpServer('docs', 'node', ['/docs.js'], ['CLAUDE_AGENT_ID']);
    expect(beside(file).map((name) => read(path.join(path.dirname(file), name)))).toEqual(['model = "x"\n']);
  });

  it('C2. nothing to write, no copy', () => {
    seed(geminiFile(), MINE);
    expect(updateSharedJsonSync(geminiFile(), () => undefined)).toBe('unchanged');
    expect(beside(geminiFile())).toEqual([]);
  });

  it.skipIf(!hasPosixModes())('C3. open to nobody the file is not open to', () => {
    for (const mode of [0o600, 0o640]) {
      fs.rmSync(inHome('.gemini'), { recursive: true, force: true });
      seed(geminiFile(), MINE);
      fs.chmodSync(geminiFile(), mode);
      add('a');
      expect(fs.statSync(path.join(path.dirname(geminiFile()), beside(geminiFile())[0])).mode & 0o777).toBe(mode);
    }
  });

  it('C4. it cannot be made: the write fails, and the file is as it was', async () => {
    seed(geminiFile(), MINE);
    await whileCopying(noCopy, () => expect(() => add('a')).toThrow('EACCES'));
    expect(read(geminiFile())).toBe(MINE);
    expect(beside(geminiFile())).toEqual([]);
  });

  it('C5. cut short, it is not kept, and the next write makes a whole one', async () => {
    seed(geminiFile(), MINE);
    await whileCopying((_real, _from, to) => { fs.writeFileSync(to, MINE.slice(0, 9)); throw new Error('ENOSPC'); }, () => expect(() => add('a')).toThrow('ENOSPC'));
    expect(beside(geminiFile())).toEqual([]);
    // One that ends with no error and lacks its end is not taken either: the file is left.
    await whileCopying((_real, _from, to) => fs.writeFileSync(to, MINE.slice(0, 9)), () => expect(add('a')).toBe('busy'));
    expect(read(geminiFile())).toBe(MINE);
    expect(add('a')).toBe('written');
    expect(beside(geminiFile()).map((name) => read(path.join(path.dirname(geminiFile()), name)))).toEqual([MINE]);
  });

  it('C6. the other program writes the file while it is copied: the copy is what it wrote, and so is what Tars adds to', async () => {
    seed(geminiFile(), MINE);
    let wrote = false;
    await whileCopying((real, from, to) => {
      if (!wrote) { wrote = true; fs.writeFileSync(geminiFile(), '{"theme":"Light"}'); }
      real(from, to);
    }, () => expect(add('a')).toBe('written'));
    expect(JSON.parse(read(geminiFile()))).toEqual({ theme: 'Light', a: 1 });
    expect(beside(geminiFile()).map((name) => read(path.join(path.dirname(geminiFile()), name)))).toEqual(['{"theme":"Light"}']);
  });

  it("C7. none of a file that is not there, of an empty one, nor of one of Tars's own", () => {
    add('a');
    expect(beside(geminiFile())).toEqual([]);
    fs.writeFileSync(geminiFile(), ' \n');
    add('a');
    expect(beside(geminiFile())).toEqual([]);
    const own = path.join(DATA_DIR, 'copy-of-none', 'record.json');
    seed(own, '{"a":0}');
    expect(add('a', own)).toBe('written');
    expect(beside(own)).toEqual([]);
  });
});

describe('C9. the copy held by an antivirus on Windows', () => {
  it('is renamed at the next try, and the file is written', () => {
    seed(geminiFile(), '{ "theme": "Dracula" }');
    const real = nodeFs.renameSync;
    let refused = 0;
    nodeFs.renameSync = ((from: string, to: string) => {
      if (String(to).includes('.tars-backup-') && refused++ === 0) throw Object.assign(new Error('EPERM: operation not permitted, rename'), { code: 'EPERM' });
      return real(from, to);
    }) as typeof fs.renameSync;
    syncBuiltinESMExports();
    const unpin = pinPlatform('win32');
    try {
      expect(updateSharedJsonSync<Record<string, unknown>>(geminiFile(), (now) => ({ ...now, a: 1 }))).toBe('written');
    } finally {
      unpin();
      nodeFs.renameSync = real;
      syncBuiltinESMExports();
    }
    expect(refused, 'refused once, then renamed').toBe(2);
    expect(JSON.parse(read(geminiFile()))).toEqual({ theme: 'Dracula', a: 1 });
    const copies = beside(geminiFile());
    expect(copies).toHaveLength(1);
    expect(copies[0]).toMatch(/^settings\.json\.tars-backup-\d{4}-\d\d-\d\d$/);
    expect(read(path.join(path.dirname(geminiFile()), copies[0]))).toBe('{ "theme": "Dracula" }');
  });
});

describe('C8. the copy of a file that a repository could take', () => {
  const MINE = '{ "env": { "KEY": "one" } }';
  const add = (file: string, key = 'a') => updateSharedJsonSync<Record<string, unknown>>(file, (now) => ({ ...now, [key]: 1 }));
  const ROOT = privatePath('settings-copies');
  /** The copies of a file in Tars's private folder, by the file's real path. */
  const copiesOf = (file: string) => {
    const real = fs.realpathSync(file);
    const dir = path.join(ROOT, path.dirname(real).replace(/^([A-Za-z]):/, '$1'));
    const names = fs.existsSync(dir) ? fs.readdirSync(dir) : [];
    expect(names.every((name) => name.startsWith(`${path.basename(file)}.tars-backup-`)), names.join()).toBe(true);
    return names.map((name) => path.join(dir, name));
  };
  const PLACES = ['work', 'dotfiles', '.git', '.claude'].map((name) => inHome(name));
  const clean = () => { for (const dir of [ROOT, ...PLACES]) fs.rmSync(dir, { recursive: true, force: true }); };
  beforeEach(clean);
  afterEach(clean);

  it.each([['a repository', true], ['a folder git does not follow yet', false]])("a project's own file, in %s: kept away from it, once, with its mode", (_what, git) => {
    const file = inHome('work', 'app', '.claude', 'settings.local.json');
    seed(file, MINE);
    fs.chmodSync(file, 0o600);
    if (git) fs.mkdirSync(inHome('work', 'app', '.git'));
    expect(add(file)).toBe('written');
    expect(add(file, 'b')).toBe('written');
    expect(beside(file)).toEqual([]);
    expect(copiesOf(file).map(read)).toEqual([MINE]);
    if (hasPosixModes()) expect(fs.statSync(copiesOf(file)[0]).mode & 0o777).toBe(0o600);
  });

  it("a CLI's file in a home that is a repository: not beside, and git takes nothing of where it goes", () => {
    fs.mkdirSync(inHome('.git'));
    seed(geminiFile(), MINE);
    expect(add(geminiFile())).toBe('written');
    expect(beside(geminiFile())).toEqual([]);
    expect(copiesOf(geminiFile()).map(read)).toEqual([MINE]);
    expect(read(path.join(ROOT, '.gitignore'))).toBe('*\n');
  });

  it("a CLI's folder that is a repository of its own: not beside", () => {
    const file = inHome('.claude', 'settings.json');
    seed(file, MINE);
    fs.mkdirSync(inHome('.claude', '.git'));
    expect(add(file)).toBe('written');
    expect(beside(file)).toEqual(['.git']);
    expect(copiesOf(file).map(read)).toEqual([MINE]);
  });

  it.skipIf(cannotSymlink())("a CLI's file that is a link into the dotfiles: beside neither", () => {
    const real = inHome('dotfiles', 'claude', 'settings.json');
    seed(real, MINE);
    fs.mkdirSync(inHome('.claude'), { recursive: true });
    const link = inHome('.claude', 'settings.json');
    fs.symlinkSync(real, link);
    expect(add(link)).toBe('written');
    expect(fs.lstatSync(link).isSymbolicLink()).toBe(true);
    expect([beside(link), beside(real)]).toEqual([[], []]);
    expect(copiesOf(link).map(read)).toEqual([MINE]);
  });

  it("a CLI's file outside any repository stays the usual case: beside, and nothing in Tars's folder", () => {
    seed(geminiFile(), MINE);
    expect(add(geminiFile())).toBe('written');
    expect(beside(geminiFile())).toHaveLength(1);
    expect(fs.existsSync(ROOT)).toBe(false);
  });
});

describe("what an agent's terminal says when Tars left its CLI's file", () => {
  /** What Tars does at each start: the hooks, then its first server. */
  const tarsStarts = async (cli: CLIProvider) => {
    await cli.configureHooks(hooksDir, 'linux').catch(() => undefined);
    await cli.registerMcpServer('claude-mgr-orchestrator', 'node', ['/o.js'], []).catch(() => undefined);
  };
  /** A file left by an earlier test is forgotten once Tars has written it. */
  const writtenSince = async () => { seed(geminiFile(), '{}'); await tarsStarts(new GeminiProvider()); };

  it.each(UNREADABLE)('N1. gemini, %s: no tools, and why', async (_what, text) => {
    seed(geminiFile(), text);
    await tarsStarts(new GeminiProvider());
    const said = withoutToolsNote('gemini')!;
    expect(said).toContain("[Tars] This Gemini agent starts without Tars's tools");
    expect(said).toContain('cannot see when it works');
    expect(said).toContain(`Tars could not read ${geminiFile()} as strict JSON`);
    expect(said).not.toMatch(/[\u2013\u2014]/);
  });

  it("N2. a commented file that holds Tars's lines already: nothing is missing, nothing is said", async () => {
    await writtenSince();
    seed(geminiFile(), read(geminiFile()).replace('{', '{ // kept by hand'));
    await tarsStarts(new GeminiProvider());
    expect(withoutToolsNote('gemini')).toBeUndefined();
  });

  it("N2. one that holds Tars's tools and not its hooks: only that is said", async () => {
    seed(geminiFile(), '{ // kept by hand\n "mcpServers": { "claude-mgr-orchestrator": { "command": "node" } } }');
    await tarsStarts(new GeminiProvider());
    expect(withoutToolsNote('gemini')).toMatch(/^\[Tars\] Tars cannot see when this Gemini agent works: /);
  });

  it('N3. nothing was left, or it was written since: nothing is said, nor of another CLI', async () => {
    seed(geminiFile(), UNREADABLE[0][1]);
    await tarsStarts(new GeminiProvider());
    for (const other of ['claude', 'codex', 'grok', 'qwen', 'pi']) expect(withoutToolsNote(other), other).toBeUndefined();
    await writtenSince();
    expect(withoutToolsNote('gemini')).toBeUndefined();
  });

  it('N5. a copy that could not be made: that is the reason given', async () => {
    seed(geminiFile(), '{ "theme": "Dracula" }');
    await whileCopying(noCopy, () => tarsStarts(new GeminiProvider()));
    expect(withoutToolsNote('gemini')).toContain(`Tars could not copy or write ${geminiFile()} (EACCES)`);
    await writtenSince();
  });

  it.each<[string, string, () => CLIProvider, () => string]>([
    ['codex', 'Codex', () => new CodexProvider(), () => inHome('.codex', 'config.toml')],
    ['grok', 'Grok', () => new GrokProvider(), () => inHome('.grok', 'config.toml')],
  ])('N4. %s, a config that does not parse: no tools, and why', async (binary, name, provider, file) => {
    seed(file(), 'model = "x"\nargs = ["w"][tui]\n');
    await provider().registerMcpServer('claude-mgr-orchestrator', 'node', ['/o.js'], []).catch(() => undefined);
    const said = withoutToolsNote(binary)!;
    expect(said).toContain(`[Tars] This ${name} agent starts without Tars's tools: Tars could not read ${file()} as TOML`);
    expect(said).not.toContain('cannot see');
  });
});

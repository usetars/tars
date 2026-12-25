import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import * as fs from 'fs';
import * as path from 'path';
import * as os from 'os';

import { pinPlatform } from './win-fake-disk';

/**
 * Where Tars writes for grok: the folder grok itself reads (2.1.0, t-ee19a85b).
 *
 * grok 2.0.21 keeps its configuration, its sign-in, its hooks and its sessions in one folder: `$GROK_HOME`, or
 * `~/.grok` when that is unset (its docs, 05-configuration.md:878, 17-sessions.md:18). Tars writes into it: its MCP
 * servers (`grok mcp add`, or `config.toml` when that fails), and with 2.1.0 its hooks. A test Tars runs on a home of its
 * own (scripts/sandbox.sh, `~/Tars-sandbox`), beside the owner's, whose `~/.grok` holds his premium sign-in.
 *
 * How it fails, written before the code:
 *  1. The folder is read once, when the provider is made at import, and kept: a HOME or a GROK_HOME that differs at the
 *     moment of the write is not seen, and Tars writes into the folder of another moment, the owner's included.
 *  2. A GROK_HOME in Tars's environment is ignored: grok, started with that environment, reads that folder, while Tars
 *     writes its servers into HOME/.grok, where grok never looks; or the other way round, a GROK_HOME naming the
 *     owner's folder is followed by grok and not by Tars, and nobody sees which one was written.
 *  3. An empty GROK_HOME is taken as a folder: grok falls back to ~/.grok on an empty value, so must Tars.
 *  4. Under a home of its own, a write lands under the account's real home (os.userInfo().homedir, which HOME does
 *     not move): never. Every file Tars writes for grok is under the folder grok reads.
 */

let tmpDir: string;
let unpin: () => void;
let mockExecFileSync: ReturnType<typeof vi.fn>;
const savedGrokHome = process.env.GROK_HOME;

vi.mock('os', async (importOriginal) => {
  const mod = await importOriginal<typeof import('os')>();
  return { ...mod, homedir: () => tmpDir };
});

// A CLI is started through held-exec, never with the main process held (BAC-1241): the same mock answers for it.
vi.mock('../../../electron/core/held-exec', () => ({
  execFileHeldAsync: async (...args: unknown[]) => ({ stdout: String(mockExecFileSync(...args) ?? ''), stderr: '' }),
}));
vi.mock('child_process', () => ({
  execFileSync: (...args: unknown[]) => mockExecFileSync(...args),
}));

beforeEach(() => {
  vi.resetModules();
  unpin = pinPlatform('linux');
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'grok-home-test-'));
  delete process.env.GROK_HOME;
  // `grok mcp add` fails here, so the provider writes config.toml itself: the write whose place is checked.
  mockExecFileSync = vi.fn(() => { throw Object.assign(new Error('grok: not found'), { code: 'ENOENT' }); });
});

afterEach(() => {
  vi.restoreAllMocks();
  unpin();
  if (savedGrokHome === undefined) delete process.env.GROK_HOME; else process.env.GROK_HOME = savedGrokHome;
});

async function getProvider() {
  const { GrokProvider } = await import('../../../electron/providers/grok-provider');
  return new GrokProvider();
}

const filesUnder = (dir: string): string[] => {
  if (!fs.existsSync(dir)) return [];
  return fs.readdirSync(dir, { recursive: true, withFileTypes: true }).filter((e) => e.isFile()).map((e) => path.join(e.parentPath, e.name));
};

describe('grok\'s folder, read at each write (1)', () => {
  it('a HOME that changed after the provider was made: the servers go to the new one, never the old', async () => {
    const provider = await getProvider();
    const before = tmpDir;
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'grok-home-later-'));
    await provider.registerMcpServer('tars-test', '/bin/node', ['/srv/bundle.js']);
    expect(fs.existsSync(path.join(tmpDir, '.grok', 'config.toml'))).toBe(true);
    expect(filesUnder(path.join(before, '.grok'))).toEqual([]);
  });

  it('a GROK_HOME set after the provider was made is the folder written', async () => {
    const provider = await getProvider();
    const grokHome = path.join(tmpDir, 'elsewhere', 'grok');
    process.env.GROK_HOME = grokHome;
    await provider.registerMcpServer('tars-test', '/bin/node', ['/srv/bundle.js']);
    expect(fs.readFileSync(path.join(grokHome, 'config.toml'), 'utf8')).toContain('[mcp_servers.tars-test]');
    expect(filesUnder(path.join(tmpDir, '.grok'))).toEqual([]);
  });
});

describe('GROK_HOME, as grok reads it (2, 3)', () => {
  it('names the folder of the settings, the MCP servers and the skills', async () => {
    const grokHome = path.join(tmpDir, 'grok-home');
    process.env.GROK_HOME = grokHome;
    const provider = await getProvider();
    expect(provider.getHookConfig().settingsFile).toBe(path.join(grokHome, 'hooks', 'tars.json'));
    expect(provider.getHookConfig().configDir).toBe(grokHome);
    expect(provider.getSkillDirectories()[0]).toBe(path.join(grokHome, 'skills'));
    expect(provider.isMcpServerRegistered('tars-test', '/srv/bundle.js')).toBe(false);
    await provider.registerMcpServer('tars-test', '/bin/node', ['/srv/bundle.js']);
    expect(provider.isMcpServerRegistered('tars-test', '/srv/bundle.js')).toBe(true);
  });

  it('an empty GROK_HOME is no folder: HOME/.grok, as grok does', async () => {
    process.env.GROK_HOME = '';
    const provider = await getProvider();
    expect(provider.getHookConfig().configDir).toBe(path.join(tmpDir, '.grok'));
  });

  it('removing a server takes it out of the folder grok reads', async () => {
    const grokHome = path.join(tmpDir, 'grok-home');
    process.env.GROK_HOME = grokHome;
    const provider = await getProvider();
    await provider.registerMcpServer('tars-test', '/bin/node', ['/srv/bundle.js']);
    await provider.removeMcpServer('tars-test');
    expect(fs.readFileSync(path.join(grokHome, 'config.toml'), 'utf8')).not.toContain('tars-test');
  });
});

describe('never the account\'s real home under a home of its own (4)', () => {
  it('every file written is under the folder grok reads, none under os.userInfo().homedir', async () => {
    const real = (await vi.importActual<typeof import('os')>('os')).userInfo().homedir;
    const provider = await getProvider();
    await provider.registerMcpServer('tars-test', '/bin/node', ['/srv/bundle.js']);
    const written = filesUnder(tmpDir);
    expect(written.length).toBeGreaterThan(0);
    for (const f of written) expect(f.startsWith(path.join(tmpDir, '.grok') + path.sep)).toBe(true);
    expect(filesUnder(path.join(tmpDir, '.grok')).some((f) => f.startsWith(path.join(real, '.grok') + path.sep))).toBe(false);
    expect(provider.getHookConfig().configDir).not.toBe(path.join(real, '.grok'));
  });
});

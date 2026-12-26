import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

import { CMD_SHIM_NODE } from './win-fake-disk';
import { HOLD_MAX_MS, longestHold } from '../../setup/longest-hold';

/**
 * Tars goes on answering while a CLI adds or removes an MCP server, at the start and from the settings (BAC-1241).
 *
 * How it fails, written before the code:
 * 1. The main process waits for the CLI: nothing else runs for as long as it takes, and it takes 0.3 to 2 s.
 * 2. A CLI that never answers is waited for without end: the servers after it are never registered.
 * 3. One that never answers leaves the server out: Tars must then write the CLI's own file, as when the CLI is absent.
 * 4. One provider of the four keeps the old way, or a new one takes it.
 * What a CLI is started with, and what an absent one gives, are in mcp-registration-cli.test.ts. The fake CLIs are found
 * by name on the PATH, as the real ones are.
 */

let root: string;
let home: string;
let savedPath: string | undefined;

vi.mock('os', async (importOriginal) => {
  const mod = await importOriginal<typeof import('os')>();
  return { ...mod, homedir: () => home };
});
vi.mock('electron', () => ({ app: { getAppPath: () => root }, ipcMain: { handle: vi.fn() } }));

const CLIS = ['claude', 'codex', 'gemini', 'grok'] as const;
type Cli = typeof CLIS[number];
const NAME = 'tars-served';
const FILE: Record<Cli, string[]> = {
  claude: ['.claude', 'mcp.json'], codex: ['.codex', 'config.toml'], gemini: ['.gemini', 'settings.json'], grok: ['.grok', 'config.toml'],
};

/** A CLI that ends after `ms`, or never. */
function installCli(cli: Cli, ms: number | null) {
  const script = path.join(root, 'bin', `${cli}.js`);
  fs.writeFileSync(script, ms === null ? 'setInterval(() => {}, 1000);\n' : `setTimeout(() => {}, ${ms});\n`);
  if (process.platform === 'win32') fs.writeFileSync(path.join(root, 'bin', `${cli}.cmd`), CMD_SHIM_NODE(`${cli}.js`));
  else fs.writeFileSync(path.join(root, 'bin', cli), `#!${process.execPath}\nrequire(${JSON.stringify(script)});\n`, { mode: 0o755 });
}
const provider = async (cli: Cli) => (await import('../../../electron/providers')).getProvider(cli);

beforeEach(async () => {
  vi.resetModules();
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'tars-mcp-waits-'));
  home = path.join(root, 'home');
  fs.mkdirSync(home);
  fs.mkdirSync(path.join(root, 'bin'));
  savedPath = process.env.PATH;
  process.env.PATH = [path.join(root, 'bin'), path.dirname(process.execPath)].join(path.delimiter);
  vi.spyOn(console, 'log').mockImplementation(() => {});
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  // Loaded before anything is measured: the first import is work of its own.
  await provider('claude');
});
afterEach(() => {
  process.env.PATH = savedPath;
  vi.restoreAllMocks();
  fs.rmSync(root, { recursive: true, force: true });
});

describe('Tars goes on while a CLI takes its time', () => {
  it.each(CLIS)('1. %s takes 1.5 s to remove a server', async (cli) => {
    installCli(cli, 1500);
    const its = await provider(cli);
    const started = performance.now();
    expect(await longestHold(() => its.removeMcpServer(NAME))).toBeLessThan(HOLD_MAX_MS);
    expect(performance.now() - started).toBeGreaterThan(1400);
  }, 30_000);

  it.each(['codex', 'gemini', 'grok'] as const)('1. %s takes 1.5 s to add one', async (cli) => {
    installCli(cli, 1500);
    const its = await provider(cli);
    expect(await longestHold(() => its.registerMcpServer(NAME, 'node', ['/r/bundle.js']))).toBeLessThan(HOLD_MAX_MS);
    expect(fs.existsSync(path.join(home, ...FILE[cli]))).toBe(false);
  }, 30_000);

  it('2 and 3. one that never answers is given up on, and the server is in its file', async () => {
    const adding = ['codex', 'gemini', 'grok'] as const;
    for (const cli of adding) installCli(cli, null);
    await Promise.all(adding.map(async cli => (await provider(cli)).registerMcpServer(NAME, 'node', ['/r/bundle.js'])));
    for (const cli of adding) expect(fs.readFileSync(path.join(home, ...FILE[cli]), 'utf-8')).toContain(NAME);
  }, 40_000);

  it('4. no provider waits for a program with the main process held', () => {
    const dir = path.resolve(__dirname, '../../../electron/providers');
    const held = fs.readdirSync(dir).filter(name => name.endsWith('.ts'))
      .filter(name => /\b(execFileSync|execSync|spawnSync|execCliSync)\s*\(/.test(fs.readFileSync(path.join(dir, name), 'utf-8').replace(/\/\*[\s\S]*?\*\/|\/\/.*$/gm, '')));
    expect(held).toEqual([]);
  });
});

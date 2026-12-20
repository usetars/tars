import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

/**
 * The CODEX_HOME contract of the two handlers that read or write codex's folder.
 *
 * codex reads its config, sessions and model cache under CODEX_HOME, else ~/.codex, as codexHome() resolves it
 * (providers/codex-cli.ts, the one codex-sessions and the codex provider already use). Settings > MCP
 * (handlers/mcp-config-handlers.ts) and fs:read-project-files (handlers/ipc-handlers.ts) hardcoded ~/.codex instead,
 * so a CODEX_HOME set in the environment left them writing MCP servers to one folder and reading files from another
 * than the codex Tars starts.
 *
 * How it can fail, written before the fix (2026-12-19):
 * 1. CODEX_HOME is set but ignored: mcp:update writes ~/.codex/config.toml and mcp:list reads it, and
 *    fs:read-project-files reads ~/.codex while refusing $CODEX_HOME.
 * 2. A Windows path: the config file or the root is not built with path.join, or a trailing separator in CODEX_HOME
 *    is not normalized, so the path is wrong on Windows (or doubled everywhere).
 * 3. CODEX_HOME is empty or whitespace: it must fall back to ~/.codex, as codexHome() does.
 * 4. CODEX_HOME is set by a login shell: Tars hands codex the home it reads and writes itself
 *    (providers/codex-provider.ts buildInteractiveCommand), so these handlers use Tars's own CODEX_HOME and never
 *    the one an rc file prints.
 * 5. CODEX_HOME is relative: codexHome() returns it as spelled, so mcp:update writes it against Tars's cwd while the
 *    codex terminal reads it against the project's, and fs:read-project-files drops the root for not being absolute.
 * 6. CODEX_HOME points at a credentials folder (~/.ssh, ~/.config): fs:read-project-files adds it as a root and hands
 *    its files to the window, although SECURITY.md guarantees none is read.
 */

type Handler = (event: unknown, ...args: unknown[]) => Promise<unknown>;
const handlers = vi.hoisted(() => new Map<string, Handler>());

vi.mock('node-pty', () => ({ spawn: vi.fn() }));
vi.mock('electron-updater', () => ({
  autoUpdater: {
    autoDownload: false, autoInstallOnAppQuit: true,
    on: vi.fn(), checkForUpdates: vi.fn(), downloadUpdate: vi.fn(), quitAndInstall: vi.fn(),
  },
}));
vi.mock('electron', () => ({
  app: {
    getPath: () => os.homedir(), getAppPath: () => process.cwd(), isPackaged: false,
    getVersion: () => '2.1.0', getName: () => 'Tars', on: vi.fn(), whenReady: vi.fn(),
  },
  BrowserWindow: Object.assign(vi.fn(), { getAllWindows: () => [] }),
  Notification: vi.fn(),
  ipcMain: { handle: (channel: string, handler: Handler) => { handlers.set(channel, handler); } },
  protocol: { handle: vi.fn(), registerSchemesAsPrivileged: vi.fn() },
  session: { defaultSession: { webRequest: { onHeadersReceived: vi.fn() } } },
  shell: { openExternal: vi.fn() },
  dialog: { showOpenDialog: vi.fn() },
}));

import { registerIpcHandlers, type IpcHandlerDependencies } from '../../../electron/handlers/ipc-handlers';
import { codexHome } from '../../../electron/providers/codex-cli';
import type { AgentStatus } from '../../../electron/types';

const agents = new Map<string, AgentStatus>();

function deps(): IpcHandlerDependencies {
  const fixed: Record<string, unknown> = { agents, getClaudeSkills: async () => [] };
  return new Proxy(fixed, {
    get(target, key: string) {
      if (key in target) return target[key];
      target[key] = key.endsWith('ptyProcesses') ? new Map() : vi.fn();
      return target[key];
    },
  }) as unknown as IpcHandlerDependencies;
}

const home = os.homedir();
const homeCodex = path.join(home, '.codex');
const originalCodexHome = process.env.CODEX_HOME;
const originalShell = process.env.SHELL;
let tempDirs: string[] = [];

function tempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

const mcpList = async (): Promise<Array<{ name: string }>> => {
  const answer = await handlers.get('mcp:list')!({}, { provider: 'codex' }) as { servers?: Array<{ name: string }> };
  return answer.servers ?? [];
};
const mcpUpdate = (name: string, command: string) =>
  handlers.get('mcp:update')!({}, { provider: 'codex', name, command, args: [], env: {} }) as Promise<{ success: boolean; error?: string }>;
const readProject = async (base: string, rel: string): Promise<Record<string, string>> => {
  const answer = await handlers.get('fs:read-project-files')!({}, { paths: [base], relative: [rel] }) as { files: Record<string, string> };
  return answer.files;
};

beforeEach(() => {
  handlers.clear();
  agents.clear();
  registerIpcHandlers(deps());
  fs.rmSync(homeCodex, { recursive: true, force: true });
  delete process.env.CODEX_HOME;
});

afterEach(() => {
  if (originalCodexHome === undefined) delete process.env.CODEX_HOME;
  else process.env.CODEX_HOME = originalCodexHome;
  if (originalShell === undefined) delete process.env.SHELL;
  else process.env.SHELL = originalShell;
  for (const dir of tempDirs) fs.rmSync(dir, { recursive: true, force: true });
  tempDirs = [];
  fs.rmSync(homeCodex, { recursive: true, force: true });
});

describe('mcp-config-handlers, codex', () => {
  it('1. CODEX_HOME set: writes and reads $CODEX_HOME/config.toml, never ~/.codex/config.toml', async () => {
    const codexHome = tempDir('tars-codex-home-');
    fs.mkdirSync(homeCodex, { recursive: true });
    fs.writeFileSync(path.join(homeCodex, 'config.toml'), '[mcp_servers.home_only]\ncommand = "home"\n');
    process.env.CODEX_HOME = codexHome;

    expect((await mcpUpdate('docs', 'node')).success).toBe(true);
    expect(fs.readFileSync(path.join(codexHome, 'config.toml'), 'utf8')).toContain('[mcp_servers.docs]');
    expect(fs.readFileSync(path.join(homeCodex, 'config.toml'), 'utf8')).toBe('[mcp_servers.home_only]\ncommand = "home"\n');
    expect((await mcpList()).map(s => s.name)).toEqual(['docs']);
  });

  it('2. Windows path: the config file is joined with the platform separator', async () => {
    const codexHome = tempDir('tars-codex-home-');
    process.env.CODEX_HOME = codexHome + path.sep;

    expect((await mcpUpdate('win', 'node')).success).toBe(true);
    const expected = path.join(codexHome, 'config.toml');
    expect(fs.existsSync(expected)).toBe(true);
    if (process.platform === 'win32') {
      expect(expected).toContain('\\');
      expect(expected).not.toContain('/');
    }
  });

  it('3. CODEX_HOME empty or whitespace falls back to ~/.codex', async () => {
    fs.mkdirSync(homeCodex, { recursive: true });
    fs.writeFileSync(path.join(homeCodex, 'config.toml'), '[mcp_servers.home_only]\ncommand = "home"\n');

    for (const empty of ['', '   ']) {
      process.env.CODEX_HOME = empty;
      expect((await mcpList()).map(s => s.name)).toEqual(['home_only']);
    }
  });

  it.skipIf(process.platform === 'win32')('4. a login shell\'s CODEX_HOME is not used: Tars\'s own ~/.codex is', async () => {
    const shellHome = path.join(tempDir('tars-codex-shell-home-'), 'codex');
    const shell = path.join(tempDir('tars-codex-shell-'), 'fake-shell.sh');
    fs.writeFileSync(shell, `#!/bin/sh\nprintf '\\n__TARS_CODEX_HOME__=%s\\n' '${shellHome}'\n`, { mode: 0o755 });
    process.env.SHELL = shell;
    fs.mkdirSync(homeCodex, { recursive: true });
    fs.writeFileSync(path.join(homeCodex, 'config.toml'), '[mcp_servers.home_only]\ncommand = "home"\n');

    expect((await mcpList()).map(s => s.name)).toEqual(['home_only']);
    expect((await mcpUpdate('docs', 'node')).success).toBe(true);
    expect(fs.readFileSync(path.join(homeCodex, 'config.toml'), 'utf8')).toContain('[mcp_servers.docs]');
    expect(fs.existsSync(shellHome)).toBe(false);
  });

  it('5. CODEX_HOME relative: codexHome() resolves it once, and mcp:update and mcp:list use that absolute path', async () => {
    const codexDir = tempDir('tars-codex-rel-');
    const relative = path.relative(process.cwd(), codexDir);
    fs.mkdirSync(homeCodex, { recursive: true });
    fs.writeFileSync(path.join(homeCodex, 'config.toml'), '[mcp_servers.home_only]\ncommand = "home"\n');
    process.env.CODEX_HOME = relative;

    expect(codexHome({ CODEX_HOME: relative } as NodeJS.ProcessEnv)).toBe(path.resolve(relative));
    expect((await mcpUpdate('docs', 'node')).success).toBe(true);
    expect(fs.readFileSync(path.join(codexDir, 'config.toml'), 'utf8')).toContain('[mcp_servers.docs]');
    expect(fs.readFileSync(path.join(homeCodex, 'config.toml'), 'utf8')).toBe('[mcp_servers.home_only]\ncommand = "home"\n');
    expect((await mcpList()).map(s => s.name)).toEqual(['docs']);
  });
});

describe('ipc-handlers fs:read-project-files, codex', () => {
  it('1. CODEX_HOME set: reads under $CODEX_HOME, never ~/.codex', async () => {
    const codexHome = tempDir('tars-codex-home-');
    const file = 'codex-config.toml';
    fs.writeFileSync(path.join(codexHome, file), 'from-codex-home');
    fs.mkdirSync(homeCodex, { recursive: true });
    fs.writeFileSync(path.join(homeCodex, file), 'from-dot-codex');
    process.env.CODEX_HOME = codexHome;

    expect(Object.values(await readProject(codexHome, file))).toEqual(['from-codex-home']);
    expect(await readProject(homeCodex, file)).toEqual({});
  });

  it('2. Windows path: a trailing separator in CODEX_HOME still names the folder itself', async () => {
    const codexHome = tempDir('tars-codex-home-');
    fs.writeFileSync(path.join(codexHome, 'codex-config.toml'), 'from-codex-home');
    process.env.CODEX_HOME = codexHome + path.sep;

    expect(Object.values(await readProject(codexHome, 'codex-config.toml'))).toEqual(['from-codex-home']);
  });

  it('3. CODEX_HOME empty or whitespace falls back to ~/.codex', async () => {
    const file = 'codex-config.toml';
    fs.mkdirSync(homeCodex, { recursive: true });
    fs.writeFileSync(path.join(homeCodex, file), 'from-dot-codex');

    for (const empty of ['', '   ']) {
      process.env.CODEX_HOME = empty;
      expect(Object.values(await readProject(homeCodex, file))).toEqual(['from-dot-codex']);
    }
  });

  it.skipIf(process.platform === 'win32')('4. a login shell\'s CODEX_HOME is not used: Tars\'s own ~/.codex is', async () => {
    const shellHome = path.join(tempDir('tars-codex-shell-home-'), 'codex');
    const shell = path.join(tempDir('tars-codex-shell-'), 'fake-shell.sh');
    fs.writeFileSync(shell, `#!/bin/sh\nprintf '\\n__TARS_CODEX_HOME__=%s\\n' '${shellHome}'\n`, { mode: 0o755 });
    process.env.SHELL = shell;
    const file = 'codex-config.toml';
    fs.mkdirSync(homeCodex, { recursive: true });
    fs.writeFileSync(path.join(homeCodex, file), 'from-dot-codex');

    expect(Object.values(await readProject(homeCodex, file))).toEqual(['from-dot-codex']);
    expect(fs.existsSync(shellHome)).toBe(false);
  });

  it('5. CODEX_HOME relative: reads under the resolved absolute path', async () => {
    const codexHome = tempDir('tars-codex-rel-');
    fs.writeFileSync(path.join(codexHome, 'codex-config.toml'), 'from-relative-codex-home');
    const relative = path.relative(process.cwd(), codexHome);
    process.env.CODEX_HOME = relative;

    expect(Object.values(await readProject(path.resolve(relative), 'codex-config.toml'))).toEqual(['from-relative-codex-home']);
  });

  it('6. CODEX_HOME in a credentials folder: fs:read-project-files opens none of ~/.ssh or ~/.config', async () => {
    const ssh = path.join(home, '.ssh');
    const config = path.join(home, '.config', 'gh');
    const sshExisted = fs.existsSync(ssh);
    const configExisted = fs.existsSync(config);
    fs.mkdirSync(ssh, { recursive: true });
    fs.mkdirSync(config, { recursive: true });
    fs.writeFileSync(path.join(ssh, 'config'), 'Host github.com');
    fs.writeFileSync(path.join(config, 'hosts.yml'), 'github.com: token');
    try {
      for (const [dir, file] of [[ssh, 'config'], [config, 'hosts.yml']] as const) {
        process.env.CODEX_HOME = dir;
        expect(await readProject(dir, file), dir).toEqual({});
      }
    } finally {
      fs.rmSync(path.join(ssh, 'config'), { force: true });
      fs.rmSync(path.join(config, 'hosts.yml'), { force: true });
      if (!sshExisted) fs.rmSync(ssh, { recursive: true, force: true });
      if (!configExisted) fs.rmSync(config, { recursive: true, force: true });
    }
  });
});

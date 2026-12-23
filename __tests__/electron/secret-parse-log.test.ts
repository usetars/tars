import { describe, it, expect, vi, beforeAll, beforeEach, afterEach, afterAll } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { parse as parseToml } from 'smol-toml';

/**
 * Main process logs: a broken JSON or TOML settings file is described by its error type and position only, never by
 * the parser's message, which can quote a secret from the file (BAC-932 step 2, on the rule of utils/secret-file.ts).
 *
 * Every way it can fail, written before the code (2026-12-19):
 *  S1. settings:get logs the JSON.parse message for a broken ~/.claude/settings.json, quoting a fake key.
 *  S2. mcp:list logs the JSON.parse message for broken MCP settings (claude, gemini, opencode, pi), quoting a fake key.
 *  S3. mcpConfigPathFor logs err.message for a broken ~/.claude/mcp.json, quoting a fake key.
 *  S4. AmpProvider logs the raw JSON.parse error for a broken ~/.config/amp/settings.json, quoting a fake key.
 *  S5. bus-store.loadBus logs the raw JSON.parse error for a broken ~/.tars/bus.json, quoting a fake key.
 *  S6. agent-queues.keptQueueRefs logs err.message for a broken ~/.tars-private/agent-queues.json, quoting a fake key.
 *  S7. template:list and teamTemplate:list log the raw JSON.parse error for broken template files, quoting a fake key.
 *  S8. describeSecretFileError drops the position for JSON and TOML parse errors, or leaks the parser text; fs errors
 *      keep their code.
 *  S9. The answer sent to the window follows the logs' rule: a parser's error is its type and position, while an error
 *      Tars wrote itself keeps its sentence.
 */

type Handler = (event: unknown, ...args: unknown[]) => Promise<unknown> | unknown;
const handlers = vi.hoisted(() => new Map<string, Handler>());

const { tmpHome } = vi.hoisted(() => ({
  tmpHome: process.getBuiltinModule('node:path').join(
    process.getBuiltinModule('node:os').tmpdir(),
    `tars-secret-parse-${process.pid}-${Date.now()}`,
  ),
}));

vi.mock('os', async (importOriginal) => {
  const actual = await importOriginal<typeof import('os')>();
  return { ...actual, homedir: () => tmpHome, default: { ...actual, homedir: () => tmpHome } };
});
vi.mock('node-pty', () => ({ spawn: vi.fn() }));
vi.mock('electron-updater', () => ({
  autoUpdater: {
    autoDownload: false, autoInstallOnAppQuit: true,
    on: vi.fn(), checkForUpdates: vi.fn(), downloadUpdate: vi.fn(), quitAndInstall: vi.fn(),
  },
}));
vi.mock('electron', () => ({
  app: {
    getPath: () => tmpHome, getAppPath: () => process.cwd(), isPackaged: false,
    getVersion: () => '2.1.0', getName: () => 'Tars', on: vi.fn(), whenReady: vi.fn(),
  },
  BrowserWindow: vi.fn(),
  Notification: vi.fn(),
  ipcMain: { handle: (channel: string, handler: Handler) => { handlers.set(channel, handler); } },
  protocol: { handle: vi.fn(), registerSchemesAsPrivileged: vi.fn() },
  shell: { openExternal: vi.fn() },
  dialog: { showOpenDialog: vi.fn() },
}));

import { registerIpcHandlers, type IpcHandlerDependencies } from '../../electron/handlers/ipc-handlers';
import { registerMcpConfigHandlers } from '../../electron/handlers/mcp-config-handlers';
import { registerTemplateHandlers } from '../../electron/handlers/template-handlers';
import { registerTeamTemplateHandlers } from '../../electron/handlers/team-template-handlers';
import { mcpConfigPathFor } from '../../electron/services/mcp-roles';
import { AmpProvider } from '../../electron/providers/amp-provider';
import { loadBus } from '../../electron/services/bus-store';
import { keptQueueRefs, QUEUES_FILE } from '../../electron/services/agent-queues';
import { describeSecretFileError, secretFileErrorForWindow } from '../../electron/utils/secret-file';
import { BUS_FILE, DATA_DIR } from '../../electron/constants';

const KEY = 'sk-live-0123456789abcdef';

function deps(): IpcHandlerDependencies {
  const fn = () => vi.fn() as never;
  return new Proxy({}, {
    get(target: Record<string, unknown>, key: string) {
      if (key in target) return target[key];
      const value = key.endsWith('ptyProcesses') || key === 'agents' ? new Map() : fn();
      target[key] = value;
      return value;
    },
  }) as IpcHandlerDependencies;
}

function captureConsole() {
  const calls: unknown[][] = [];
  const errorSpy = vi.spyOn(console, 'error').mockImplementation((...args: unknown[]) => { calls.push(args); });
  const warnSpy = vi.spyOn(console, 'warn').mockImplementation((...args: unknown[]) => { calls.push(args); });
  return {
    text: () => calls.flat().map(value => value instanceof Error ? `${value.name}: ${value.message}` : String(value)).join(' '),
    restore: () => { errorSpy.mockRestore(); warnSpy.mockRestore(); },
  };
}

beforeAll(() => {
  registerIpcHandlers(deps());
  registerMcpConfigHandlers();
  registerTemplateHandlers();
  registerTeamTemplateHandlers();
});

beforeEach(() => {
  for (const dir of ['.claude', '.gemini', '.opencode', '.pi', '.config/amp', '.tars', '.tars-private']) {
    fs.mkdirSync(path.join(tmpHome, dir), { recursive: true });
  }
});

afterEach(() => {
  vi.restoreAllMocks();
});

afterAll(() => {
  fs.rmSync(tmpHome, { recursive: true, force: true });
});

describe('main process logs on a broken secret-bearing file', () => {
  it('S1. settings:get logs the type and position, never the fake key', async () => {
    const settingsFile = path.join(tmpHome, '.claude', 'settings.json');
    fs.writeFileSync(settingsFile, KEY);
    const captured = captureConsole();
    try {
      const answer = await handlers.get('settings:get')!({});
      expect(answer).toBeNull();
      const log = captured.text();
      expect(log).toContain('Failed to read settings');
      expect(log).toMatch(/SyntaxError at position 0/);
      expect(log).not.toContain('sk-live');
      expect(log).not.toContain('Unexpected token');
    } finally {
      captured.restore();
    }
  });

  it('S2. mcp:list logs the type and position for every JSON MCP config, never the fake key', async () => {
    const files: Array<[string, string]> = [
      ['claude', path.join(tmpHome, '.claude', 'mcp.json')],
      ['gemini', path.join(tmpHome, '.gemini', 'settings.json')],
      ['opencode', path.join(tmpHome, '.opencode', 'mcp.json')],
      ['pi', path.join(tmpHome, '.pi', 'mcp.json')],
    ];
    for (const [provider, file] of files) {
      fs.writeFileSync(file, KEY);
      const captured = captureConsole();
      try {
        const answer = await handlers.get('mcp:list')!({}, { provider }) as { servers: unknown[] };
        expect(answer.servers).toEqual([]);
        const log = captured.text();
        expect(log, provider).toMatch(/SyntaxError at position 0/);
        expect(log, provider).not.toContain('sk-live');
        expect(log, provider).not.toContain('Unexpected token');
      } finally {
        captured.restore();
      }
    }
  });

  it('S3. mcpConfigPathFor logs the type and position, never the parser message', () => {
    const mcpFile = path.join(tmpHome, '.claude', 'mcp.json');
    fs.writeFileSync(mcpFile, KEY);
    const captured = captureConsole();
    try {
      const result = mcpConfigPathFor({ getMcpConfigStrategy: () => 'flag' }, false, tmpHome);
      expect(result).toBe(mcpFile);
      const log = captured.text();
      expect(log).toMatch(/SyntaxError at position 0/);
      expect(log).not.toContain('sk-live');
      expect(log).not.toContain('Unexpected token');
    } finally {
      captured.restore();
    }
  });

  it('S4. AmpProvider logs the type and position, never the fake key', () => {
    const ampFile = path.join(tmpHome, '.config', 'amp', 'settings.json');
    fs.writeFileSync(ampFile, KEY);
    const captured = captureConsole();
    try {
      const vars = new AmpProvider().getPtyEnvVars('agent', '/project', [], {});
      expect(vars.AMP_SETTINGS_FILE).toBeUndefined();
      const log = captured.text();
      expect(log).toMatch(/SyntaxError at position 0/);
      expect(log).not.toContain('sk-live');
      expect(log).not.toContain('Unexpected token');
    } finally {
      captured.restore();
    }
  });

  it('S5. bus-store logs the type and position, never the fake key', () => {
    fs.mkdirSync(path.dirname(BUS_FILE), { recursive: true });
    fs.writeFileSync(BUS_FILE, KEY);
    const captured = captureConsole();
    try {
      loadBus();
      const log = captured.text();
      expect(log).toContain('[bus] could not read the journal');
      expect(log).toMatch(/SyntaxError at position 0/);
      expect(log).not.toContain('sk-live');
      expect(log).not.toContain('Unexpected token');
    } finally {
      captured.restore();
    }
  });

  it('S6. agent-queues logs the type and position, never the fake key', () => {
    const queueFile = QUEUES_FILE();
    fs.mkdirSync(path.dirname(queueFile), { recursive: true });
    fs.writeFileSync(queueFile, KEY);
    const captured = captureConsole();
    try {
      expect([...keptQueueRefs()]).toEqual([]);
      const log = captured.text();
      expect(log).toContain('[agent-queues]');
      expect(log).toMatch(/SyntaxError at position 0/);
      expect(log).not.toContain('sk-live');
      expect(log).not.toContain('Unexpected token');
    } finally {
      captured.restore();
    }
  });

  it('S7. template loaders log the type and position, never the fake key', async () => {
    fs.mkdirSync(DATA_DIR, { recursive: true });
    fs.writeFileSync(path.join(DATA_DIR, 'templates.json'), KEY);
    fs.writeFileSync(path.join(DATA_DIR, 'team-templates.json'), KEY);
    for (const channel of ['template:list', 'teamTemplate:list']) {
      const captured = captureConsole();
      try {
        await handlers.get(channel)!({});
        const log = captured.text();
        expect(log, channel).toMatch(/SyntaxError at position 0/);
        expect(log, channel).not.toContain('sk-live');
        expect(log, channel).not.toContain('Unexpected token');
      } finally {
        captured.restore();
      }
    }
  });

  it('S8. describeSecretFileError keeps type and position for JSON and TOML, never the parser text', () => {
    const positionedSource = `{"api_key":"${KEY}",}`;
    let positionedError: unknown;
    try { JSON.parse(positionedSource); } catch (error) { positionedError = error; }
    const positionedText = describeSecretFileError(positionedError, positionedSource);
    expect(positionedText).toMatch(/^SyntaxError at line 1 column \d+$/);
    expect(positionedText).not.toContain('sk-live');
    expect(positionedText).not.toContain('Expected');

    let earlyError: unknown;
    try { JSON.parse(KEY); } catch (error) { earlyError = error; }
    expect(describeSecretFileError(earlyError, KEY)).toBe('SyntaxError at position 0');
    expect(describeSecretFileError(earlyError)).toBe('SyntaxError');

    let tomlError: unknown;
    try { parseToml(`api_key = "${KEY}"\n[bad`); } catch (error) { tomlError = error; }
    const tomlText = describeSecretFileError(tomlError);
    expect(tomlText).toBe('TomlError at line 2 column 2');
    expect(tomlText).not.toContain('sk-live');

    expect(describeSecretFileError(Object.assign(new Error('missing'), { code: 'ENOENT' }))).toBe('ENOENT');
  });

  it('S9. the answer sent to the window names a parser error by type and position, and keeps Tars\'s own sentence', () => {
    let jsonError: unknown;
    try { JSON.parse(KEY); } catch (error) { jsonError = error; }
    expect(secretFileErrorForWindow(jsonError)).toBe('SyntaxError');
    let tomlError: unknown;
    try { parseToml(`api_key = "${KEY}"\n[bad`); } catch (error) { tomlError = error; }
    expect(secretFileErrorForWindow(tomlError)).toBe('TomlError at line 2 column 2');
    expect(secretFileErrorForWindow(new Error('config.toml kept changing while saving: nothing written')))
      .toBe('Error: config.toml kept changing while saving: nothing written');
  });
});

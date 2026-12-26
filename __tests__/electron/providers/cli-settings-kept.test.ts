import { describe, it, expect, vi, beforeAll, beforeEach, afterEach } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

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

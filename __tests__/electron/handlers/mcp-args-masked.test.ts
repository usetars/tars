import { describe, it, expect, vi, beforeAll, beforeEach } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { parse as parseToml } from 'smol-toml';

/**
 * Settings > MCP: a server's arguments reach the window with secret values masked, and a save or a rename keeps the real
 * values without ever sending them back to the window (BAC-932, on the rule of #970: no secret comes back to the window
 * in clear). mcp:list answered every argument as the CLI's file holds it, so an API key passed on the command line
 * reached the renderer in clear.
 *
 * Every way it can fail, written before the code (2026-12-19):
 *  A1. mcp:list answers the value after a secret flag (--api-key, --token, --secret, --password, any case) in clear,
 *      for any CLI (claude's JSON, codex's TOML).
 *  A2. mcp:list answers a secret NAME=value (API_KEY=..., --api-key=...) in clear, or over-corrects a non-secret arg.
 *  A3. Saving the masks untouched writes the mask into the file, losing the real argument value.
 *  A4. Renaming a server (renamedFrom) loses the masked arguments' real values, or refuses them.
 *  A5. A mask edited in part is written as the value instead of being refused, naming the argument.
 *  A6. A mask for an argument with nothing saved is written, or another argument's value is put there; refused naming it.
 *  A7. Over-correction: a typed value, a cleared or removed argument, or one bullet in a non-secret value is not as sent.
 *  A8. Secret flags reordered or repeated take the wrong saved value: they pair by flag and occurrence, not position.
 *  A9. An empty secret value is masked: the form would show a value where there is none.
 *  A10. A save carrying both env and args masks keeps both real values.
 *  A11. Windows' own spellings follow the same rule as a dash flag, on a list, a save and a rename: /api-key value,
 *       /api-key=value and /api-key:value. A real path (C:\\..., C:/..., /usr/bin/...) is not a flag.
 *  A12. A whole word that only resembles one of the four (--monkey, --tokenizer, --keyspace, --secretary) is left as
 *       it is, a flag right after a secret flag is a flag and not its value, and its own value is masked.
 *  A13. Any spelling of a secret name is masked: --apiKey, --accesstoken, --commonKey, APIKEY=. A value that begins
 *       with a dash is still that flag's value.
 *  A14. codex's TOML is read as TOML: a comma, a bracket, a quote or a backslash in an argument stays in that
 *       argument, masked whole, and a save of what was listed writes the same file values back.
 *  A15. An env written as a table of its own ([mcp_servers.docs.env]) is listed masked, kept by a save, and gone with
 *       its server.
 */

type Answer = {
  success?: boolean;
  error?: string;
  servers?: Array<{ name: string; args: string[]; env: Record<string, string> }>;
};
type Handler = (event: unknown, params: Record<string, unknown>) => Promise<Answer>;
const handlers = vi.hoisted(() => new Map<string, Handler>());
vi.mock('electron', () => ({ ipcMain: { handle: (channel: string, h: Handler) => { handlers.set(channel, h); } } }));

import { registerMcpConfigHandlers } from '../../../electron/handlers/mcp-config-handlers';
import { SECRET_MASK } from '../../../electron/services/settings-secrets';

const KEY = 'sk-live-0123456789abcdef';
const TOKEN = 'tok-value-0123456789';
const SECRET = 'sec-value-0123456789';
const PASSWORD = 'pw-value-0123456789';
const WIN_KEY = 'win-key-value-0123456789';
const WIN_TOKEN = 'win-token-value-0123456789';
const WIN_PASSWORD = 'win-password-0123456789';
const WIN_EQ = 'win-eq-value-0123456789';
const claudeFile = () => path.join(os.homedir(), '.claude', 'mcp.json');
const codexFile = () => path.join(process.env.CODEX_HOME || path.join(os.homedir(), '.codex'), 'config.toml');
const list = async (provider: string) => (await handlers.get('mcp:list')!({}, { provider })).servers ?? [];
const update = (provider: string, params: { name?: string; args: string[]; env?: Record<string, string>; renamedFrom?: string }) =>
  handlers.get('mcp:update')!({}, { provider, name: 'docs', command: 'node', env: {}, ...params });
const fileText = (provider: string) => fs.readFileSync(provider === 'claude' ? claudeFile() : codexFile(), 'utf8');
const storedArgs = (provider: string, name: string): string[] => {
  if (provider === 'claude') {
    const data = JSON.parse(fs.readFileSync(claudeFile(), 'utf8'));
    return data.mcpServers[name].args;
  }
  const text = fs.readFileSync(codexFile(), 'utf8');
  const rest = text.slice(text.indexOf(`[mcp_servers.${name}]`));
  const next = rest.indexOf('\n[', 1);
  const body = next === -1 ? rest : rest.slice(0, next);
  const match = body.match(/^args = (\[.*\])$/m);
  return match ? JSON.parse(match[1]) : [];
};

/** The arguments as the CLI itself reads them, from its file parsed whole. */
const savedArgs = (provider: string): string[] => provider === 'claude'
  ? storedArgs(provider, 'docs')
  : (parseToml(fileText(provider)) as { mcp_servers: Record<string, { args: string[] }> }).mcp_servers.docs.args;

beforeAll(() => registerMcpConfigHandlers());
beforeEach(() => {
  fs.rmSync(claudeFile(), { force: true });
  fs.rmSync(codexFile(), { force: true });
});

describe.each(['claude', 'codex'])('Settings > MCP, a server\'s arguments, for %s', (provider) => {
  it('A1. lists the value after a secret flag masked, any case and any secret word; leaves the other args', async () => {
    const args = [
      '--api-key', KEY, '--token', TOKEN, '--client-secret', SECRET, '--password', PASSWORD, '--API-KEY', 'upper-value',
      '/api-key', WIN_KEY, '/token', WIN_TOKEN, '/password', WIN_PASSWORD,
      '--port', '3000', '--verbose',
    ];
    expect((await update(provider, { args })).success).toBe(true);
    const docs = (await list(provider)).find(s => s.name === 'docs');
    expect(docs?.args).toEqual([
      '--api-key', SECRET_MASK,
      '--token', SECRET_MASK,
      '--client-secret', SECRET_MASK,
      '--password', SECRET_MASK,
      '--API-KEY', SECRET_MASK,
      '/api-key', SECRET_MASK,
      '/token', SECRET_MASK,
      '/password', SECRET_MASK,
      '--port', '3000', '--verbose',
    ]);
    const json = JSON.stringify(await list(provider));
    for (const value of [KEY, TOKEN, SECRET, PASSWORD, 'upper-value', WIN_KEY, WIN_TOKEN, WIN_PASSWORD]) expect(json).not.toContain(value);
  });

  it('A2, A9. masks NAME=value whose name is a secret, leaves the other args, and leaves an empty value empty', async () => {
    const args = [`API_KEY=${KEY}`, `--api-key=${TOKEN}`, `/api-key=${WIN_EQ}`, `MCP_PASSWORD=${PASSWORD}`, 'FOO=bar', '--region=eu', 'EMPTY_SECRET=', '--token=', '/token='];
    expect((await update(provider, { args })).success).toBe(true);
    const docs = (await list(provider)).find(s => s.name === 'docs');
    expect(docs?.args).toEqual([
      `API_KEY=${SECRET_MASK}`, `--api-key=${SECRET_MASK}`, `/api-key=${SECRET_MASK}`, `MCP_PASSWORD=${SECRET_MASK}`, 'FOO=bar', '--region=eu', 'EMPTY_SECRET=', '--token=', '/token=',
    ]);
    const json = JSON.stringify(await list(provider));
    for (const value of [KEY, TOKEN, PASSWORD, WIN_EQ]) expect(json).not.toContain(value);
  });

  it('A3. a save of the masks, untouched, keeps every real value and returns none of them', async () => {
    const args = ['--api-key', KEY, '/api-key', WIN_KEY, `API_TOKEN=${TOKEN}`, '--port', '3000'];
    expect((await update(provider, { args })).success).toBe(true);
    const docs = (await list(provider)).find(s => s.name === 'docs')!;
    expect(docs.args).toEqual(['--api-key', SECRET_MASK, '/api-key', SECRET_MASK, `API_TOKEN=${SECRET_MASK}`, '--port', '3000']);
    expect((await update(provider, { args: docs.args })).success).toBe(true);
    expect(storedArgs(provider, 'docs')).toEqual(args);
    const text = fileText(provider);
    expect(text).toContain(KEY);
    expect(text).toContain(WIN_KEY);
    expect(text).toContain(TOKEN);
    expect(text).not.toContain(SECRET_MASK);
    const json = JSON.stringify(await list(provider));
    expect(json).not.toContain(KEY);
    expect(json).not.toContain(WIN_KEY);
    expect(json).not.toContain(TOKEN);
  });

  it('A4. a server renamed with renamedFrom takes its old name\'s real arguments; without it, the mask is refused', async () => {
    const args = ['--api-key', KEY, '/token', WIN_TOKEN, `API_TOKEN=${TOKEN}`];
    expect((await update(provider, { args })).success).toBe(true);
    const masked = (await list(provider)).find(s => s.name === 'docs')!.args;
    expect(masked).toEqual(['--api-key', SECRET_MASK, '/token', SECRET_MASK, `API_TOKEN=${SECRET_MASK}`]);
    const renamed = await update(provider, { name: 'docs-2', args: masked, renamedFrom: 'docs' });
    expect(renamed.success).toBe(true);
    expect(storedArgs(provider, 'docs-2')).toEqual(args);
    expect((await list(provider)).find(s => s.name === 'docs-2')?.args).toEqual(masked);
    const before = fileText(provider);
    const refused = await update(provider, { name: 'docs-3', args: masked });
    expect(refused.success).toBe(false);
    expect(refused.error).toMatch(/--api-key/);
    expect(fileText(provider)).toBe(before);
  });

  it('A5. a mask edited in part is refused, naming the argument, nothing written', async () => {
    expect((await update(provider, { args: ['--api-key', KEY] })).success).toBe(true);
    const before = fileText(provider);
    for (const edited of [SECRET_MASK.slice(1), `${SECRET_MASK}abc`]) {
      const flag = await update(provider, { args: ['--api-key', edited, '--port', '3000'] });
      expect(flag.success).toBe(false);
      expect(flag.error).toMatch(/--api-key/);
      const slash = await update(provider, { args: ['/api-key', edited, '--port', '3000'] });
      expect(slash.success).toBe(false);
      expect(slash.error).toMatch(/\/api-key/);
      const kv = await update(provider, { args: [`API_KEY=${edited}`] });
      expect(kv.success).toBe(false);
      expect(kv.error).toMatch(/API_KEY/);
      const slashKv = await update(provider, { args: [`/api-key=${edited}`] });
      expect(slashKv.success).toBe(false);
      expect(slashKv.error).toMatch(/\/api-key/);
    }
    expect(fileText(provider)).toBe(before);
  });

  it('A6. a mask for an argument with nothing saved is refused, naming it, nothing written', async () => {
    expect((await update(provider, { args: ['--port', '3000'] })).success).toBe(true);
    const before = fileText(provider);
    const flag = await update(provider, { args: ['--api-key', SECRET_MASK] });
    expect(flag.success).toBe(false);
    expect(flag.error).toMatch(/--api-key/);
    const slash = await update(provider, { args: ['/api-key', SECRET_MASK] });
    expect(slash.success).toBe(false);
    expect(slash.error).toMatch(/\/api-key/);
    const kv = await update(provider, { args: [`API_TOKEN=${SECRET_MASK}`] });
    expect(kv.success).toBe(false);
    expect(kv.error).toMatch(/API_TOKEN/);
    const slashKv = await update(provider, { args: [`/api-key=${SECRET_MASK}`] });
    expect(slashKv.success).toBe(false);
    expect(slashKv.error).toMatch(/\/api-key/);
    const fresh = await update(provider, { name: 'new-one', args: ['--token', SECRET_MASK] });
    expect(fresh.success).toBe(false);
    expect(fresh.error).toMatch(/--token/);
    expect(fileText(provider)).toBe(before);
    expect((await update(provider, { args: ['--api-key', KEY] })).success).toBe(true);
    const beforeSaved = fileText(provider);
    const otherName = await update(provider, { args: ['--token', SECRET_MASK] });
    expect(otherName.success).toBe(false);
    expect(otherName.error).toMatch(/--token/);
    expect(fileText(provider)).toBe(beforeSaved);
  });

  it('A7. a typed value, a cleared or removed argument and one bullet in a value are written as sent', async () => {
    expect((await update(provider, { args: ['--api-key', KEY, '--port', '3000'] })).success).toBe(true);
    expect((await update(provider, { args: ['--api-key', 'typed-new', '--port', '4000', '--debug'] })).success).toBe(true);
    expect(storedArgs(provider, 'docs')).toEqual(['--api-key', 'typed-new', '--port', '4000', '--debug']);
    expect((await update(provider, { args: ['/api-key', 'win-typed-new', '--port', '4000', '--debug'] })).success).toBe(true);
    expect(storedArgs(provider, 'docs')).toEqual(['/api-key', 'win-typed-new', '--port', '4000', '--debug']);
    expect((await list(provider)).find(s => s.name === 'docs')?.args).toEqual(['/api-key', SECRET_MASK, '--port', '4000', '--debug']);
    const paths = ['C:\\Users\\me\\api-key', 'C:/Users/me/api-key', '/usr/bin/api-key', '/Users/me/key'];
    expect((await update(provider, { args: paths })).success).toBe(true);
    expect((await list(provider)).find(s => s.name === 'docs')?.args).toEqual(paths);
    expect(storedArgs(provider, 'docs')).toEqual(paths);
    expect((await update(provider, { args: ['--note', 'a\u2022b', '--port', '3000'] })).success).toBe(true);
    expect(storedArgs(provider, 'docs')).toEqual(['--note', 'a\u2022b', '--port', '3000']);
    expect((await update(provider, { args: ['--api-key', 'a\u2022b'] })).success).toBe(true);
    expect(storedArgs(provider, 'docs')).toEqual(['--api-key', 'a\u2022b']);
    expect(fileText(provider)).not.toContain(KEY);
  });

  it('A8. secret flags reordered or repeated take their own saved value, not the previous position\'s', async () => {
    expect((await update(provider, { args: ['--token', TOKEN, '/api-key', WIN_KEY] })).success).toBe(true);
    expect((await list(provider)).find(s => s.name === 'docs')?.args).toEqual(['--token', SECRET_MASK, '/api-key', SECRET_MASK]);
    expect((await update(provider, { args: ['/api-key', SECRET_MASK, '--token', SECRET_MASK] })).success).toBe(true);
    expect(storedArgs(provider, 'docs')).toEqual(['/api-key', WIN_KEY, '--token', TOKEN]);
    expect((await update(provider, { args: ['--token', 'first-token', '--token', 'second-token'] })).success).toBe(true);
    const masked = (await list(provider)).find(s => s.name === 'docs')!.args;
    expect(masked).toEqual(['--token', SECRET_MASK, '--token', SECRET_MASK]);
    expect((await update(provider, { args: masked })).success).toBe(true);
    expect(storedArgs(provider, 'docs')).toEqual(['--token', 'first-token', '--token', 'second-token']);
    const before = fileText(provider);
    const tooMany = await update(provider, { args: ['--token', SECRET_MASK, '--token', SECRET_MASK, '--token', SECRET_MASK] });
    expect(tooMany.success).toBe(false);
    expect(tooMany.error).toMatch(/--token/);
    expect(fileText(provider)).toBe(before);
  });

  it('A10. a save carrying both env and args masks keeps both real values', async () => {
    expect((await update(provider, { args: ['--api-key', KEY], env: { API_KEY: KEY } })).success).toBe(true);
    const docs = (await list(provider)).find(s => s.name === 'docs')!;
    expect(docs.env).toEqual({ API_KEY: SECRET_MASK });
    expect(docs.args).toEqual(['--api-key', SECRET_MASK]);
    expect((await update(provider, { args: docs.args, env: docs.env })).success).toBe(true);
    expect(storedArgs(provider, 'docs')).toEqual(['--api-key', KEY]);
    expect(fileText(provider).split(KEY).length - 1).toBe(2);
    expect(fileText(provider)).not.toContain(SECRET_MASK);
  });

  it('A12. leaves a word that only contains a secret word, and never swallows a flag as a value', async () => {
    const args = [
      '--monkey', 'banana', '--tokenizer', 'words', '--keyspace', 'space', '--secretary', 'desk',
      '--token', '--verbose', '--password', '-v', '--api-key', '--port', '3000', '/api-key', '/verbose',
    ];
    expect((await update(provider, { args })).success).toBe(true);
    expect((await list(provider)).find(s => s.name === 'docs')?.args).toEqual(args);
    expect((await update(provider, { args })).success).toBe(true);
    expect(storedArgs(provider, 'docs')).toEqual(args);
    expect(JSON.stringify(await list(provider))).not.toContain(SECRET_MASK);
  });

  it('A11. masks /name:value like /name=value, and keeps its real value on a save', async () => {
    const args = [`/token:${WIN_TOKEN}`, `--api-key:${WIN_KEY}`, '/port:3000', 'C:/Users/me/token', '/password:'];
    expect((await update(provider, { args })).success).toBe(true);
    const docs = (await list(provider)).find(s => s.name === 'docs')!;
    expect(docs.args).toEqual([`/token:${SECRET_MASK}`, `--api-key:${SECRET_MASK}`, '/port:3000', 'C:/Users/me/token', '/password:']);
    expect((await update(provider, { args: docs.args })).success).toBe(true);
    expect(storedArgs(provider, 'docs')).toEqual(args);
  });

  it('A12. masks the value of a secret flag that follows another one', async () => {
    const args = ['--token', '--apiKey', KEY, '/token', '/password', WIN_PASSWORD, '--token', '-password', PASSWORD];
    expect((await update(provider, { args })).success).toBe(true);
    const docs = (await list(provider)).find(s => s.name === 'docs')!;
    expect(docs.args).toEqual(['--token', '--apiKey', SECRET_MASK, '/token', '/password', SECRET_MASK, '--token', '-password', SECRET_MASK]);
    expect((await update(provider, { args: docs.args })).success).toBe(true);
    expect(storedArgs(provider, 'docs')).toEqual(args);
  });

  it('A13. masks every spelling of a secret name, and a value that begins with a dash', async () => {
    const args = [
      '--apiKey', KEY, '--accesstoken', TOKEN, '--commonKey', SECRET, `APIKEY=${KEY}`, '--db_password', PASSWORD,
      '--token', '-aB3dEf9012345678', '--password', '-Xy9!hunter', '--client-secret', '-hunter',
    ];
    expect((await update(provider, { args })).success).toBe(true);
    const docs = (await list(provider)).find(s => s.name === 'docs')!;
    expect(docs.args).toEqual([
      '--apiKey', SECRET_MASK, '--accesstoken', SECRET_MASK, '--commonKey', SECRET_MASK, `APIKEY=${SECRET_MASK}`,
      '--db_password', SECRET_MASK, '--token', SECRET_MASK, '--password', SECRET_MASK, '--client-secret', SECRET_MASK,
    ]);
    expect((await update(provider, { args: docs.args })).success).toBe(true);
    expect(storedArgs(provider, 'docs')).toEqual(args);
  });

  it('A14. an argument holding a comma, a bracket, a quote or a backslash stays one argument', async () => {
    const args = ['--token', 'first,second]third"fourth\\fifth', '--note', 'a, b', '--dir', 'C:\\Users\\me'];
    expect((await update(provider, { args })).success).toBe(true);
    const docs = (await list(provider)).find(s => s.name === 'docs')!;
    expect(docs.args).toEqual(['--token', SECRET_MASK, '--note', 'a, b', '--dir', 'C:\\Users\\me']);
    expect((await update(provider, { args: docs.args })).success).toBe(true);
    expect((await list(provider)).find(s => s.name === 'docs')?.args).toEqual(docs.args);
    expect(savedArgs(provider)).toEqual(args);
  });
});

describe('Settings > MCP, a codex server whose env is a table of its own', () => {
  const seed = () => {
    fs.mkdirSync(path.dirname(codexFile()), { recursive: true });
    fs.writeFileSync(codexFile(), [
      'model = "x"', '', '[mcp_servers.docs]', 'command = "node"', 'args = ["--port", "3000"]', '',
      '[mcp_servers.docs.env]', `API_KEY = "${KEY}"`, '', '[tui]', 'notice = true', '',
    ].join('\n'));
  };
  const parsed = () => parseToml(fileText('codex')) as { tui?: unknown; mcp_servers?: Record<string, { args: string[]; env?: Record<string, string> }> };

  it('A15. is listed masked as one server, and a save keeps it', async () => {
    seed();
    expect(await list('codex')).toEqual([{ name: 'docs', command: 'node', args: ['--port', '3000'], env: { API_KEY: SECRET_MASK } }]);
    expect((await update('codex', { args: ['--port', '4000'], env: { API_KEY: SECRET_MASK } })).success).toBe(true);
    expect(parsed().mcp_servers).toEqual({ docs: { command: 'node', args: ['--port', '4000'], env: { API_KEY: KEY } } });
    expect(parsed().tui).toEqual({ notice: true });
  });

  it('A15. goes with its server when the server is deleted', async () => {
    seed();
    expect((await handlers.get('mcp:delete')!({}, { provider: 'codex', name: 'docs' })).success).toBe(true);
    expect(parsed().mcp_servers?.docs).toBeUndefined();
    expect(fileText('codex')).not.toContain(KEY);
    expect(parsed().tui).toEqual({ notice: true });
  });
});

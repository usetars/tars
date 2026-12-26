import { describe, it, expect, vi, beforeAll, beforeEach } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

/**
 * Settings > MCP: a server's env reaches the window masked (the Audit's M1 on #958, the evening's rule: no secret comes
 * back to the window in clear). mcp:list answered each value of a server's env as the CLI's file holds it, and the form
 * shows it in a PasswordInput with a "show" button: an MCP server's API key reached the renderer in clear.
 *
 * Every way it can fail, written before the code (2026-12-18):
 *  E1. mcp:list answers an env value in clear, for any CLI (claude's JSON, codex's TOML).
 *  E2. A save that sends the mask back, the server opened and saved untouched, writes the mask into the file: the key
 *      is lost, and the server starts with eight dots as its key.
 *  E3. Over-correction: a value the user typed is not written, or a value is kept where the user cleared it to '' or
 *      took its key away.
 *  E4. The mask sent for a key the file does not hold (a key renamed in the form, a new server) is written, or another
 *      key's value is put there: refused, nothing written, saying which key to type again.
 *  E5. An empty value is masked: the form would show a value where there is none. Keys are hidden.
 * And from the Audit's gate of #962, written before their code:
 *  E6. (I1) A mask the user edited in part (a dot deleted, a letter typed after it) is written as the key: refused.
 *  E7. (I2) A server renamed in the form (written under its new name with its old one's masks, the old one deleted
 *      after) is refused for want of values under the new name: with renamedFrom, its values are the old name's; without
 *      it, refused as before.
 */

type Answer = { success?: boolean; error?: string; servers?: Array<{ name: string; env: Record<string, string> }> };
type Handler = (event: unknown, params: Record<string, unknown>) => Promise<Answer>;
const handlers = vi.hoisted(() => new Map<string, Handler>());
vi.mock('electron', () => ({ ipcMain: { handle: (channel: string, h: Handler) => { handlers.set(channel, h); } } }));

import { registerMcpConfigHandlers } from '../../../electron/handlers/mcp-config-handlers';
import { SECRET_MASK } from '../../../electron/services/settings-secrets';

const KEY = 'sk-live-0123456789abcdef';
const claudeFile = () => path.join(os.homedir(), '.claude', 'mcp.json');
const codexFile = () => path.join(process.env.CODEX_HOME || path.join(os.homedir(), '.codex'), 'config.toml');
const list = async (provider: string) => (await handlers.get('mcp:list')!({}, { provider })).servers ?? [];
const update = (provider: string, env: Record<string, string>) => handlers.get('mcp:update')!({}, { provider, name: 'docs', command: 'node', args: ['docs.js'], env });
const fileText = (provider: string) => fs.readFileSync(provider === 'claude' ? claudeFile() : codexFile(), 'utf8');

beforeAll(() => registerMcpConfigHandlers(async () => null));
beforeEach(() => {
  fs.rmSync(claudeFile(), { force: true });
  fs.rmSync(codexFile(), { force: true });
});

describe.each(['claude', 'codex'])('Settings > MCP, a server\'s env, for %s', (provider) => {
  beforeEach(async () => {
    expect((await update(provider, { API_KEY: KEY, REGION: 'eu', EMPTY: '' })).success).toBe(true);
  });

  it('E1, E5. lists each value masked, an empty one empty, every key as it is', async () => {
    const docs = (await list(provider)).find(s => s.name === 'docs');
    expect(docs?.env).toEqual({ API_KEY: SECRET_MASK, REGION: SECRET_MASK, EMPTY: '' });
    expect(JSON.stringify(await list(provider))).not.toContain(KEY);
  });

  it('E2. a save of the masks, untouched, keeps every value', async () => {
    const docs = (await list(provider)).find(s => s.name === 'docs')!;
    expect((await update(provider, docs.env)).success).toBe(true);
    expect(fileText(provider)).toContain(KEY);
    expect(fileText(provider)).not.toContain(SECRET_MASK);
    expect(fileText(provider)).toContain('eu');
  });

  it('E3. a typed value is written, a cleared one is cleared, a key taken away goes', async () => {
    expect((await update(provider, { API_KEY: 'sk-new', EMPTY: '' })).success).toBe(true);
    const text = fileText(provider);
    expect(text).toContain('sk-new');
    expect(text).not.toContain(KEY);
    expect(text).not.toContain('REGION');
  });

  it('E6. a mask edited in part is refused, nothing written', async () => {
    const before = fileText(provider);
    for (const edited of [SECRET_MASK.slice(1), `${SECRET_MASK}abc`]) {
      const answer = await update(provider, { API_KEY: edited, REGION: SECRET_MASK });
      expect(answer.success).toBe(false);
      expect(answer.error).toMatch(/API_KEY/);
    }
    expect(fileText(provider)).toBe(before);
  });

  it('E7. a server renamed with renamedFrom takes its old name\'s values; without it, refused', async () => {
    const renamed = (renamedFrom?: string) => handlers.get('mcp:update')!({}, {
      provider, name: 'docs-2', command: 'node', args: ['docs.js'], env: { API_KEY: SECRET_MASK, REGION: SECRET_MASK }, ...(renamedFrom ? { renamedFrom } : {}),
    });
    expect((await renamed()).success).toBe(false);
    expect((await renamed('docs')).success).toBe(true);
    expect((await list(provider)).map(s => s.name)).toEqual(expect.arrayContaining(['docs', 'docs-2']));
    const text = fileText(provider);
    expect(text.split(KEY).length - 1).toBe(2);
    expect(text).not.toContain(SECRET_MASK);
  });

  it('E4. the mask for a key the file does not hold is refused, nothing written', async () => {
    const before = fileText(provider);
    const answer = await update(provider, { API_TOKEN: SECRET_MASK, REGION: SECRET_MASK });
    expect(answer.success).toBe(false);
    expect(answer.error).toMatch(/API_TOKEN/);
    expect(fileText(provider)).toBe(before);
    const fresh = await handlers.get('mcp:update')!({}, { provider, name: 'new-one', command: 'node', args: [], env: { API_KEY: SECRET_MASK } });
    expect(fresh.success).toBe(false);
    expect(fileText(provider)).toBe(before);
  });
});

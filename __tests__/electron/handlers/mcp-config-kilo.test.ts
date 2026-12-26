import { describe, it, expect, vi, beforeAll, beforeEach } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

/**
 * Settings > MCP and Kilo CLI (2.1.2). Kilo is a fork of OpenCode: its
 * servers live in its own config folder (~/.config/kilo), which Tars never
 * writes. Tars's agents get Tars's servers from KILO_CONFIG_CONTENT at launch
 * (electron/providers/kilo-provider.ts), so Settings > MCP must refuse Kilo
 * rather than write a file Tars does not own or report a save that went
 * nowhere.
 *
 * Every way it can fail, written before the code:
 *  K1. A server added for Kilo is written to ~/.config/kilo and reported saved.
 *  K2. It is reported saved anywhere else either, or a delete reports success,
 *      or a list reads Kilo's config as its own.
 *  K3. The other CLIs lose their entries (claude still writes ~/.claude/mcp.json).
 */

type Handler = (event: unknown, params: Record<string, unknown>) => Promise<{ success?: boolean; error?: string; servers?: unknown[] }>;
const handlers = vi.hoisted(() => new Map<string, Handler>());
vi.mock('electron', () => ({ ipcMain: { handle: (channel: string, h: Handler) => { handlers.set(channel, h); } } }));

import { registerMcpConfigHandlers } from '../../../electron/handlers/mcp-config-handlers';

const server = { name: 'docs', command: 'node', args: ['docs.js'], env: {} };
const kiloDir = () => path.join(os.homedir(), '.config', 'kilo');

beforeAll(() => registerMcpConfigHandlers(async () => null));
beforeEach(() => {
  fs.rmSync(kiloDir(), { recursive: true, force: true });
  fs.rmSync(path.join(os.homedir(), '.claude', 'mcp.json'), { force: true });
});

describe('Settings > MCP for Kilo', () => {
  it.each(['kilo', 'Kilo'])('K1, K2. %s: nothing written, nothing said to be saved', async (provider) => {
    const saved = await handlers.get('mcp:update')!({}, { provider, ...server });
    expect(saved.success).toBe(false);
    expect(saved.error).toMatch(/Kilo/);
    expect(fs.existsSync(kiloDir())).toBe(false);
    expect((await handlers.get('mcp:delete')!({}, { provider, name: 'docs' })).success).toBe(false);
    const listed = await handlers.get('mcp:list')!({}, { provider });
    expect(listed.servers).toEqual([]);
    expect(listed.error).toMatch(/Kilo/);
  });

  it('K3. claude keeps its entry', async () => {
    expect((await handlers.get('mcp:update')!({}, { provider: 'claude', ...server })).success).toBe(true);
    expect(JSON.parse(fs.readFileSync(path.join(os.homedir(), '.claude', 'mcp.json'), 'utf8')).mcpServers.docs).toMatchObject({ command: 'node' });
  });
});

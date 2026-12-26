import { describe, it, expect, vi, beforeAll, beforeEach } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

/**
 * Settings > Tool servers: a server saved from the page keeps what the page does not show.
 *
 * The page shows a server's program, its arguments and its variables. ~/.claude/mcp.json may say more of it, written
 * by hand or by Claude Code: a timeout, alwaysLoad, a type.
 *
 * Every way it can fail, written before the code (26/12):
 * 1. Saving a server replaces its whole entry by those three: its timeout is gone, and nothing says so.
 * 2. Renaming it, which writes a new entry and then deletes the old one, loses them too.
 * 3. Over-correction: a variable the person took out, or all of them, comes back.
 * 4. Over-correction: a server that was an address (url, headers) and is given a program keeps the address, and Claude
 *    Code goes on calling it.
 * 5. Another server of the file, or another key, moves.
 */

type Handler = (event: unknown, params: Record<string, unknown>) => Promise<{ success?: boolean; error?: string }>;
const handlers = vi.hoisted(() => new Map<string, Handler>());
vi.mock('electron', () => ({ ipcMain: { handle: (channel: string, h: Handler) => { handlers.set(channel, h); } } }));

import { registerMcpConfigHandlers } from '../../../electron/handlers/mcp-config-handlers';

const file = () => path.join(os.homedir(), '.claude', 'mcp.json');
const OTHER = { command: 'other', args: [], timeout: 5 };
const DOCS = { type: 'stdio', command: 'node', args: ['old.js'], env: { REGION: 'eu', LEVEL: '1' }, timeout: 600000, alwaysLoad: true };
const save = (params: Record<string, unknown>) => handlers.get('mcp:update')!({}, { provider: 'claude', name: 'docs', command: 'node', args: ['new.js'], env: {}, ...params });
const servers = () => (JSON.parse(fs.readFileSync(file(), 'utf-8')) as { mcpServers: Record<string, unknown> }).mcpServers;
const seed = (docs: unknown) => {
  fs.mkdirSync(path.dirname(file()), { recursive: true });
  fs.writeFileSync(file(), JSON.stringify({ note: 'mine', mcpServers: { other: OTHER, docs } }));
};

beforeAll(() => registerMcpConfigHandlers(async () => null));
beforeEach(() => seed(DOCS));

describe('a tool server saved from Settings', () => {
  it('1, 5. keeps the fields the page does not show, and nothing else of the file moves', async () => {
    expect((await save({ env: { REGION: 'us', LEVEL: '1' } })).success).toBe(true);
    expect(servers()).toEqual({ other: OTHER, docs: { ...DOCS, args: ['new.js'], env: { REGION: 'us', LEVEL: '1' } } });
    expect(JSON.parse(fs.readFileSync(file(), 'utf-8')).note).toBe('mine');
  });

  it('2. keeps them under its new name', async () => {
    expect((await save({ name: 'manual', renamedFrom: 'docs', env: { REGION: 'eu' } })).success).toBe(true);
    expect((await handlers.get('mcp:delete')!({}, { provider: 'claude', name: 'docs' })).success).toBe(true);
    expect(servers()).toEqual({ other: OTHER, manual: { ...DOCS, args: ['new.js'], env: { REGION: 'eu' } } });
  });

  it('3. loses the variables the person took out', async () => {
    expect((await save({ env: { LEVEL: '1' } })).success).toBe(true);
    expect((servers().docs as { env: unknown }).env).toEqual({ LEVEL: '1' });
    expect((await save({ env: {} })).success).toBe(true);
    expect(servers().docs).not.toHaveProperty('env');
  });

  it('4. that was an address, and is given a program, keeps nothing of the address', async () => {
    seed({ type: 'http', url: 'https://example.com/mcp', headers: { 'X-Team': 'docs' } });
    expect((await save({})).success).toBe(true);
    expect(servers().docs).toEqual({ command: 'node', args: ['new.js'] });
  });
});

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import * as os from 'node:os';
import * as fs from 'node:fs';
import * as path from 'node:path';

/**
 * A grok agent signs in as its grok home says, never as a credential the environment carries (2.1.0, the Audit's note
 * on test-2.0.8/grok/connexion.sh, reports/audit-soir-2.0.8.md lines 31 to 39).
 *
 * grok takes a sign-in from several variables before its own file ($GROK_HOME/auth.json): a token, a Cursor login, an
 * xAI key of its own name, a command that hands it a sign-in. Inherited from the shell that started Tars, any of them
 * runs a grok agent on that account, a test Tars's on the owner's own, whatever the grok home the agent runs on.
 * The key the user gives a grok agent in Settings (GROK_API_KEY or XAI_API_KEY, services/cli-keys.ts) is theirs, kept.
 *
 * How it fails, written before the code:
 *  E1. A grok agent's terminal keeps GROK_AUTH, CURSOR_AUTH_TOKEN, CURSOR_API_KEY, GROK_CODE_XAI_API_KEY or
 *      GROK_AUTH_PROVIDER_COMMAND from the environment Tars started with.
 *  E2. It loses the key the user set for it, or a variable that is no sign-in.
 *  E3. Another CLI's terminal loses them: they are grok's to ignore, not every CLI's (CURSOR_API_KEY is cursor's own).
 */

const FOREIGN = ['GROK_AUTH', 'CURSOR_AUTH_TOKEN', 'CURSOR_API_KEY', 'GROK_CODE_XAI_API_KEY', 'GROK_AUTH_PROVIDER_COMMAND'];
const spawnCalls: Array<{ env: Record<string, string> }> = [];

vi.mock('node-pty', () => ({
  spawn: vi.fn((_shell: string, _args: string[], opts: { env: Record<string, string> }) => {
    spawnCalls.push({ env: opts.env });
    return { onData: () => ({ dispose: () => {} }), emit: vi.fn(), onExit: vi.fn(), kill: vi.fn(), write: vi.fn(), pid: 1, resize: vi.fn() };
  }),
}));
vi.mock('uuid', () => ({ v4: vi.fn(() => 'test-uuid') }));
vi.mock('electron', () => ({ app: { getPath: () => os.tmpdir() }, BrowserWindow: vi.fn(), Notification: vi.fn() }));
vi.mock('../../../electron/utils/broadcast', () => ({ broadcastToAllWindows: vi.fn() }));
vi.mock('../../../electron/utils/agents-tick', () => ({ scheduleTick: vi.fn() }));
vi.mock('../../../electron/services/agent-events', () => ({ emitAgentStatus: vi.fn() }));
vi.mock('../../../electron/services/tasmania-client', () => ({ getTasmaniaStatus: vi.fn(async () => ({ status: 'stopped' })) }));
vi.mock('../../../electron/utils/path-builder', () => ({ buildFullPath: vi.fn(() => '/usr/bin') }));

import { initAgentPty, agents } from '../../../electron/core/agent-manager';
import type { AgentStatus } from '../../../electron/types';

const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'grok-sign-in-'));
const agent = (o: Partial<AgentStatus>): AgentStatus => ({ id: 'a', name: 'A', status: 'idle', projectPath: cwd, skills: [], output: [], lastActivity: new Date().toISOString(), ...o } as AgentStatus);
let saved: Record<string, string | undefined> = {};

beforeEach(() => {
  spawnCalls.length = 0;
  agents.clear();
  saved = {};
  for (const k of [...FOREIGN, 'XAI_API_KEY', 'TARS_UNRELATED']) { saved[k] = process.env[k]; process.env[k] = `value-of-${k}`; }
});
afterEach(() => {
  for (const [k, v] of Object.entries(saved)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
});

describe('a grok agent\'s terminal carries no sign-in but its own', () => {
  it('E1, E2: the five are gone, the user\'s key and the rest stay', async () => {
    await initAgentPty(agent({ id: 'g', provider: 'grok' }), null, vi.fn(), vi.fn());
    expect(spawnCalls).toHaveLength(1);
    const env = spawnCalls[0].env;
    for (const k of FOREIGN) expect(env[k], k).toBeUndefined();
    expect(env.XAI_API_KEY).toBe('value-of-XAI_API_KEY');
    expect(env.TARS_UNRELATED).toBe('value-of-TARS_UNRELATED');
  });

  it('E3: another CLI\'s terminal keeps them', async () => {
    await initAgentPty(agent({ id: 'o', provider: 'opencode' }), null, vi.fn(), vi.fn());
    for (const k of FOREIGN) expect(spawnCalls[0].env[k], k).toBe(`value-of-${k}`);
  });
});

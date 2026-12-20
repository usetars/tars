/**
 * Kilo CLI (kilo 7.9.0, a fork of OpenCode) as one of Tars's CLIs: how Tars starts it, what its terminal is given,
 * and what Tars writes for it. Facts read in kilo's own code (its embedded bundle) and measured without a model on
 * 17/12, reports/kilo-full-plan.md.
 *
 * Written before the provider. The ways it can fail:
 *  1. The terminal attaches to a running `kilo daemon`, whose process runs the tools and the MCP servers with the
 *     daemon's environment: the agent then speaks to Tars without its own token. KILO_NO_DAEMON must be set.
 *  2. A session goes to Kilo's cloud (session ingest, share) when the user is signed in to a Kilo account: the
 *     project's code with a third party, unknown to the user. Both switches off for every agent.
 *  3. A mode means something else than in Tars: `normal` lets kilo write and run commands without asking (kilo's own
 *     default), `auto` or `bypass` still asks (no --auto), or `normal` passes --auto; or the terminal's environment
 *     holds another mode's rules than its command line.
 *  4. The overlay that carries Tars's rules is written into the user's config instead of KILO_PERMISSION, which kilo
 *     applies after every config layer, the project's included.
 *  5. An orchestrator can write files, start kilo's own subagents (task) or its agent manager.
 *  6. A worker shows kilo's question card, which nobody answers while it works alone: it must ask its orchestrator.
 *  7. An agent reaches another through kilo's own board (board_post, board_read) or agent manager, out of Tars's sight.
 *  8. Every read of ~/.tars (the guide, the project files) asks for an external directory; or ~/.tars-private, which
 *     holds what agents are never handed, is let through by a pattern that matches more than ~/.tars.
 *  9. The MCP servers are written into the user's kilo config (~/.config/kilo), or not given at all.
 * 10. A worker gets the servers only an orchestrator gets (claude-mgr-telegram, dorothy-x).
 * 11. Tars's plugin, which reports the agent's turns, is not in the configuration kilo loads.
 * 12. A model name, a session id or a task reaches the shell unquoted.
 * 13. A delegated task is dropped, or a skills line alone starts a turn nobody asked for.
 * 14. A resume does not continue the session (-s), a restart reuses the killed session's id (no --fork), or an id
 *     that is not kilo's shape reaches -s.
 * 15. On an inference endpoint, the endpoint's provider and the agent's own configuration go into two
 *     KILO_CONFIG_CONTENT values and one is lost.
 * 16. The effort is dropped: kilo's TUI has no --variant, so it can only go into the agent's configuration, with the
 *     model it applies to.
 * 17. The key from Settings is not handed under its variable.
 * 18. A record Tars cannot read makes a launch throw.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { pathToFileURL } from 'url';

let home: string;
let hooksDir: string;

vi.mock('os', async (importOriginal) => {
  const mod = await importOriginal<typeof import('os')>();
  return { ...mod, homedir: () => home };
});

vi.mock('../../../electron/utils/hooks-path', () => ({
  getHooksPath: () => hooksDir,
}));

const endpointLaunch = vi.fn((_agentId?: string, _harness?: string): unknown => null);
vi.mock('../../../electron/services/traces-runtime', () => ({
  endpointLaunchForAgent: (agentId?: string, harness?: string) => endpointLaunch(agentId, harness),
}));

beforeEach(() => {
  vi.resetModules();
  home = fs.mkdtempSync(path.join(os.tmpdir(), 'kilo-prov-'));
  hooksDir = path.join(home, 'app', 'hooks');
  fs.mkdirSync(path.join(hooksDir, 'kilo'), { recursive: true });
  fs.writeFileSync(path.join(hooksDir, 'kilo', 'tars-kilo.js'), '// the plugin\n');
  endpointLaunch.mockReset();
  endpointLaunch.mockReturnValue(null);
});

afterEach(() => {
  fs.rmSync(home, { recursive: true, force: true });
});

async function load() {
  return import('../../../electron/providers/kilo-provider');
}

async function provider() {
  const { KiloProvider } = await load();
  return new KiloProvider();
}

type Launch = { model?: string; effort?: string; orchestratorMode?: boolean; permissionMode?: string; secondaryProjectPath?: string };

async function env(launch: Launch = {}, settings: Record<string, unknown> = {}) {
  const p = await provider();
  return p.getPtyEnvVars('agent-1', '/work/project', [], settings as never, launch as never);
}

function permissionOf(e: Record<string, string>): Record<string, unknown> {
  expect(e.KILO_PERMISSION, 'KILO_PERMISSION is set').toBeTruthy();
  return JSON.parse(e.KILO_PERMISSION);
}

function configOf(e: Record<string, string>): Record<string, any> {
  expect(e.KILO_CONFIG_CONTENT, 'KILO_CONFIG_CONTENT is set').toBeTruthy();
  return JSON.parse(e.KILO_CONFIG_CONTENT);
}

describe('KiloProvider: identity', () => {
  it('is kilo, its binary kilo', async () => {
    const p = await provider();
    expect(p.id).toBe('kilo');
    expect(p.binaryName).toBe('kilo');
    expect(p.displayName).toBe('Kilo');
  });

  it('offers only the default model: the model set in Kilo itself', async () => {
    expect((await provider()).getModels()).toEqual([
      { id: 'default', name: 'Default', description: 'The model set in Kilo' },
    ]);
  });

  it('is in the registry, not a fallback to Claude', async () => {
    const { getProvider, isValidProvider } = await import('../../../electron/providers');
    expect(isValidProvider('kilo')).toBe(true);
    expect(getProvider('kilo' as never).binaryName).toBe('kilo');
  });

  it('takes the configured path, else the bare name', async () => {
    const p = await provider();
    expect(p.resolveBinaryPath({ cliPaths: { kilo: '/opt/kilo/bin/kilo' } } as never)).toBe('/opt/kilo/bin/kilo');
    expect(p.resolveBinaryPath({ cliPaths: {} } as never)).toBe('kilo');
  });

  it('has no --add-dir (failure 8 is answered by the permission overlay instead)', async () => {
    expect((await provider()).getAddDirFlag()).toBe('');
  });
});

describe('KiloProvider: the environment of its terminal', () => {
  it('never attaches to a kilo daemon (failure 1)', async () => {
    expect((await env()).KILO_NO_DAEMON).toBe('1');
  });

  it('sends nothing to Kilo\'s cloud (failure 2)', async () => {
    const e = await env();
    expect(e.KILO_DISABLE_SESSION_INGEST).toBe('1');
    expect(e.KILO_DISABLE_SHARE).toBe('1');
  });

  it('carries the agent\'s identity', async () => {
    const e = await env();
    expect(e.CLAUDE_AGENT_ID).toBe('agent-1');
    expect(e.CLAUDE_PROJECT_PATH).toBe('/work/project');
    expect(e.CLAUDE_PROVIDER).toBe('kilo');
  });

  it('hands the key from Settings under the variable named for it (failure 17)', async () => {
    const e = await env({}, { cliApiKeys: { kilo: { key: 'sk-test-0123456789abcdef' } } });
    expect(e.KILO_API_KEY).toBe('sk-test-0123456789abcdef');
  });
});

describe('KiloProvider: the modes (failures 3, 4)', () => {
  it('every write, edit and command asks in the overlay', async () => {
    const perm = permissionOf(await env({}));
    expect(perm.edit).toBe('ask');
    expect(perm.bash).toBe('ask');
  });

  it('the overlay is the same whatever the mode: the command line decides, kilo\'s TUI answering asks under --auto', async () => {
    // A start may run in another mode than the record's (the window's start options): the terminal's environment,
    // made from the record, must not hold the rules of another mode. Kilo applies --auto in its TUI (its run handler
    // passes `auto` to the TUI app), so Tars's asks are answered there in auto and bypass.
    const a = permissionOf(await env({ permissionMode: 'normal' }));
    const b = permissionOf(await env({ permissionMode: 'bypass' }));
    expect(b).toEqual(a);
  });

  it('nothing is written into kilo\'s own config folder (failure 4)', async () => {
    await env({ orchestratorMode: true });
    expect(fs.existsSync(path.join(home, '.config', 'kilo'))).toBe(false);
  });
});

describe('KiloProvider: the roles (failures 5, 6, 7)', () => {
  it('an orchestrator cannot write, nor start kilo\'s subagents or its agent manager: denied, which --auto does not open', async () => {
    const perm = permissionOf(await env({ orchestratorMode: true }));
    expect(perm.edit).toBe('deny');
    expect(perm.task).toBe('deny');
    expect(perm.agent_manager).toBe('deny');
    expect(perm.notebook_edit).toBe('deny');
  });

  it('the window says an orchestrator on kilo is restricted, not guided only', async () => {
    const { enforcesOrchestratorMode } = await import('../../../electron/providers/cli-provider');
    expect(enforcesOrchestratorMode('kilo')).toBe(true);
  });

  it('a worker has no question card; an orchestrator keeps it', async () => {
    expect(permissionOf(await env({ orchestratorMode: false })).question).toBe('deny');
    expect(permissionOf(await env({ orchestratorMode: true })).question).toBeUndefined();
  });

  it('a worker writes and starts subagents after asking, never refused', async () => {
    const perm = permissionOf(await env({ orchestratorMode: false }));
    expect(perm.edit).toBe('ask');
    expect(perm.task).toBeUndefined();
  });

  it('no agent reaches another through kilo\'s board or agent manager', async () => {
    for (const orchestratorMode of [false, true]) {
      const perm = permissionOf(await env({ orchestratorMode }));
      expect(perm.board_post).toBe('deny');
      expect(perm.board_read).toBe('deny');
      expect(perm.agent_manager).toBe('deny');
    }
  });
});

describe('KiloProvider: the folders outside the project (failure 8)', () => {
  it('lets ~/.tars through, and the secondary project', async () => {
    const perm = permissionOf(await env({ secondaryProjectPath: '/work/other' }));
    const ext = perm.external_directory as Record<string, string>;
    expect(ext[path.join(home, '.tars') + path.sep + '*']).toBe('allow');
    expect(ext[path.join('/work/other') + path.sep + '*']).toBe('allow');
  });

  it('never ~/.tars-private: every pattern ends at a separator', async () => {
    const perm = permissionOf(await env({ secondaryProjectPath: '/work/other' }));
    const patterns = Object.keys(perm.external_directory as Record<string, string>);
    const privateFile = path.join(home, '.tars-private', 'api-token');
    for (const p of patterns) {
      const prefix = p.slice(0, -1);
      expect(p.endsWith(path.sep + '*'), p).toBe(true);
      expect(privateFile.startsWith(prefix), p).toBe(false);
    }
  });
});

describe('KiloProvider: MCP servers, per agent and per role (failures 9, 10)', () => {
  const ORCH = ['/app/mcp-orchestrator/dist/bundle.js'];
  const TG = ['/app/mcp-telegram/dist/bundle.js'];

  it('registering writes Tars\'s own record, never kilo\'s config', async () => {
    const p = await provider();
    await p.registerMcpServer('claude-mgr-orchestrator', '/usr/bin/node', ORCH);
    expect(p.isMcpServerRegistered('claude-mgr-orchestrator', ORCH[0])).toBe(true);
    expect(p.isMcpServerRegistered('claude-mgr-orchestrator', '/elsewhere/bundle.js')).toBe(false);
    expect(fs.existsSync(path.join(home, '.config', 'kilo'))).toBe(false);
  });

  it('each agent gets the servers as kilo local servers in its own configuration', async () => {
    const p = await provider();
    await p.registerMcpServer('claude-mgr-orchestrator', '/usr/bin/node', ORCH);
    const config = configOf(p.getPtyEnvVars('agent-1', '/work/project', [], {} as never, { orchestratorMode: true } as never));
    expect(config.mcp['claude-mgr-orchestrator']).toEqual({ type: 'local', command: ['/usr/bin/node', ...ORCH], enabled: true });
  });

  it('a worker does not get the orchestrator\'s own servers; an orchestrator does', async () => {
    const p = await provider();
    await p.registerMcpServer('claude-mgr-orchestrator', '/usr/bin/node', ORCH);
    await p.registerMcpServer('claude-mgr-telegram', '/usr/bin/node', TG);
    await p.registerMcpServer('dorothy-x', '/usr/bin/node', ['/app/mcp-x/dist/bundle.js']);
    const worker = configOf(p.getPtyEnvVars('w', '/work/project', [], {} as never, { orchestratorMode: false } as never));
    const lead = configOf(p.getPtyEnvVars('o', '/work/project', [], {} as never, { orchestratorMode: true } as never));
    expect(Object.keys(worker.mcp).sort()).toEqual(['claude-mgr-orchestrator']);
    expect(Object.keys(lead.mcp).sort()).toEqual(['claude-mgr-orchestrator', 'claude-mgr-telegram', 'dorothy-x']);
  });

  it('a removed server is no longer handed', async () => {
    const p = await provider();
    await p.registerMcpServer('claude-mgr-telegram', '/usr/bin/node', TG);
    await p.removeMcpServer('claude-mgr-telegram');
    expect(p.isMcpServerRegistered('claude-mgr-telegram', TG[0])).toBe(false);
  });

  it('a record that is not JSON launches with no server, and throws nothing (failure 18)', async () => {
    const { KILO_MCP_RECORD } = await load();
    fs.mkdirSync(path.dirname(KILO_MCP_RECORD()), { recursive: true });
    fs.writeFileSync(KILO_MCP_RECORD(), '{ not json');
    const config = configOf(await env({ orchestratorMode: true }));
    expect(config.mcp ?? {}).toEqual({});
  });
});

describe('KiloProvider: its turns (failure 11)', () => {
  it('has an end of turn, through Tars\'s plugin', async () => {
    const { hasEndOfTurn } = await import('../../../electron/core/end-of-turn');
    expect(hasEndOfTurn({ provider: 'kilo' as never })).toBe(true);
  });

  it('is typed into only at rest: its permission card takes Enter within a turn', async () => {
    const { typedOnlyAtRest } = await import('../../../electron/core/end-of-turn');
    expect(typedOnlyAtRest({ provider: 'kilo' as never })).toBe(true);
  });
});

describe('KiloProvider: Tars\'s plugin (failure 11)', () => {
  it('is loaded from the app\'s hooks folder, by file URL', async () => {
    const config = configOf(await env());
    const file = path.join(hooksDir, 'kilo', 'tars-kilo.js');
    expect(config.plugin).toEqual([pathToFileURL(file).href]);
  });
});

describe('KiloProvider: the command line (failures 12, 13, 14)', () => {
  const base = { binaryPath: '/opt/kilo/bin/kilo', prompt: '' };

  it('starts the TUI, quoted, with nothing else when nothing is asked', async () => {
    const p = await provider();
    expect(p.buildInteractiveCommand(base as never)).toBe(`'/opt/kilo/bin/kilo'`);
  });

  it('auto and bypass pass --auto; normal and plan do not', async () => {
    const p = await provider();
    expect(p.buildInteractiveCommand({ ...base, permissionMode: 'auto' } as never)).toContain(' --auto');
    expect(p.buildInteractiveCommand({ ...base, permissionMode: 'bypass' } as never)).toContain(' --auto');
    expect(p.buildInteractiveCommand({ ...base, permissionMode: 'normal' } as never)).not.toContain('--auto');
    expect(p.buildInteractiveCommand({ ...base, permissionMode: 'plan' } as never)).not.toContain('--auto');
  });

  it('plan runs kilo\'s read-only plan agent', async () => {
    const p = await provider();
    expect(p.buildInteractiveCommand({ ...base, permissionMode: 'plan' } as never)).toContain(` --agent 'plan'`);
  });

  it('names the model, and refuses one that could break out of its quotes', async () => {
    const p = await provider();
    expect(p.buildInteractiveCommand({ ...base, model: 'tars-endpoint/open-model-1' } as never))
      .toContain(` --model 'tars-endpoint/open-model-1'`);
    expect(() => p.buildInteractiveCommand({ ...base, model: "x'; rm -rf ~; '" } as never)).toThrow();
    expect(p.buildInteractiveCommand({ ...base, model: 'default' } as never)).not.toContain('--model');
  });

  it('on an endpoint, the endpoint\'s model name wins', async () => {
    endpointLaunch.mockReturnValue({ args: [], env: {}, tokenVars: ['TARS_ENDPOINT_TOKEN'], modelArg: 'tars-endpoint/m1', given: {} });
    const p = await provider();
    expect(p.buildInteractiveCommand({ ...base, agentId: 'a', model: 'm1' } as never)).toContain(` --model 'tars-endpoint/m1'`);
  });

  it('passes a delegated task with --prompt, quoted', async () => {
    const p = await provider();
    const cmd = p.buildInteractiveCommand({ ...base, prompt: "fix it's bug" } as never);
    expect(cmd).toContain(` --prompt 'fix it'\\''s bug'`);
  });

  it('no task: no prompt, even with skills', async () => {
    const p = await provider();
    expect(p.buildInteractiveCommand({ ...base, skills: ['a'] } as never)).not.toContain('--prompt');
  });

  it('a resume continues the session; a restart forks it', async () => {
    const p = await provider();
    const id = 'ses_0123456789abcdefABCDEFghij';
    expect(p.buildInteractiveCommand({ ...base, resumeSessionId: id } as never)).toContain(` -s '${id}'`);
    expect(p.buildInteractiveCommand({ ...base, resumeSessionId: id } as never)).not.toContain('--fork');
    expect(p.buildInteractiveCommand({ ...base, resumeSessionId: id, forkSession: true } as never)).toContain(` -s '${id}' --fork`);
  });

  it('an id that is not kilo\'s shape never reaches -s', async () => {
    const p = await provider();
    for (const id of ['8f0c1d52-1b2c-4d5e-9f00-112233445566', 'ses_../../x', "ses_a'b", 'ses_short']) {
      expect(p.buildInteractiveCommand({ ...base, resumeSessionId: id } as never), id).not.toContain(' -s ');
    }
  });
});

describe('KiloProvider: on an inference endpoint, and the effort (failures 15, 16)', () => {
  const endpointProvider = { 'tars-endpoint': { npm: '@ai-sdk/openai-compatible', options: { baseURL: 'http://127.0.0.1:31417/v1', apiKey: '{env:TARS_ENDPOINT_TOKEN}' }, models: { m1: { name: 'm1' } } } };

  it('one KILO_CONFIG_CONTENT holds the endpoint\'s provider and the agent\'s own configuration', async () => {
    endpointLaunch.mockReturnValue({ args: [], env: { KILO_CONFIG_CONTENT: JSON.stringify({ provider: endpointProvider }) }, tokenVars: ['TARS_ENDPOINT_TOKEN'], modelArg: 'tars-endpoint/m1', given: {} });
    const config = configOf(await env({ orchestratorMode: true, model: 'm1' }));
    expect(config.provider).toEqual(endpointProvider);
    expect(config.plugin).toHaveLength(1);
  });

  it('the effort goes into kilo\'s default agent, with the model it applies to', async () => {
    endpointLaunch.mockReturnValue({ args: [], env: { KILO_CONFIG_CONTENT: JSON.stringify({ provider: endpointProvider }) }, tokenVars: ['TARS_ENDPOINT_TOKEN'], modelArg: 'tars-endpoint/m1', given: {} });
    const config = configOf(await env({ model: 'm1', effort: 'high' }));
    expect(config.agent?.code).toEqual({ model: 'tars-endpoint/m1', variant: 'high' });
  });

  it('a model of kilo\'s own (provider/model) takes the effort too; no model, no variant', async () => {
    expect(configOf(await env({ model: 'kilo/test-model', effort: 'low' })).agent?.code).toEqual({ model: 'kilo/test-model', variant: 'low' });
    expect(configOf(await env({ effort: 'low' })).agent).toBeUndefined();
    expect(configOf(await env({ model: 'default', effort: 'low' })).agent).toBeUndefined();
  });
});

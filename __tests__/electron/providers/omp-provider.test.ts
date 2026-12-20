/**
 * The omp (oh-my-pi) provider, written before its code (Workflow Rule 3). Every flag below is omp 19.7.1's own, read
 * in `omp --help` and its docs (docs/cli-reference.md, docs/approval-mode.md, docs/settings.md, docs/mcp-config.md).
 *
 * The ways it can fail:
 *  1. It launches omp without `--approval-mode`. omp's own default is yolo (docs/approval-mode.md:29), so an agent
 *     Tars set to normal, auto or plan would run every command without asking.
 *  2. It maps a Tars mode to the wrong omp mode: only bypass may give yolo; normal and plan ask before a write or a
 *     command (always-ask), auto lets edits through and asks before a command (write).
 *  3. It drops the effort, or passes one omp does not take: `--thinking` takes the five Tars levels as they are.
 *  4. It passes a model name that breaks out of its quoting, or passes `--model` twice when an endpoint already named
 *     the model on the command line.
 *  5. It leaves the agent's sessions in omp's shared folder, where one agent's file cannot be told from another's:
 *     every launch names the agent's own folder (`--session-dir`), in Tars's data folder.
 *  6. It resumes the wrong way, or resumes an id with no session file in this agent's folder: a resume opens the same
 *     session (`--session-id`, which omp opens when it exists); a restart forks it (`--fork`), so that the id the
 *     restart killed is never posted from again. An id with no file starts fresh.
 *  7. It forgets Tars's folder, the secondary project, or the existing Obsidian vaults in `--add-dir`, or hands a
 *     folder it may not (a vault under ~/.tars-private).
 *  8. Its settings overlay (`--config`, above the user's and the project's settings, written for this launch only)
 *     lies where an agent can rewrite it (under ~/.tars, in every agent's --add-dir, the Audit's note on #907), keeps
 *     a change made since the last launch, or misses a part: the update check, the setup scenes and the large-paste
 *     menu off for every agent, the last taking a delegated prompt's Enter. (The ask tool, the lead's denies and
 *     plan mode at start are later parts.)
 *  9. It writes its MCP servers anywhere but omp's agent folder (`$PI_CODING_AGENT_DIR`, a profile's folder, or
 *     `~/<PI_CONFIG_DIR or .omp>/agent`), or loses the user's own servers there.
 * 10. The agent's terminal lacks its identity, its key from Settings, or omp's setup scene can take the first task's
 *     Enter.
 * 11. A prompt holding a quote breaks the shell command.
 * 12. Its one-shot command keeps a session, or takes a tool, or passes a model it was not given.
 * 13. It does not follow the endpoint harness's arguments and environment, or leaves PI_CODING_AGENT_SESSION_DIR in
 *     the terminal, where a variable set for Pi would move omp's sessions.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import * as fs from 'fs';
import * as path from 'path';
import * as os from 'os';

let tmpDir: string;
const ENV_KEYS = ['PI_CODING_AGENT_DIR', 'PI_CONFIG_DIR', 'OMP_PROFILE', 'PI_PROFILE'] as const;
let savedEnv: Record<string, string | undefined>;

const endpoint = vi.hoisted(() => ({ launch: null as null | { args: string[]; env: Record<string, string>; tokenVars: string[]; modelArg?: string; given: { contextWindow: number | null; outputCap: number | null; autoCompaction: 'on' | 'off' | null } } }));

vi.mock('../../../electron/services/traces-runtime', () => ({
  endpointLaunchForAgent: vi.fn(() => endpoint.launch),
}));
vi.mock('electron', () => ({ app: { getPath: () => path.join(tmpDir, 'userData') } }));
vi.mock('os', async (importOriginal) => {
  const mod = await importOriginal<typeof import('os')>();
  return { ...mod, homedir: () => tmpDir };
});

beforeEach(() => {
  vi.resetModules();
  endpoint.launch = null;
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'omp-prov-test-'));
  savedEnv = Object.fromEntries(ENV_KEYS.map(k => [k, process.env[k]]));
  for (const k of ENV_KEYS) delete process.env[k];
});

afterEach(() => {
  vi.restoreAllMocks();
  for (const k of ENV_KEYS) {
    if (savedEnv[k] === undefined) delete process.env[k];
    else process.env[k] = savedEnv[k];
  }
  if (fs.existsSync(tmpDir)) fs.rmSync(tmpDir, { recursive: true, force: true });
});

async function load() {
  const mod = await import('../../../electron/providers/omp-provider');
  const { DATA_DIR } = await import('../../../electron/constants');
  return { provider: new mod.OmpProvider(), mod, DATA_DIR };
}

const AGENT = 'a1b2c3d4-0000-4000-8000-000000000001';
const SESSION = '0192f0aa-1111-7000-8000-000000000abc';
const base = { agentId: AGENT, binaryPath: '/usr/local/bin/omp', prompt: 'do the task' };

/** The command's words, as the shell would split them (single quotes only, as the provider writes them). */
function words(command: string): string[] {
  const out: string[] = [];
  const re = /'((?:[^']|'\\'')*)'|(\S+)/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(command))) out.push(m[1] !== undefined ? m[1].replace(/'\\''/g, "'") : m[2]);
  return out;
}
const valueOf = (w: string[], flag: string) => (w.includes(flag) ? w[w.indexOf(flag) + 1] : undefined);
const valuesOf = (w: string[], flag: string) => w.flatMap((x, i) => (x === flag ? [w[i + 1]] : []));

/** An omp session file, its title slot first and its session header after, as omp 19.7.1 writes them. */
function writeSession(dir: string, sid = SESSION, name = `2026-12-20T10-00-00-000Z_${sid}.jsonl`): string {
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, name);
  const title = JSON.stringify({ type: 'title', v: 1, title: '', updatedAt: '2026-12-20T10:00:00.000Z', pad: ' '.repeat(100) });
  fs.writeFileSync(file, `${title}\n${JSON.stringify({ type: 'session', version: 3, id: sid, timestamp: '2026-12-20T10:00:00.000Z', cwd: '/p' })}\n`);
  return file;
}

describe('OmpProvider', () => {
  it('is omp, the binary omp, with its own models and binary path', async () => {
    const { provider } = await load();
    expect(provider.id).toBe('omp');
    expect(provider.displayName).toBe('oh-my-pi');
    expect(provider.binaryName).toBe('omp');
    expect(provider.getModels()).toEqual([{ id: 'default', name: 'Default', description: "omp's configured model" }]);
    expect(provider.resolveBinaryPath({ cliPaths: { omp: '/opt/omp' } } as never)).toBe('/opt/omp');
    expect(provider.resolveBinaryPath({ cliPaths: {} } as never)).toBe('omp');
  });

  describe('the approval mode (1, 2)', () => {
    it('always passes one, and never yolo unless the agent is in bypass', async () => {
      const { provider } = await load();
      const cases: Array<[string | undefined, string]> = [
        [undefined, 'always-ask'], ['normal', 'always-ask'], ['plan', 'always-ask'], ['auto', 'write'], ['bypass', 'yolo'],
      ];
      for (const [mode, expected] of cases) {
        const w = words(provider.buildInteractiveCommand({ ...base, permissionMode: mode as never }));
        expect(valuesOf(w, '--approval-mode'), `mode ${mode}`).toEqual([expected]);
        expect(w, `mode ${mode}`).not.toContain('--yolo');
        expect(w, `mode ${mode}`).not.toContain('--auto-approve');
      }
    });
  });

  describe('effort and model (3, 4)', () => {
    it('passes each Tars effort to --thinking as it is, and none when unset', async () => {
      const { provider } = await load();
      for (const effort of ['low', 'medium', 'high', 'xhigh', 'max'] as const) {
        expect(valueOf(words(provider.buildInteractiveCommand({ ...base, effort })), '--thinking')).toBe(effort);
      }
      expect(words(provider.buildInteractiveCommand(base))).not.toContain('--thinking');
    });

    it('passes a model with --model, none for default, and refuses one that is not a plain id', async () => {
      const { provider } = await load();
      expect(valueOf(words(provider.buildInteractiveCommand({ ...base, model: 'deepseek/deepseek-chat' })), '--model')).toBe('deepseek/deepseek-chat');
      expect(words(provider.buildInteractiveCommand({ ...base, model: 'default' }))).not.toContain('--model');
      expect(() => provider.buildInteractiveCommand({ ...base, model: "x'; rm -rf ~; '" })).toThrow();
    });

    it('lets an endpoint name the model once, without a second --model', async () => {
      const { provider } = await load();
      endpoint.launch = {
        args: ['--offline', '--no-title', '--model', 'tars-endpoint/GLM', '--extension', '/app/mods/tars-omp-endpoint/tars-endpoint.js'],
        env: { TARS_ENDPOINT_MODEL: 'GLM' },
        tokenVars: ['TARS_ENDPOINT_TOKEN'],
        modelArg: 'tars-endpoint/GLM',
        given: { contextWindow: null, outputCap: null, autoCompaction: null },
      };
      const w = words(provider.buildInteractiveCommand({ ...base, model: 'GLM' }));
      expect(valuesOf(w, '--model')).toEqual(['tars-endpoint/GLM']);
      expect(w).toContain('--offline');
      expect(w).toContain('--no-title');
      expect(valueOf(w, '--extension')).toBe('/app/mods/tars-omp-endpoint/tars-endpoint.js');
    });
  });

  describe('sessions (5, 6)', () => {
    it('keeps every session of the agent in its own folder, in Tars\'s data folder', async () => {
      const { provider, mod, DATA_DIR } = await load();
      const dir = valueOf(words(provider.buildInteractiveCommand(base)), '--session-dir');
      expect(dir).toBe(mod.ompSessionDir(DATA_DIR, AGENT));
      expect(dir!.startsWith(DATA_DIR + path.sep)).toBe(true);
      expect(mod.ompSessionDir(DATA_DIR, 'another-agent')).not.toBe(dir);
      expect(() => mod.ompSessionDir(DATA_DIR, '../escape')).toThrow();
    });

    it('opens the same session to resume, and forks it to restart, when this agent has its file', async () => {
      const { provider, mod, DATA_DIR } = await load();
      const dir = mod.ompSessionDir(DATA_DIR, AGENT);
      writeSession(dir, SESSION);
      const resumed = words(provider.buildInteractiveCommand({ ...base, resumeSessionId: SESSION }));
      expect(valueOf(resumed, '--session-id')).toBe(SESSION);
      expect(resumed).not.toContain('--fork');
      const restarted = words(provider.buildInteractiveCommand({ ...base, resumeSessionId: SESSION, forkSession: true }));
      expect(valueOf(restarted, '--fork')).toBe(SESSION);
      expect(restarted).not.toContain('--session-id');
      const fresh = words(provider.buildInteractiveCommand(base));
      expect(fresh).not.toContain('--session-id');
      expect(fresh).not.toContain('--fork');
    });

    it('starts fresh for an id with no file here, another agent\'s file, or an unsafe id', async () => {
      const { provider, mod, DATA_DIR } = await load();
      writeSession(mod.ompSessionDir(DATA_DIR, 'another-agent'), SESSION);
      expect(words(provider.buildInteractiveCommand({ ...base, resumeSessionId: SESSION }))).not.toContain('--session-id');
      expect(words(provider.buildInteractiveCommand({ ...base, resumeSessionId: SESSION, forkSession: true }))).not.toContain('--fork');
      expect(words(provider.buildInteractiveCommand({ ...base, resumeSessionId: "x'; rm -rf ~; '" }))).not.toContain('--session-id');
    });
  });

  describe('folders (7)', () => {
    it('adds Tars\'s folder, the secondary project and the existing Obsidian vaults', async () => {
      const { provider, DATA_DIR } = await load();
      expect(valuesOf(words(provider.buildInteractiveCommand(base)), '--add-dir')).toEqual([DATA_DIR]);
      const second = path.join(tmpDir, 'other project');
      const vault = path.join(tmpDir, 'vault');
      const missing = path.join(tmpDir, 'not-made');
      fs.mkdirSync(vault, { recursive: true });
      const w = words(provider.buildInteractiveCommand({ ...base, secondaryProjectPath: second, obsidianVaultPaths: [vault, missing] }));
      expect(valuesOf(w, '--add-dir')).toEqual([DATA_DIR, second, vault]);
    });

    it('never hands a folder inside ~/.tars-private, even when asked as a vault', async () => {
      const { provider, DATA_DIR } = await load();
      const privateVault = path.join(tmpDir, '.tars-private', 'vault');
      fs.mkdirSync(privateVault, { recursive: true });
      const w = words(provider.buildInteractiveCommand({ ...base, secondaryProjectPath: path.join(tmpDir, '.tars-private'), obsidianVaultPaths: [privateVault] }));
      expect(valuesOf(w, '--add-dir')).toEqual([DATA_DIR]);
    });
  });

  describe('the settings overlay (8)', () => {
    async function overlayOf(params: Record<string, unknown> = {}) {
      const { provider } = await load();
      const file = valueOf(words(provider.buildInteractiveCommand({ ...base, ...params })), '--config');
      expect(file).toBeDefined();
      return fs.readFileSync(file!, 'utf8');
    }

    it('turns the update check, the setup scenes and the large-paste menu off for every agent', async () => {
      for (const params of [{}, { permissionMode: 'plan' }, { permissionMode: 'bypass' }]) {
        const yml = await overlayOf(params);
        expect(yml).toMatch(/^startup:\n(?:  .*\n)*  checkUpdate: false$/m);
        expect(yml).toMatch(/^startup:\n(?:  .*\n)*  setupWizard: false$/m);
        expect(yml).toMatch(/^paste:\n  largeMenuThreshold: 0$/m);
      }
    });

    it('writes one overlay per agent, in the app\'s own folder, which no agent is handed', async () => {
      const { provider, DATA_DIR } = await load();
      const a = valueOf(words(provider.buildInteractiveCommand(base)), '--config')!;
      const b = valueOf(words(provider.buildInteractiveCommand({ ...base, agentId: 'b2' })), '--config')!;
      expect(a).not.toBe(b);
      expect(a.startsWith(path.join(tmpDir, 'userData') + path.sep)).toBe(true);
      expect(a.startsWith(DATA_DIR + path.sep)).toBe(false);
    });

    it('writes it again at each launch, whatever was put there, and never through a link at its name', async () => {
      const { provider } = await load();
      const file = valueOf(words(provider.buildInteractiveCommand(base)), '--config')!;
      const first = fs.readFileSync(file, 'utf8');
      fs.chmodSync(file, 0o644);
      fs.writeFileSync(file, 'startup:\n  checkUpdate: true\n');
      provider.buildInteractiveCommand(base);
      expect(fs.readFileSync(file, 'utf8')).toBe(first);
      const elsewhere = path.join(tmpDir, 'elsewhere.yml');
      fs.writeFileSync(elsewhere, 'untouched\n');
      fs.rmSync(file, { force: true });
      fs.symlinkSync(elsewhere, file);
      provider.buildInteractiveCommand(base);
      expect(fs.readFileSync(elsewhere, 'utf8')).toBe('untouched\n');
      expect(fs.lstatSync(file).isSymbolicLink()).toBe(false);
      expect(fs.readFileSync(file, 'utf8')).toBe(first);
    });
  });

  describe('MCP servers (9)', () => {
    const agentDirs: Array<[string, Record<string, string>, (home: string) => string]> = [
      ['the default agent folder', {}, (h) => path.join(h, '.omp', 'agent')],
      ['PI_CONFIG_DIR', { PI_CONFIG_DIR: '.omp-alt' }, (h) => path.join(h, '.omp-alt', 'agent')],
      ['PI_CODING_AGENT_DIR', { PI_CODING_AGENT_DIR: '/ABS' }, () => '/ABS'],
      ['a profile', { OMP_PROFILE: 'work' }, (h) => path.join(h, '.omp', 'profiles', 'work', 'agent')],
    ];
    for (const [what, env, dirOf] of agentDirs) {
      it(`writes them into omp's mcp.json under ${what}`, async () => {
        const resolved: Record<string, string> = {};
        for (const [k, v] of Object.entries(env)) resolved[k] = v === '/ABS' ? path.join(tmpDir, 'abs-agent') : v;
        Object.assign(process.env, resolved);
        const { provider } = await load();
        const dir = resolved.PI_CODING_AGENT_DIR ?? dirOf(tmpDir);
        fs.mkdirSync(dir, { recursive: true });
        fs.writeFileSync(path.join(dir, 'mcp.json'), JSON.stringify({ mcpServers: { mine: { command: 'x' } }, disabledServers: ['y'] }));
        await provider.registerMcpServer('claude-mgr-orchestrator', '/usr/bin/node', ['/srv/bundle.js']);
        const file = JSON.parse(fs.readFileSync(path.join(dir, 'mcp.json'), 'utf8'));
        expect(file.mcpServers['claude-mgr-orchestrator']).toEqual({ command: '/usr/bin/node', args: ['/srv/bundle.js'] });
        expect(file.mcpServers.mine).toEqual({ command: 'x' });
        expect(file.disabledServers).toEqual(['y']);
        expect(provider.isMcpServerRegistered('claude-mgr-orchestrator', '/srv/bundle.js')).toBe(true);
        await provider.removeMcpServer('claude-mgr-orchestrator');
        expect(JSON.parse(fs.readFileSync(path.join(dir, 'mcp.json'), 'utf8')).mcpServers).toEqual({ mine: { command: 'x' } });
      });
    }

    it('leaves a file it cannot read untouched', async () => {
      const { provider } = await load();
      const dir = path.join(tmpDir, '.omp', 'agent');
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(path.join(dir, 'mcp.json'), '{ not json');
      await provider.registerMcpServer('tars-memory', 'node', ['/srv/bundle.js']);
      expect(fs.readFileSync(path.join(dir, 'mcp.json'), 'utf8')).toBe('{ not json');
    });
  });

  describe('the terminal (10, 11, 13)', () => {
    it('gives the agent its identity, its key from Settings, and skips omp\'s setup scenes', async () => {
      const { provider } = await load();
      const settings = { cliApiKeys: { omp: { key: 'sk-omp', envVar: 'OPENAI_API_KEY' } } } as never;
      const env = provider.getPtyEnvVars(AGENT, '/work/project', ['a', 'b'], settings);
      expect(env.CLAUDE_AGENT_ID).toBe(AGENT);
      expect(env.CLAUDE_PROJECT_PATH).toBe('/work/project');
      expect(env.CLAUDE_PROVIDER).toBe('omp');
      expect(env.OMP_SKIP_SETUP).toBe('1');
      expect(env.OPENAI_API_KEY).toBe('sk-omp');
    });

    it('adds the endpoint environment, and removes Pi\'s session variable', async () => {
      const { provider } = await load();
      endpoint.launch = {
        args: [], env: { TARS_ENDPOINT_BASE_URL: 'http://127.0.0.1:31417/v1', TARS_ENDPOINT_MODEL: 'm' },
        tokenVars: ['TARS_ENDPOINT_TOKEN'], given: { contextWindow: null, outputCap: null, autoCompaction: null },
      };
      const env = provider.getPtyEnvVars(AGENT, '/work/project', []);
      expect(env.TARS_ENDPOINT_BASE_URL).toBe('http://127.0.0.1:31417/v1');
      expect(env.TARS_ENDPOINT_MODEL).toBe('m');
      expect(provider.getEnvVarsToDelete()).toContain('PI_CODING_AGENT_SESSION_DIR');
    });

    it('keeps a prompt with quotes in one word, last', async () => {
      const { provider } = await load();
      const prompt = "it's \"quoted\" and $HOME stays";
      const w = words(provider.buildInteractiveCommand({ ...base, prompt }));
      expect(w[w.length - 1]).toBe(prompt);
    });

    it('starts no turn when there is no task', async () => {
      const { provider } = await load();
      const w = words(provider.buildInteractiveCommand({ ...base, prompt: '   ', skills: ['x'] }));
      expect(w[w.length - 1]).not.toMatch(/skills|^\s*$/);
    });

    it('reports its turns from its session file and writes MCP servers as a config file', async () => {
      const { provider } = await load();
      expect(provider.getHookConfig()).toMatchObject({ supportsNativeHooks: false, turnsReported: true });
      expect(provider.getMcpConfigStrategy()).toBe('config-file');
      expect(provider.getAddDirFlag()).toBe('--add-dir');
    });
  });

  describe('one-shot (12)', () => {
    it('takes text, no tools and no session, with its model and effort', async () => {
      const { provider } = await load();
      const w = words(provider.buildOneShotCommand({ binaryPath: '/usr/local/bin/omp', prompt: "don't fail", model: 'deepseek/deepseek-chat', effort: 'high' } as never));
      expect(w[0]).toBe('/usr/local/bin/omp');
      expect(w).toContain('-p');
      expect(w).toContain('--no-tools');
      expect(w).toContain('--no-session');
      expect(valueOf(w, '--model')).toBe('deepseek/deepseek-chat');
      expect(valueOf(w, '--thinking')).toBe('high');
      expect(w[w.length - 1]).toBe("don't fail");
      expect(words(provider.buildOneShotCommand({ binaryPath: '/usr/local/bin/omp', prompt: 'hi', model: 'default' } as never))).not.toContain('--model');
    });
  });
});

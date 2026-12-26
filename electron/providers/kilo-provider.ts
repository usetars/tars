import * as os from 'os';
import * as path from 'path';
import * as fs from 'fs';
import { pathToFileURL } from 'url';
import type { AppSettings } from '../types';
import { keyEnvFor } from '../services/cli-keys';
import { endpointLaunchForAgent } from '../services/traces-runtime';
import { getHooksPath, hooksPathFor } from '../utils/hooks-path';
import { updateSharedJsonSync } from '../utils/shared-file';
import { DATA_DIR } from '../constants';
import type {
  CLIProvider,
  InteractiveCommandParams,
  OneShotCommandParams,
  ProviderModel,
  HookConfig,
  PtyLaunch,
} from './cli-provider';
import { safeEffort } from './cli-provider';
import { KILO_SESSION_ID } from './kilo-cli';

/**
 * Kilo CLI (`kilo`, kilo 7.9.0, `@kilocode/cli`), a fork of OpenCode (2.1.2, BAC-906).
 *
 * Read in its own code, the JavaScript its binary embeds, and measured without a model on 17/12
 * (reports/kilo-full-plan.md): every switch is a `KILO_` variable (no `OPENCODE_` one is read), its config folder is
 * `$XDG_CONFIG_HOME/kilo`, its sessions are in `$XDG_DATA_HOME/kilo/kilo.db`, and its curl installer puts it in
 * `~/.kilo/bin`, which an app's PATH does not hold.
 *
 * Tars writes nothing into kilo's own folders. Everything an agent gets comes with its terminal:
 * - KILO_CONFIG_CONTENT: Tars's plugin (hooks/kilo/tars-kilo.js, which reports the agent's turns), its MCP servers by
 *   role, its effort, and on an inference endpoint the endpoint's provider. Kilo resolves `{env:...}` in it.
 * - KILO_PERMISSION: Tars's rules, which kilo lays over every config layer, the project's included (its config
 *   loader, "Runtime permission overlay"); they come after kilo's own rules (measured with `kilo agent list`).
 * - KILO_NO_DAEMON: with a `kilo daemon` running, kilo's TUI and `run` attach to it, and its process runs the tools
 *   and the MCP servers with its own environment, so the agent would speak to Tars without its token.
 * - KILO_DISABLE_SESSION_INGEST and KILO_DISABLE_SHARE: signed in to a Kilo account, kilo sends its sessions to
 *   Kilo's service. The orchestrator's decision of 17/12: never for an agent of Tars's.
 *
 * The modes (the orchestrator's decision of 17/12, SPECS.md): normal asks before every write, edit and command
 * (`edit` and `bash` ask; kilo's own `code` agent would let both through); auto and bypass are kilo's `--auto`, which
 * approves whatever is not denied (kilo has no other step: `--yolo` and `--dangerously-skip-permissions` are the same
 * flag); plan is kilo's read-only `plan` agent, whose own rules kilo lays after the overlay (measured). The overlay is
 * the same in every mode, and the command line decides: kilo's TUI applies --auto itself, answering the asks that
 * reach it, so a terminal whose mode changed at a start cannot carry the rules of another.
 */

export { KILO_SESSION_ID };

/** Tars's bundled hooks folder; unit tests call getPtyEnvVars outside Electron, where app.getAppPath is absent. */
function kiloHooksPath(): string {
  try {
    return getHooksPath();
  } catch {
    return hooksPathFor(process.cwd());
  }
}

/** The servers only an agent with the orchestrator's powers gets (services/mcp-roles.ts ORCHESTRATOR_ONLY_MCP). */
const ORCHESTRATOR_ONLY = new Set(['claude-mgr-telegram', 'dorothy-x']);

/** Tars's record of the MCP servers it hands kilo's agents: Tars's own file, never kilo's config. */
export const KILO_MCP_RECORD = (): string => path.join(DATA_DIR, 'kilo-mcp.json');

type McpRecord = Record<string, { command: string; args: string[] }>;

function readRecord(): McpRecord {
  try {
    const parsed = JSON.parse(fs.readFileSync(KILO_MCP_RECORD(), 'utf-8')) as unknown;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {};
    const out: McpRecord = {};
    for (const [name, entry] of Object.entries(parsed as Record<string, unknown>)) {
      const e = entry as { command?: unknown; args?: unknown };
      if (typeof e?.command === 'string' && Array.isArray(e.args) && e.args.every((a) => typeof a === 'string')) {
        out[name] = { command: e.command, args: e.args as string[] };
      }
    }
    return out;
  } catch {
    // None yet, or not JSON: no server, and the launch goes on.
    return {};
  }
}

/** A folder and everything under it, as a pattern of kilo's: the separator is part of it, so `~/.tars` never matches `~/.tars-private`. */
const under = (dir: string): string => path.join(dir) + path.sep + '*';

/**
 * Tars's rules for one agent, as KILO_PERMISSION. `edit` covers kilo's write, edit and patch tools (its config
 * loader maps the three to it).
 */
export function kiloPermission(o: {
  orchestrator: boolean;
  home: string;
  secondaryProjectPath?: string;
}): Record<string, unknown> {
  const external: Record<string, string> = { [under(path.join(o.home, '.tars'))]: 'allow' };
  if (o.secondaryProjectPath) external[under(o.secondaryProjectPath)] = 'allow';
  const rules: Record<string, unknown> = {
    // Kilo's own channels between agents, out of Tars's sight: an agent of Tars's speaks through Tars.
    board_post: 'deny',
    board_read: 'deny',
    agent_manager: 'deny',
    external_directory: external,
  };
  // Every write, edit and command asks; --auto (auto, bypass) answers them in kilo's own TUI.
  rules.edit = 'ask';
  rules.bash = 'ask';
  if (o.orchestrator) {
    // An orchestrator delegates: no writing, no subagent of kilo's. Denied, so --auto does not open them.
    rules.edit = 'deny';
    rules.notebook_edit = 'deny';
    rules.notebook_execute = 'deny';
    rules.task = 'deny';
  } else {
    // Nobody answers kilo's question card while a worker works alone: it asks its orchestrator.
    rules.question = 'deny';
  }
  return rules;
}

/** The model as kilo names it, provider/model, or undefined for none (`default`) or an unsafe one. */
function kiloModel(agentId: string | undefined, model: string | undefined): string | undefined {
  const named = endpointLaunchForAgent(agentId, 'kilo')?.modelArg ?? model;
  if (!named || named === 'default' || !/^[a-zA-Z0-9._:/-]+$/.test(named) || !named.includes('/')) return undefined;
  return named;
}

export class KiloProvider implements CLIProvider {
  readonly id = 'kilo' as const;
  readonly displayName = 'Kilo';
  readonly binaryName = 'kilo';
  readonly restartKeepsConversation = true;

  /** Kilo's own config folder, read for what it holds: Tars never writes there. */
  get configDir(): string {
    return path.join(process.env.XDG_CONFIG_HOME || path.join(os.homedir(), '.config'), 'kilo');
  }

  getModels(): ProviderModel[] {
    return [
      { id: 'default', name: 'Default', description: 'The model set in Kilo' },
    ];
  }

  resolveBinaryPath(appSettings: AppSettings): string {
    return appSettings.cliPaths?.kilo || 'kilo';
  }

  buildInteractiveCommand(params: InteractiveCommandParams): string {
    const q = (v: string) => `'${v.replace(/'/g, "'\\''")}'`;
    let command = q(params.binaryPath);

    // On an inference endpoint, Tars's provider on the endpoint proxy (services/endpoint-harness.ts).
    const model = endpointLaunchForAgent(params.agentId, 'kilo')?.modelArg ?? params.model;
    if (model && model !== 'default') {
      if (!/^[a-zA-Z0-9._:/-]+$/.test(model)) throw new Error('Invalid model name');
      command += ` --model ${q(model)}`;
    }

    if (params.permissionMode === 'auto' || params.permissionMode === 'bypass') command += ' --auto';
    if (params.permissionMode === 'plan') command += ` --agent ${q('plan')}`;

    // A session of kilo's own shape only: the id goes on the command line.
    if (params.resumeSessionId && KILO_SESSION_ID.test(params.resumeSessionId)) {
      command += ` -s ${q(params.resumeSessionId)}`;
      if (params.forkSession) command += ' --fork';
    }

    // A delegated task arrives as params.prompt. No task, no prompt: the skills line alone was a turn nobody asked for.
    let finalPrompt = params.prompt?.trim() ? params.prompt : '';
    if (finalPrompt && params.skills && params.skills.length > 0 && !params.isSuperAgent) {
      finalPrompt = `[IMPORTANT: Use these skills for this session: ${params.skills.join(', ')}. Invoke them with /<skill-name> when relevant to the task.] ${params.prompt}`;
    }
    if (finalPrompt) command += ` --prompt ${q(finalPrompt)}`;
    return command;
  }

  buildOneShotCommand(params: OneShotCommandParams): string {
    const q = (v: string) => `'${v.replace(/'/g, "'\\''")}'`;
    let command = `${q(params.binaryPath)} run`;
    if (params.model && params.model !== 'default') {
      if (!/^[a-zA-Z0-9._:/-]+$/.test(params.model)) throw new Error('Invalid model name');
      command += ` --model ${q(params.model)}`;
    }
    return `${command} ${q(params.prompt)}`;
  }

  getPtyEnvVars(agentId: string, projectPath: string, skills: string[] | undefined, appSettings?: AppSettings, launch?: PtyLaunch): Record<string, string> {
    const orchestrator = launch?.orchestratorMode === true;
    const endpoint = endpointLaunchForAgent(agentId, 'kilo');
    const { KILO_CONFIG_CONTENT: endpointContent, ...endpointEnv } = endpoint?.env ?? {};
    let config: Record<string, unknown> = {};
    if (endpointContent) {
      try { config = JSON.parse(endpointContent) as Record<string, unknown>; } catch { config = {}; }
    }

    config.plugin = [pathToFileURL(path.join(kiloHooksPath(), 'kilo', 'tars-kilo.js')).href];

    const mcp: Record<string, unknown> = {};
    for (const [name, server] of Object.entries(readRecord())) {
      if (!orchestrator && ORCHESTRATOR_ONLY.has(name)) continue;
      mcp[name] = { type: 'local', command: [server.command, ...server.args], enabled: true };
    }
    config.mcp = mcp;

    // Kilo's TUI has no --variant: the effort goes into its default agent, with the model it applies to.
    const model = kiloModel(agentId, launch?.model);
    const effort = safeEffort(launch?.effort);
    if (model && effort) config.agent = { code: { model, variant: effort } };

    return {
      DOROTHY_SKILLS: (skills ?? []).join(','),
      DOROTHY_AGENT_ID: agentId,
      DOROTHY_PROJECT_PATH: projectPath,
      // The orchestrator MCP and Tars's plugin read the CLAUDE_ names: without them the agent has no identity.
      CLAUDE_AGENT_ID: agentId,
      CLAUDE_PROJECT_PATH: projectPath,
      CLAUDE_PROVIDER: this.id,
      KILO_NO_DAEMON: '1',
      KILO_DISABLE_SESSION_INGEST: '1',
      KILO_DISABLE_SHARE: '1',
      KILO_PERMISSION: JSON.stringify(kiloPermission({
        orchestrator,
        home: os.homedir(),
        secondaryProjectPath: launch?.secondaryProjectPath,
      })),
      KILO_CONFIG_CONTENT: JSON.stringify(config),
      // Its API key from Settings, under the variable it reads (services/cli-keys.ts).
      ...keyEnvFor('kilo', appSettings),
      ...endpointEnv,
    };
  }

  getEnvVarsToDelete(): string[] {
    return [];
  }

  getHookConfig(): HookConfig {
    // Tars's plugin reports the session, each turn's start and end, its answer and tokens (hooks/kilo/tars-kilo.js).
    return {
      supportsNativeHooks: true,
      configDir: this.configDir,
      settingsFile: KILO_MCP_RECORD(),
    };
  }

  async configureHooks(_hooksDir: string): Promise<void> {
    // Nothing to write: Tars's plugin comes with each terminal, in KILO_CONFIG_CONTENT.
  }

  getMcpConfigStrategy(): 'flag' | 'config-file' {
    return 'config-file';
  }

  /** Into Tars's own record (KILO_MCP_RECORD), handed to each agent by role at its launch. */
  async registerMcpServer(name: string, command: string, args: string[]): Promise<void> {
    const outcome = updateSharedJsonSync<McpRecord>(KILO_MCP_RECORD(), (current) => {
      const record = current && typeof current === 'object' && !Array.isArray(current) ? current : {};
      record[name] = { command, args };
      return record;
    }, { createMode: 0o644 });
    if (outcome === 'busy') console.warn(`[kilo] MCP server ${name} not recorded: ${KILO_MCP_RECORD()} kept changing`);
    else if (outcome === 'unreadable') console.warn(`[kilo] MCP server ${name} not recorded: ${KILO_MCP_RECORD()} is not JSON`);
  }

  async removeMcpServer(name: string): Promise<void> {
    updateSharedJsonSync<McpRecord>(KILO_MCP_RECORD(), (current) => {
      if (!current || typeof current !== 'object' || !(name in current)) return undefined;
      delete current[name];
      return current;
    });
  }

  isMcpServerRegistered(name: string, expectedServerPath: string): boolean {
    const server = readRecord()[name];
    return !!server && [server.command, ...server.args].includes(expectedServerPath);
  }

  getSkillDirectories(): string[] {
    return [path.join(this.configDir, 'skills'), path.join(os.homedir(), '.agents', 'skills')];
  }

  getInstalledSkills(): string[] {
    const skills: string[] = [];
    for (const dir of this.getSkillDirectories()) {
      try {
        for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
          if (entry.isDirectory() || entry.isSymbolicLink()) skills.push(entry.name);
        }
      } catch {
        // None there.
      }
    }
    return skills;
  }

  supportsSkills(): boolean {
    return true;
  }

  getMemoryBasePath(): string {
    return this.configDir;
  }

  getAddDirFlag(): string {
    // No --add-dir: ~/.tars and a secondary project are let through by KILO_PERMISSION's external_directory.
    return '';
  }
}

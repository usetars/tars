import * as os from 'os';
import * as path from 'path';
import * as fs from 'fs';
import { app } from 'electron';
import type { AppSettings, AgentEffort, AgentPermissionMode } from '../types';
import { keyEnvFor } from '../services/cli-keys';
import { DATA_DIR } from '../constants';
import { ompSessionDir, ompSessionFileOf } from './pi-session-file';
import { endpointLaunchForAgent } from '../services/traces-runtime';
import { handedSecondaryFolder } from '../utils/handed-folder';
import type {
  CLIProvider,
  InteractiveCommandParams,
  OneShotCommandParams,
  ProviderModel,
  HookConfig,
} from './cli-provider';
import { updateSharedJsonSync } from '../utils/shared-file';
import { writeFixedFile } from './updates-off';

/**
 * omp, oh-my-pi (2.1.1, BAC-906): a fork of Pi's coding agent, `@oh-my-pi/pi-coding-agent`, a compiled binary that
 * installs itself in ~/.local/bin. Every flag and setting here is omp 19.7.1's own, read in `omp --help` and its docs
 * (docs/cli-reference.md, docs/approval-mode.md, docs/settings.md, docs/mcp-config.md).
 */

export { ompSessionDir } from './pi-session-file';

const quote = (s: string): string => `'${s.replace(/'/g, "'\\''")}'`;
const SAFE_ID = /^[A-Za-z0-9._-]+$/;
const SAFE_MODEL = /^[a-zA-Z0-9._:/@-]+$/;
const EFFORTS: ReadonlySet<AgentEffort> = new Set(['low', 'medium', 'high', 'xhigh', 'max']);

function agentPart(agentId: string): string {
  if (!SAFE_ID.test(agentId) || agentId === '.' || agentId === '..') throw new Error(`not an agent id: ${agentId}`);
  return agentId;
}

/**
 * The settings overlay Tars writes for one omp agent's launch (`--config`): in the app's own data folder, which no
 * agent is handed. Not under ~/.tars, in every agent's --add-dir, where an agent could rewrite another's (the Audit's
 * note on #907, the same rule as gemini's file in updates-off.ts).
 */
export function ompOverlayFile(agentId: string): string {
  return path.join(app.getPath('userData'), 'omp', `${agentPart(agentId)}.yml`);
}

/**
 * omp's approval mode for a Tars mode. omp's own default is yolo (docs/approval-mode.md:29), so Tars always passes
 * one: only bypass runs without asking; auto lets reads and edits through and asks before a command; normal and plan
 * ask before an edit or a command.
 */
export function ompApprovalMode(mode: AgentPermissionMode | undefined): 'always-ask' | 'write' | 'yolo' {
  if (mode === 'bypass') return 'yolo';
  if (mode === 'auto') return 'write';
  return 'always-ask';
}

/**
 * The overlay's settings, applied above the user's and the project's for this launch only (docs/settings.md,
 * precedence), never written into either: no update check (its notice would take a typed task's Enter,
 * services/updates-off.ts) and no setup scenes. The ask tool, the lead's denies and plan mode at start are later
 * parts.
 */
export function ompOverlayYaml(): string {
  return [
    '# Written by Tars for this agent\'s launch of omp (--config), at each launch.',
    'startup:',
    '  checkUpdate: false',
    '  setupWizard: false',
    'paste:',
    '  largeMenuThreshold: 0',
    '',
  ].join('\n');
}

/**
 * omp's agent folder, as omp finds it (docs/environment-variables.md): a named profile's (OMP_PROFILE, which wins over
 * PI_PROFILE even when empty), else PI_CODING_AGENT_DIR, else ~/<PI_CONFIG_DIR or .omp>/agent. Read at each call,
 * never kept from the module's load.
 */
export function ompAgentDir(): string {
  const root = path.join(os.homedir(), process.env.PI_CONFIG_DIR || '.omp');
  const profile = process.env.OMP_PROFILE !== undefined ? process.env.OMP_PROFILE : process.env.PI_PROFILE;
  if (profile) return path.join(root, 'profiles', profile, 'agent');
  if (process.env.PI_CODING_AGENT_DIR) return process.env.PI_CODING_AGENT_DIR;
  return path.join(root, 'agent');
}

/** Where omp reads its user-level MCP servers (docs/mcp-config.md, preferred config locations). */
const mcpConfigFile = (): string => path.join(ompAgentDir(), 'mcp.json');

type McpServersFile = { mcpServers?: Record<string, unknown>; [key: string]: unknown };

export class OmpProvider implements CLIProvider {
  readonly id = 'omp' as const;
  readonly displayName = 'oh-my-pi';
  readonly binaryName = 'omp';

  get configDir(): string {
    return path.join(os.homedir(), process.env.PI_CONFIG_DIR || '.omp');
  }

  getModels(): ProviderModel[] {
    return [{ id: 'default', name: 'Default', description: "omp's configured model" }];
  }

  resolveBinaryPath(appSettings: AppSettings): string {
    return appSettings.cliPaths?.omp || 'omp';
  }

  buildInteractiveCommand(params: InteractiveCommandParams): string {
    let command = quote(params.binaryPath);
    const endpoint = endpointLaunchForAgent(params.agentId, 'omp');
    for (const arg of endpoint?.args ?? []) command += ` ${quote(arg)}`;
    command += ` --approval-mode ${ompApprovalMode(params.permissionMode)}`;
    if (params.effort && EFFORTS.has(params.effort)) command += ` --thinking ${params.effort}`;
    if (!endpoint?.modelArg && params.model && params.model !== 'default') {
      if (!SAFE_MODEL.test(params.model)) throw new Error('Invalid model name');
      command += ` --model ${quote(params.model)}`;
    }
    if (params.agentId) {
      command += ` --session-dir ${quote(ompSessionDir(DATA_DIR, params.agentId))}`;
      try {
        const overlay = ompOverlayFile(params.agentId);
        // Its fixed content, written again at each launch, read only, never through a link put at its name.
        writeFixedFile(overlay, ompOverlayYaml());
        command += ` --config ${quote(overlay)}`;
      } catch (err) {
        // Without a writable app data folder the agent still starts, with omp's own defaults for the overlay.
        console.warn(`[omp] settings overlay not written for ${params.agentId}: ${err instanceof Error ? err.message : String(err)}`);
      }
    }
    if (params.agentId && params.resumeSessionId) {
      // Only a file of this agent's own session folder is resumed, and an unsafe id names none: a missing or
      // another agent's session starts fresh.
      const file = ompSessionFileOf(ompSessionDir(DATA_DIR, params.agentId), params.resumeSessionId);
      if (file) {
        // A restart forks the session it killed: its id is the tombstone the hooks routes refuse.
        command += params.forkSession ? ` --fork ${quote(params.resumeSessionId)}` : ` --session-id ${quote(params.resumeSessionId)}`;
      }
    }
    command += ` --add-dir ${quote(DATA_DIR)}`;
    const secondary = handedSecondaryFolder(params.secondaryProjectPath);
    if (secondary) command += ` --add-dir ${quote(secondary)}`;
    for (const vault of params.obsidianVaultPaths ?? []) {
      if (handedSecondaryFolder(vault) && fs.existsSync(vault)) command += ` --add-dir ${quote(vault)}`;
    }

    // No task, no prompt: the skills line alone was a turn nobody asked for.
    let finalPrompt = params.prompt?.trim() ? params.prompt : '';
    if (finalPrompt && params.skills && params.skills.length > 0 && !params.isSuperAgent) {
      finalPrompt = `[IMPORTANT: Use these skills for this session: ${params.skills.join(', ')}. Invoke them with /<skill-name> when relevant to the task.] ${params.prompt}`;
    }
    // After `--`, a task that starts with a dash is still the task, never a flag.
    if (finalPrompt) command += ` -- ${quote(finalPrompt)}`;
    return command;
  }

  buildOneShotCommand(params: OneShotCommandParams): string {
    // Text in, text out: no tools, no session kept.
    let command = `${quote(params.binaryPath)} -p --no-tools --no-session`;
    if (params.model && params.model !== 'default') {
      if (!SAFE_MODEL.test(params.model)) throw new Error('Invalid model name');
      command += ` --model ${quote(params.model)}`;
    }
    if (params.effort && EFFORTS.has(params.effort)) command += ` --thinking ${params.effort}`;
    return `${command} -- ${quote(params.prompt)}`;
  }

  getPtyEnvVars(agentId: string, projectPath: string, skills: string[] | undefined, appSettings?: AppSettings): Record<string, string> {
    return {
      DOROTHY_SKILLS: (skills ?? []).join(','),
      DOROTHY_AGENT_ID: agentId,
      DOROTHY_PROJECT_PATH: projectPath,
      // The orchestrator MCP and Tars's extension read the CLAUDE_ names.
      CLAUDE_AGENT_ID: agentId,
      CLAUDE_PROJECT_PATH: projectPath,
      CLAUDE_PROVIDER: this.id,
      // Its API key from Settings, under the variable chosen there (services/cli-keys.ts).
      ...keyEnvFor('omp', appSettings),
      // No setup scene on a fresh omp: it would take the first task's Enter (docs/environment-variables.md).
      OMP_SKIP_SETUP: '1',
      // The endpoint's base URL, model and limits, read by Tars's extension (mods/tars-omp-endpoint).
      ...endpointLaunchForAgent(agentId, 'omp')?.env,
    };
  }

  getEnvVarsToDelete(): string[] {
    // Its sessions go where --session-dir says, never where a variable set for Pi would put them.
    return ['PI_CODING_AGENT_SESSION_DIR'];
  }

  getHookConfig(): HookConfig {
    return {
      supportsNativeHooks: false,
      // Its turns are read from its session file and posted as the hooks would (services/pi-sessions.ts).
      turnsReported: true,
      configDir: this.configDir,
      settingsFile: path.join(ompAgentDir(), 'config.yml'),
    };
  }

  async configureHooks(_hooksDir: string): Promise<void> {
    // Nothing is installed into omp: what Tars adds goes on each launch's command line.
  }

  getMcpConfigStrategy(): 'flag' | 'config-file' {
    return 'config-file';
  }

  async registerMcpServer(name: string, command: string, args: string[]): Promise<void> {
    const file = mcpConfigFile();
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const outcome = updateSharedJsonSync<McpServersFile>(file, current => {
      const config: McpServersFile = current ?? {};
      const servers = config.mcpServers && typeof config.mcpServers === 'object' ? config.mcpServers : {};
      config.mcpServers = { ...servers, [name]: { command, args } };
      return config;
    }, { createMode: 0o644 });
    if (outcome === 'unreadable') console.warn(`[omp] MCP server ${name} not registered: ${file} is not JSON, left untouched`);
    else if (outcome === 'busy') console.warn(`[omp] MCP server ${name} not registered: ${file} changed under every attempt, tried again at the next start`);
  }

  async removeMcpServer(name: string): Promise<void> {
    updateSharedJsonSync<McpServersFile>(mcpConfigFile(), current => {
      const servers = current?.mcpServers;
      if (!servers || typeof servers !== 'object' || !(name in servers)) return undefined;
      delete servers[name];
      return current;
    });
  }

  isMcpServerRegistered(name: string, expectedServerPath: string): boolean {
    try {
      const config = JSON.parse(fs.readFileSync(mcpConfigFile(), 'utf-8')) as McpServersFile;
      const server = config.mcpServers && typeof config.mcpServers === 'object' ? config.mcpServers[name] : undefined;
      if (!server) return false;
      const entry = JSON.stringify(server);
      return entry.includes(expectedServerPath) || entry.includes(JSON.stringify(expectedServerPath).slice(1, -1));
    } catch {
      return false;
    }
  }

  getSkillDirectories(): string[] {
    return [path.join(ompAgentDir(), 'skills')];
  }

  getInstalledSkills(): string[] {
    return [];
  }

  supportsSkills(): boolean {
    return false;
  }

  getMemoryBasePath(): string {
    return this.configDir;
  }

  getAddDirFlag(): string {
    return '--add-dir';
  }
}

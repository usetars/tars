import * as os from 'os';
import * as path from 'path';
import * as fs from 'fs';
import type { AppSettings } from '../types';
import type {
  CLIProvider,
  InteractiveCommandParams,
  OneShotCommandParams,
  ProviderModel,
  HookConfig,
} from './cli-provider';
import { servedPathMatches, readAppSettingsFromDisk, vendorModelId, permissionModeFlag, roleToolFlags, promptOperand, effortFlag, resumeFlags, shellQuote, keyProviderEnv } from './cli-provider';
import { DATA_DIR, OPENAI_BRIDGE_PORT } from '../constants';
import { addMcpServerToJson, removeMcpServerFromJson } from '../utils/mcp-json';
import { usesOwnKey } from '../services/own-key-route';
import { getBridgeToken } from '../services/bridge-token';

const OPENROUTER_BASE_URL = 'https://openrouter.ai/api'; // claude appends /v1/messages
// Qwen speaks OpenAI's format only: with its own key, its models are reached through Tars's bridge
// (services/openai-bridge.ts), which holds its address and puts the key on the outbound call.
const QWEN_BRIDGE_BASE_URL = `http://127.0.0.1:${OPENAI_BRIDGE_PORT}/qwen`;

export class QwenProvider implements CLIProvider {
  readonly id = 'qwen' as const;
  readonly displayName = 'Qwen (Alibaba)';
  readonly binaryName = 'claude';
  readonly restartKeepsConversation = true;
  readonly configDir = path.join(os.homedir(), '.claude');

  private mapModelForEndpoint(model: string, agentId?: string): string {
    return vendorModelId(model, 'qwen', usesOwnKey(this.id, agentId, readAppSettingsFromDisk()));
  }

  getModels(): ProviderModel[] {
    return [
      { id: 'qwen/qwen4-max', name: 'Qwen4 Max', description: 'Flagship' },
      { id: 'qwen/qwq-32b', name: 'QwQ 32B', description: 'Extended reasoning' },
      { id: 'qwen/qwen-2.5-72b-instruct', name: 'Qwen 2.5 72B', description: 'Flagship instruct' },
      { id: 'qwen/qwen-2.5-coder-32b-instruct', name: 'Qwen 2.5 Coder 32B', description: 'Code specialist' },
      { id: 'qwen/qwen3-235b-a22b', name: 'Qwen3 235B', description: 'Ultra-scale MoE' },
      { id: 'qwen/qwen3-30b-a3b', name: 'Qwen3 30B', description: 'Compact MoE' },
    ];
  }

  resolveBinaryPath(appSettings: AppSettings): string {
    return appSettings.cliPaths?.claude || 'claude';
  }

  buildInteractiveCommand(params: InteractiveCommandParams): string {
    let command = `'${params.binaryPath.replace(/'/g, "'\\''")}'`;
    if (params.mcpConfigPath && fs.existsSync(params.mcpConfigPath)) command += ` --mcp-config '${params.mcpConfigPath.replace(/'/g, "'\\''")}'`;
    if (params.systemPromptFile && fs.existsSync(params.systemPromptFile)) command += ` --append-system-prompt-file '${params.systemPromptFile.replace(/'/g, "'\\''")}'`;
    command += resumeFlags(params.resumeSessionId, params.forkSession);
    if (params.model && params.model !== 'default') {
      if (!/^[a-zA-Z0-9._:\/\-]+$/.test(params.model)) throw new Error('Invalid model name');
      command += ` --model '${this.mapModelForEndpoint(params.model, params.agentId)}'`;
    }
    if (params.verbose) command += ' --verbose';
    command += permissionModeFlag(params.permissionMode);
    command += roleToolFlags(params.orchestratorMode);
    command += effortFlag(params.effort);
    command += ` --add-dir ${shellQuote(DATA_DIR)}`;
    let finalPrompt = params.prompt?.trim() ? params.prompt : '';
    if (finalPrompt && params.skills && params.skills.length > 0 && !params.isSuperAgent) {
      finalPrompt = `[IMPORTANT: Use these skills: ${params.skills.join(', ')}.] ${params.prompt}`;
    }
    command += promptOperand(finalPrompt);
    return command;
  }

  buildOneShotCommand(params: OneShotCommandParams): string {
    let command = `'${params.binaryPath.replace(/'/g, "'\\''")}'`;
    command += ' -p';
    if (params.model && params.model !== 'default') command += ` --model ${this.mapModelForEndpoint(params.model)}`;
    command += ` '${params.prompt.replace(/'/g, "'\\''")}'`;
    return command;
  }

  getPtyEnvVars(agentId: string, projectPath: string, skills: string[] | undefined, appSettings?: AppSettings): Record<string, string> {
    const vars: Record<string, string> = {
      CLAUDE_SKILLS: (skills ?? []).join(','),
      CLAUDE_AGENT_ID: agentId,
      CLAUDE_PROJECT_PATH: projectPath,
      CLAUDE_PROVIDER: this.id,
    };
    // Its own key first, which stays in the bridge: the terminal gets the bridge's token. Without one, OpenRouter's.
    if (appSettings?.qwenApiKey && usesOwnKey(this.id, agentId, appSettings)) {
      Object.assign(vars, keyProviderEnv(QWEN_BRIDGE_BASE_URL, getBridgeToken()));
    } else if (appSettings?.openRouterApiKey) {
      Object.assign(vars, keyProviderEnv(OPENROUTER_BASE_URL, appSettings.openRouterApiKey));
    }
    return vars;
  }

  getEnvVarsToDelete(): string[] { return ['CLAUDECODE']; }
  getHookConfig(): HookConfig { return { supportsNativeHooks: true, configDir: this.configDir, settingsFile: path.join(this.configDir, 'settings.json') }; }
  async configureHooks(_hooksDir: string): Promise<void> {}

  async registerMcpServer(name: string, command: string, args: string[]): Promise<void> {
    addMcpServerToJson(path.join(this.configDir, 'mcp.json'), name, { command, args });
  }

  async removeMcpServer(name: string): Promise<void> {
    removeMcpServerFromJson(path.join(this.configDir, 'mcp.json'), name);
  }

  isMcpServerRegistered(name: string, expectedServerPath: string): boolean {
    const p = path.join(this.configDir, 'mcp.json');
    if (!fs.existsSync(p)) return false;
    try { const c = JSON.parse(fs.readFileSync(p, 'utf-8')); const e = c?.mcpServers?.[name]; if (!e?.args) return false; return servedPathMatches(e.args[e.args.length - 1], expectedServerPath); } catch { return false; }
  }

  getMcpConfigStrategy(): 'flag' | 'config-file' { return 'flag'; }
  getSkillDirectories(): string[] { return [path.join(this.configDir, 'skills'), path.join(os.homedir(), '.agents', 'skills')]; }

  getInstalledSkills(): string[] {
    const skills = new Set<string>();
    for (const dir of this.getSkillDirectories()) {
      if (fs.existsSync(dir)) { try { for (const e of fs.readdirSync(dir, { withFileTypes: true })) { if (e.isDirectory() || e.isSymbolicLink()) skills.add(e.name); } } catch { /* ignore */ } }
    }
    return Array.from(skills);
  }

  supportsSkills(): boolean { return true; }
  getMemoryBasePath(): string { return path.join(this.configDir, 'projects'); }
  getAddDirFlag(): string { return '--add-dir'; }
}

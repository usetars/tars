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
import { DATA_DIR } from '../constants';
import { addMcpServerToJson, removeMcpServerFromJson } from '../utils/mcp-json';
import { usesOwnKey } from '../services/own-key-route';

const OPENROUTER_BASE_URL = 'https://openrouter.ai/api'; // claude appends /v1/messages
// Anthropic-compatible endpoint, for the keys of its pay-as-you-go platform (`sk-`): mimo.mi.com/docs, "Claude Code",
// read on 2026-12-26. A Token Plan's key (`tp-`) has an address of its own, which the key does not say.
const MIMO_BASE_URL = 'https://api.xiaomimimo.com/anthropic';
/** What its page for Claude Code sets in the four model variables, so that no side call names a Claude model there. */
const MIMO_MODEL = 'mimo-v2.6-pro';

/** The models Xiaomi withdrew, and the one its page gives in the place of each (mimo.mi.com/docs, "deprecate"). */
const WITHDRAWN: Record<string, string> = {
  'mimo-v2-pro': 'mimo-v2.6-pro',
  'mimo-v2.5-pro': 'mimo-v2.6-pro',
  'mimo-v2-flash': 'mimo-v2.6-flash',
  'mimo-v2-omni': 'mimo-v2.6-flash',
  'mimo-v2.5': 'mimo-v2.6-flash',
};

export class MiMoProvider implements CLIProvider {
  readonly id = 'mimo' as const;
  readonly displayName = 'MiMo (Xiaomi)';
  readonly binaryName = 'claude';
  readonly restartKeepsConversation = true;
  readonly configDir = path.join(os.homedir(), '.claude');

  private mapModelForEndpoint(model: string, agentId?: string): string {
    return vendorModelId(model, 'xiaomi', usesOwnKey(this.id, agentId, readAppSettingsFromDisk()), WITHDRAWN);
  }

  getModels(): ProviderModel[] {
    return [
      { id: 'xiaomi/mimo-v2.6-pro', name: 'MiMo V2.6 Pro', description: 'Flagship' },
      { id: 'xiaomi/mimo-v2-pro', name: 'MiMo V2 Pro', description: 'Flagship agentic' },
      { id: 'xiaomi/mimo-v2-flash', name: 'MiMo V2 Flash', description: 'Fast & efficient' },
      { id: 'xiaomi/mimo-v2-omni', name: 'MiMo V2 Omni', description: 'Multimodal' },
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
    // Its own key first, at its own address; without one, OpenRouter's.
    if (appSettings?.mimoApiKey && usesOwnKey(this.id, agentId, appSettings)) {
      Object.assign(vars, keyProviderEnv(MIMO_BASE_URL, appSettings.mimoApiKey), {
        ANTHROPIC_MODEL: MIMO_MODEL,
        ANTHROPIC_DEFAULT_SONNET_MODEL: MIMO_MODEL,
        ANTHROPIC_DEFAULT_OPUS_MODEL: MIMO_MODEL,
        ANTHROPIC_DEFAULT_HAIKU_MODEL: MIMO_MODEL,
      });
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

import * as os from 'os';
import * as path from 'path';
import * as fs from 'fs';
import { execCliSync, cliFailureText, CliNotRunnableError } from './cli-exec';
import type { AppSettings } from '../types';
import { keyEnvFor } from '../services/cli-keys';
import { updateSharedTextSync } from '../utils/shared-file';
import { removeTomlTable } from '../utils/toml-tables';
import { parse as parseToml } from 'smol-toml';
import type {
  CLIProvider,
  InteractiveCommandParams,
  OneShotCommandParams,
  ProviderModel,
  HookConfig,
} from './cli-provider';
import { safeEffort } from './cli-provider';
import { grokHome, GROK_FOREIGN_SIGN_IN } from './grok-home';
import { expectLaunchSession } from '../core/launch-session';
import { nodeHookCommand, shHookCommand, usesNodeHooks } from '../utils/hook-command';
import { randomUUID } from 'crypto';

/**
 * Tars's hooks for grok, in a file of their own in grok's hooks folder ($GROK_HOME/hooks/*.json, 10-hooks.md:64), each
 * event through hooks/grok/tars-grok.sh (the Node runner's grok/<event> on Windows), which reads grok 2.0.21's
 * payload as measured and hands it to the script that event has for Claude Code. StopCancelled (a turn cut with
 * Ctrl+C) has its own. Timeouts as Claude Code's are, 30 s: grok's own default is 5 s (10-hooks.md:272).
 */
const GROK_HOOKS: Array<[string, string]> = [
  ['SessionStart', 'session-start'], ['UserPromptSubmit', 'user-prompt-submit'], ['Stop', 'on-stop'],
  ['StopFailure', 'stop-failure'], ['StopCancelled', 'turn-cancelled'], ['Notification', 'notification'],
];
const GROK_HOOK_TIMEOUT_S = 30;

/** A session id as grok makes them (a UUID, 17-sessions.md:18), and nothing else on the command line. */
const SESSION_ID = /^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/;

/** Tars's modes as grok 2.0.21 names them (22-permissions-and-safety.md:33-40): its TUI starts in auto-review when none is given (22:107). */
const PERMISSION_MODE = { normal: 'default', plan: 'plan', auto: 'auto', bypass: 'bypassPermissions' } as const;

/**
 * Provider for xAI's Grok CLI ("Grok Build", https://x.ai/cli).
 *
 * Install:  curl -fsSL https://x.ai/cli/install.sh | bash
 *           (installs to ~/.grok/bin/grok, also symlinked into ~/.local/bin)
 * Binary:   `grok`
 * Auth:     `grok login` (interactive) or the GROK_DEPLOYMENT_KEY env var;
 *           credentials are cached in ~/.grok/auth.json.
 * Config:   ~/.grok/config.toml (TOML: MCP servers under [mcp_servers.<name>]).
 *
 * Flags verified against grok 0.2.64:
 *   Interactive:  grok [-m <model>] [--permission-mode <mode>] [--effort <lvl>] [--debug] "<prompt>"
 *   Headless:     grok -p "<prompt>" [--output-format plain|json|streaming-json]
 *   Models:       grok models            (2.0.21, a signed-in account: grok-4.7, its default, grok-4.6, grok-4.5, composer-2.5)
 *   MCP:          grok mcp add <name> <command> -- <args> | grok mcp remove <name> | grok mcp list
 *
 * Grok's CLI semantics closely mirror Claude Code / Codex, so MCP handling
 * follows the Codex provider (config.toml with [mcp_servers.<name>] sections).
 * Note: Grok has no `--add-dir`/multi-root flag, so secondary-project and
 * Obsidian-vault mounting are intentionally not emitted.
 *
 * 2.1.0, read in grok 2.0.21's own docs (~/.grok/docs/user-guide): its folder is `$GROK_HOME` or `~/.grok` (grok-home.ts),
 * every launch trusts the agent's folder (`--trust`) and names its mode (`--permission-mode default|plan|auto|
 * bypassPermissions`), a session is continued by `--resume <id>` (`--fork-session` for a restart), Claude Code's hooks
 * and MCP servers, which grok also runs, are off for the agent's run, and `grok mcp add <name> -- <command> <args>`.
 */
/**
 * GROK_CONFIG for an agent's run: the user's own overlay, JSON, with `features.shared_daemon` false added; nothing
 * when theirs is not JSON, which grok would refuse as it stands (05-configuration.md:27-33).
 */
export function grokConfigOverlay(current: string | undefined): Record<string, string> {
  let overlay: Record<string, unknown> = {};
  if (current) {
    try {
      const parsed = JSON.parse(current) as unknown;
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {};
      overlay = parsed as Record<string, unknown>;
    } catch {
      return {};
    }
  }
  const features = overlay.features && typeof overlay.features === 'object' && !Array.isArray(overlay.features) ? overlay.features as Record<string, unknown> : {};
  return { GROK_CONFIG: JSON.stringify({ ...overlay, features: { ...features, shared_daemon: false } }) };
}

export class GrokProvider implements CLIProvider {
  readonly id = 'grok' as const;
  readonly displayName = 'Grok CLI';
  readonly binaryName = 'grok';

  /** grok's folder at this moment: `$GROK_HOME` or `~/.grok`, never one kept from another moment (grok-home.ts). */
  get configDir(): string {
    return grokHome();
  }

  getModels(): ProviderModel[] {
    // What `grok models` listed for a signed-in account of 2.0.21 (measured on 2026-12-17); an account may offer others,
    // which `/model` in its terminal shows. No model: grok's own default.
    return [
      { id: 'grok-4.7', name: 'Grok 4.7', description: 'grok\'s default' },
      { id: 'grok-4.6', name: 'Grok 4.6', description: 'Previous generation' },
      { id: 'grok-4.5', name: 'Grok 4.5', description: 'Older generation' },
      { id: 'composer-2.5', name: 'Composer 2.5', description: 'Coding model' },
    ];
  }

  resolveBinaryPath(appSettings: AppSettings): string {
    return appSettings.cliPaths?.grok || 'grok';
  }

  buildInteractiveCommand(params: InteractiveCommandParams): string {
    let command = `'${params.binaryPath.replace(/'/g, "'\\''")}'`;

    // 2.1.0, grok 2.0.21. The agent's folder trusted, which grok records for it: otherwise grok asks at the start, the
    // task typed after it waits, and until it is answered grok runs none of the user's hooks, Tars's included
    // (10-hooks.md:86, 18-sandbox.md:141). A flag always follows it, so it never takes the prompt as its own value.
    command += ' --trust';
    // Every mode named: with none, grok's TUI starts in auto-review, not in the mode the user chose (22:107).
    command += ` --permission-mode ${PERMISSION_MODE[params.permissionMode ?? 'normal']}`;
    // Tars's memory only (row 8 of BAC-906), as Qwen Code's own is off: a user's own [memory] enabled would turn grok's
    // cross-session memory back on for every agent. "Disable cross-session memory for this process" (grok 2.0.21 --help).
    command += ' --no-memory';

    // A session to continue (17-sessions.md:105), already checked on disk (utils/resume-session.ts), under a new id
    // when the restart killed the old one (17:257): a UUID and nothing else. Every other launch, and a fork, names the
    // session it starts (`-s`), the one the hooks route then takes for this agent (core/launch-session.ts): grok's
    // hooks cannot name the CLI that runs them, and a grok run inside the agent's terminal inherits everything else.
    let session: string;
    if (params.resumeSessionId && SESSION_ID.test(params.resumeSessionId)) {
      command += ` --resume '${params.resumeSessionId}'`;
      session = params.resumeSessionId;
      if (params.forkSession) {
        session = randomUUID();
        command += ` --fork-session -s '${session}'`;
      }
    } else {
      session = randomUUID();
      command += ` -s '${session}'`;
    }
    if (params.agentId) expectLaunchSession(params.agentId, session);

    // Model
    if (params.model) {
      if (!/^[a-zA-Z0-9._:/-]+$/.test(params.model)) {
        throw new Error('Invalid model name');
      }
      command += ` -m '${params.model}'`;
    }

    // Reasoning effort (Grok accepts low|medium|high|xhigh|max).
    if (safeEffort(params.effort) && params.effort !== 'medium') {
      command += ` --effort ${safeEffort(params.effort)}`;
    }

    // Verbose → debug logging.
    if (params.verbose) {
      command += ' --debug';
    }

    // Prompt (positional) with optional skills directive.
    // No task, no prompt: the skills line alone was a turn nobody asked for.
    let finalPrompt = params.prompt?.trim() ? params.prompt : '';
    if (finalPrompt && params.skills && params.skills.length > 0 && !params.isSuperAgent) {
      const skillsList = params.skills.join(', ');
      finalPrompt = `[IMPORTANT: Use these skills for this session: ${skillsList}. Invoke them with /<skill-name> when relevant to the task.] ${params.prompt}`;
    }

    if (finalPrompt) {
      const escaped = finalPrompt.replace(/'/g, "'\\''");
      command += ` '${escaped}'`;
    }

    return command;
  }

  buildOneShotCommand(params: OneShotCommandParams): string {
    let command = `'${params.binaryPath.replace(/'/g, "'\\''")}'`;

    // Model must precede -p, since -p/--single consumes the next token as the prompt.
    if (params.model) {
      if (!/^[a-zA-Z0-9._:/-]+$/.test(params.model)) {
        throw new Error('Invalid model name');
      }
      command += ` -m '${params.model}'`;
    }

    const escaped = params.prompt.replace(/'/g, "'\\''");
    command += ` -p '${escaped}'`;

    return command;
  }

  getPtyEnvVars(agentId: string, projectPath: string, skills: string[] | undefined, appSettings?: AppSettings): Record<string, string> {
    return {
      DOROTHY_SKILLS: (skills ?? []).join(','),
      DOROTHY_AGENT_ID: agentId,
      DOROTHY_PROJECT_PATH: projectPath,
      // The orchestrator MCP and the hooks both read the CLAUDE_ names. Without
      // them the agent has no identity, so whoami fails and list_agents falls
      // back to every project's agents instead of its own.
      CLAUDE_AGENT_ID: agentId,
      CLAUDE_PROJECT_PATH: projectPath,
      // Its API key from Settings, under the variable it reads (services/cli-keys.ts).
      ...keyEnvFor('grok', appSettings),
      // grok also runs Claude Code's hooks and MCP servers by default (10-hooks.md:64-84, 05:396-411): Tars's Claude
      // hooks would fire here beside grok's, and its servers load twice. Off for this run only, never in the user's
      // configuration (26-config-reference.md:154-156).
      GROK_CLAUDE_HOOKS_ENABLED: 'false',
      GROK_CLAUDE_MCPS_ENABLED: 'false',
      // Background workflows expose grok's hidden Execute / host.run tool on the daemon route: off for this run
      // (05-configuration.md:372-376, 14-headless-mode.md:102-104, 26-config-reference.md:885-886).
      GROK_WORKFLOWS: '0',
      // Its question card waits in a terminal nobody watches: without the tool grok answers in text (measured), and an
      // agent asks its lead or the person through Tars (26-config-reference.md:301).
      GROK_ASK_USER_QUESTION: 'false',
      // One background service per window: a shared one keeps the environment of the window that started it, and every
      // agent's hooks and MCP servers would run as that agent (26-config-reference.md:361, measured).
      ...grokConfigOverlay(process.env.GROK_CONFIG),
    };
  }

  getEnvVarsToDelete(): string[] {
    // A sign-in grok would take before its own file's (grok-home.ts); core/agent-pty.ts removes them on every spawn.
    return [...GROK_FOREIGN_SIGN_IN];
  }

  getHookConfig(): HookConfig {
    return {
      supportsNativeHooks: true,
      configDir: this.configDir,
      settingsFile: path.join(this.configDir, 'hooks', 'tars.json'),
    };
  }

  /** Tars's hooks file in grok's hooks folder, written whole: it is Tars's alone, beside the user's own files. */
  async configureHooks(hooksDir: string, platform: NodeJS.Platform = process.platform): Promise<void> {
    const hooks: Record<string, Array<{ hooks: Array<{ type: 'command'; command: string; timeout: number }> }>> = {};
    for (const [event, script] of GROK_HOOKS) {
      const command = usesNodeHooks(platform)
        ? nodeHookCommand(path.join(hooksDir, 'tars-hook.mjs'), `grok/${script}`)
        : `${shHookCommand(path.join(hooksDir, 'grok', 'tars-grok.sh'))} ${script}`;
      hooks[event] = [{ hooks: [{ type: 'command', command, timeout: GROK_HOOK_TIMEOUT_S }] }];
    }
    const file = path.join(this.configDir, 'hooks', 'tars.json');
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const tmp = `${file}.tars-${process.pid}.tmp`;
    fs.writeFileSync(tmp, `${JSON.stringify({ hooks }, null, 2)}\n`);
    fs.renameSync(tmp, file);
  }

  getMcpConfigStrategy(): 'flag' | 'config-file' {
    return 'config-file';
  }

  async registerMcpServer(name: string, command: string, args: string[]): Promise<void> {
    // Try `grok mcp add` first: `grok mcp add <name> -- <command> <args...>`, everything after `--` being the server's
    // command in 2.0.21 (07-mcp-servers.md:104-106).
    // execFileSync passes argv as a structured array, so name/command/args are
    // never interpreted by a shell (no command injection).
    try {
      // execCliSync resolves the name first (a grok.exe or an npm grok.cmd on Windows).
      execCliSync('grok', ['mcp', 'add', name, '--', command, ...args], {
        encoding: 'utf-8',
        stdio: 'pipe',
      });
      console.log(`[grok] Registered MCP server ${name} via grok mcp add`);
      return;
    } catch (err) {
      // Fallback: write to config.toml manually, and say why.
      console.warn(`[grok] grok mcp add failed (${cliFailureText(err)}), writing config.toml instead`);
    }

    const configPath = path.join(this.configDir, 'config.toml');
    const sectionKey = this.escapeTomlKey(name);
    const argsToml = args.map(a => this.tomlString(a)).join(', ');
    const section = `\n[mcp_servers.${sectionKey}]\ncommand = ${this.tomlString(command)}\nargs = [${argsToml}]\nenabled = true\n`;
    // Its section taken out first, then added at the end; written whole, parsed, never left broken.
    const outcome = updateSharedTextSync(configPath, current =>
      removeTomlTable(current ?? '', `mcp_servers.${sectionKey}`).trimEnd() + '\n' + section, { parse: parseToml });
    if (outcome === 'refused') throw new Error(`${configPath} would not parse with ${name} in it (or did not already): left as it was`);
    if (outcome === 'busy') throw new Error(`${configPath} kept changing: ${name} not registered`);
    console.log(`[grok] Registered MCP server ${name} in config.toml (fallback)`);
  }

  async removeMcpServer(name: string): Promise<void> {
    // Try `grok mcp remove` first. execFileSync avoids shell interpolation.
    try {
      execCliSync('grok', ['mcp', 'remove', name], {
        encoding: 'utf-8',
        stdio: 'pipe',
      });
    } catch (err) {
      // Not registered is fine; a grok that cannot be started is said.
      if (err instanceof CliNotRunnableError) console.warn(`[grok] grok mcp remove not run: ${err.message}`);
    }

    // Also clean the config.toml fallback.
    const configPath = path.join(this.configDir, 'config.toml');
    if (!fs.existsSync(configPath)) return;

    const outcome = updateSharedTextSync(configPath, current =>
      (current === undefined ? undefined : removeTomlTable(current, `mcp_servers.${this.escapeTomlKey(name)}`)), { parse: parseToml });
    if (outcome === 'written') console.log(`[grok] Removed MCP server ${name} from config.toml`);
    else if (outcome !== 'unchanged') console.warn(`[grok] ${name} left in ${configPath}: ${outcome === 'refused' ? 'the file would not parse without it, or did not already' : 'the file kept changing'}`);
  }

  isMcpServerRegistered(name: string, expectedServerPath: string): boolean {
    const configPath = path.join(this.configDir, 'config.toml');
    if (!fs.existsSync(configPath)) return false;
    try {
      const content = fs.readFileSync(configPath, 'utf-8');
      const sectionKey = this.escapeTomlKey(name);
      const escapedKey = sectionKey.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      // Extract only this server's [mcp_servers.<name>] block so a path that
      // belongs to a *different* server section can't produce a false match.
      const sectionRegex = new RegExp(`(?:^|\\n)\\[mcp_servers\\.${escapedKey}\\]\\n[\\s\\S]*?(?=\\n\\[|$)`);
      const section = content.match(sectionRegex)?.[0];
      // The path as written, escaped by tomlString: a Windows path reads back
      // with its backslashes doubled, and was re-registered on every boot.
      return Boolean(section?.includes(expectedServerPath) || section?.includes(this.tomlString(expectedServerPath).slice(1, -1)));
    } catch {
      return false;
    }
  }

  private escapeTomlKey(key: string): string {
    // TOML keys with dots or special chars need quoting; use full TOML string
    // escaping so backslashes/quotes in the key can't break the header.
    if (/[^a-zA-Z0-9_-]/.test(key)) {
      return this.tomlString(key);
    }
    return key;
  }

  /**
   * POSIX single-quote shell escaping. Wrapping a value in single quotes and
   * replacing embedded quotes with '\'' makes it inert to spaces, $(), backticks,
   * and other metacharacters when interpolated into a generated shell command.
   */
  private shellQuote(value: string): string {
    return `'${value.replace(/'/g, "'\\''")}'`;
  }

  /**
   * Serialize a value as a TOML basic string. JSON string escaping is a valid
   * superset for the common cases (backslashes, double quotes, control chars),
   * preventing Windows paths like C:\Users\me"x.js from producing invalid TOML.
   */
  private tomlString(value: string): string {
    return JSON.stringify(value);
  }

  getSkillDirectories(): string[] {
    return [
      path.join(this.configDir, 'skills'),
      path.join(os.homedir(), '.agents', 'skills'),
    ];
  }

  getInstalledSkills(): string[] {
    const skills: string[] = [];
    for (const dir of this.getSkillDirectories()) {
      if (fs.existsSync(dir)) {
        try {
          const entries = fs.readdirSync(dir, { withFileTypes: true });
          for (const entry of entries) {
            if (entry.isDirectory() || entry.isSymbolicLink()) {
              skills.push(entry.name);
            }
          }
        } catch {
          // Ignore read errors.
        }
      }
    }
    return skills;
  }

  supportsSkills(): boolean {
    return true;
  }

  getMemoryBasePath(): string {
    // Grok supports cross-session memory; config/memory live under ~/.grok.
    return this.configDir;
  }

  getAddDirFlag(): string {
    // Grok has no --add-dir / multi-root flag.
    return '';
  }
}

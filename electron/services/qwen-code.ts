import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { DATA_DIR } from '../constants';
import { nodeHookCommand, shHookCommand, usesNodeHooks } from '../utils/hook-command';
import { safeEffort } from '../providers/cli-provider';
import type { AgentPermissionMode } from '../types';
import { writeSharedJsonSync } from '../utils/shared-file';
import { isTarsBundleEntry } from './mcp-roles';

/**
 * Qwen Code, as Tars runs it (2.0.4). Measured with qwen 0.25.2 (a Gemini CLI
 * fork) on 2026-10-18:
 * - QWEN_CODE_SYSTEM_SETTINGS_PATH names a settings file read above the
 *   user's ~/.qwen/settings.json, its hooks concatenated with theirs. Tars
 *   writes one per agent under ~/.tars/qwen-code/ (its hooks, its MCP
 *   servers, its effort, qwen's own updater off) and never writes the user's.
 * - It fires Claude Code's hooks with Claude Code's fields: SessionStart,
 *   UserPromptSubmit (the prompt, the sender line included), Stop
 *   (last_assistant_message), StopFailure, Notification (idle_prompt,
 *   permission_prompt), PermissionRequest (tool_name, tool_input). Tars's own
 *   hook scripts run as they are. What SessionStart's additionalContext says
 *   goes whole in its system prompt (`qwen:session-start-context`, read in its
 *   first request on 2026-12-22). What Tars starts it on is in its command or
 *   its first message, as for every CLI but Claude Code: that hook is given
 *   nothing until a turn took it (start-context.ts, inItsPrompt), then
 *   everything, for a /clear or a compaction.
 * - An MCP server gets qwen's whole environment, its own internal tokens
 *   removed (sanitizeChildEnv), then its own `env`: the agent's identity
 *   reaches Tars's servers through the terminal's environment, never a file.
 * - Its effort is the setting model.reasoningEffort (no flag); the status bar
 *   read "deepseek-v4-flash low" with it set to low in this file.
 * - Its transcripts: ~/.qwen/projects/<cwd, every character that is not a
 *   letter or a digit a dash, lower-cased on win32>/chats/<session>.jsonl.
 */

export const QWEN_PROVIDER_ID = 'qwen-code';

/** The folder Tars keeps Qwen Code's files in: the hooks table, the MCP servers, each agent's settings. */
export function qwenDataDir(dataDir = DATA_DIR): string {
  return path.join(dataDir, 'qwen-code');
}

/** Qwen Code's folder name for a project (sanitizeCwd in 0.25.2). */
export function qwenProjectDir(cwd: string, platform: NodeJS.Platform = process.platform): string {
  return (platform === 'win32' ? cwd.toLowerCase() : cwd).replace(/[^a-zA-Z0-9]/g, '-');
}

export function qwenTranscriptPath(projectPath: string, sessionId: string, homeDir = os.homedir(), platform: NodeJS.Platform = process.platform): string {
  return path.join(homeDir, '.qwen', 'projects', qwenProjectDir(projectPath, platform), 'chats', `${sessionId}.jsonl`);
}

/** A model id that may reach a command line. */
export const QWEN_MODEL_ID = /^[a-zA-Z0-9._:/-]+$/;

/**
 * A model's address as the window may show it: its scheme, host, port and
 * path, without the user, password, query or fragment a URL can carry a key
 * in (the Audit's L1 on #462). Undefined for what is not a URL.
 */
function shownBaseUrl(baseUrl: string): string | undefined {
  try {
    const u = new URL(baseUrl);
    return `${u.protocol}//${u.host}${u.pathname === '/' ? '' : u.pathname}`;
  } catch {
    return undefined;
  }
}

/** The models in the user's ~/.qwen/settings.json modelProviders, every provider's, read only; none when it cannot be read. */
export function qwenModels(homeDir = os.homedir()): Array<{ id: string; name: string; description: string }> {
  try {
    const s = JSON.parse(fs.readFileSync(path.join(homeDir, '.qwen', 'settings.json'), 'utf8')) as { modelProviders?: unknown };
    if (!s.modelProviders || typeof s.modelProviders !== 'object') return [];
    const out: Array<{ id: string; name: string; description: string }> = [];
    for (const [kind, list] of Object.entries(s.modelProviders as Record<string, unknown>)) {
      if (!Array.isArray(list)) continue;
      for (const m of list as Array<{ id?: unknown; name?: unknown; baseUrl?: unknown }>) {
        if (!m || typeof m.id !== 'string' || !QWEN_MODEL_ID.test(m.id) || out.some((o) => o.id === m.id)) continue;
        out.push({
          id: m.id, name: typeof m.name === 'string' ? m.name : m.id,
          description: typeof m.baseUrl === 'string' && shownBaseUrl(m.baseUrl) ? `${kind}, ${shownBaseUrl(m.baseUrl)}` : kind,
        });
      }
    }
    return out;
  } catch {
    return [];
  }
}

/** A permission mode onto Qwen Code's --approval-mode: normal asks, bypass does not. */
export function qwenApprovalMode(mode: AgentPermissionMode | undefined): 'plan' | 'default' | 'auto-edit' | 'yolo' {
  if (mode === 'plan') return 'plan';
  if (mode === 'auto') return 'auto-edit';
  if (mode === 'bypass') return 'yolo';
  return 'default';
}

/**
 * What an orchestrator on Qwen Code may not use (ToolNames in 0.25.2): the tools of the work, which is its agents'
 * (2.0.7), as claude's are denied (providers/cli-provider.ts orchestratorToolFlags): editing, its own sub-agents,
 * sub-sessions, teams and workflows, searching and reading the code (lsp), and the web. Reading a file and its shell
 * stay: its agents' reports, gh and git. Each name is one of 0.25.2's, read from its bundle: a name it does not know
 * is dropped without a word, its tool left open (the Audit's L2 on #579).
 */
export const QWEN_ORCHESTRATOR_EXCLUDED = [
  'edit', 'notebook_edit', 'write_file', 'agent', 'create_sub_session', 'team_create', 'workflow',
  'grep_search', 'glob', 'lsp', 'web_fetch', 'web_search',
] as const;

/**
 * What no agent of Tars on Qwen Code keeps, whatever its role (BAC-906, line 12): Qwen Code's own messaging between its
 * sessions (ToolNames in 0.25.2), whose send_message and list_agents bear the names of Tars's. A worker answered with
 * its own send_message, which reaches no agent of Tars. Claude Code's workers lose its SendMessage and ListAgents the
 * same way (providers/cli-provider.ts, workerPeerFlags).
 */
export const QWEN_PEER_EXCLUDED = ['send_message', 'list_agents'] as const;

type HookTable = Record<string, Array<{ matcher?: string; hooks: Array<{ type: 'command'; command: string; timeout?: number }> }>>;

/** Each event Tars hears, and the script of Tars's that hears it: Claude Code's own, fed the same fields. */
const HOOKS: Array<{ event: string; file: string; matcher?: string; timeout?: number }> = [
  { event: 'SessionStart', file: 'session-start.sh', matcher: '*' },
  { event: 'UserPromptSubmit', file: 'user-prompt-submit.sh' },
  { event: 'Stop', file: 'on-stop.sh' },
  { event: 'StopFailure', file: 'stop-failure.sh' },
  { event: 'Notification', file: 'notification.sh', matcher: '*' },
  // Held by Tars and answered with its decision (BAC-906, qwen-permission.sh): for as long as the owner's longest
  // delay, 60 minutes, and a minute more. Qwen Code 0.25.2 reads a command hook's timeout of 1000 or more as
  // milliseconds (its docs/features/hooks.md); its default, 60 s, would end the hook under every question.
  { event: 'PermissionRequest', file: 'qwen-permission.sh', timeout: 61 * 60_000 },
  { event: 'SessionEnd', file: 'session-end.sh', matcher: '*' },
  { event: 'PostToolUse', file: 'post-tool-use.sh', matcher: '*' },
];

/** The hooks section, the .sh scripts on darwin and linux, the Node runner on win32 (hook-command.ts). */
export function qwenHookTable(hooksDir: string, platform: NodeJS.Platform = process.platform): HookTable {
  const table: HookTable = {};
  for (const { event, file, matcher, timeout } of HOOKS) {
    const command = usesNodeHooks(platform)
      ? nodeHookCommand(path.join(hooksDir, 'tars-hook.mjs'), file.replace(/\.sh$/, ''))
      : shHookCommand(path.join(hooksDir, file));
    table[event] = [{ ...(matcher ? { matcher } : {}), hooks: [{ type: 'command', command, ...(timeout ? { timeout } : {}) }] }];
  }
  return table;
}

const readJson = <T>(file: string, fallback: T): T => {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8')) as T;
  } catch {
    return fallback;
  }
};
const writeJson = (file: string, value: unknown) => {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  writeSharedJsonSync(file, value);
};

const hooksFile = (dataDir?: string) => path.join(qwenDataDir(dataDir), 'hooks.json');
const mcpFile = (dataDir?: string) => path.join(qwenDataDir(dataDir), 'mcp-servers.json');

/** Kept at each start of Tars (hooks-manager.ts): the hooks every Qwen Code agent's settings carry. */
export function saveQwenHooks(hooksDir: string, platform: NodeJS.Platform = process.platform, dataDir?: string): void {
  writeJson(hooksFile(dataDir), qwenHookTable(hooksDir, platform));
}

type McpServers = Record<string, { command: string; args: string[] }>;

/** Tars's MCP servers for Qwen Code, kept by Tars: never in ~/.qwen. */
export function qwenMcpServers(dataDir?: string): McpServers {
  return readJson<McpServers>(mcpFile(dataDir), {});
}
export function setQwenMcpServer(name: string, server: { command: string; args: string[] } | null, dataDir?: string): void {
  const all = qwenMcpServers(dataDir);
  if (server) all[name] = { command: server.command, args: [...server.args] }; else delete all[name];
  writeJson(mcpFile(dataDir), all);
}

/**
 * The tools of Tars's servers a Qwen Code agent in auto uses without being asked (2.1.0): reading, giving and
 * following work in its own team, and what Tars tells every agent to do with its own (its card, its worktree, its
 * report in the Vault, the lesson of a correction). In auto (`--approval-mode auto-edit`) qwen 0.25.2 approves edits alone and asks before
 * every tool of an MCP server (its getDefaultPermission, isAutoEditApproved), so an orchestrator stopped at its first
 * delegate_task, with nobody to answer. Tool by tool and never a whole server: the same servers publish (X, Slack,
 * Discord, Telegram), delete, widen what an agent may do (create_agent, update_agent, endpoint_*, relay_owner_words) and
 * spend (twitter_*). A tool that is not here asks, one added later included (qwen-code-auto-tools.test.ts).
 */
export const QWEN_AUTO_TOOLS: Readonly<Record<string, readonly string[]>> = {
  'claude-mgr-orchestrator': [
    'whoami', 'list_agents', 'get_agent', 'get_agent_output', 'agent_queue', 'delegate_task', 'send_message', 'wait_for_agent',
    'task_status', 'task_cancel', 'task_move', 'start_agent', 'stop_agent', 'inbox_read', 'checkpoint', 'ask_user', 'tars_guide',
    'owner_words', 'room_read', 'room_post', 'lesson_record', 'worktree_list', 'worktree_new', 'heavy_slot_take', 'heavy_slot_give_back', 'heavy_slot_status',
  ],
  'tars-memory': ['memory_read', 'memory_search', 'memory_sources', 'memory_write'],
  'claude-mgr-vault': ['vault_get_document', 'vault_list_documents', 'vault_list_folders', 'vault_search', 'vault_create_document'],
  'claude-mgr-kanban': ['list_tasks', 'get_task', 'assign_task', 'mark_task_done'],
};

/**
 * A tool refused at once in auto rather than asked about: one stopped on that question waits for nobody, refused it
 * goes on with its turn. None today. memory_write was until 2.1.0; it is allowed above since it writes only in the
 * agent's own project, and refuses the shared memories (api-routes/memory-routes.ts, ownProject).
 */
export const QWEN_AUTO_REFUSED: Readonly<Record<string, readonly string[]>> = {};

/**
 * Those tools as qwen's rules, for a launch in auto and no other mode. Only of a server that runs Tars's own bundle: one
 * that goes by its name and runs something else, or that an administrator set, asks. qwen reads every deny, then every
 * ask, then the allows, whichever settings file they come from (its evaluateSingle), so the user's and an
 * administrator's refusals win.
 */
function autoRules(mode: AgentPermissionMode | undefined, servers: McpServers, admin: Record<string, unknown> | null): { allow: string[]; deny: string[] } | undefined {
  if (mode !== 'auto') return undefined;
  const pinned = admin?.mcpServers;
  const theirs = isPlain(pinned) ? pinned : {};
  const rules = (tools: Readonly<Record<string, readonly string[]>>) => Object.entries(tools)
    .filter(([name]) => isTarsBundleEntry(name, servers[name]) && !Object.prototype.hasOwnProperty.call(theirs, name))
    .flatMap(([name, list]) => list.map((tool) => `mcp__${name}__${tool}`));
  return { allow: rules(QWEN_AUTO_TOOLS), deny: rules(QWEN_AUTO_REFUSED) };
}

/** An agent id as a file name: the ids Tars makes, and nothing that climbs out of the folder. */
const SAFE_ID = /^[A-Za-z0-9_-]{1,80}$/;

/**
 * Where qwen looks for its system settings, the file through which an
 * administrator enforces controls over the user's and the project's settings
 * (qwen 0.25.2's docs/configuration/settings.md): the platform's default, or
 * the one QWEN_CODE_SYSTEM_SETTINGS_PATH names in the environment Tars was
 * started with, unless that is one of Tars's own agent files (a Tars started
 * from a Qwen Code agent's terminal inherits its path).
 */
export function qwenSystemSettingsFile(platform: NodeJS.Platform = process.platform, env: NodeJS.ProcessEnv = process.env, dataDir?: string): string {
  const named = env.QWEN_CODE_SYSTEM_SETTINGS_PATH?.trim();
  const own = path.join(qwenDataDir(dataDir), 'agents') + path.sep;
  if (named && !path.resolve(named).startsWith(own)) return named;
  if (platform === 'win32') return 'C:\\ProgramData\\qwen-code\\settings.json';
  if (platform === 'darwin') return '/Library/Application Support/QwenCode/settings.json';
  return '/etc/qwen-code/settings.json';
}

const isPlain = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);

/**
 * Tars's settings with the administrator's over them: the administrator's
 * value wins wherever both set one; an object is merged key by key, an MCP
 * server of the administrator's is theirs whole, whatever Tars names the
 * same, and a list is theirs alone, except a hook's: both run, theirs first.
 * Joining every list would widen an allowlist (tools.allowed, tools.core,
 * mcp.allowed) the day Tars writes the same key (the Audit's re-check of #461).
 */
export function underAdministrator(tars: unknown, admin: unknown, where: string[] = []): unknown {
  if (Array.isArray(tars) && Array.isArray(admin) && where[0] === 'hooks') {
    const seen = new Set(admin.map((a) => JSON.stringify(a)));
    return [...admin, ...tars.filter((t) => !seen.has(JSON.stringify(t)))];
  }
  if (isPlain(tars) && isPlain(admin) && !(where.length === 2 && where[0] === 'mcpServers')) {
    const out: Record<string, unknown> = { ...tars };
    for (const [k, v] of Object.entries(admin)) out[k] = k in tars ? underAdministrator(tars[k], v, [...where, k]) : v;
    return out;
  }
  return admin;
}

/** The administrator's settings, null when there are none; throws, saying why, when they cannot be read. */
function administratorSettings(file: string): Record<string, unknown> | null {
  let raw: string;
  try {
    raw = fs.readFileSync(file, 'utf8');
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code === 'ENOENT') return null;
    throw new Error(`Qwen Code's system settings file ${file} cannot be read (${(err as NodeJS.ErrnoException)?.code ?? 'error'}): its administrator's controls would be lost, so Tars does not start a Qwen Code agent`);
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    parsed = undefined;
  }
  if (!isPlain(parsed)) {
    throw new Error(`Qwen Code's system settings file ${file} is not a JSON object: its administrator's controls would be lost, so Tars does not start a Qwen Code agent`);
  }
  return parsed;
}

/**
 * The settings file of Tars's one agent runs with, its path for
 * QWEN_CODE_SYSTEM_SETTINGS_PATH: the hooks, Tars's MCP servers, the agent's
 * effort, qwen's own updater off (Tars updates it once for the fleet,
 * cli-updater.ts), its follow-up suggestions, its automatic memory and its
 * usage statistics off. No token and no key: the
 * identity and the key are in the terminal's environment.
 *
 * That variable names qwen's system settings slot, which an administrator's
 * file fills (the Audit's M1 on #461): pointed at Tars's file, the
 * administrator's controls were dropped without a word. So their file, read
 * again at each launch, goes over Tars's, their keys winning
 * (underAdministrator); one that cannot be read stops the agent from starting,
 * and says why. qwen 0.25.2 docs. `systemFile` is for tests.
 *
 * A worker's file turns qwen's cross-session messaging off
 * (`agents.crossSessionMessaging`): its session then lists itself with no
 * inbox, so no other session can post to it, and its own send_message reaches
 * no other session. An orchestrator's file says nothing of it, and the user's
 * settings decide. Measured on 0.25.2: a post from another yolo session was
 * delivered to the default session unreviewed. No role said is a worker.
 */
export function writeQwenAgentSettings(
  agentId: string,
  opts: { effort?: string; systemFile?: string; orchestratorMode?: boolean; permissionMode?: AgentPermissionMode; generation?: { contextWindow: number | null; outputCap: number | null; autoCompaction?: 'on' | 'off' | null } } = {},
  dataDir?: string,
): string {
  const name = SAFE_ID.test(agentId) ? agentId : agentId.replace(/[^A-Za-z0-9_-]/g, '_').slice(0, 80) || 'agent';
  const file = path.join(qwenDataDir(dataDir), 'agents', `${name}.json`);
  const admin = administratorSettings(opts.systemFile ?? qwenSystemSettingsFile(process.platform, process.env, dataDir));
  const effort = safeEffort(opts.effort);
  // On an inference endpoint, the context window its model really has (trace feature C2, measured on 0.25.2): what Qwen
  // Code compacts against, 200,000 for a model it does not know. Its output cap is in the terminal's environment
  // (endpoint-harness.ts): with any `samplingParams` here, Qwen Code sends no effort.
  const window = opts.generation?.contextWindow ?? null;
  const generationConfig = window !== null ? { contextWindowSize: window } : undefined;
  const model = { ...(effort ? { reasoningEffort: effort } : {}), ...(generationConfig ? { generationConfig } : {}) };
  const servers = qwenMcpServers(dataDir);
  const permissions = autoRules(opts.permissionMode, servers, admin);
  const tars = {
    hooks: readJson<HookTable>(hooksFile(dataDir), {}),
    mcpServers: servers,
    ...(permissions ? { permissions } : {}),
    ...(Object.keys(model).length ? { model } : {}),
    general: { enableAutoUpdate: false },
    // Its automatic memory, on by default in 0.25.2: after a turn it goes on with requests and tools of its own (a rested
    // agent read as at work, QA 16/12), and what it keeps is read by every project (measured 28/11).
    memory: { enableManagedAutoMemory: false, enableManagedAutoDream: false },
    // Its usage statistics, on by default in 0.25.2: each session told its maker the name of its model, a private one
    // on an address of the user's (the Audit, 16/12). QWEN_USAGE_STATISTICS_ENABLED goes before this setting: the
    // terminal gets it with the same value (qwenStatisticsFlag).
    privacy: { usageStatisticsEnabled: false },
    // Its follow-up suggestions, on by default in 0.25.2: after each cleanly ended turn, one more request with the
    // whole history, the main system and the tools, for a line nobody reads in an agent's terminal. A traced session
    // took it for a turn, and the endpoint billed it (measured, the Audit's M2 on #687).
    ui: { enableFollowupSuggestions: false },
    ...(opts.orchestratorMode === true ? {} : { agents: { crossSessionMessaging: false } }),
  };
  writeJson(file, admin ? underAdministrator(tars, admin) : tars);
  return file;
}

/**
 * QWEN_USAGE_STATISTICS_ENABLED for the terminal, as the agent's settings file says. qwen 0.25.2 reads it before the
 * setting (resolveUsageStatisticsEnabled), so one left at true in the environment Tars started with sent them all the same.
 */
export function qwenStatisticsFlag(settingsFile: string): 'true' | 'false' {
  const { privacy } = readJson<{ privacy?: { usageStatisticsEnabled?: unknown } }>(settingsFile, {});
  return privacy?.usageStatisticsEnabled === true ? 'true' : 'false';
}

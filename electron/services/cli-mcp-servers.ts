import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { parse as parseToml } from 'smol-toml';
import { DATA_DIR } from '../constants';
import type { AgentStatus } from '../types';

/**
 * The MCP servers a CLI was configured to start (BAC-965).
 *
 * A process under a CLI is an MCP server because that CLI was configured to launch it, not because its command
 * line happens to contain "mcp" or "bundle.js". The old command-line pattern missed a server another app declared
 * (ChatGPT's node_repl in Codex's config.toml or plugin .mcp.json), so every sleep pass read it as a tool at work
 * and no Codex agent ever slept. Here each CLI's own configuration is read, and a live child is classified only
 * when it matches one of those declared servers by its executable and arguments.
 */

export type McpServerSpec = { command: string; args?: readonly string[] };

export type McpRoots = { env?: NodeJS.ProcessEnv; home?: string };

type JsonRecord = Record<string, unknown>;

const MAX_CONFIG_BYTES = 2 * 1024 * 1024;
const MAX_PLUGIN_DIRS = 512;
const MAX_PLUGIN_DEPTH = 6;
const SAFE_ID = /^[A-Za-z0-9_-]{1,80}$/;

function readText(file: string): string | undefined {
  try {
    const stat = fs.statSync(file);
    if (!stat.isFile() || stat.size > MAX_CONFIG_BYTES) return undefined;
    return fs.readFileSync(file, 'utf8');
  } catch {
    return undefined;
  }
}

function readJson(file: string): unknown {
  const text = readText(file);
  if (text === undefined) return undefined;
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

function specOf(entry: unknown): McpServerSpec | undefined {
  if (!entry || typeof entry !== 'object' || Array.isArray(entry)) return undefined;
  const record = entry as JsonRecord;
  if (record.enabled === false) return undefined;
  if (Array.isArray(record.command)) {
    const words = record.command.filter((word): word is string => typeof word === 'string' && word.length > 0);
    if (words.length === 0) return undefined;
    return { command: words[0], args: words.slice(1) };
  }
  if (typeof record.command !== 'string' || !record.command.trim()) return undefined;
  const args = Array.isArray(record.args) ? record.args.filter((arg): arg is string => typeof arg === 'string') : [];
  return { command: record.command, args };
}

function specsOfMap(map: unknown): McpServerSpec[] {
  if (!map || typeof map !== 'object' || Array.isArray(map)) return [];
  const out: McpServerSpec[] = [];
  for (const entry of Object.values(map as JsonRecord)) {
    const spec = specOf(entry);
    if (spec) out.push(spec);
  }
  return out;
}

function specsOfJsonFile(file: string, keys: readonly string[] = ['mcpServers']): McpServerSpec[] {
  const parsed = readJson(file);
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return [];
  const record = parsed as JsonRecord;
  const out: McpServerSpec[] = [];
  for (const key of keys) out.push(...specsOfMap(record[key]));
  return out;
}

function specsOfTomlFile(file: string): McpServerSpec[] {
  const text = readText(file);
  if (text === undefined) return [];
  try {
    const parsed = parseToml(text) as JsonRecord;
    return specsOfMap(parsed.mcp_servers);
  } catch {
    return [];
  }
}

/** Codex plugins each carry a .mcp.json; walk the plugin cache with caps so a deep tree cannot stall a pass. */
function codexPluginSpecs(root: string): McpServerSpec[] {
  const out: McpServerSpec[] = [];
  const stack: Array<{ dir: string; depth: number }> = [{ dir: root, depth: 0 }];
  let visited = 0;
  while (stack.length > 0 && visited < MAX_PLUGIN_DIRS) {
    const { dir, depth } = stack.pop()!;
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      continue;
    }
    visited++;
    for (const entry of entries) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        if (depth < MAX_PLUGIN_DEPTH) stack.push({ dir: full, depth: depth + 1 });
      } else if (entry.isFile() && entry.name === '.mcp.json') {
        out.push(...specsOfJsonFile(full, ['mcpServers', 'mcp_servers']));
      }
    }
  }
  return out;
}

function claudeRootSpecs(file: string): McpServerSpec[] {
  const parsed = readJson(file);
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return [];
  const record = parsed as JsonRecord;
  const out = specsOfMap(record.mcpServers);
  const projects = record.projects;
  if (projects && typeof projects === 'object' && !Array.isArray(projects)) {
    for (const project of Object.values(projects as JsonRecord)) {
      if (project && typeof project === 'object') out.push(...specsOfMap((project as JsonRecord).mcpServers));
    }
  }
  return out;
}

function dedupe(specs: McpServerSpec[]): McpServerSpec[] {
  const seen = new Set<string>();
  const out: McpServerSpec[] = [];
  for (const spec of specs) {
    const key = `${spec.command}\0${(spec.args ?? []).join('\0')}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(spec);
  }
  return out;
}

/** The MCP servers the CLI `binary` is configured to launch, read from its own configuration. */
export function mcpServersFor(
  binary: string,
  agent?: Pick<AgentStatus, 'id' | 'projectPath'>,
  roots?: McpRoots,
): McpServerSpec[] {
  const env = roots?.env ?? process.env;
  const home = roots?.home ?? os.homedir();
  const specs: McpServerSpec[] = [];
  const json = (file: string, keys?: readonly string[]) => specs.push(...specsOfJsonFile(file, keys));
  const toml = (file: string) => specs.push(...specsOfTomlFile(file));

  switch (binary) {
    case 'codex': {
      const codexHome = env.CODEX_HOME?.trim() || path.join(home, '.codex');
      toml(path.join(codexHome, 'config.toml'));
      specs.push(...codexPluginSpecs(path.join(codexHome, 'plugins')));
      break;
    }
    case 'claude': {
      const claudeDir = env.CLAUDE_CONFIG_DIR?.trim() || path.join(home, '.claude');
      if (env.CLAUDE_CONFIG_DIR?.trim()) specs.push(...claudeRootSpecs(path.join(claudeDir, '.claude.json')));
      else specs.push(...claudeRootSpecs(path.join(home, '.claude.json')));
      json(path.join(claudeDir, 'mcp.json'));
      json(path.join(claudeDir, 'mcp-worker.json'));
      if (agent?.projectPath) json(path.join(agent.projectPath, '.mcp.json'));
      break;
    }
    case 'qwen': {
      const dataDir = roots?.home ? path.join(home, '.tars') : DATA_DIR;
      const qwenDir = path.join(dataDir, 'qwen-code');
      const tarsServers = readJson(path.join(qwenDir, 'mcp-servers.json'));
      specs.push(...specsOfMap(tarsServers));
      if (agent?.id && SAFE_ID.test(agent.id)) json(path.join(qwenDir, 'agents', `${agent.id}.json`));
      const systemFile = env.QWEN_CODE_SYSTEM_SETTINGS_PATH?.trim();
      if (systemFile) json(systemFile);
      const qwenHome = env.QWEN_HOME?.trim() || path.join(home, '.qwen');
      json(path.join(qwenHome, 'settings.json'));
      break;
    }
    case 'pi': {
      const agentDir = env.PI_CODING_AGENT_DIR?.trim() || path.join(home, '.pi', 'agent');
      json(path.join(agentDir, 'mcp.json'));
      json(path.join(home, '.pi', 'mcp.json'));
      break;
    }
    case 'agy': {
      json(path.join(home, '.gemini', 'config', 'mcp_config.json'));
      break;
    }
    case 'gemini': {
      json(path.join(home, '.gemini', 'settings.json'));
      break;
    }
    case 'grok': {
      toml(path.join(home, '.grok', 'config.toml'));
      break;
    }
    case 'opencode': {
      const configHome = env.XDG_CONFIG_HOME?.trim() || path.join(home, '.config');
      const dir = path.join(configHome, 'opencode');
      const main = readJson(path.join(dir, 'opencode.json'));
      if (main && typeof main === 'object') specs.push(...specsOfMap((main as JsonRecord).mcp));
      const extra = readJson(path.join(dir, 'config.json'));
      if (extra && typeof extra === 'object') specs.push(...specsOfMap((extra as JsonRecord).mcp));
      json(path.join(home, '.opencode', 'config.json'));
      break;
    }
    case 'amp': {
      const settings = readJson(path.join(home, '.config', 'amp', 'settings.json'));
      if (settings && typeof settings === 'object') specs.push(...specsOfMap((settings as JsonRecord)['amp.mcpServers']));
      break;
    }
    default:
      break;
  }
  return dedupe(specs);
}

/** Split a process command line into words, honouring single and double quotes and Windows backslashes. */
function splitCommand(command: string): string[] {
  const words: string[] = [];
  let word = '';
  let quote: '"' | "'" | null = null;
  let hasWord = false;
  for (let i = 0; i < command.length; i++) {
    const ch = command[i];
    if (quote) {
      if (ch === quote) {
        quote = null;
      } else if (ch === '\\' && quote === '"' && (command[i + 1] === '"' || command[i + 1] === '\\')) {
        word += command[++i];
      } else {
        word += ch;
      }
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      hasWord = true;
      continue;
    }
    if (/\s/.test(ch)) {
      if (hasWord) {
        words.push(word);
        word = '';
        hasWord = false;
      }
      continue;
    }
    if (ch === '\\' && i + 1 < command.length && /[\s"']/.test(command[i + 1])) {
      word += command[++i];
      hasWord = true;
      continue;
    }
    word += ch;
    hasWord = true;
  }
  if (hasWord) words.push(word);
  return words;
}

const GENERIC_RUNTIMES = new Set([
  'node', 'nodejs', 'npm', 'npx', 'yarn', 'pnpm', 'bun', 'deno', 'python', 'python3', 'py',
  'sh', 'bash', 'zsh', 'fish', 'dash', 'cmd', 'powershell', 'pwsh', 'env', 'ruby', 'perl', 'php', 'java',
]);

function normalizeWord(value: string): string {
  return value.replace(/\\/g, '/').toLowerCase();
}

function executableName(value: string): string {
  const base = normalizeWord(value).split('/').pop() ?? '';
  return base.replace(/\.(exe|cmd|bat)$/, '');
}

function containsSequence(words: string[], sequence: string[]): boolean {
  if (sequence.length === 0) return true;
  for (let i = 0; i + sequence.length <= words.length; i++) {
    let matches = true;
    for (let j = 0; j < sequence.length; j++) {
      if (words[i + j] !== sequence[j]) {
        matches = false;
        break;
      }
    }
    if (matches) return true;
  }
  return false;
}

function isDistinctive(word: string): boolean {
  if (!word || word.startsWith('-')) return false;
  if (word.includes('/')) return true;
  return word.startsWith('@') && word.length > 1;
}

function matchesSpec(words: string[], spec: McpServerSpec): boolean {
  if (words.length === 0) return false;
  const normalized = words.map(normalizeWord);
  const configuredCommand = normalizeWord(spec.command);
  const configuredArgs = (spec.args ?? []).map(normalizeWord).filter(Boolean);
  // A wrapper (Tars's launcher) or npm exec may run another executable with the configured server path or package.
  if (isDistinctive(configuredCommand) && normalized.includes(configuredCommand)) return true;
  if (configuredArgs.some(arg => isDistinctive(arg) && normalized.includes(arg))) return true;
  const commandName = executableName(spec.command);
  if (!commandName || executableName(words[0]) !== commandName) return false;
  if (configuredArgs.length === 0) return !GENERIC_RUNTIMES.has(commandName);
  return containsSequence(normalized, configuredArgs);
}

/** Whether a live process command line matches one of the CLI's configured MCP servers. */
export function isConfiguredMcpServer(command: string, specs: readonly McpServerSpec[]): boolean {
  if (specs.length === 0) return false;
  const words = splitCommand(command);
  return specs.some(spec => matchesSpec(words, spec));
}

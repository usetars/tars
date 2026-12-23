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

/** Whether the character at `at` is escaped: an odd run of backslashes before it. */
function escapedAt(text: string, at: number): boolean {
  let n = 0;
  while (at - 1 - n >= 0 && text[at - 1 - n] === '\\') n++;
  return n % 2 === 1;
}

/** Where the one-line string whose quote is at `at` ends: after its closing quote, or at the line's end. */
function oneLineStringEnd(text: string, at: number): number {
  const quote = text[at];
  let j = at + 1;
  while (j < text.length && text[j] !== '\n' && !(text[j] === quote && (quote === "'" || !escapedAt(text, j)))) j++;
  return j < text.length && text[j] === quote ? j + 1 : j;
}

/**
 * `text` with its comments and multi-line strings blanked (each character a space, each line break kept), so a
 * config.toml that does not parse cannot make a server out of a comment or a note.
 */
function withoutCommentsOrLongStrings(text: string): string {
  const blank = (part: string) => part.replace(/[^\n]/g, ' ');
  let out = '';
  let i = 0;
  while (i < text.length) {
    let end: number;
    const three = text.slice(i, i + 3);
    if (three === '"""' || three === "'''") {
      let close = text.indexOf(three, i + 3);
      while (three === '"""' && close !== -1 && escapedAt(text, close)) close = text.indexOf(three, close + 1);
      end = close === -1 ? text.length : close + 3;
      out += blank(text.slice(i, end));
    } else if (text[i] === '"' || text[i] === "'") {
      end = oneLineStringEnd(text, i);
      out += text.slice(i, end);
    } else if (text[i] === '#') {
      const lineEnd = text.indexOf('\n', i);
      end = lineEnd === -1 ? text.length : lineEnd;
      out += blank(text.slice(i, end));
    } else {
      end = i + 1;
      out += text[i];
    }
    i = end;
  }
  return out;
}

function parseTomlStringAt(text: string, at: number): { value: string; end: number } | undefined {
  const quote = text[at];
  if (quote !== '"' && quote !== "'") return undefined;
  let j = at + 1;
  while (j < text.length) {
    if (quote === '"' && text[j] === '\\') {
      j += 2;
      continue;
    }
    if (text[j] === quote) {
      const raw = text.slice(at + 1, j);
      if (quote === "'") return { value: raw, end: j + 1 };
      try {
        return { value: JSON.parse(`"${raw}"`) as string, end: j + 1 };
      } catch {
        return { value: raw, end: j + 1 };
      }
    }
    j++;
  }
  return undefined;
}

function matchingDelimiter(text: string, open: number): number {
  const opener = text[open];
  const closer = opener === '{' ? '}' : opener === '[' ? ']' : '';
  if (!closer) return -1;
  let depth = 0;
  let i = open;
  while (i < text.length) {
    const ch = text[i];
    if (ch === '"' || ch === "'") {
      const end = oneLineStringEnd(text, i);
      i = end > i ? end : i + 1;
      continue;
    }
    if (ch === opener) depth++;
    else if (ch === closer) {
      depth--;
      if (depth === 0) return i;
    }
    i++;
  }
  return -1;
}

function parseStringArray(text: string): string[] {
  const out: string[] = [];
  let i = 0;
  while (i < text.length) {
    if (text[i] === '"' || text[i] === "'") {
      const parsed = parseTomlStringAt(text, i);
      if (!parsed) break;
      out.push(parsed.value);
      i = parsed.end;
    } else {
      i++;
    }
  }
  return out;
}

type TomlServerFields = { command?: string; args: string[]; enabled: boolean };

/** The fields of one `{ ... }` server entry, reading only its own level and skipping nested tables such as `env`. */
function parseInlineTableFields(text: string, open: number, close: number): TomlServerFields {
  const fields: TomlServerFields = { args: [], enabled: true };
  let i = open + 1;
  while (i < close) {
    while (i < close && /[\s,]/.test(text[i])) i++;
    if (i >= close) break;
    let key: string;
    if (text[i] === '"' || text[i] === "'") {
      const parsed = parseTomlStringAt(text, i);
      if (!parsed) break;
      key = parsed.value;
      i = parsed.end;
    } else {
      const match = /^[A-Za-z0-9_-]+/.exec(text.slice(i, close));
      if (!match) {
        i++;
        continue;
      }
      key = match[0];
      i += key.length;
    }
    while (i < close && /\s/.test(text[i])) i++;
    if (text[i] !== '=') {
      while (i < close && text[i] !== ',') i++;
      continue;
    }
    i++;
    while (i < close && /\s/.test(text[i])) i++;
    if (i >= close) break;
    if (text[i] === '{') {
      const end = matchingDelimiter(text, i);
      if (end === -1 || end >= close) break;
      i = end + 1;
    } else if (text[i] === '[') {
      const end = matchingDelimiter(text, i);
      if (end === -1 || end > close) break;
      if (key === 'args') fields.args = parseStringArray(text.slice(i + 1, end));
      i = end + 1;
    } else if (text[i] === '"' || text[i] === "'") {
      const parsed = parseTomlStringAt(text, i);
      if (!parsed) break;
      if (key === 'command') fields.command = parsed.value;
      i = parsed.end;
    } else {
      const match = /^[^,\n\r}]+/.exec(text.slice(i, close));
      const raw = match ? match[0].trim() : '';
      if (key === 'enabled' && raw === 'false') fields.enabled = false;
      i += match ? match[0].length : 1;
    }
    while (i < close && text[i] !== ',') i++;
  }
  return fields;
}

function specOfTomlFields(fields: TomlServerFields): McpServerSpec | undefined {
  if (!fields.enabled || !fields.command || !fields.command.trim()) return undefined;
  return { command: fields.command, args: fields.args };
}

/** The entries of a multi-line inline table `mcp_servers = { name = { ... }, ... }` that smol-toml refused. */
function inlineServersAt(text: string, open: number, close: number): McpServerSpec[] {
  const out: McpServerSpec[] = [];
  let i = open + 1;
  while (i < close) {
    while (i < close && /[\s,]/.test(text[i])) i++;
    if (i >= close) break;
    if (text[i] === '"' || text[i] === "'") {
      const parsed = parseTomlStringAt(text, i);
      if (!parsed) break;
      i = parsed.end;
    } else {
      const match = /^[A-Za-z0-9_.-]+/.exec(text.slice(i, close));
      if (!match) {
        i++;
        continue;
      }
      i += match[0].length;
    }
    while (i < close && /\s/.test(text[i])) i++;
    if (text[i] !== '=') {
      while (i < close && text[i] !== ',') i++;
      continue;
    }
    i++;
    while (i < close && /\s/.test(text[i])) i++;
    if (text[i] === '{') {
      const end = matchingDelimiter(text, i);
      if (end === -1 || end >= close) break;
      const spec = specOfTomlFields(parseInlineTableFields(text, i, end));
      if (spec) out.push(spec);
      i = end + 1;
    } else if (text[i] === '[') {
      const end = matchingDelimiter(text, i);
      if (end === -1 || end >= close) break;
      i = end + 1;
    } else if (text[i] === '"' || text[i] === "'") {
      const parsed = parseTomlStringAt(text, i);
      if (!parsed) break;
      i = parsed.end;
    } else {
      while (i < close && text[i] !== ',') i++;
    }
    while (i < close && text[i] !== ',') i++;
  }
  return out;
}

const TOML_SERVER_HEADER = /^\s*\[\s*mcp_servers\s*\.\s*(?:"((?:[^"\\]|\\.)*)"|'([^']*)'|([A-Za-z0-9_-]+))\s*\]\s*$/;

/** The `[mcp_servers.<name>]` tables of a config.toml that smol-toml refused, tolerating broken lines between them. */
function tableServersInText(text: string): McpServerSpec[] {
  const out: McpServerSpec[] = [];
  let body: string[] | null = null;
  const flush = () => {
    if (body === null) return;
    const joined = body.join('\n');
    body = null;
    const fields: TomlServerFields = { args: [], enabled: true };
    const commandLine = /^\s*command\s*=\s*(.+)$/m.exec(joined);
    if (commandLine) {
      const parsed = parseTomlStringAt(commandLine[1].trimStart(), 0);
      if (parsed) fields.command = parsed.value;
    }
    const argsStart = /^\s*args\s*=\s*\[/m.exec(joined);
    if (argsStart) {
      const open = argsStart.index + argsStart[0].length - 1;
      const close = matchingDelimiter(joined, open);
      if (close !== -1) fields.args = parseStringArray(joined.slice(open + 1, close));
    }
    if (/^\s*enabled\s*=\s*false\b/m.test(joined)) fields.enabled = false;
    const spec = specOfTomlFields(fields);
    if (spec) out.push(spec);
  };
  for (const line of text.split('\n')) {
    if (TOML_SERVER_HEADER.test(line)) {
      flush();
      body = [];
      continue;
    }
    if (/^\s*\[/.test(line)) {
      flush();
      continue;
    }
    if (body !== null) body.push(line);
  }
  flush();
  return out;
}

function specsOfCodexTomlText(text: string): McpServerSpec[] {
  const plain = withoutCommentsOrLongStrings(text);
  const out: McpServerSpec[] = [];
  const inline = /^[ \t]*mcp_servers[ \t]*=[ \t]*\{/gm;
  let match: RegExpExecArray | null;
  while ((match = inline.exec(plain)) !== null) {
    const open = match.index + match[0].length - 1;
    const close = matchingDelimiter(plain, open);
    if (close === -1) continue;
    out.push(...inlineServersAt(plain, open, close));
  }
  out.push(...tableServersInText(plain));
  return out;
}

function specsOfTomlFile(file: string): McpServerSpec[] {
  const text = readText(file);
  if (text === undefined) return [];
  try {
    const parsed = parseToml(text) as JsonRecord;
    return specsOfMap(parsed.mcp_servers);
  } catch {
    // Codex reads TOML 1.1 (multi-line inline tables among it); a file smol-toml refuses is read as text instead, and
    // only the path is logged so no server argument or secret reaches the log.
    console.warn(`[cli-mcp-servers] ${file} is not TOML this reader accepts, reading its mcp_servers as text`);
    return specsOfCodexTomlText(text);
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

type McpAgent = Pick<AgentStatus, 'id' | 'projectPath'>
  & Partial<Pick<AgentStatus, 'ptyCwd' | 'worktreePath' | 'claudeAccountId'>>;

const SECONDARY_CLAUDE_ACCOUNT = /^acct-[0-9a-f]{6}$/;

/**
 * Where Claude Code keeps the user-scope `.claude.json` for an agent, and any account folder whose `--mcp-config`
 * files belong to it. A secondary account lives under `~/.claude-accounts/<id>`. Account 1 is `~/.claude.json` and
 * ignores a CLAUDE_CONFIG_DIR inherited from the machine, as its terminal does (claude-accounts/launch.ts). With
 * accounts off, the terminal inherits CLAUDE_CONFIG_DIR, so that folder is the one the CLI reads.
 */
function claudeConfigFor(
  home: string,
  env: NodeJS.ProcessEnv,
  accountId?: AgentStatus['claudeAccountId'],
): { rootFile: string; dir: string | undefined } {
  if (accountId === 'default') {
    return { rootFile: path.join(home, '.claude.json'), dir: undefined };
  }
  if (accountId && SECONDARY_CLAUDE_ACCOUNT.test(accountId)) {
    const dir = path.join(home, '.claude-accounts', accountId);
    return { rootFile: path.join(dir, '.claude.json'), dir };
  }
  const configDir = env.CLAUDE_CONFIG_DIR?.trim();
  if (configDir) return { rootFile: path.join(configDir, '.claude.json'), dir: configDir };
  return { rootFile: path.join(home, '.claude.json'), dir: undefined };
}

/** The MCP servers the CLI `binary` is configured to launch, read from its own configuration. */
export function mcpServersFor(
  binary: string,
  agent?: McpAgent,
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
      const sharedDir = path.join(home, '.claude');
      const chosen = claudeConfigFor(home, env, agent?.claudeAccountId);
      specs.push(...claudeRootSpecs(chosen.rootFile));
      json(path.join(sharedDir, 'mcp.json'));
      json(path.join(sharedDir, 'mcp-worker.json'));
      if (chosen.dir && chosen.dir !== sharedDir) {
        json(path.join(chosen.dir, 'mcp.json'));
        json(path.join(chosen.dir, 'mcp-worker.json'));
      }
      const cwd = agent?.ptyCwd || agent?.worktreePath || agent?.projectPath;
      if (cwd) json(path.join(cwd, '.mcp.json'));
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
    case 'kilo': {
      // Tars's own record, handed to each agent in its terminal's environment (providers/kilo-provider.ts), then the
      // user's file, laid out as opencode's.
      const dataDir = roots?.home ? path.join(home, '.tars') : DATA_DIR;
      specs.push(...specsOfMap(readJson(path.join(dataDir, 'kilo-mcp.json'))));
      const configHome = env.XDG_CONFIG_HOME?.trim() || path.join(home, '.config');
      json(path.join(configHome, 'kilo', 'kilo.json'), ['mcp']);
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

const WRAPPER_RUNTIMES = new Set([...GENERIC_RUNTIMES, 'tars', 'electron']);

const RUNNER_FLAGS = new Set(['-y', '--yes']);

const SCRIPT_EXTENSION = /\.(js|mjs|cjs|jsx|ts|tsx|py|sh|rb|pl|php|jar)$/i;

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

function sameExecutable(configured: string, live: string): boolean {
  const c = normalizeWord(configured);
  const l = normalizeWord(live);
  if (c === l) return true;
  return !c.includes('/') && executableName(c) === executableName(l);
}

function isScriptOrPackage(word: string): boolean {
  if (!word || word.startsWith('-')) return false;
  if (word.startsWith('@') && word.length > 1) return true;
  return SCRIPT_EXTENSION.test(word);
}

/** A runtime (node, python, Tars's launcher, npm exec) running the configured script path or package argument. */
function matchesWrapper(normalized: string[], spec: McpServerSpec): boolean {
  if (normalized.length === 0) return false;
  if (!WRAPPER_RUNTIMES.has(executableName(normalized[0]))) return false;
  const configuredCommand = normalizeWord(spec.command);
  const configuredArgs = (spec.args ?? []).map(normalizeWord).filter(Boolean);
  if (configuredCommand && normalized.slice(1).includes(configuredCommand)) {
    return configuredArgs.length === 0 || containsSequence(normalized, configuredArgs);
  }
  const required = configuredArgs.filter(arg => !RUNNER_FLAGS.has(arg));
  if (!required.some(isScriptOrPackage)) return false;
  return required.every(arg => normalized.includes(arg));
}

function matchesSpec(words: string[], spec: McpServerSpec): boolean {
  if (words.length === 0) return false;
  const normalized = words.map(normalizeWord);
  const configuredArgs = (spec.args ?? []).map(normalizeWord).filter(Boolean);
  const commandName = executableName(spec.command);
  if (commandName && sameExecutable(spec.command, words[0])) {
    if (configuredArgs.length === 0) return !GENERIC_RUNTIMES.has(commandName);
    if (containsSequence(normalized, configuredArgs)) return true;
  }
  return matchesWrapper(normalized, spec);
}

/** Whether a live process command line matches one of the CLI's configured MCP servers. */
export function isConfiguredMcpServer(command: string, specs: readonly McpServerSpec[]): boolean {
  if (specs.length === 0) return false;
  const words = splitCommand(command);
  return specs.some(spec => matchesSpec(words, spec));
}

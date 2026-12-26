import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { isDeepStrictEqual } from 'util';
import { parse as parseToml } from 'smol-toml';
import type { AppSettings } from '../types';
import { DATA_DIR } from '../constants';
import { codexHome } from '../providers/codex-cli';
import { grokHome } from '../providers/grok-home';
import { KILO_MCP_RECORD } from '../providers/kilo-provider';
import { legacyMcpFile as legacyOpencodeFile, mcpConfigFile as opencodeFile } from '../providers/opencode-provider';
import { legacyMcpFile as legacyPiFile, mcpConfigFile as piFile } from '../providers/pi-provider';
import { withoutJsonMember, withoutTomlTable } from '../utils/cut-entry';
import { updateSharedTextSync } from '../utils/shared-file';
import { agyMcpConfigPath } from './antigravity';

/**
 * Three tool servers that no longer exist, taken out of the settings of every CLI at each start of Tars (2.1.3): each
 * agent tried to open them when it started, and failed.
 *
 * What is dead goes, never what works:
 * - `claude-mgr-telegram` (Tars's own until 2.0.5): an entry that runs its bundle, there or not, wherever the install
 *   that wrote it was (Tars moved, Dorothy, a development build), either separator: it sends past the Hermes relay;
 * - `dorothy-world` (Dorothy's, which registers it at each of its starts where it is installed): an entry that runs its
 *   bundle, only with that program gone;
 * - `tasmania`, a server of the user's that Tars registers for them: written as Tars writes it, only with its option
 *   off and the program it names gone.
 * Any other entry of the same name is the person's, and stays.
 *
 * On the files themselves, never through a CLI: `claude mcp remove` and its like write the whole file again, and asking
 * claude's provider whether telegram was registered is how 2.0.5 never took it out of `~/.claude.json` (it answers no
 * for that file). Every other byte of the file stays (utils/cut-entry.ts); a file that does not parse is not touched.
 */

/** The bundle each of the first two runs (`<resources>/<folder>/dist/bundle.js`). */
const BUNDLES: Readonly<Record<string, string>> = { 'claude-mgr-telegram': 'mcp-telegram', 'dorothy-world': 'mcp-world' };
const NAMES = [...Object.keys(BUNDLES), 'tasmania'];

/** A settings file, and the key its servers are under: none when the file is the list itself. */
type ServersFile = { file: string; key?: string; toml?: true };

/** Every file Tars writes tool servers into, or wrote until 2.0.4, read at each call as the CLIs read them. */
function serversFiles(): ServersFile[] {
  const home = os.homedir();
  return [
    // Claude Code and the providers that run its binary. Other Claude accounts copy theirs from the first.
    { file: path.join(home, '.claude.json'), key: 'mcpServers' },
    { file: path.join(home, '.claude', 'mcp.json'), key: 'mcpServers' },
    { file: path.join(home, '.claude', 'mcp-worker.json'), key: 'mcpServers' },
    { file: path.join(home, '.gemini', 'settings.json'), key: 'mcpServers' },
    { file: agyMcpConfigPath(home), key: 'mcpServers' },
    { file: path.join(home, '.config', 'amp', 'settings.json'), key: 'amp.mcpServers' },
    { file: opencodeFile(), key: 'mcp' },
    { file: legacyOpencodeFile(), key: 'mcpServers' },
    { file: piFile(), key: 'mcpServers' },
    { file: legacyPiFile(), key: 'mcpServers' },
    { file: path.join(DATA_DIR, 'qwen-code', 'mcp-servers.json') },
    { file: KILO_MCP_RECORD() },
    { file: path.join(codexHome(), 'config.toml'), key: 'mcp_servers', toml: true },
    { file: path.join(grokHome(), 'config.toml'), key: 'mcp_servers', toml: true },
  ];
}

type Table = Record<string, unknown>;
const isTable = (value: unknown): value is Table => !!value && typeof value === 'object' && !Array.isArray(value);
const has = (table: Table, key: string) => Object.prototype.hasOwnProperty.call(table, key);

/** The program an entry runs and its arguments: opencode writes both as one list. */
function wordsOf(entry: Table): string[] {
  const words = [entry.command, entry.args].flat();
  return words.filter((word): word is string => typeof word === 'string');
}

/** What Tars ever put before the program of a server the user names: a Node, one of its launchers, or npx for a .ts. */
const RUNNERS = new Set(['node', 'node.exe', 'tars-mcp-node', 'tars-user-mcp-node', 'npx', 'npx.cmd']);

function isGone(file: string): boolean {
  try {
    fs.statSync(file);
    return false;
  } catch (err) {
    // Only what is known not to be there: a folder that may not be read says nothing of its files.
    return ['ENOENT', 'ENOTDIR'].includes((err as NodeJS.ErrnoException).code ?? '');
  }
}

/** A program named by a whole path, as either system writes it (`/…`, `C:\…`), and gone. */
const isGoneProgram = (program: string): boolean => path.win32.isAbsolute(program) && isGone(program);

/** Whether this is `tasmania` as Tars writes it, `node <program>` or `npx tsx <program>`, its program gone. */
function isDeadTasmania(entry: Table): boolean {
  const variables = entry.env ?? entry.environment;
  if (isTable(variables) && Object.keys(variables).length > 0) return false;
  const [runner, ...args] = wordsOf(entry);
  const program = args.at(-1);
  if (!program || !RUNNERS.has(runner.split(/[\\/]/).at(-1) as string)) return false;
  if (args.length > 1 && args.at(-2) !== 'tsx') return false;
  return isGoneProgram(program);
}

function isDead(name: string, entry: unknown, tasmaniaOff: boolean): boolean {
  if (!isTable(entry)) return false;
  if (name === 'tasmania') return tasmaniaOff && isDeadTasmania(entry);
  const bundle = wordsOf(entry).find(word => word.split(/[\\/]/).slice(-3).join('/') === `${BUNDLES[name]}/dist/bundle.js`);
  if (bundle === undefined) return false;
  return name === 'claude-mgr-telegram' || isGoneProgram(bundle);
}

/** The file's text without its dead servers, and their names; nothing when there is none, or when it is not sure. */
function cleaned(text: string, { file, key, toml }: ServersFile, tasmaniaOff: boolean): { text: string; gone: string[] } | 'left' | undefined {
  // The start's usual case, answered without parsing a file that can weigh megabytes.
  if (!NAMES.some(name => text.includes(name))) return undefined;
  const parse = (from: string): unknown => (toml ? parseToml(from) : JSON.parse(from));
  // Bytes that are not UTF-8 read as U+FFFD: written back, they would change.
  if (text.includes('\uFFFD') && !Buffer.from(text).equals(fs.readFileSync(file))) return 'left';
  let wanted: unknown;
  try { wanted = parse(text); } catch { return 'left'; }
  if (!isTable(wanted)) return undefined;
  const servers = key === undefined ? wanted : wanted[key];
  if (!isTable(servers)) return undefined;
  const gone = NAMES.filter(name => has(servers, name) && isDead(name, servers[name], tasmaniaOff));
  if (!gone.length) return undefined;

  let after = text;
  for (const name of gone) {
    after = toml ? withoutTomlTable(after, key as string, name) : withoutJsonMember(after, key, name);
    delete servers[name];
  }
  // Read again: the same file but for those servers, or it stays as it was.
  let got: unknown;
  try { got = parse(after); } catch { return 'left'; }
  // TOML has no empty list of servers left behind: with its last table goes the list.
  if (toml && !Object.keys(servers).length && isTable(got) && !has(got, key as string)) delete wanted[key as string];
  return isDeepStrictEqual(got, wanted) ? { text: after, gone } : 'left';
}

/** Called at each start (mcp-orchestrator.ts). Never throws; a file with nothing to take out is not written. */
export function retireDeadMcpServers(appSettings?: AppSettings): void {
  // Settings not known say nothing of the option.
  const tasmaniaOff = !!appSettings && !appSettings.tasmaniaEnabled;
  for (const at of serversFiles()) {
    const last: { result?: ReturnType<typeof cleaned> } = {};
    try {
      const outcome = updateSharedTextSync(at.file, current => {
        const result = current === undefined ? undefined : cleaned(current, at, tasmaniaOff);
        last.result = result;
        return typeof result === 'object' ? result.text : undefined;
      }, { parse: at.toml ? parseToml : JSON.parse, asIs: true });
      const { result } = last;
      if (outcome === 'written' && typeof result === 'object') console.log(`[mcp] ${result.gone.join(', ')} taken out of ${at.file}: no longer there to run`);
      else if (result !== undefined) console.warn(`[mcp] ${at.file} left as it is: ${outcome === 'busy' ? 'it kept changing' : 'a server that may no longer exist could not be taken out of it safely'}`);
    } catch (err) {
      console.warn(`[mcp] ${at.file} left as it is:`, err instanceof Error ? err.message : err);
    }
  }
}

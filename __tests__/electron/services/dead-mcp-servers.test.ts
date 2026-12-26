import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

/**
 * Three tool servers that no longer exist leave the settings of every CLI at Tars's start (2.1.3): each agent tried to
 * open them when it started, and failed.
 * - `claude-mgr-telegram` (Tars's own until 2.0.5): wherever it runs a Tars bundle, there or not;
 * - `dorothy-world` (Dorothy's, which still registers it where it is installed): only with its program gone;
 * - `tasmania`, a server of the user's that Tars registers for them: only with its option off AND its program gone.
 *
 * How it can fail, written before the code (2026-12-26):
 * 1. One of the three stays in a CLI Tars writes its servers for, Claude Code's user scope (`~/.claude.json`) first:
 *    2.0.5 asked claude's provider whether telegram was registered, which answers no for that file, so it never went.
 *    Or a CLI added later is forgotten.
 * 2. A server of the person's under one of those names, running something else, is taken out.
 * 3. tasmania goes while its option is on, or while its program is there, or when the settings are not known; or an
 *    entry named so that Tars does not write (its own variables, a package, a remote address) goes.
 * 4. Anything else in the file moves: spacing, key order, a comment, an accent, the last newline, the file's mode; or
 *    a table of a TOML file is left half there (`[mcp_servers.tasmania.env]` alone makes codex refuse its config).
 * 5. A file that cannot be read as its language is emptied or written again, or stops the others from being cleaned.
 * 6. The second start writes a file again, or a start with nothing to take out writes one.
 * 7. A path written with the other system's separators is not recognised: the same rule on macOS, Windows and Linux.
 * 8. A text that only looks like an entry (inside a multi-line string, twice the same key) is cut.
 * 9. The start of Tars does not do it, or writes one of the three again.
 * 10. dorothy-world goes while its program is there: a Dorothy installed beside Tars loses a server that works, at each
 *    start of Tars. Or it stays once that program is gone; or one Tars cannot say is gone (a relative path) goes.
 *
 * Real files in the throwaway home of the suite; no CLI is on the PATH and none is needed.
 */

vi.mock('electron', () => ({
  app: { getPath: () => os.tmpdir(), getAppPath: () => path.join(os.homedir(), 'app'), isPackaged: false, getVersion: () => '2.1.3' },
  BrowserWindow: Object.assign(vi.fn(), { getAllWindows: () => [] }),
}));
// Where a packaged Tars keeps its bundled servers, as Electron sets it: nothing is there in this home.
(process as { resourcesPath?: string }).resourcesPath = path.join(os.homedir(), 'Tars.app', 'Contents', 'Resources');

const at = (...parts: string[]) => path.join(os.homedir(), ...parts);
/** A Dorothy no longer there, in the throwaway home: a real one may be installed on the machine that runs this. */
const DOROTHY = at('Dorothy.app', 'Contents', 'Resources').split(path.sep).join('/');
const TELEGRAM = `${DOROTHY}/mcp-telegram/dist/bundle.js`;
const WORLD = `${DOROTHY}/mcp-world/dist/bundle.js`;
const GONE = '/Users/someone/tasmania/dist/index.js';
const OFF = { tasmaniaEnabled: false, tasmaniaServerPath: '' } as never;
const ON = { tasmaniaEnabled: true, tasmaniaServerPath: GONE } as never;
const DEAD = { 'claude-mgr-telegram': TELEGRAM, 'dorothy-world': WORLD, tasmania: GONE };

const write = (file: string, text: string) => { fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, text); };
const read = (file: string) => fs.readFileSync(file, 'utf-8');

type Dead = typeof import('../../../electron/services/dead-mcp-servers');
let retire: Dead['retireDeadMcpServers'];
const saved: Record<string, string | undefined> = {};
const VARS = ['PATH', 'CODEX_HOME', 'GROK_HOME', 'XDG_CONFIG_HOME', 'PI_CODING_AGENT_DIR'];

beforeEach(async () => {
  for (const name of VARS) { saved[name] = process.env[name]; delete process.env[name]; }
  process.env.PATH = at('empty-bin');
  for (const name of ['.claude.json', '.claude', '.gemini', '.codex', '.grok', '.config', '.opencode', '.pi', '.qwen', path.join('.tars', 'qwen-code'), path.join('.tars', 'kilo-mcp.json')]) {
    fs.rmSync(at(name), { recursive: true, force: true });
  }
  vi.resetModules();
  retire = (await import('../../../electron/services/dead-mcp-servers')).retireDeadMcpServers;
  // The first import of the providers is cold: seconds on a loaded machine.
}, 30_000);
afterEach(() => {
  for (const name of VARS) { if (saved[name] === undefined) delete process.env[name]; else process.env[name] = saved[name]; }
});

/** Claude Code's own file as it writes it: no newline at its end, an accent, a list on one line. */
const CLAUDE_BEFORE = `{
  "numStartups": 412,
  "tips":   { "é": [1,2, 3] },
  "mcpServers": {
    "claude-mgr-telegram": {
      "type": "stdio",
      "command": "node",
      "args": ["${TELEGRAM}"],
      "env": {}
    },
    "honcho": { "type": "http", "url": "https://mcp.example.com/{a},\\"b\\"" },
    "dorothy-world": { "type": "stdio", "command": "node", "args": ["${WORLD}"], "env": {} },
    "mine": {"command":"node","args":["/Users/someone/mine.js"]},
    "tasmania": {
      "type": "stdio",
      "command": "node",
      "args": ["${GONE}"],
      "env": {}
    }
  },
  "projects": { "/Users/someone/work": { "mcpServers": { "dorothy-world": 1 } } }
}`;
const CLAUDE_AFTER = `{
  "numStartups": 412,
  "tips":   { "é": [1,2, 3] },
  "mcpServers": {
    "honcho": { "type": "http", "url": "https://mcp.example.com/{a},\\"b\\"" },
    "mine": {"command":"node","args":["/Users/someone/mine.js"]}
  },
  "projects": { "/Users/someone/work": { "mcpServers": { "dorothy-world": 1 } } }
}`;

describe('the three servers that no longer exist', () => {
  it('1, 4. leave Claude Code\'s user scope, and every other byte of that file stays, its mode too', () => {
    write(at('.claude.json'), CLAUDE_BEFORE);
    if (process.platform !== 'win32') fs.chmodSync(at('.claude.json'), 0o600);
    retire(OFF);
    expect(read(at('.claude.json'))).toBe(CLAUDE_AFTER);
    if (process.platform !== 'win32') expect(fs.statSync(at('.claude.json')).mode & 0o777).toBe(0o600);
  });

  it('1. leave every CLI Tars writes its servers for, each through what its provider writes', async () => {
    const { getAllProviders } = await import('../../../electron/providers');
    const providers = getAllProviders();
    for (const provider of providers) {
      for (const [name, script] of Object.entries(DEAD)) await provider.registerMcpServer(name, 'node', [script]);
      await provider.registerMcpServer('mine', 'node', ['/Users/someone/mine.js']);
      for (const [name, script] of Object.entries(DEAD)) {
        // Claude's answers no for Tars's own in the user scope; nothing is there, so it answers for its file.
        expect(provider.isMcpServerRegistered(name, script), `${provider.id} ${name} is written`).toBe(true);
      }
    }
    retire(OFF);
    for (const provider of providers) {
      for (const [name, script] of Object.entries(DEAD)) expect(provider.isMcpServerRegistered(name, script), `${provider.id} ${name}`).toBe(false);
      expect(provider.isMcpServerRegistered('mine', '/Users/someone/mine.js'), `${provider.id} mine`).toBe(true);
    }
  }, 120_000);

  it('1. leave the places Tars wrote before, and the last one leaves an empty list', () => {
    const entry = JSON.stringify({ mcpServers: { 'dorothy-world': { command: 'node', args: [WORLD] } } });
    for (const file of [at('.opencode', 'config.json'), at('.pi', 'config.json'), at('.claude', 'mcp-worker.json')]) {
      write(file, entry);
      retire(OFF);
      expect(read(file), file).toBe('{"mcpServers":{}}');
    }
  });

  it('1. are looked for where the CLI reads its settings, when a variable moves them', () => {
    process.env.CODEX_HOME = at('elsewhere', 'codex');
    write(at('elsewhere', 'codex', 'config.toml'), `[mcp_servers.dorothy-world]\ncommand = "node"\nargs = ["${WORLD}"]\n`);
    retire(OFF);
    expect(read(at('elsewhere', 'codex', 'config.toml'))).toBe('');
  });
});

describe('what is the person\'s stays', () => {
  it('2. a server under one of the names, running something else', () => {
    const text = JSON.stringify({ mcpServers: {
      'claude-mgr-telegram': { command: 'node', args: ['/Users/someone/my-telegram/server.js'] },
      'dorothy-world': { command: 'python3', args: ['/Users/someone/world.py'] },
      tasmania: { type: 'http', url: 'https://tasmania.example.com' },
    } }, null, 2);
    write(at('.claude.json'), text);
    retire(OFF);
    expect(read(at('.claude.json'))).toBe(text);
  });

  it('10. dorothy-world while its program is there, in every CLI, and claude-mgr-telegram goes all the same', async () => {
    const here = at('Dorothy-here', 'Resources').split(path.sep).join('/');
    const world = `${here}/mcp-world/dist/bundle.js`;
    const telegram = `${here}/mcp-telegram/dist/bundle.js`;
    write(world, '');
    write(telegram, '');
    const { getAllProviders } = await import('../../../electron/providers');
    const providers = getAllProviders();
    for (const provider of providers) {
      await provider.registerMcpServer('dorothy-world', 'node', [world]);
      await provider.registerMcpServer('claude-mgr-telegram', 'node', [telegram]);
    }
    retire(OFF);
    for (const provider of providers) {
      expect(provider.isMcpServerRegistered('dorothy-world', world), `${provider.id} dorothy-world`).toBe(true);
      expect(provider.isMcpServerRegistered('claude-mgr-telegram', telegram), `${provider.id} claude-mgr-telegram`).toBe(false);
    }
  }, 120_000);

  it('10. dorothy-world goes at the first start after its program did, and not when Tars cannot say it did', () => {
    const world = at('Dorothy-removed', 'mcp-world', 'dist', 'bundle.js');
    const entry = (script: string) => JSON.stringify({ mcpServers: { 'dorothy-world': { command: 'node', args: [script] } } });
    write(world, '');
    write(at('.claude.json'), entry(world));
    retire(OFF);
    expect(read(at('.claude.json'))).toBe(entry(world));
    fs.rmSync(world);
    retire(OFF);
    expect(read(at('.claude.json'))).toBe('{"mcpServers":{}}');
    // Relative: where it is depends on the folder the CLI is started in.
    write(at('.claude.json'), entry('mcp-world/dist/bundle.js'));
    retire(OFF);
    expect(read(at('.claude.json'))).toBe(entry('mcp-world/dist/bundle.js'));
  });

  it('3. tasmania with its option on, its program there, or the settings not known', () => {
    const program = at('tasmania-here', 'index.js');
    write(program, '');
    const entry = (script: string) => JSON.stringify({ mcpServers: { tasmania: { command: 'node', args: [script] } } });
    for (const [settings, script] of [[ON, GONE], [undefined, GONE], [OFF, program]] as const) {
      write(at('.claude.json'), entry(script));
      retire(settings);
      expect(read(at('.claude.json')), script).toBe(entry(script));
    }
  });

  it('3. a tasmania Tars does not write: variables of its own, more arguments, a package, a program by name', () => {
    for (const entry of [
      { command: 'node', args: [GONE], env: { TOKEN: 'x' } },
      { command: 'node', args: [GONE, '--port', '4000'] },
      { command: 'npx', args: ['-y', 'tasmania-mcp'] },
      { command: '/Users/someone/bin/tasmania', args: [GONE] },
      { command: 'node', args: ['tasmania.js'] },
      { command: GONE },
    ]) {
      const text = JSON.stringify({ mcpServers: { tasmania: entry } });
      write(at('.claude.json'), text);
      retire(OFF);
      expect(read(at('.claude.json'))).toBe(text);
    }
  });

  it('3. and every form Tars gave it goes, a TypeScript program included', () => {
    const ts = '/Users/someone/tasmania/src/index.ts';
    for (const entry of [
      { command: at('.tars', 'bin', 'tars-user-mcp-node'), args: [GONE] },
      { command: at('.tars', 'bin', 'tars-mcp-node'), args: [GONE] },
      { command: 'npx', args: ['tsx', ts] },
      { command: 'C:\\Program Files\\nodejs\\node.exe', args: ['C:\\Program Files\\nodejs\\node_modules\\npm\\bin\\npx-cli.js', 'tsx', 'C:\\Users\\someone\\tasmania\\index.ts'] },
    ]) {
      write(at('.claude.json'), JSON.stringify({ mcpServers: { tasmania: entry } }));
      retire(OFF);
      expect(read(at('.claude.json')), entry.command).toBe('{"mcpServers":{}}');
    }
  });
});

describe('the rest of a TOML file (codex, grok)', () => {
  const file = () => at('.codex', 'config.toml');

  it('4. stays to the byte: comments, spacing, the tables around, and no part of the server is left', () => {
    write(file(), `# my codex
model = "gpt"   # the one I like

[mcp_servers.mine]
command = "node"
args = [ "/Users/someone/mine.js" ]
[mcp_servers.dorothy-world]
command = "node"
args = [
  "${WORLD}",
]

# my own table
[projects."/Users/someone/[old] é"]
trust_level = "trusted"

[mcp_servers."tasmania"]
command = "node"
args = ["${GONE}"]
[mcp_servers.tasmania.env]

[tui]
notice = true`);
    retire(OFF);
    expect(read(file())).toBe(`# my codex
model = "gpt"   # the one I like

[mcp_servers.mine]
command = "node"
args = [ "/Users/someone/mine.js" ]

# my own table
[projects."/Users/someone/[old] é"]
trust_level = "trusted"


[tui]
notice = true`);
  });

  it('4, 7. a file with Windows line ends keeps them, and a Windows path is recognised', () => {
    write(file(), 'model = "x"\r\n\r\n[mcp_servers.claude-mgr-telegram]\r\ncommand = "node"\r\nargs = ["C:\\\\Users\\\\someone\\\\Tars\\\\resources\\\\mcp-telegram\\\\dist\\\\bundle.js"]\r\nenv_vars = ["CLAUDE_AGENT_ID"]\r\n\r\n# mine\r\n[tui]\r\nnotice = true\r\n');
    retire(OFF);
    expect(read(file())).toBe('model = "x"\r\n\r\n\r\n# mine\r\n[tui]\r\nnotice = true\r\n');
  });

  it('4. the last table of a file with no final newline leaves the line before it whole', () => {
    write(file(), `model = "x"\n[mcp_servers.dorothy-world]\ncommand = "node"\nargs = ["${WORLD}"]`);
    retire(OFF);
    expect(read(file())).toBe('model = "x"\n');
  });

  it('8. an entry that is only text in a multi-line string is not cut', () => {
    const text = `[mcp_servers.dorothy-world]\ncommand = "node"\nargs = ["${WORLD}"]\n\n[notes]\ntext = """\n[mcp_servers.dorothy-world]\nkept\n"""\n`;
    write(file(), text);
    retire(OFF);
    // Cutting by lines would take the string's text too: the file is left whole rather than cut wrong.
    expect(read(file())).toBe(text);
  });
});

describe('a file Tars cannot read, and a second start', () => {
  it('5. is neither emptied nor written again, and the others are still cleaned', () => {
    const broken: Array<[string, string]> = [
      [at('.claude.json'), `{ "mcpServers": { "dorothy-world": { "command": "node", "args": ["${WORLD}"] }, `],
      [at('.gemini', 'settings.json'), `{ // mine\n  "mcpServers": { "dorothy-world": { "command": "node", "args": ["${WORLD}"] } } }`],
      [at('.grok', 'config.toml'), `[mcp_servers.dorothy-world]\nargs = ["${WORLD}"][tui]\n`],
      [at('.claude', 'mcp.json'), ''],
    ];
    for (const [file, text] of broken) write(file, text);
    // Not UTF-8: decoded and written back, it would change.
    const latin = Buffer.concat([Buffer.from(`{"n":"`), Buffer.from([0xe9]), Buffer.from(`","mcpServers":{"dorothy-world":{"command":"node","args":["${WORLD}"]}}}`)]);
    write(at('.pi', 'agent', 'mcp.json'), '');
    fs.writeFileSync(at('.pi', 'agent', 'mcp.json'), latin);
    fs.mkdirSync(at('.config', 'opencode', 'opencode.json'), { recursive: true });
    write(at('.codex', 'config.toml'), `[mcp_servers.dorothy-world]\ncommand = "node"\nargs = ["${WORLD}"]\n`);

    expect(() => retire(OFF)).not.toThrow();

    for (const [file, text] of broken) expect(read(file), file).toBe(text);
    expect(fs.readFileSync(at('.pi', 'agent', 'mcp.json')).equals(latin)).toBe(true);
    expect(read(at('.codex', 'config.toml'))).toBe('');
  });

  it('5. servers that are not a list of servers are left as they are', () => {
    for (const text of ['[]', 'null', '{"mcpServers":[]}', '{"mcpServers":{"dorothy-world":null,"tasmania":"x"}}', '"dorothy-world"']) {
      write(at('.claude.json'), text);
      expect(() => retire(OFF)).not.toThrow();
      expect(read(at('.claude.json'))).toBe(text);
    }
  });

  it('8. the same key twice: what is hidden behind the second is not brought back', () => {
    const text = `{"mcpServers":{"dorothy-world":{"command":"mine"},"dorothy-world":{"command":"node","args":["${WORLD}"]}}}`;
    write(at('.claude.json'), text);
    retire(OFF);
    expect(read(at('.claude.json'))).toBe(text);
  });

  it('6. nothing is written at the second start, nor where there is nothing to take out, nor made', () => {
    write(at('.claude.json'), CLAUDE_BEFORE);
    write(at('.gemini', 'settings.json'), '{"theme":"x"}');
    retire(OFF);
    const old = new Date('2026-01-01T00:00:00Z');
    const files = [at('.claude.json'), at('.gemini', 'settings.json')];
    for (const file of files) fs.utimesSync(file, old, old);
    const inodes = files.map(f => fs.statSync(f).ino);
    retire(OFF);
    expect(files.map(f => fs.statSync(f).mtimeMs)).toEqual(files.map(() => old.getTime()));
    expect(files.map(f => fs.statSync(f).ino)).toEqual(inodes);
    expect(read(at('.claude.json'))).toBe(CLAUDE_AFTER);
    for (const file of ['.codex', '.grok', '.pi', '.opencode']) expect(fs.existsSync(at(file)), file).toBe(false);
  });

  it('7. a Windows path in a JSON file is recognised on every system', () => {
    write(at('.claude.json'), JSON.stringify({ mcpServers: {
      'dorothy-world': { command: 'node', args: ['C:\\Users\\someone\\Dorothy\\resources\\mcp-world\\dist\\bundle.js'] },
      tasmania: { command: 'node', args: ['C:\\Users\\someone\\tasmania\\index.js'] },
    } }));
    retire(OFF);
    expect(read(at('.claude.json'))).toBe('{"mcpServers":{}}');
  });
});

describe('the start of Tars', () => {
  it('9. takes the three out, and writes none of them again', async () => {
    write(at('.claude.json'), CLAUDE_BEFORE);
    const { setupMcpOrchestrator } = await import('../../../electron/services/mcp-orchestrator');
    await setupMcpOrchestrator(OFF);
    const text = read(at('.claude.json'));
    expect(Object.keys(JSON.parse(text).mcpServers).filter(name => name in DEAD)).toEqual([]);
    expect(text).toContain('"mine": {"command":"node","args":["/Users/someone/mine.js"]}');
  }, 60_000);
});

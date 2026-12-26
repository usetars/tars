import { test, expect, _electron as electron } from '@playwright/test';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { launchSandboxed, recordValues, removeHome } from './fixture.mjs';
import { DEV_URL, apiPort } from './ports.mjs';

/**
 * Three tool servers that no longer exist leave the settings of the CLIs at Tars's start (2.1.3): every agent tried to
 * open `claude-mgr-telegram`, `dorothy-world` and `tasmania` when it started, and failed.
 *
 * A sandbox home holds them as they were left: the three in ~/.claude.json, which every Claude Code session loads, and
 * dorothy-world in codex's and gemini's settings; beside them a server of the person's (`honcho`), and one named
 * claude-mgr-telegram that runs something else. The app starts, twice.
 * Asserted:
 * 1. after the first start, ~/.claude.json holds none of the three, and keeps honcho, its other keys and its mode;
 * 2. codex's config.toml no longer holds dorothy-world, and keeps its other keys and tables;
 * 3. gemini's settings keep the person's own server of the same name, and no longer hold dorothy-world;
 * 4. the second start brings none back, and the person's servers are still there.
 * Every other byte kept, and nothing written at a second start: dead-mcp-servers.test.ts, on the files alone.
 * Expected red on 6ce63be4e, from its code, not run yet: 1 (the three stay), 2 and 3 (dorothy-world stays).
 * The artefact: values.json, each file before and after each start.
 */

const DOROTHY = '/Applications/Dorothy.app/Contents/Resources';
const HONCHO = { type: 'http', url: 'https://mcp.example.com' };
const DEAD = ['claude-mgr-telegram', 'dorothy-world', 'tasmania'];

test('servers that no longer exist leave every CLI at the start of Tars, and the person\'s stay', async () => {
  test.setTimeout(240_000);
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'dorothy-e2e-dead-mcp-'));
  const file = (...parts: string[]) => {
    const full = path.join(home, ...parts);
    fs.mkdirSync(path.dirname(full), { recursive: true });
    return full;
  };
  const claudeFile = file('.claude.json');
  const codexFile = file('.codex', 'config.toml');
  const geminiFile = file('.gemini', 'settings.json');
  const projects = { '/Users/someone/work': { hasTrustDialogAccepted: true } };
  fs.writeFileSync(claudeFile, JSON.stringify({
    numStartups: 412,
    projects,
    mcpServers: {
      'claude-mgr-telegram': { type: 'stdio', command: 'node', args: [`${DOROTHY}/mcp-telegram/dist/bundle.js`], env: {} },
      'dorothy-world': { type: 'stdio', command: 'node', args: [`${DOROTHY}/mcp-world/dist/bundle.js`], env: {} },
      honcho: HONCHO,
      tasmania: { type: 'stdio', command: 'node', args: [path.join(home, 'gone', 'tasmania.js')], env: {} },
    },
  }, null, 2), { mode: 0o600 });
  fs.writeFileSync(codexFile, `model = "x"\n[mcp_servers.dorothy-world]\ncommand = "node"\nargs = ["${DOROTHY}/mcp-world/dist/bundle.js"]\n\n[tui]\nnotice = true\n`);
  fs.writeFileSync(geminiFile, JSON.stringify({ mcpServers: {
    'dorothy-world': { command: 'node', args: [`${DOROTHY}/mcp-world/dist/bundle.js`] },
    'claude-mgr-telegram': { command: 'node', args: ['/Users/someone/my-telegram/server.js'] },
  } }, null, 2));
  fs.writeFileSync(file('.tars', 'agents.json'), '[]');
  fs.writeFileSync(file('.tars', 'app-settings.json'), JSON.stringify({ autoStartAgentsOnLaunch: false, ollamaBaseUrl: 'http://127.0.0.1:9', tasmaniaEnabled: false }));

  const claude = () => JSON.parse(fs.readFileSync(claudeFile, 'utf8')) as { numStartups: number; projects: Record<string, unknown>; mcpServers: Record<string, unknown> };
  const left = () => Object.keys(claude().mcpServers).filter(name => DEAD.includes(name));
  const now = () => ({ claude: Object.keys(claude().mcpServers), codex: fs.readFileSync(codexFile, 'utf8'), gemini: fs.readFileSync(geminiFile, 'utf8') });
  const seen: Record<string, unknown> = { before: now() };
  const start = async () => {
    const app = await launchSandboxed(electron, home, {
      env: { NODE_ENV: 'development', DOROTHY_DEV_URL: DEV_URL, DOROTHY_API_PORT: apiPort(32100), DOROTHY_E2E: '1' },
    });
    try {
      await app.firstWindow();
      // Off the window's first paint: given a minute, then asserted as it is.
      await expect.poll(left, { timeout: 60_000 }).toEqual([]).catch(() => { /* said by the assertions below */ });
    } finally {
      await app.close().catch(() => { /* gone */ });
    }
  };
  try {
    await start();
    const first = now();
    Object.assign(seen, { afterFirstStart: first });
    expect.soft(left()).toEqual([]);
    expect.soft(claude().mcpServers.honcho).toEqual(HONCHO);
    expect.soft(claude().numStartups).toBe(412);
    expect.soft(claude().projects).toMatchObject(projects);
    if (process.platform !== 'win32') expect.soft(fs.statSync(claudeFile).mode & 0o777).toBe(0o600);
    expect.soft(first.codex).toContain('model = "x"\n');
    expect.soft(first.codex).toContain('[tui]\nnotice = true\n');
    expect.soft(first.codex).not.toContain('dorothy-world');
    expect.soft(first.gemini).not.toContain('dorothy-world');
    expect.soft(first.gemini).toContain('/Users/someone/my-telegram/server.js');

    await start();
    const second = now();
    Object.assign(seen, { afterSecondStart: second });
    expect.soft(left()).toEqual([]);
    expect.soft(claude().mcpServers.honcho).toEqual(HONCHO);
    expect.soft(second.codex).not.toContain('dorothy-world');
    expect.soft(second.gemini).not.toContain('dorothy-world');
    expect.soft(second.gemini).toContain('/Users/someone/my-telegram/server.js');
  } finally {
    recordValues(seen);
    await removeHome(home);
  }
});

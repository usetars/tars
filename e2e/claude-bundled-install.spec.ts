import { test, expect, _electron as electron } from '@playwright/test';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { launchSandboxed, recordValues, removeHome, stepShot, writeNodeCli } from './fixture.mjs';
import { DEV_URL, apiPort } from './ports.mjs';

/**
 * An agent started on Claude Code as its installer lays it out gets the state mod, in both shapes of the install
 * (BAC-905): versions/<x.y.z> the binary itself, as up to 2.1.346 and on Linux, and, since 2.1.347 on a Mac, a link to
 * versions/bundles/<x.y.z>@<hash>/claude.app/Contents/MacOS/claude.
 *
 * Settings names ~/.local/bin/claude, the installer's link, in the sandbox's home; behind it a stand-in of claude writes
 * down the variables it was started with.
 *
 * How it can fail, written before the change:
 * 1. Tars reads no version for the bundled claude, and starts it without the mod: CLAUDE_CODE_PLUGIN_DIRS and
 *    CLAUDE_CODE_ENABLE_FUNCTION_HOOKS are missing;
 * 2. the folder handed is not there, or is not the mod;
 * 3. the plain file no longer gets it.
 * Red before the change: 1, on the bundle alone.
 * The artefact: values.json (the shape, the binary the link ends on, the variables), a screenshot.
 * Skipped on Windows, whose claude.exe is a copy and no link.
 */

const VERSION = '2.1.347';

/** ~/.local/bin/claude as the installer leaves it, on a stand-in that records its environment in `started`. */
function install(home: string, shape: 'file' | 'bundle', started: string): string {
  const versions = path.join(home, '.local', 'share', 'claude', 'versions');
  const named = path.join(versions, VERSION);
  const inside = path.join('bundles', `${VERSION}@868551ef31b5.816b379b`, 'claude.app', 'Contents', 'MacOS', 'claude');
  const binary = shape === 'bundle' ? path.join(versions, inside) : named;
  fs.mkdirSync(path.dirname(binary), { recursive: true });
  writeNodeCli(binary, [
    "const fs = require('fs');",
    `if (process.argv.includes('--version')) { console.log('${VERSION} (Claude Code)'); process.exit(0); }`,
    "const { CLAUDE_CODE_PLUGIN_DIRS: dirs = null, CLAUDE_CODE_ENABLE_FUNCTION_HOOKS: hooks = null, CLAUDE_AGENT_ID: agent = null } = process.env;",
    `if (agent) fs.writeFileSync(${JSON.stringify(started)}, JSON.stringify({ agent, dirs, hooks }));`,
    "process.stdout.write('stand-in ready\\r\\n');",
    'process.stdin.resume();',
    '',
  ].join('\n'));
  if (shape === 'bundle') fs.symlinkSync(inside, named);
  const launcher = path.join(home, '.local', 'bin', 'claude');
  fs.mkdirSync(path.dirname(launcher), { recursive: true });
  fs.symlinkSync(named, launcher);
  return launcher;
}

for (const shape of ['file', 'bundle'] as const) {
  test(`an agent on a claude installed as a ${shape} is started with the state mod`, async () => {
    test.skip(process.platform === 'win32', 'the installer makes no link on Windows: claude.exe is a copy');
    test.setTimeout(240_000);
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'dorothy-e2e-claude-install-'));
    const project = path.join(home, 'projects', 'harbor');
    const dir = path.join(home, '.tars');
    const started = path.join(home, 'started.json');
    fs.mkdirSync(project, { recursive: true });
    fs.mkdirSync(dir, { recursive: true });
    const launcher = install(home, shape, started);
    fs.writeFileSync(path.join(dir, 'agents.json'), JSON.stringify([{
      id: 'w', name: 'Harbor Writer', character: 'robot', provider: 'claude', status: 'idle', role: 'worker', permissionMode: 'bypass',
      projectPath: project, skills: [], createdAt: '2026-12-17T08:00:00.000Z', lastActivity: '2026-12-17T08:00:00.000Z',
    }], null, 2));
    fs.writeFileSync(path.join(dir, 'projects.json'), JSON.stringify([project]));
    fs.writeFileSync(path.join(dir, 'hermes-connection.json'), JSON.stringify({ mode: 'local', localPort: 9, authMode: 'token' }));
    fs.writeFileSync(path.join(dir, 'app-settings.json'), JSON.stringify({ autoStartAgentsOnLaunch: false, ollamaBaseUrl: 'http://127.0.0.1:9', cliPaths: { claude: launcher } }));

    const app = await launchSandboxed(electron, home, {
      env: { NODE_ENV: 'development', DOROTHY_DEV_URL: DEV_URL, DOROTHY_API_PORT: apiPort(shape === 'file' ? 31675 : 31676), DOROTHY_E2E: '1' },
    });
    try {
      const page = await app.firstWindow();
      await page.goto(`${DEV_URL}/`, { waitUntil: 'domcontentloaded' });
      await page.waitForFunction(() => !!window.electronAPI);
      await page.evaluate(() => window.electronAPI!.agent!.start({ id: 'w', prompt: '' } as never));
      await expect.poll(() => fs.existsSync(started), { timeout: 60_000 }).toBe(true);
      const got = JSON.parse(fs.readFileSync(started, 'utf8')) as { agent: string; dirs: string | null; hooks: string | null };
      recordValues({ shape, binary: path.relative(fs.realpathSync(home), fs.realpathSync(launcher)), got });
      await stepShot(page, `started-${shape}`);
      expect(got).toMatchObject({ agent: 'w', hooks: '1' });
      const mod = (got.dirs ?? '').split(path.delimiter).find((d) => path.basename(d) === 'tars-state');
      expect(mod, 'the mod is handed').toBeTruthy();
      expect(fs.existsSync(path.join(mod!, 'hooks', 'register.ts'))).toBe(true);
    } finally {
      await app.close();
      await removeHome(home);
    }
  });
}

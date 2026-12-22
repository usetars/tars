import { describe, it, expect } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { launchSandboxed } from '../e2e/fixture.mjs';

/**
 * The e2e suite starts the app only through launchSandboxed.
 *
 * HOME never moved Electron's profile. Launched with HOME alone, every e2e run
 * until 2026-09-16 opened ~/Library/Application Support/tars, which on a
 * case-insensitive disk is the installed Tars's own profile, while that app was
 * running. launchSandboxed in e2e/fixture.mjs moves the profile and then asks the
 * running app where its folders landed, so it cannot be fooled by a flag that
 * stopped working; what it cannot do is catch a spec that never calls it. This
 * does: a direct `.launch(` anywhere in e2e/ is a spec reaching past the sandbox.
 */

const E2E = path.join(__dirname, '..', 'e2e');

/** Every script under e2e/, however deep, except what Playwright generates. */
function e2eSources(): string[] {
  return (fs.readdirSync(E2E, { recursive: true }) as string[])
    .filter(name => /\.(ts|mts|js|mjs|cjs)$/.test(name))
    .filter(name => !name.split(path.sep).some(part => part === 'report' || part === '__screenshots__'));
}

describe('e2e launches of the app', () => {
  it('reads real spec files, so an empty scan cannot pass for a clean one', () => {
    expect(e2eSources()).toEqual(expect.arrayContaining(['fixture.mjs', 'surfaces.spec.ts', 'chat-rooms.spec.ts']));
  });

  it('go through launchSandboxed, and nothing launches Electron directly', () => {
    const direct: string[] = [];
    for (const name of e2eSources()) {
      if (name === 'fixture.mjs') continue;
      fs.readFileSync(path.join(E2E, name), 'utf-8').split('\n').forEach((line, index) => {
        if (/\.launch\(/.test(line)) direct.push(`e2e/${name}:${index + 1}: ${line.trim()}`);
      });
    }
    expect(direct, 'launch the app with launchSandboxed from e2e/fixture.mjs').toEqual([]);
  });

  it('with the one launch in fixture.mjs moving the profile out of the real home', () => {
    const fixture = fs.readFileSync(path.join(E2E, 'fixture.mjs'), 'utf-8');
    expect(fixture.match(/\.launch\(/g)).toHaveLength(1);
    expect(fixture).toContain('`--user-data-dir=${path.join(sandboxHome, ');
    expect(fixture).toContain('CFFIXED_USER_HOME: sandboxHome');
  });
});

/**
 * No launch of the suite reaches the account's keychain (the owner's Mac, 2026-12-14: password windows all over the
 * screen). Measured on Electron 44.10.0 with a library in front of its SecItem calls, 2026-12-16: a start makes none,
 * and the first safeStorage call (services/lessons-key.ts) makes eight, two of them SecItemAdd, which in a sandbox
 * moved by CFFIXED_USER_HOME finds no keychain to write to, and macOS asks on the screen. With --use-mock-keychain,
 * none, and safeStorage still seals and unseals.
 *
 * How it fails: the launch does not hand Chromium the switch; a spec's own options drop it; or it comes before the
 * app's folder, the first argument Electron reads as the app to run.
 */
describe('the app the suite starts, and the keychain', () => {
  async function launchedWith(options: Record<string, unknown>): Promise<string[]> {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'e2e-keychain-'));
    let args: string[] = [];
    const recorder = { launch: async (given: { args: string[] }) => { args = given.args; throw new Error('recorded'); } };
    try {
      await expect(launchSandboxed(recorder as never, home, options)).rejects.toThrow('recorded');
    } finally {
      fs.rmSync(home, { recursive: true, force: true });
    }
    return args;
  }

  it('is told to keep to a mock keychain, after the app it runs', async () => {
    const args = await launchedWith({});
    expect(args[0]).toBe('.');
    expect(args).toContain('--use-mock-keychain');
  });

  it('is told so whatever the spec asks of the launch, a packed app included', async () => {
    expect(await launchedWith({ args: ['--mine'], env: { DOROTHY_E2E: '1' } })).toContain('--use-mock-keychain');
    expect(await launchedWith({ executablePath: '/nowhere/Tars' })).toContain('--use-mock-keychain');
  });
});

/**
 * The scripts that start the app go through it too (QA's note on #214).
 * scripts/readme-shots.mjs photographs the app for the README, and launched it
 * with HOME alone: every run opened the installed Tars's profile, the same way
 * the e2e suite did until 2026-09-16.
 *
 * How it fails: a script under scripts/ calls `.launch(` itself, so the
 * profile lands in the real ~/Library/Application Support/tars and no folder
 * check runs; or the scan reads no script and passes for a clean one.
 */
describe('the scripts that start the app', () => {
  const SCRIPTS = path.join(__dirname, '..', 'scripts');
  const sources = () => (fs.readdirSync(SCRIPTS, { recursive: true }) as string[])
    .filter(name => /\.(ts|mts|js|mjs|cjs)$/.test(name));

  it('reads real scripts, readme-shots.mjs among them', () => {
    expect(sources()).toContain('readme-shots.mjs');
  });

  it('launch Electron only through launchSandboxed', () => {
    const direct: string[] = [];
    for (const name of sources()) {
      fs.readFileSync(path.join(SCRIPTS, name), 'utf-8').split('\n').forEach((line, index) => {
        if (/\.launch\(/.test(line)) direct.push(`scripts/${name}:${index + 1}: ${line.trim()}`);
      });
    }
    expect(direct, 'launch the app with launchSandboxed from e2e/fixture.mjs').toEqual([]);
    expect(fs.readFileSync(path.join(SCRIPTS, 'readme-shots.mjs'), 'utf-8')).toMatch(/launchSandboxed\(electron, /);
  });
});

describe('the renderer server the e2e suite starts', () => {
  const config = fs.readFileSync(path.join(__dirname, '..', 'playwright.config.ts'), 'utf-8');
  const command = config.match(/command: `(npx next dev [^`]*)`/)?.[1];

  it('is found in the config, so a moved command cannot pass for a bound one', () => {
    expect(command).toBeDefined();
  });

  it('listens on the loopback only', () => {
    // The runner's HOME reaches it, and so does the session reader under
    // src/app/api, which reads ~/.claude/projects from that HOME.
    expect(command).toMatch(/(?:-H|--hostname)[ =]127\.0\.0\.1(?![\d.])/);
  });
});

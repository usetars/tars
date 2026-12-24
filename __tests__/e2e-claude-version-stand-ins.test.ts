import { describe, it, expect, beforeEach } from 'vitest';
import { spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { answerVersions, launchSandboxed, writeNodeCli } from '../e2e/fixture.mjs';

/**
 * Tars asks an agent's script `--version` before its first launch when the place it is in says no version (BAC-919),
 * and most specs' stand-ins of claude know nothing of it: each would be started once more as an agent's session, and
 * hold its launch 3 s. launchSandboxed, which every spec goes through, has them answer (answerVersions).
 *
 * How it fails, written before the code (2026-12-24):
 * 1. A stand-in of claude, an agent's own or the one Settings names, does not answer, or goes on into its session.
 * 2. It answers a version that is handed the state mod (2.1.289 or later), and the spec's agents change path.
 * 3. Started as an agent's CLI, it no longer does what it did, whatever its arguments.
 * 4. One that has an answer of its own, another CLI's stand-in, a shell script (a live spec's, which starts the real
 *    claude), a program, or a file outside the sandbox is changed.
 * 5. A second launch on the same home adds the answer again.
 * 6. npm's shim on Windows names a script with no `#!` line, which is left without an answer.
 * 7. launchSandboxed starts the app before its stand-ins answer, or never has them answer.
 * 8. A spec about a claude that says no version cannot refuse the answer, or its word reaches Electron's own options.
 */

let home: string;
beforeEach(() => {
  home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'version-stand-ins-')));
  fs.mkdirSync(path.join(home, '.tars'));
});
const SESSION = "console.log('a session, ' + process.argv.slice(2).join(' '));\n";
const seed = (agents: Array<Record<string, unknown>>, cliPaths: Record<string, string> = {}) => {
  fs.writeFileSync(path.join(home, '.tars', 'agents.json'), JSON.stringify(agents));
  fs.writeFileSync(path.join(home, '.tars', 'app-settings.json'), JSON.stringify({ cliPaths }));
};
const run = (script: string, ...args: string[]) => spawnSync(process.execPath, [script, ...args], { encoding: 'utf8' }).stdout;
const script = (name: string) => path.join(home, `${name}.cjs`);

describe('the stand-ins of claude a sandbox starts', () => {
  it('1, 2, 3, 5. each answers its version, once, and is itself otherwise', () => {
    const own = writeNodeCli(script('own'), SESSION);
    const named = writeNodeCli(script('named'), SESSION);
    seed([{ id: 'a', provider: 'claude', cliPath: own }, { id: 'b', cliPath: own }, { id: 'c', provider: 'openrouter' }], { claude: named });
    answerVersions(home);
    const once = fs.readFileSync(script('own'), 'utf8');
    answerVersions(home);
    expect(fs.readFileSync(script('own'), 'utf8')).toBe(once);
    for (const name of ['own', 'named']) {
      expect(run(script(name), '--version')).toBe('2.1.288 (Claude Code)\n');
      expect(run(script(name), '--resume', 'x')).toBe('a session, --resume x\n');
      expect(run(script(name), '-p', '--version')).toBe('a session, -p --version\n');
    }
  });

  it('4. leaves every other file as it is', () => {
    const outside = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'version-outside-')), 'claude.cjs');
    const files: Record<string, string> = {
      [script('answers')]: `#!${process.execPath}\nif (process.argv[2] === '--version') console.log('2.1.300 (Claude Code)');\n`,
      [script('codex')]: `#!${process.execPath}\n${SESSION}`,
      [path.join(home, 'real.sh')]: '#!/bin/sh\nexec /opt/claude "$@"\n',
      [path.join(home, 'program')]: '\x7fELF a program, node\n',
      [outside]: `#!${process.execPath}\n${SESSION}`,
    };
    for (const [file, text] of Object.entries(files)) fs.writeFileSync(file, text, { mode: 0o755 });
    seed(Object.keys(files).map((cliPath, i) => ({ id: String(i), provider: cliPath.endsWith('codex.cjs') ? 'codex' : 'claude', cliPath }))
      .concat({ id: 'gone', provider: 'claude', cliPath: path.join(home, 'gone') }));
    answerVersions(home);
    for (const [file, text] of Object.entries(files)) expect(fs.readFileSync(file, 'utf8'), file).toBe(text);
  });

  it('6. the script behind npm\'s shim answers, with no first line of its own', () => {
    const shim = path.join(home, 'claude.cmd');
    fs.writeFileSync(script('behind'), SESSION);
    fs.writeFileSync(shim, `endLocal & goto #_undefined_# 2>NUL || title %COMSPEC% & "%_prog%"  "%dp0%\\behind.cjs" %*\r\n`);
    seed([{ id: 'a', provider: 'claude', cliPath: shim }]);
    answerVersions(home);
    expect(run(script('behind'), '--version')).toBe('2.1.288 (Claude Code)\n');
    expect(run(script('behind'), '--resume', 'x')).toBe('a session, --resume x\n');
  });

  it('7. they answer by the time the app is started', async () => {
    seed([{ id: 'a', provider: 'claude', cliPath: writeNodeCli(script('own'), SESSION) }]);
    let said = '';
    const recorder = { launch: async () => { said = run(script('own'), '--version'); throw new Error('recorded'); } };
    await expect(launchSandboxed(recorder as never, home)).rejects.toThrow('recorded');
    expect(said).toBe('2.1.288 (Claude Code)\n');
  });

  it('8. claudeSaysVersion: false leaves them as the spec wrote them', async () => {
    seed([{ id: 'a', provider: 'claude', cliPath: writeNodeCli(script('own'), SESSION) }]);
    const written = fs.readFileSync(script('own'), 'utf8');
    let handed: object = {};
    const recorder = { launch: async (options: object) => { handed = options; throw new Error('recorded'); } };
    await expect(launchSandboxed(recorder as never, home, { claudeSaysVersion: false })).rejects.toThrow('recorded');
    expect(fs.readFileSync(script('own'), 'utf8')).toBe(written);
    expect(handed).not.toHaveProperty('claudeSaysVersion');
  });

  it('a home with no agents yet, or a file that is no JSON, is left to the spec', () => {
    expect(() => answerVersions(home)).not.toThrow();
    fs.writeFileSync(path.join(home, '.tars', 'agents.json'), 'not JSON');
    expect(() => answerVersions(home)).not.toThrow();
  });
});

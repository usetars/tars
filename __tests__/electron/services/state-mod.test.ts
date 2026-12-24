/**
 * The state mod (mods/tars-state/, electron/services/state-mod.ts): Claude
 * Code reports an agent's state to Tars from inside the CLI, in place of the
 * four shell hooks' status posts and of #283's caffeinate rule (JeanBrasse's go of
 * 2026-10-05, ETUDE-MODS-CLAUDE-CODE.md step 1).
 *
 * Measured on claude 2.1.289 (mods-study/, 2026-10-04 and 05): a module loaded
 * through CLAUDE_CODE_PLUGIN_DIRS sees `classic.SessionStart`,
 * `classic.UserPromptSubmit` and `classic.Stop` with the shell hooks' own
 * inputs, and the shell hooks still run when it calls `next`.
 *
 * How it fails, written before the code (2026-10-05):
 * 1. The mod is loaded into a claude that predates the measured API, or into
 *    a CLI that is not claude, or a version Tars cannot read is taken as new
 *    enough: the API is early access, and an old engine could refuse the
 *    plugin or read it otherwise.
 * 2. A CLAUDE_CODE_PLUGIN_DIRS the user set is replaced rather than extended.
 * 3. The folder does not exist (a build without it) and is handed anyway.
 * 4. A session is taken for a mod session when its registration came from
 *    the shell hook, or after another session took the agent: the shell
 *    hooks would then be ignored with nothing to replace them.
 * 5. A heartbeat is kept for a session that is not the mod's, or read for
 *    another agent.
 * 6. A launch reads the version of another claude than the one it runs: the
 *    one Settings names comes first, then the launch's PATH, and a link is
 *    followed to the native installer's versions/<x.y.z>.
 * 7. (BAC-905, 2026-12-17) versions/<x.y.z> is itself a link, as 2.1.347 is on
 *    a Mac, to bundles/<x.y.z>@<hash>/claude.app/Contents/MacOS/claude: the
 *    version read as unknown, and no agent got the mod. It is read whichever
 *    of the three Settings names (the launcher, the version, the bundle), as
 *    the version it is (an old one still gets no mod), and a claude.app that
 *    is not the installer's is still unknown.
 *
 * And for a claude whose place says no version (BAC-919, 2026-12-24): started by a script of the user's, or installed
 * by pnpm, bun, volta, asdf, or npm without -g. It got no mod, so its permission questions stayed in its terminal.
 * Its launcher is asked `--version` before the launch. How that fails, written before the code:
 * 8. The launcher is not asked, or its answer does not reach the launch: no mod, as before.
 * 9. One that hangs holds the launch past 3 s, twice when the launch asks twice (a shell, then the CLI in its place),
 *     holds everything else Tars does meanwhile, or is left running.
 * 10. One that prints no version, fails, or prints another program's version gets the mod.
 * 11. One under 2.1.289 gets it.
 * 12. The agent's own CLI path is not the one read: Settings' is asked, or its version taken, in its place; or an
 *     agent's path that does not start falls back to another claude than the one the launch names.
 * 13. Two agents started together on one launcher ask it twice, or the second goes without waiting for the answer.
 * 14. A failure is kept as an answer, and a launcher that works again is not asked; or an answer is kept once the file
 *     has changed.
 * 15. Two launchers that are links to one program (volta's) take each other's answer.
 * 16. The launcher is run otherwise than the launch runs it: through a shell, on another PATH, in another folder; or
 *     with what names an agent to Tars (its id, its name, its tokens, under whatever name a CLI is handed them), so
 *     that a launcher which starts claude whatever it is asked posts as that agent.
 * 17. A folder that is gone counts as a launcher that failed.
 * 18. A claude whose place says its version is run all the same.
 * 19. Windows: a .cmd is started as a file, which Node refuses, and nothing is read; or a script no launch can start
 *     there is run.
 * And after the second reading (2026-12-24):
 * 20. One launcher answers by its folder (asdf's `.tool-versions`, volta's `package.json`): the answer it gave in one
 *     is taken for another, so an agent gets the mod with a claude too old for it, or every agent goes without it
 *     because the launcher failed where the first one works.
 * 21. An npm package of another name that starts claude is read as claude, its own version taken for claude's, and
 *     never asked. On Windows too.
 * And for a launcher slower than the 3 s a launch waits (2026-12-24): its agents never had the mod before Tars started
 * again. The question goes on once the launch has left, 8 s at most, for the next one:
 * 22. The answer that comes after the launch has left is lost, or the next launch asks again beside the question that
 *     still runs.
 * 23. One launcher is run twice at a time, for agents that start together in several folders; or the second folder is
 *     never asked, or gets the first one's answer; or one whose output stays open once it has ended holds the others.
 * 24. Tars closes while a launcher is still asked: it is left running, or one that waited its turn is started.
 * The launches themselves are in core/state-mod-launch.test.ts.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import {
  MOD_MIN_CLAUDE, askClaudeVersion, stateModEnv, launchedClaudeVersion, versionAtLeast, noteModSession, modRunsSession, noteModBeat, modBeatFor, resetStateMod,
} from '../../../electron/services/state-mod';
import { cannotPlantPosixInstall } from '../../setup/posix-install-layout';
import { CMD_SHIM_NODE } from './cli-updater-windows-fakes';

let dir: string;
beforeEach(() => {
  resetStateMod();
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tars-state-mod-'));
});

describe('which launches get the mod', () => {
  it('1. compares versions as numbers, not strings', () => {
    expect(versionAtLeast('2.1.289', MOD_MIN_CLAUDE)).toBe(true);
    expect(versionAtLeast('2.1.300', '2.1.289')).toBe(true);
    expect(versionAtLeast('2.10.0', '2.9.999')).toBe(true);
    expect(versionAtLeast('2.1.288', '2.1.289')).toBe(false);
    expect(versionAtLeast('1.9.999', '2.1.289')).toBe(false);
    expect(versionAtLeast('2.1.289-beta', '2.1.289')).toBe(false);
    expect(versionAtLeast('', '2.1.289')).toBe(false);
  });

  it('1. a claude at the measured version or newer gets the folder and the switch', () => {
    expect(stateModEnv({ binaryName: 'claude', version: '2.1.289', dir, base: {} })).toEqual({
      CLAUDE_CODE_PLUGIN_DIRS: dir,
      CLAUDE_CODE_ENABLE_FUNCTION_HOOKS: '1',
    });
  });

  it('1. an older claude, a version nobody could read, or another CLI gets nothing', () => {
    expect(stateModEnv({ binaryName: 'claude', version: '2.1.288', dir, base: {} })).toEqual({});
    expect(stateModEnv({ binaryName: 'claude', version: null, dir, base: {} })).toEqual({});
    expect(stateModEnv({ binaryName: 'codex', version: '2.1.289', dir, base: {} })).toEqual({});
  });

  it('2. extends the folders the user named, after theirs', () => {
    const env = stateModEnv({ binaryName: 'claude', version: '2.1.300', dir, base: { CLAUDE_CODE_PLUGIN_DIRS: '/Users/x/mods' } });
    expect(env.CLAUDE_CODE_PLUGIN_DIRS).toBe(`/Users/x/mods${path.delimiter}${dir}`);
  });

  it('3. hands nothing when the folder is not there', () => {
    expect(stateModEnv({ binaryName: 'claude', version: '2.1.300', dir: path.join(dir, 'gone'), base: {} })).toEqual({});
  });
});

describe('which sessions run the mod', () => {
  const S1 = '11111111-1111-4111-8111-111111111111';
  const S2 = '22222222-2222-4222-8222-222222222222';

  it('4. only the session the mod registered, for its own agent', () => {
    noteModSession('a1', S1, 1000);
    expect(modRunsSession('a1', S1)).toBe(true);
    expect(modRunsSession('a1', S2)).toBe(false);
    expect(modRunsSession('a2', S1)).toBe(false);
    expect(modRunsSession('a1', undefined)).toBe(false);
  });

  it('4. a new session of the same agent replaces the old one', () => {
    noteModSession('a1', S1, 1000);
    noteModSession('a1', S2, 2000);
    expect(modRunsSession('a1', S1)).toBe(false);
    expect(modRunsSession('a1', S2)).toBe(true);
  });

  it('5. a heartbeat is kept for the mod session only, and read for its agent only', () => {
    noteModSession('a1', S1, 1000);
    expect(noteModBeat('a1', S2, 'Bash', 5000)).toBe(false);
    expect(noteModBeat('a2', S1, 'Bash', 5000)).toBe(false);
    expect(modBeatFor('a1')).toEqual({ sessionId: S1, at: 1000, tool: null });
    expect(noteModBeat('a1', S1, 'mcp__claude-mgr-orchestrator__wait_for_agent', 6000)).toBe(true);
    expect(modBeatFor('a1')).toEqual({ sessionId: S1, at: 6000, tool: 'mcp__claude-mgr-orchestrator__wait_for_agent' });
    expect(modBeatFor('a2')).toBeUndefined();
  });
});

describe('the claude a launch runs (6)', () => {
  /**
   * A native install as the installer lays it out on macOS and Linux: ~/.local/share/claude/versions/<v>, linked from
   * bin/claude. Windows has no such link (posix-install-layout.ts): claude.exe is a copy there, read by
   * cli-updater-windows.ts and held by cli-updater-windows.test.ts.
   */
  function nativeInstall(version: string, name = 'claude'): string {
    const versions = path.join(dir, `share-${version}`, 'claude', 'versions');
    fs.mkdirSync(versions, { recursive: true });
    fs.writeFileSync(path.join(versions, version), '#!/bin/sh\n', { mode: 0o755 });
    const bin = path.join(dir, `bin-${version}`);
    fs.mkdirSync(bin, { recursive: true });
    fs.symlinkSync(path.join(versions, version), path.join(bin, name));
    return bin;
  }

  it.skipIf(cannotPlantPosixInstall())('reads the version of the claude on the launch\'s PATH', () => {
    const bin = nativeInstall('2.1.300');
    expect(launchedClaudeVersion({ settingsPath: undefined, envPath: `/nowhere${path.delimiter}${bin}`, cwd: dir })).toBe('2.1.300');
  });

  it.skipIf(cannotPlantPosixInstall())('reads the one Settings names before the one on PATH', () => {
    const old = nativeInstall('2.1.200');
    const named = path.join(nativeInstall('2.1.301'), 'claude');
    expect(launchedClaudeVersion({ settingsPath: named, envPath: old, cwd: dir })).toBe('2.1.301');
  });

  /** The same install since 2.1.347 on a Mac: versions/<v> is a relative link to the app's binary in versions/bundles. */
  function bundledInstall(version: string): { bin: string; named: string; binary: string } {
    const bin = nativeInstall(version);
    const named = fs.readlinkSync(path.join(bin, 'claude'));
    const inside = path.join('bundles', `${version}@868551ef31b5.816b379b`, 'claude.app', 'Contents', 'MacOS', 'claude');
    const binary = path.join(path.dirname(named), inside);
    fs.mkdirSync(path.dirname(binary), { recursive: true });
    fs.renameSync(named, binary);
    fs.symlinkSync(inside, named);
    return { bin, named, binary };
  }

  it.skipIf(cannotPlantPosixInstall())('7. reads the version of a claude whose versions/<x.y.z> is a link into bundles', () => {
    const { bin, named, binary } = bundledInstall('2.1.347');
    expect(launchedClaudeVersion({ settingsPath: undefined, envPath: bin, cwd: dir })).toBe('2.1.347');
    expect(launchedClaudeVersion({ settingsPath: path.join(bin, 'claude'), envPath: '', cwd: dir })).toBe('2.1.347');
    expect(launchedClaudeVersion({ settingsPath: named, envPath: '', cwd: dir })).toBe('2.1.347');
    expect(launchedClaudeVersion({ settingsPath: binary, envPath: '', cwd: dir })).toBe('2.1.347');
    expect(launchedClaudeVersion({ settingsPath: undefined, envPath: bundledInstall('2.1.200').bin, cwd: dir })).toBe('2.1.200');
  });

  it('7. does not take another claude.app for the installer\'s', () => {
    const other = path.join(dir, 'Applications', '2.1.347@x', 'claude.app', 'Contents', 'MacOS');
    fs.mkdirSync(other, { recursive: true });
    fs.writeFileSync(path.join(other, 'claude'), '#!/bin/sh\n', { mode: 0o755 });
    expect(launchedClaudeVersion({ settingsPath: path.join(other, 'claude'), envPath: '', cwd: dir })).toBeNull();
  });

  it('is null when no claude is found, or when it is not an install whose version can be read', () => {
    expect(launchedClaudeVersion({ settingsPath: undefined, envPath: '/nowhere', cwd: dir })).toBeNull();
    const plain = path.join(dir, 'plain');
    fs.mkdirSync(plain);
    fs.writeFileSync(path.join(plain, 'claude'), '#!/bin/sh\n', { mode: 0o755 });
    expect(launchedClaudeVersion({ settingsPath: undefined, envPath: plain, cwd: dir })).toBeNull();
  });
});

describe.skipIf(cannotPlantPosixInstall())('a claude whose place says no version is asked (BAC-919)', { timeout: 30_000 }, () => {
  /** A launcher of the user's: a script that notes each run in <file>.asked, then does `body`. */
  function launcher(name: string, body: string): string {
    const file = path.join(dir, name, 'claude');
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, `#!/bin/sh\necho "$*" >> "$0.asked"\n${body}\n`, { mode: 0o755 });
    return file;
  }
  const says = (version: string) => `echo '${version} (Claude Code)'`;
  const runs = (file: string) => (fs.existsSync(`${file}.asked`) ? fs.readFileSync(`${file}.asked`, 'utf8').trim().split('\n') : []);
  const ask = (file: string, cwd = dir) => askClaudeVersion({ cliPath: file, settingsPath: undefined, envPath: process.env.PATH ?? '', cwd });
  const read = (file: string, cwd = dir) => launchedClaudeVersion({ cliPath: file, settingsPath: undefined, envPath: process.env.PATH ?? '', cwd });
  const alive = (pid: number) => { try { process.kill(pid, 0); return true; } catch { return false; } };

  it('8. a script: unknown until it is asked, then its version, and the mod', async () => {
    const file = launcher('script', says('2.1.312'));
    expect(read(file)).toBeNull();
    await ask(file);
    expect(read(file)).toBe('2.1.312');
    expect(stateModEnv({ binaryName: 'claude', version: read(file), dir, base: {} })).toHaveProperty('CLAUDE_CODE_PLUGIN_DIRS', dir);
    expect(runs(file)).toEqual(['--version']);
  });

  it('8. the one Settings names, and the one on the PATH', async () => {
    const named = launcher('named', says('2.1.313'));
    await askClaudeVersion({ settingsPath: named, envPath: '/nowhere', cwd: dir });
    expect(launchedClaudeVersion({ settingsPath: named, envPath: '/nowhere', cwd: dir })).toBe('2.1.313');
    const envPath = path.dirname(launcher('on-path', says('2.1.314')));
    await askClaudeVersion({ settingsPath: undefined, envPath: `/nowhere${path.delimiter}${envPath}${path.delimiter}/bin`, cwd: dir });
    expect(launchedClaudeVersion({ settingsPath: undefined, envPath, cwd: dir })).toBe('2.1.314');
  });

  it('8. a version said after another line', async () => {
    const file = launcher('talks', `echo 'loading the project tools'\n${says('2.1.315')}`);
    await ask(file);
    expect(read(file)).toBe('2.1.315');
  });

  it('9. one that hangs: the launch goes on at 3 s, all it asks included, Tars works meanwhile, and it is ended', async () => {
    // It ignores the first signal: a launch that waited for its end, rather than for its time, would find it gone.
    const file = launcher('hangs', `echo $$ > "$0.pid"\ntrap '' TERM\nsleep 60`);
    let ticks = 0;
    const clock = setInterval(() => { ticks += 1; }, 50);
    const from = Date.now();
    await ask(file);
    clearInterval(clock);
    const pid = Number(fs.readFileSync(`${file}.pid`, 'utf8'));
    expect(alive(pid), 'the launch waited for the end of its launcher').toBe(true);
    expect(Date.now() - from).toBeGreaterThanOrEqual(2_900);
    expect(ticks, 'nothing else ran while the launcher was asked').toBeGreaterThan(10);
    expect(read(file)).toBeNull();
    const again = Date.now();
    await ask(file);
    expect(Date.now() - again, 'the same launch waited its 3 s twice').toBeLessThan(1_000);
    expect(runs(file)).toHaveLength(1);
    await expect.poll(() => alive(pid), { timeout: 12_000 }).toBe(false);
  });

  it.each([
    ['nothing', 'exit 0'],
    ['a sentence', 'echo "Hello from my script"'],
    ['the version of another program', 'echo v22.14.0'],
    ['a version alone, which names no program', 'echo 2.1.312'],
    ['its version, and fails', `${says('2.1.312')}\nexit 3`],
    ['its version as an error', `${says('2.1.312')} >&2`],
  ])('10. one that answers %s gives none', async (_what, body) => {
    const file = launcher('mute', body);
    await ask(file);
    expect(read(file)).toBeNull();
    expect(runs(file)).toHaveLength(1);
  });

  it('11. one under the first version measured, and a pre-release of it, get no mod', async () => {
    for (const version of ['2.1.288', '2.1.289-beta.1']) {
      const file = launcher(`old-${version}`, says(version));
      await ask(file);
      expect(read(file)).toBe(version);
      expect(stateModEnv({ binaryName: 'claude', version: read(file), dir, base: {} })).toEqual({});
    }
  });

  it('12. the agent\'s own path is asked and read, never Settings\'', async () => {
    const own = launcher('own', says('2.1.288'));
    const settings = launcher('settings', says('2.1.320'));
    const which = { cliPath: own, settingsPath: settings, envPath: '/nowhere' };
    await askClaudeVersion({ ...which, cwd: dir });
    expect(launchedClaudeVersion({ ...which, cwd: dir })).toBe('2.1.288');
    expect(runs(settings)).toEqual([]);
  });

  it('12. an agent\'s path that does not start is not replaced by another claude', async () => {
    const settings = launcher('settings', says('2.1.320'));
    const which = { cliPath: path.join(dir, 'gone', 'claude'), settingsPath: settings, envPath: path.dirname(settings) };
    await askClaudeVersion({ ...which, cwd: dir });
    expect(launchedClaudeVersion({ ...which, cwd: dir })).toBeNull();
    expect(runs(settings)).toEqual([]);
  });

  it('13. two launches together ask once, and both have the answer', async () => {
    const file = launcher('shared', `sleep 0.5\n${says('2.1.312')}`);
    const seen = await Promise.all([ask(file).then(() => read(file)), ask(file).then(() => read(file))]);
    expect(seen).toEqual(['2.1.312', '2.1.312']);
    expect(runs(file)).toHaveLength(1);
  });

  it('14. one that failed is asked again at the next launch, and its answer is kept', async () => {
    // The tool it goes through is not there yet, then is.
    const file = launcher('not-yet', `[ -f "$0.ready" ] || exit 1\n${says('2.1.312')}`);
    await ask(file);
    expect(read(file)).toBeNull();
    fs.writeFileSync(`${file}.ready`, '');
    await ask(file);
    expect(read(file)).toBe('2.1.312');
    await ask(file);
    expect(runs(file)).toHaveLength(2);
  });

  it('14. a file that changed is asked again, and its old answer is not read meanwhile', async () => {
    const file = launcher('updated', says('2.1.312'));
    await ask(file);
    await ask(file);
    expect(runs(file)).toHaveLength(1);
    launcher('updated', says('2.1.288'));
    fs.utimesSync(file, new Date(), new Date(Date.now() + 60_000));
    expect(read(file)).toBeNull();
    await ask(file);
    expect(read(file)).toBe('2.1.288');
    expect(runs(file)).toHaveLength(2);
  });

  it('15. two links to one program each keep their own answer', async () => {
    const shim = path.join(dir, 'shim');
    fs.writeFileSync(shim, `#!/bin/sh\ncase "$0" in */new/claude) ${says('2.1.312')};; *) ${says('2.1.200')};; esac\n`, { mode: 0o755 });
    const [fresh, old] = ['new', 'old'].map((name) => {
      fs.mkdirSync(path.join(dir, name));
      fs.symlinkSync(shim, path.join(dir, name, 'claude'));
      return path.join(dir, name, 'claude');
    });
    await ask(fresh);
    await ask(old);
    expect([read(fresh), read(old)]).toEqual(['2.1.312', '2.1.200']);
  });

  it('16. it is run as a file, on the launch\'s PATH, in the agent\'s folder, with nothing that names an agent to Tars', async () => {
    const named = {
      CLAUDE_AGENT_ID: 'someone', CLAUDE_AGENT_NAME: 'Someone', CLAUDE_PROJECT_PATH: '/a/project', CLAUDE_SKILLS: 'one,two',
      CLAUDE_MGR_API_TOKEN: 'a-token', CLAUDE_MGR_API_TOKEN_FILE: '/a/file', CLAUDE_PID: '1', CLAUDECODE: '1',
      // An agent on a model server: its terminal's token, and the same one where its CLI reads it.
      TARS_ENDPOINT_TOKEN: 'a-model-token', ANTHROPIC_AUTH_TOKEN: 'a-model-token', OPENCODE_CONFIG_CONTENT: '{"apiKey":"a-model-token"}',
    };
    const before = Object.fromEntries(Object.keys(named).map(k => [k, process.env[k]]));
    Object.assign(process.env, named);
    try {
      // A name a shell would cut in three, and act on.
      const file = launcher(`a b; touch planted`, `env > "$0.env"\npwd -P > "$0.cwd"\n${says('2.1.312')}`);
      const project = path.join(dir, 'project');
      fs.mkdirSync(project);
      const envPath = `/tars-of-the-launch${path.delimiter}/usr/bin${path.delimiter}/bin`;
      await askClaudeVersion({ cliPath: file, settingsPath: undefined, envPath, cwd: project });
      expect(read(file, project)).toBe('2.1.312');
      const env = fs.readFileSync(`${file}.env`, 'utf8').split('\n');
      expect(env).toContain(`PATH=${envPath}`);
      expect(env.filter(line => Object.keys(named).some(k => line.startsWith(`${k}=`)))).toEqual([]);
      expect(env.filter(line => line.includes('a-model-token'))).toEqual([]);
      expect(fs.readFileSync(`${file}.cwd`, 'utf8').trim()).toBe(fs.realpathSync(project));
      expect(fs.readdirSync(project)).toEqual([]);
    } finally {
      for (const [k, v] of Object.entries(before)) if (v === undefined) delete process.env[k]; else process.env[k] = v;
    }
  });

  it('17. a folder that is gone is no failure of the launcher', async () => {
    const file = launcher('homeless', says('2.1.312'));
    const gone = path.join(dir, 'gone');
    await ask(file, gone);
    // The launch runs in the home then, and reads what was said there.
    expect(read(file, gone)).toBe('2.1.312');
    expect(read(file, os.homedir())).toBe('2.1.312');
  });

  it('18. a claude in its installer\'s place is never run', async () => {
    const versions = path.join(dir, 'share', 'claude', 'versions');
    fs.mkdirSync(versions, { recursive: true });
    const binary = path.join(versions, '2.1.300');
    fs.writeFileSync(binary, `#!/bin/sh\necho run >> "$0.asked"\n${says('9.9.9')}\n`, { mode: 0o755 });
    fs.symlinkSync(binary, path.join(dir, 'claude'));
    await ask(path.join(dir, 'claude'));
    expect(read(path.join(dir, 'claude'))).toBe('2.1.300');
    // $0 is the path it was started under, the link's.
    expect([runs(path.join(dir, 'claude')), runs(binary)]).toEqual([[], []]);
  });

  it.each([['the first', 0], ['the other', 1]])('20. a launcher that answers by its folder is asked in each, %s one first', async (_which, first) => {
    const folders = ['fresh', 'pinned', 'unset'].map((name) => {
      fs.mkdirSync(path.join(dir, name));
      return path.join(dir, name);
    });
    const file = launcher('by-folder', `case "$PWD" in */fresh) ${says('2.1.312')};; */pinned) ${says('2.1.200')};; *) exit 126;; esac`);
    for (const folder of first ? [...folders].reverse() : folders) await ask(file, folder);
    expect(folders.map(folder => read(file, folder))).toEqual(['2.1.312', '2.1.200', null]);
    for (const folder of folders) await ask(file, folder);
    // The one it failed in, and that one alone, is asked again.
    expect(runs(file)).toHaveLength(4);
  });

  it('22. one slower than the launch waits: that launch goes without, the answer comes, and the next one has it', async () => {
    const file = launcher('slow', `sleep 5\n${says('2.1.312')}`);
    const from = Date.now();
    await ask(file);
    expect(Date.now() - from).toBeLessThan(4_500);
    expect(read(file)).toBeNull();
    await ask(file);
    await expect.poll(() => read(file), { timeout: 10_000 }).toBe('2.1.312');
    await ask(file);
    expect(runs(file)).toHaveLength(1);
  });

  it('23. asked for two folders at once, it runs once at a time, and each has its own answer', async () => {
    const [fresh, pinned] = ['fresh', 'pinned'].map((name) => {
      fs.mkdirSync(path.join(dir, name));
      return path.join(dir, name);
    });
    const file = launcher('one-by-one', `mkdir "$0.busy" || echo 'two at once' >> "$0.overlap"\nsleep 0.5\nrmdir "$0.busy"\ncase "$PWD" in */pinned) ${says('2.1.200')};; *) ${says('2.1.312')};; esac`);
    await Promise.all([ask(file, fresh), ask(file, pinned)]);
    expect([read(file, fresh), read(file, pinned)]).toEqual(['2.1.312', '2.1.200']);
    expect(fs.existsSync(`${file}.overlap`)).toBe(false);
    expect(runs(file)).toHaveLength(2);
  });

  it('23. one whose output stays open once it has ended does not hold the question of another folder', async () => {
    const other = path.join(dir, 'other');
    fs.mkdirSync(other);
    // The first run leaves a program of its own group with its output, as a tool that starts its server does.
    const leaves = `const server = require('child_process').spawn('sleep', ['60'], { detached: true, stdio: 'inherit' }); server.unref(); require('fs').writeFileSync('$0.server', String(server.pid))`;
    const file = launcher('leaves-a-server', `[ -f "$0.server" ] || '${process.execPath}' -e "${leaves}"\n${says('2.1.312')}`);
    try {
      await ask(file);
      await ask(file, other);
      await expect.poll(() => read(file, other), { timeout: 15_000 }).toBe('2.1.312');
    } finally {
      process.kill(Number(fs.readFileSync(`${file}.server`, 'utf8')));
    }
  });

  it('24. Tars closes while one is still asked: it is ended, and the one that waited its turn is not started', async () => {
    const other = path.join(dir, 'other');
    fs.mkdirSync(other);
    const file = launcher('at-the-quit', `echo $$ > "$0.pid"\nexec sleep 60`);
    // Modules of their own: a quit begun is never undone.
    vi.resetModules();
    const mod = await import('../../../electron/services/state-mod');
    const { beginQuit } = await import('../../../electron/core/quit-state');
    const { endVersionProbes } = await import('../../../electron/core/version-probe');
    await Promise.all([dir, other].map(cwd => mod.askClaudeVersion({ cliPath: file, settingsPath: undefined, envPath: process.env.PATH ?? '', cwd })));
    const pid = Number(fs.readFileSync(`${file}.pid`, 'utf8'));
    expect(alive(pid), 'the question ended with the launch').toBe(true);
    // As the quit's first pass does (main.ts).
    beginQuit();
    await endVersionProbes();
    await expect.poll(() => alive(pid), { timeout: 5_000 }).toBe(false);
    await new Promise(resolve => setTimeout(resolve, 500));
    expect(runs(file)).toHaveLength(1);
  });

  /** `npm install -g <pkg>`: the package and its manifest, and the link npm makes to its program. */
  function npmGlobal(pkg: string, version: string, body: string): string {
    const root = path.join(dir, 'npm', 'lib', 'node_modules', ...pkg.split('/'));
    fs.mkdirSync(path.join(dir, 'npm', 'bin'), { recursive: true });
    fs.mkdirSync(root, { recursive: true });
    fs.writeFileSync(path.join(root, 'package.json'), JSON.stringify({ name: pkg, version }));
    fs.writeFileSync(path.join(root, 'cli.sh'), `#!/bin/sh\necho "$*" >> "$0.asked"\n${body}\n`, { mode: 0o755 });
    const link = path.join(dir, 'npm', 'bin', 'claude');
    fs.symlinkSync(path.join(root, 'cli.sh'), link);
    return link;
  }

  it.each([
    ['an older claude', '2.1.200', says('2.1.200')],
    ['a newer claude', '2.1.312', says('2.1.312')],
    ['nothing', null, 'exit 1'],
  ])('21. an npm package of another name is asked, and it starts %s', async (_what, version, body) => {
    const file = npmGlobal('claude-with-notes', '3.0.0', body);
    expect(read(file)).toBeNull();
    await ask(file);
    expect(read(file)).toBe(version);
    expect(runs(file)).toEqual(['--version']);
  });

  it('21. claude\'s own npm package says its version, and is not run', async () => {
    const file = npmGlobal('@anthropic-ai/claude-code', '2.1.305', says('9.9.9'));
    await ask(file);
    expect(read(file)).toBe('2.1.305');
    expect(runs(file)).toEqual([]);
  });
});

// Windows alone looks a command up through PATHEXT and reads a .cmd: resolveCliBinary's own cases run everywhere.
describe.skipIf(process.platform !== 'win32')('a claude whose place says no version, on Windows (19)', { timeout: 30_000 }, () => {
  it('a .cmd over a node script is read through to node, and its version reaches the launch', async () => {
    fs.writeFileSync(path.join(dir, 'mine.js'), "require('fs').appendFileSync(__filename + '.asked', process.argv.slice(2) + '\\n'); console.log('2.1.312 (Claude Code)');");
    const file = path.join(dir, 'claude.cmd');
    fs.writeFileSync(file, CMD_SHIM_NODE('mine.js'));
    const which = { cliPath: file, settingsPath: undefined, envPath: process.env.PATH ?? '' };
    await askClaudeVersion({ ...which, cwd: dir });
    expect(launchedClaudeVersion({ ...which, cwd: dir })).toBe('2.1.312');
    expect(fs.readFileSync(path.join(dir, 'mine.js.asked'), 'utf8').trim()).toBe('--version');
  });

  it.each([
    ['claude-with-notes', '3.0.0', '2.1.200', '2.1.200'],
    ['@anthropic-ai/claude-code', '2.1.305', '9.9.9', '2.1.305'],
  ])('21. %s, an npm package at %s whose program answers %s, is read as %s', async (pkg, version, answers, read) => {
    const root = path.join(dir, 'node_modules', ...pkg.split('/'));
    fs.mkdirSync(root, { recursive: true });
    fs.writeFileSync(path.join(root, 'package.json'), JSON.stringify({ name: pkg, version }));
    fs.writeFileSync(path.join(root, 'cli.js'), `console.log('${answers} (Claude Code)');`);
    const file = path.join(dir, 'claude.cmd');
    fs.writeFileSync(file, CMD_SHIM_NODE(path.win32.join('node_modules', ...pkg.split('/'), 'cli.js')));
    const which = { cliPath: file, settingsPath: undefined, envPath: process.env.PATH ?? '', cwd: dir };
    await askClaudeVersion(which);
    expect(launchedClaudeVersion(which)).toBe(read);
  });

  it('a batch file no launch can start is not run', async () => {
    const file = path.join(dir, 'claude.cmd');
    fs.writeFileSync(file, `@echo off\r\necho run>"${path.join(dir, 'ran')}"\r\necho 2.1.312 (Claude Code)\r\n`);
    const which = { cliPath: file, settingsPath: undefined, envPath: process.env.PATH ?? '' };
    await askClaudeVersion({ ...which, cwd: dir });
    expect(launchedClaudeVersion({ ...which, cwd: dir })).toBeNull();
    expect(fs.existsSync(path.join(dir, 'ran'))).toBe(false);
  });
});

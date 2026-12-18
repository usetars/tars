import { describe, it, expect } from 'vitest';

import { toLaunch, LaunchError, LINUX_ARGUMENT_MAX, POSIX_ARGUMENTS_MAX, type PosixLaunch } from '../../../electron/platform/launch';

/**
 * A command too long for macOS or Linux to start. B1 of 18/12: past ARG_MAX, node-pty's spawn failed with a bare
 * "posix_spawnp failed." (E2BIG), and the local API answered a 500 with nothing in it, where Windows already said
 * its own limit (windows-command-line.ts, a LaunchError the API answers as a 400 with its message).
 *
 * How it fails, written before the code (2026-12-18):
 *  L1. linux: the `-c` argument past MAX_ARG_STRLEN (131072 bytes, its NUL included) still gives a launch, which
 *      execve refuses with E2BIG.
 *  L2. darwin: the arguments and the environment together past ARG_MAX (1048576 bytes) still give a launch.
 *  L3. The length is counted in characters, not bytes: a prompt of accented letters under the limit in characters
 *      and over it in bytes passes.
 *  L4. The environment is not counted on darwin: a command that fits alone, with a large environment, passes.
 *  L5. The refusal is not a LaunchError 'command-line', or its message does not say, in plain words, that the start
 *      command is too long and what to do (start the agent, then send the task).
 *  L6. A command that fits is changed: refused, or launched differently than before.
 */

const env = { PATH: '/usr/bin:/bin', HOME: '/home/sam' };
const refusal = (command: string, platform: NodeJS.Platform, e = env): LaunchError | null => {
  try {
    toLaunch(command, '/home/sam/project', e, platform);
    return null;
  } catch (err) {
    if (err instanceof LaunchError) return err;
    throw err;
  }
};
/** The `-c` argument's length in bytes for a command: `cd '<dir>' && exec <cmd>` and its NUL. */
const argBytes = (command: string) => Buffer.byteLength(`cd '/home/sam/project' && exec ${command}`) + 1;

describe('a command too long for the system', () => {
  it('L1. linux refuses one argument past 131072 bytes, and starts one at the limit', () => {
    expect(LINUX_ARGUMENT_MAX).toBe(131072);
    const fits = `codex '${'x'.repeat(LINUX_ARGUMENT_MAX - argBytes("codex ''"))}'`;
    expect(argBytes(fits)).toBe(LINUX_ARGUMENT_MAX);
    expect(refusal(fits, 'linux')).toBeNull();
    expect(refusal(`codex '${'x'.repeat(LINUX_ARGUMENT_MAX)}'`, 'linux')?.code).toBe('command-line');
  });

  it('L2. darwin refuses past ARG_MAX, and starts what linux refuses under it', () => {
    expect(POSIX_ARGUMENTS_MAX).toBe(1048576);
    expect(refusal(`codex '${'x'.repeat(200_000)}'`, 'darwin')).toBeNull();
    expect(refusal(`codex '${'x'.repeat(2_600_000)}'`, 'darwin')?.code).toBe('command-line');
  });

  it('L3. bytes, not characters', () => {
    const accents = `codex '${'é'.repeat(70_000)}'`;
    expect(accents.length).toBeLessThan(LINUX_ARGUMENT_MAX);
    expect(refusal(accents, 'linux')?.code).toBe('command-line');
  });

  it('L4. the environment counts on darwin', () => {
    const command = `codex '${'x'.repeat(600_000)}'`;
    expect(refusal(command, 'darwin')).toBeNull();
    expect(refusal(command, 'darwin', { ...env, BIG: 'y'.repeat(600_000) })?.code).toBe('command-line');
  });

  it('L5. says it in plain words, with what to do', () => {
    const err = refusal(`codex '${'x'.repeat(2_600_000)}'`, 'darwin');
    expect(err).toBeInstanceOf(LaunchError);
    expect(err!.message).toMatch(/too long/);
    expect(err!.message).toMatch(/start the agent first, then send it the task/i);
    expect(err!.message).not.toMatch(/[\u2013\u2014]/);
  });

  it('L6. a command that fits launches as before', () => {
    const start = toLaunch("'/usr/local/bin/codex' 'hello'", "/home/sam/it's", env, 'linux') as PosixLaunch;
    expect(start).toEqual({
      platform: 'posix', shell: '/bin/bash',
      args: ['-l', '-c', "cd '/home/sam/it'\\''s' && exec '/usr/local/bin/codex' 'hello'"],
      typedLine: "cd '/home/sam/it'\\''s' && '/usr/local/bin/codex' 'hello'",
      cwd: "/home/sam/it's", env,
    });
  });
});

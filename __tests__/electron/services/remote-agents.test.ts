import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { spawnSync } from 'child_process';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('electron', () => ({ app: { isPackaged: false, getAppPath: () => process.cwd() } }));

import {
  endRemoteSession, prepareRemoteProject, sweepPrepFiles, tunnelAdmits, PREP_DIR,
  readRemoteTranscript, checkRemoteTranscript, refreshRemoteTranscript, sampleRemoteTranscripts, remoteTerminal, forgetPrepFile,
} from '../../../electron/services/remote-agents';
import { clearRemoteTranscriptCache, peekRemoteTranscript, remoteTranscriptKey } from '../../../electron/services/remote-transcript';
import { remoteHosts } from '../../../electron/services/remote-hosts';
import { remoteProjectKey } from '../../../electron/core/remote-launch';

/**
 * What runs ssh for an agent on a remote host (services/remote-agents.ts), after the Audit's gate of #600 (FIX FIRST at
 * dfccd9fc3). Written before the fixes.
 *
 * How it fails:
 * 1. (M1, L4) Ending an agent's session on its host fails (the host unreachable, ssh refused) and nothing says so: a
 *    stop reads "stopped" while the CLI goes on there. The end must say whether the host said it ended, and if not,
 *    why, in ssh's own words.
 * 2. (M1) The end reads the agent's place as it is now, so a session on a former host is never reached: it must take
 *    the place to end, whatever the agent's is now.
 * 3. A place on a host the owner removed: the end must say there is no such host any more, not pass for done.
 * 4. (L2, I-a, I-d) The stop's ssh joins the owner's ControlMaster, trusts an unknown host key, or runs the owner's
 *    RemoteCommand.
 * 5. (I-e) A file that prepares a host, left by a Tars that died between writing it and its terminal's start (it holds
 *    a token that died with that Tars), stays in ~/.tars-private for good: Tars's start must remove them.
 * 6. (the gate's must-fix) The tunnel's listener admits a call with no token, with the shared token, with Tars's own
 *    pass, or with the token of an agent on this computer: on every route, /api/health and /api/local-file included,
 *    only an agent placed on a host passes, by its own token. (The short re-read at f239aa7bd) And each host has a
 *    listener of its own: an agent placed on another host does not pass this one.
 * 7. (step 3 of part B) The project's folder on the host is not prepared before the launch: a project that is not a
 *    git repository or has no commit is sent to ssh anyway; a network origin is sent as a bundle instead of being
 *    cloned by the host; a local origin or no origin is handed to the host as a clone; an origin with credentials in
 *    its URL leaves this computer; no bundle of the local repository reaches ssh's stdin, or a bundle is sent again
 *    when the host already has the repository; ssh's own failure is not said.
 * 8. (step 5) The readers of an agent's transcript on its host: a failed or timed-out ssh is taken for an empty or a
 *    present transcript; a tail read is not kept for the watch passes, or outlives its time; the folder asked for is
 *    not Claude Code's name for the agent's folder; or a launch does not put the state mod's files on the host.
 */

let bin: string;
let log: string;
const pathBefore = process.env.PATH;

/** An ssh stand-in on PATH: its arguments one a line, its exit code FAKE_SSH_EXIT, its words on stderr. */
beforeEach(() => {
  bin = fs.mkdtempSync(path.join(os.tmpdir(), 'remote-agents-bin-'));
  log = path.join(bin, 'ssh.args');
  fs.writeFileSync(path.join(bin, 'ssh'), [
    '#!/bin/sh',
    `printf '%s\\n' "$@" >> '${log}'`,
    `echo --- >> '${log}'`,
    'for a in "$@"; do last="$a"; done',
    'code="${FAKE_SSH_EXIT:-0}"',
    '[ -z "${FAKE_SSH_SLEEP:-}" ] || sleep "$FAKE_SSH_SLEEP"',
    `case "$last" in`,
    `  'sh -s') cat > '${log}.stdin'; printf '%s\\n' "\${FAKE_SSH_OUT:-TARS_PROJECT=missing}" ;;`,
    `  *"'project'"*"'bundle'"*) cat > '${log}.stdin' ;;`,
    `  *"'has-transcript'"*) code="\${FAKE_SSH_HAS:-$code}" ;;`,
    `  *"'transcript'"*) printf '%s' "\${FAKE_SSH_TRANSCRIPT:-}" ;;`,
    'esac',
    '[ "$code" = 0 ] || echo "ssh: connect to host buildbox port 22: Connection refused" >&2',
    'exit "$code"',
    '',
  ].join('\n'), { mode: 0o755 });
  process.env.PATH = `${bin}:${pathBefore}`;
  remoteHosts().set({ id: 'build-1', name: 'Build host', sshTarget: 'buildbox', workRoot: '/home/agent/work' });
});
afterEach(() => {
  process.env.PATH = pathBefore;
  delete process.env.FAKE_SSH_EXIT;
  delete process.env.FAKE_SSH_OUT;
  delete process.env.FAKE_SSH_HAS;
  delete process.env.FAKE_SSH_TRANSCRIPT;
  delete process.env.FAKE_SSH_SLEEP;
  clearRemoteTranscriptCache();
  remoteHosts().remove('build-1');
  fs.rmSync(bin, { recursive: true, force: true });
});

const place = { hostId: 'build-1', folder: '/home/agent/work/p' };

describe('ending an agent session on a host', () => {
  it("1, 4. says it ended when the host said so, on an ssh that takes nothing of the owner's multiplexing", async () => {
    expect(await endRemoteSession({ id: 'agent-1', remote: place })).toEqual({ ended: true, host: 'Build host' });
    const args = fs.readFileSync(log, 'utf8').split('\n');
    expect(args).toEqual(expect.arrayContaining(['ControlMaster=no', 'ControlPath=none', 'StrictHostKeyChecking=yes', 'RemoteCommand=none', '--', 'buildbox']));
    expect(args.join('\n')).toMatch(/tars-remote 'stop' 'agent-1'/);
  });

  it("1. says it did not, and why, in ssh's own words", async () => {
    process.env.FAKE_SSH_EXIT = '255';
    const r = await endRemoteSession({ id: 'agent-1', remote: place });
    expect(r).toMatchObject({ ended: false, host: 'Build host' });
    expect(r.ended === false && r.why).toMatch(/Connection refused/);
  });

  it('2. ends the place it is given, the former one, not the agent\'s current one', async () => {
    remoteHosts().set({ id: 'build-2', name: 'Other host', sshTarget: 'otherbox', workRoot: '/w' });
    try {
      expect(await endRemoteSession({ id: 'agent-1', remote: { hostId: 'build-2', folder: '/w/p' } })).toEqual({ ended: true, host: 'Other host' });
      expect(fs.readFileSync(log, 'utf8').split('\n')).toContain('otherbox');
    } finally {
      remoteHosts().remove('build-2');
    }
  });

  it('3. a host the owner removed: not ended, and why', async () => {
    const r = await endRemoteSession({ id: 'agent-1', remote: { hostId: 'gone', folder: '/x/p' } });
    expect(r).toMatchObject({ ended: false });
    expect(r.ended === false && r.why).toMatch(/no longer one of the owner's hosts/);
  });
});

describe("Tars's start", () => {
  it('5. removes the files that prepare a host a Tars that died left behind', () => {
    fs.mkdirSync(PREP_DIR(), { recursive: true, mode: 0o700 });
    for (const name of ['a-1.sh', 'b-2.sh']) fs.writeFileSync(path.join(PREP_DIR(), name), "export CLAUDE_MGR_API_TOKEN='dead'\n", { mode: 0o600 });
    expect(sweepPrepFiles()).toBe(2);
    expect(fs.readdirSync(PREP_DIR())).toEqual([]);
    expect(sweepPrepFiles()).toBe(0);
  });
});

describe("the tunnel's listener", () => {
  const remoteAgent = { id: 'r1', remote: place };
  const localAgent = { id: 'l1', remote: undefined };
  const agentOf = (id: string) => [remoteAgent, localAgent].find((a) => a.id === id);

  it('6. admits only an agent placed on the listener\'s own host, by its own token', () => {
    expect(tunnelAdmits({ ok: true, agentId: 'r1', terminal: true }, agentOf, 'build-1')).toBe(true);
    expect(tunnelAdmits({ ok: true, agentId: 'r1', terminal: true }, agentOf, 'build-2')).toBe(false); // another host's listener
    expect(tunnelAdmits({ ok: true, agentId: 'l1', terminal: true }, agentOf, 'build-1')).toBe(false);
    expect(tunnelAdmits({ ok: true, agentId: 'gone', terminal: true }, agentOf, 'build-1')).toBe(false);
    expect(tunnelAdmits({ ok: true }, agentOf, 'build-1')).toBe(false); // the shared token
    expect(tunnelAdmits({ ok: true, internal: true }, agentOf, 'build-1')).toBe(false); // Tars's own pass
    expect(tunnelAdmits({ ok: false, status: 401, error: 'Unauthorized' }, agentOf, 'build-1')).toBe(false); // no token
  });
});

describe("the agent's transcript on its host (step 5)", () => {
  const uuid = 'aaaa1111-0000-4000-8000-00000000a001';
  const agent = { id: 'agent-1', remote: place, currentSessionId: uuid };
  const key = remoteTranscriptKey('agent-1', uuid);

  it('8. reads the tail on the host, in Claude Code\'s own folder for the agent\'s folder, and keeps it', async () => {
    process.env.FAKE_SSH_TRANSCRIPT = '{"type":"user"}\n';
    expect(await readRemoteTranscript(agent)).toBe('{"type":"user"}\n');
    expect(peekRemoteTranscript(key)).toBe('{"type":"user"}\n');
    const args = fs.readFileSync(log, 'utf8');
    expect(args).toMatch(new RegExp(`tars-remote 'transcript' 'agent-1' '-home-agent-work-p' '${uuid}'`));
    expect(args).toContain('StrictHostKeyChecking=yes');
    expect(args).toContain('ControlMaster=no');
  });

  it('8. a failed ssh leaves no tail, and a timeout is not an empty transcript', async () => {
    process.env.FAKE_SSH_EXIT = '255';
    expect(await readRemoteTranscript(agent)).toBeUndefined();
    expect(peekRemoteTranscript(key)).toBeUndefined();
    delete process.env.FAKE_SSH_EXIT;
    process.env.FAKE_SSH_SLEEP = '2';
    const started = Date.now();
    expect(await readRemoteTranscript(agent, { timeout: 100 })).toBeUndefined();
    expect(Date.now() - started).toBeLessThan(1500);
    expect(peekRemoteTranscript(key)).toBeUndefined();
  });

  it('8. a local agent, one without a session or a place, or on a host the owner removed: no ssh is made', async () => {
    expect(await readRemoteTranscript({ id: 'agent-1', currentSessionId: uuid })).toBeUndefined();
    expect(await readRemoteTranscript({ id: 'agent-1', remote: place })).toBeUndefined();
    expect(await readRemoteTranscript({ id: 'agent-1', remote: { hostId: 'gone', folder: '/home/agent/work/p' }, currentSessionId: uuid })).toBeUndefined();
    expect(fs.existsSync(log)).toBe(false);
  });

  it('8. has-transcript answers the host: true only when the host exits 0, false for a missing transcript or a failed ssh', async () => {
    expect(await checkRemoteTranscript(agent, uuid)).toBe(true);
    process.env.FAKE_SSH_HAS = '1';
    expect(await checkRemoteTranscript(agent, uuid)).toBe(false);
    delete process.env.FAKE_SSH_HAS;
    process.env.FAKE_SSH_EXIT = '255';
    expect(await checkRemoteTranscript(agent, uuid)).toBe(false);
    const args = fs.readFileSync(log, 'utf8');
    expect(args).toMatch(new RegExp(`tars-remote 'has-transcript' 'agent-1' '-home-agent-work-p' '${uuid}'`));
  });

  it('8. refresh reads the host again and replaces the tail; sampling reads each remote agent once and skips the rest', async () => {
    process.env.FAKE_SSH_TRANSCRIPT = 'first\n';
    expect(await refreshRemoteTranscript(agent)).toBe('first\n');
    process.env.FAKE_SSH_TRANSCRIPT = 'second\n';
    expect(await refreshRemoteTranscript(agent)).toBe('second\n');
    expect(peekRemoteTranscript(key)).toBe('second\n');
    fs.rmSync(log, { force: true });
    const other = { id: 'agent-2', remote: place, currentSessionId: 'bbbb1111-0000-4000-8000-00000000a002' };
    const count = await sampleRemoteTranscripts([agent, other, { id: 'local-1', currentSessionId: uuid }, { id: 'remote-nosession', remote: place }]);
    expect(count).toBe(2);
    const calls = fs.readFileSync(log, 'utf8').split('---\n').filter(Boolean);
    expect(calls).toHaveLength(2);
  });

  it('8. a launch puts the state mod\'s three files on the host', () => {
    const host = remoteHosts().get('build-1')!;
    const t = remoteTerminal({ host, agentId: 'agent-1', folder: '/home/agent/work/project-a', ports: [41001], apiPort: 31415 }, 'claude', { PATH: '/usr/bin', HOME: '/home/agent' });
    try {
      const prep = fs.readFileSync(t.prepFile, 'utf8');
      for (const file of ['mods/tars-state/.claude-plugin/plugin.json', 'mods/tars-state/hooks/hooks.json', 'mods/tars-state/hooks/register.ts']) {
        expect(prep, file).toContain(`"$R/${file}.tars-new"`);
      }
    } finally {
      forgetPrepFile(t.prepFile);
    }
  });
});

/** git in a test project, with an author of its own: the sandbox and the VM have none. */
function gitIn(cwd: string, args: string[]): string {
  const r = spawnSync('git', ['-C', cwd, ...args], {
    encoding: 'utf8',
    env: {
      ...process.env, GIT_CONFIG_NOSYSTEM: '1', GIT_TERMINAL_PROMPT: '0',
      GIT_AUTHOR_NAME: 'Tars test', GIT_AUTHOR_EMAIL: 'test@example.invalid',
      GIT_COMMITTER_NAME: 'Tars test', GIT_COMMITTER_EMAIL: 'test@example.invalid',
    },
  });
  if (r.status !== 0) throw new Error(`git ${args.join(' ')}: ${r.stderr}`);
  return r.stdout.trim();
}

/** A project on this computer, git initialised, with a first commit when asked. */
function project(dir: string, commit: boolean): string {
  fs.mkdirSync(dir, { recursive: true });
  gitIn(dir, ['init', '-q', '-b', 'main']);
  if (commit) {
    fs.writeFileSync(path.join(dir, 'README.md'), 'project-a\n');
    gitIn(dir, ['add', 'README.md']);
    gitIn(dir, ['commit', '-q', '-m', 'first']);
  }
  return dir;
}

describe("the project's folder on a host (step 3)", () => {
  const host = () => remoteHosts().get('build-1')!;
  const ask = (projectPath: string) => prepareRemoteProject({ host: host(), agentId: 'agent-1', folder: '/home/agent/work/project-a', projectPath, who: 'Remote One' });

  it('7. a project that is not a git repository, or has no commit, is refused with why and no ssh is made', async () => {
    const plain = path.join(bin, 'plain');
    fs.mkdirSync(plain, { recursive: true });
    const notGit = await ask(plain);
    expect(notGit).toMatchObject({ ok: false, code: 'remote_not_git' });
    expect(notGit.ok === false && notGit.error).toMatch(/not a git repository/);
    const noCommit = await ask(project(path.join(bin, 'empty-repo'), false));
    expect(noCommit).toMatchObject({ ok: false, code: 'remote_no_commit' });
    expect(noCommit.ok === false && noCommit.error).toMatch(/no commit/);
    expect(fs.existsSync(log)).toBe(false);
  });

  it("7. a network origin: the host clones it with its own credentials, and the wrapper gets the key, folder, branch and URL", async () => {
    const dir = project(path.join(bin, 'net'), true);
    gitIn(dir, ['remote', 'add', 'origin', 'https://github.com/acme/a.git']);
    const r = await ask(dir);
    expect(r).toEqual({ ok: true, key: remoteProjectKey('https://github.com/acme/a.git'), branch: 'tars/agent-1', source: 'origin' });
    const script = fs.readFileSync(`${log}.stdin`, 'utf8');
    expect(script).toContain('base64 -d > "$R/bin/tars-remote.tars-new"');
    expect(script).toContain(`"$HOME"/.tars-remote/bin/tars-remote 'project' '${remoteProjectKey('https://github.com/acme/a.git')}' '/home/agent/work/project-a' 'tars/agent-1' 'origin' 'https://github.com/acme/a.git'`);
    expect(fs.readFileSync(log, 'utf8')).toContain('sh -s');
    expect(fs.readFileSync(log, 'utf8')).not.toContain("'bundle'");
  });

  it("7. no origin: the local repository goes as a git bundle over ssh's stdin, once, and not again when the host has it", async () => {
    const dir = project(path.join(bin, 'local'), true);
    const r = await ask(dir);
    expect(r).toEqual({ ok: true, key: remoteProjectKey(dir), branch: 'tars/agent-1', source: 'bundle' });
    const calls = fs.readFileSync(log, 'utf8').split('---\n').filter(Boolean);
    expect(calls).toHaveLength(2);
    expect(calls[0]).toContain('sh -s');
    expect(calls[1]).toContain(`tars-remote 'project' '${remoteProjectKey(dir)}' '/home/agent/work/project-a' 'tars/agent-1' 'bundle'`);
    const bundle = fs.readFileSync(`${log}.stdin`);
    const file = path.join(bin, 'seen.bundle');
    fs.writeFileSync(file, bundle);
    const heads = spawnSync('git', ['bundle', 'list-heads', file], { encoding: 'utf8' });
    expect(heads.status, heads.stderr).toBe(0);
    expect(heads.stdout).toMatch(/refs\/heads\/main/);
    // The repository is already on the host: the probe runs the worktree step there, and no bundle is streamed.
    fs.rmSync(log, { force: true });
    fs.rmSync(`${log}.stdin`, { force: true });
    process.env.FAKE_SSH_OUT = 'TARS_PROJECT=present';
    const again = await ask(dir);
    expect(again).toMatchObject({ ok: true, source: 'bundle' });
    const one = fs.readFileSync(log, 'utf8').split('---\n').filter(Boolean);
    expect(one).toHaveLength(1);
    expect(one[0]).toContain('sh -s');
    expect(fs.readFileSync(`${log}.stdin`, 'utf8')).toContain(`'bundle'`);
  });

  it("7. an origin with credentials in its URL never leaves this computer; ssh's own failure is said", async () => {
    const dir = project(path.join(bin, 'cred'), true);
    gitIn(dir, ['remote', 'add', 'origin', 'https://me:secret@github.com/acme/a.git']);
    const refused = await ask(dir);
    expect(refused).toMatchObject({ ok: false, code: 'remote_origin' });
    expect(refused.ok === false && refused.error).toMatch(/credentials/);
    expect(fs.existsSync(log)).toBe(false);
    gitIn(dir, ['remote', 'set-url', 'origin', 'https://github.com/acme/a.git']);
    process.env.FAKE_SSH_EXIT = '255';
    const failed = await ask(dir);
    expect(failed).toMatchObject({ ok: false, code: 'remote_project_failed' });
    expect(failed.ok === false && failed.error).toMatch(/Connection refused/);
  });
});

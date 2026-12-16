import { describe, it, expect } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { spawnSync } from 'node:child_process';

/**
 * scripts/sandbox.sh starts the test build beside the real Tars (the plan's
 * point 13, 19/10: a test copy must never pass for the maintainer's Tars; on
 * 18/10 two Uncaught Exception boxes from the QA's copy looked like his Tars
 * looping). `npm run electron:pack` builds it as "Tars Sandbox"
 * (e2e/sandbox-build.packed.spec.ts reads and launches that build).
 *
 * How it fails, written before the code:
 *  S1. With no app named, it looks for release/mac-arm64/Tars.app, the release's
 *      name, which `electron:pack` no longer builds: it starts a release copy
 *      left there, or says to build an app it then does not find.
 *  S2. It touches the sandbox's HOME before it found an app to start.
 *
 * The sandbox has no keychain (16/12). #882 gave it one, unlocked once, at the
 * launch, and nothing unlocked it again: locked while the app runs (a restart of
 * macOS's securityd would do it: not proven), it makes any read by one of its
 * processes open a password window. So nothing in the sandbox uses a keychain
 * any more. How that fails:
 *  K1. sandbox.sh itself runs `security`, on any keychain.
 *  K2. The app, or a login shell in it (an agent's terminal is `bash -l`, a
 *      quick terminal `$SHELL -l`), finds the Mac's `security` before the
 *      stand-in: macOS's /etc/profile and /etc/zprofile put /usr/bin back in
 *      front of whatever PATH the app was given.
 *  K3. The stand-in says a write succeeded, and the claude CLI's sign-in is
 *      lost (it keeps it in ~/.claude/.credentials.json only when the keychain
 *      refuses); or it waits on, or repeats, the secret `security -i` is given.
 *  K4. The keychain #882 made stays the sandbox's default: nothing unlocks it
 *      any more, so it asks for a password at the first read that does not go
 *      through the stand-in. Or it is deleted, with the sign-in it holds.
 *  K5. Something the script moves or writes is a link out of the sandbox:
 *      Library or a folder under it, and the owner's own keychains are moved; a
 *      shell profile, the new copy of one, the stand-in or its folder, and a file
 *      of the owner's is overwritten. Worst, Tars-sandbox itself is a link to the
 *      home: everything in it is the owner's.
 *  K6. What does not go through `security` still reaches the keychain: Apple's
 *      git (credential.helper osxkeychain, in its system configuration),
 *      Electron's safeStorage, gh (/usr/bin/security, by its full path).
 *  K7. A profile kept in the sandbox is lost, or grows at every launch; or one
 *      that hides the stand-in does not stop the launch.
 *  K8. Off macOS, any of this is done.
 *  K9. A .zshrc hides the stand-in: every terminal reads it, after .zprofile, and
 *      a check that asks a shell that is not interactive does not see it.
 *  K10. A profile kept in the sandbox runs `security` itself, above the script's
 *      line: the Mac's, since /etc/profile has just put /usr/bin in front.
 *  K11. A profile kept private (0600) comes back readable by others.
 *  K12. The script runs /usr/bin/security by its full path: no tripwire on the
 *      PATH sees that.
 *
 * No window, ever: no test here runs the Mac's `security`. The one first on the
 * PATH is a tripwire that records its calls, and what a shell would run is asked
 * with `command -v`, which runs nothing.
 */

const script = path.resolve('scripts', 'sandbox.sh');
const posix = process.platform !== 'win32';

/** A stand-in Mac in a folder: its home, its commands, and an app that says what it was started with. */
function stage(uname: string) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'tars-sandbox-fake-')));
  const home = path.join(root, 'home');
  const bin = path.join(root, 'bin');
  const state = path.join(root, 'state');
  for (const d of [home, bin, state]) fs.mkdirSync(d);
  const command = (name: string, ...body: string[]) =>
    fs.writeFileSync(path.join(bin, name), ['#!/bin/bash', ...body, ''].join('\n'), { mode: 0o755 });
  command('uname', `echo ${uname}`);
  // It answers the sandbox's keychain as the default, so #882's script goes on to start the app.
  command('security', 'printf \'%s\\n\' "$*" >> "$FAKE_STATE/security-calls"',
    '[ "$1" = default-keychain ] && echo "    \\"$HOME/Library/Keychains/sandbox.keychain-db\\""', 'exit 0');
  command('gh', 'echo "the real gh: $*"');
  command('sandbox-exec', 'printf \'%s\\n\' "$2" > "$FAKE_STATE/profile"', 'shift 2', 'exec "$@"');
  const app = path.join(root, 'Probe.app');
  const appBin = path.join(app, 'Contents', 'MacOS', 'Probe');
  fs.mkdirSync(path.dirname(appBin), { recursive: true });
  fs.writeFileSync(appBin, [
    '#!/bin/bash',
    'o="$FAKE_STATE/app.tmp"',
    '{ echo "home=$HOME"; echo "cffixed=$CFFIXED_USER_HOME"; echo "nosystem=$GIT_CONFIG_NOSYSTEM"; echo "first=$1"',
    '  echo "app=$(command -v security)"',
    '  echo "bash=$(/bin/bash -lc "command -v security" 2>/dev/null)"',
    '  [ -x /bin/zsh ] && echo "zsh=$(/bin/zsh -lc "command -v security" 2>/dev/null)"; } > "$o"',
    'mv "$o" "$FAKE_STATE/app"',
    '',
  ].join('\n'), { mode: 0o755 });
  const sandbox = path.join(home, 'Tars-sandbox');
  // SHELL named: unset, bash takes the account's own, which may be nologin on a test machine.
  const env = { PATH: `${bin}:/usr/bin:/bin:/usr/sbin:/sbin`, HOME: home, SHELL: '/bin/bash', FAKE_STATE: state };
  const read = (f: string) => (fs.existsSync(path.join(state, f)) ? fs.readFileSync(path.join(state, f), 'utf8') : '');
  return {
    root, home, bin, sandbox, env,
    standIn: path.join(sandbox, '.no-keychain', 'security'),
    gh: path.join(sandbox, '.no-keychain', 'gh'),
    launch: () => spawnSync('bash', [script, app], { env, encoding: 'utf8', timeout: 30_000 }),
    /** What the app was started with. It starts in the background: wait for it. */
    started: (): Record<string, string> => {
      const deadline = Date.now() + 15_000;
      while (!read('app')) {
        if (Date.now() > deadline) throw new Error('the app never started');
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 50);
      }
      const seen = Object.fromEntries(read('app').trim().split('\n').map((l) => [l.slice(0, l.indexOf('=')), l.slice(l.indexOf('=') + 1)]));
      fs.rmSync(path.join(state, 'app'));
      return seen;
    },
    appStarted: () => read('app') !== '',
    securityCalls: () => read('security-calls'),
    profile: () => read('profile'),
    done: () => fs.rmSync(root, { recursive: true, force: true }),
  };
}

/** Every file under a folder, with its content and mode, and where each link points: what must not have moved. */
function snapshot(dir: string): string[] {
  return fs.readdirSync(dir, { withFileTypes: true }).sort((a, b) => (a.name < b.name ? -1 : 1)).flatMap((e) => {
    const f = path.join(dir, e.name);
    if (e.isSymbolicLink()) return [`${f} -> ${fs.readlinkSync(f)}`];
    if (e.isDirectory()) return [`${f}/`, ...snapshot(f)];
    return [`${f} ${(fs.statSync(f).mode & 0o777).toString(8)} ${fs.readFileSync(f, 'utf8')}`];
  });
}

type Stage = ReturnType<typeof stage>;
function on(uname: string, run: (s: Stage) => void) {
  const s = stage(uname);
  try { run(s); } finally { s.done(); }
}
const launched = (s: Stage) => {
  const run = s.launch();
  expect(run.status, run.stdout + run.stderr).toBe(0);
  return s.started();
};

describe.skipIf(!posix)('scripts/sandbox.sh', () => {
  it('S1 S2. with no app named, looks for release/mac-arm64/Tars Sandbox.app, and touches nothing when it is not there', () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'tars-sandbox-sh-'));
    // A copy of the script in a checkout with no build: the path it looks for is its own folder's.
    const checkout = fs.mkdtempSync(path.join(os.tmpdir(), 'tars-sandbox-checkout-'));
    fs.mkdirSync(path.join(checkout, 'scripts'));
    fs.copyFileSync(script, path.join(checkout, 'scripts', 'sandbox.sh'));
    const run = spawnSync('bash', [path.join(checkout, 'scripts', 'sandbox.sh')], { env: { PATH: process.env.PATH ?? '', HOME: home }, encoding: 'utf8' });
    expect(run.status).toBe(1);
    expect(run.stdout).toContain(path.join('release', 'mac-arm64', 'Tars Sandbox.app'));
    expect(run.stdout).not.toMatch(/mac-arm64\/Tars\.app/);
    expect(fs.readdirSync(home)).toEqual([]);
  });

  it('K1 K2. runs no security command, and the stand-in is the one the app and its login shells find, at every launch', () => on('Darwin', (s) => {
    for (const launch of ['first', 'second']) {
      const app = launched(s);
      expect(s.securityCalls(), launch).toBe('');
      expect([app.home, app.cffixed], launch).toEqual([s.sandbox, s.sandbox]);
      for (const shell of ['app', 'bash', ...(fs.existsSync('/bin/zsh') ? ['zsh'] : [])]) expect(app[shell], `${launch}, ${shell}`).toBe(s.standIn);
    }
    expect(fs.existsSync(path.join(s.sandbox, 'Library', 'Keychains'))).toBe(false);
  }));

  it('K3. the stand-in finds nothing and stores nothing, says so as security does, and never repeats a secret', () => on('Darwin', (s) => {
    launched(s);
    const ask = (args: string[], input = '') => spawnSync(s.standIn, args, { env: s.env, input, encoding: 'utf8', timeout: 10_000 });
    for (const verb of ['find-generic-password', 'find-internet-password', 'delete-generic-password']) {
      const r = ask([verb, '-a', 'someone', '-w', '-s', 'Claude Code-credentials']);
      expect([r.status, r.stdout], verb).toEqual([44, '']);
      expect(r.stderr, verb).toContain('could not be found in the keychain');
    }
    const writes = [
      ask(['-i'], 'add-generic-password -U -a "someone" -s "Claude Code-credentials" -X "5345435245 54"\n'),
      ask(['add-generic-password', '-U', '-a', 'someone', '-s', 'x', '-w', 'SECRET']),
    ];
    for (const r of writes) {
      expect([r.status, r.stdout]).toEqual([1, '']);
      expect(r.stderr).toContain('A default keychain could not be found');
      expect(r.stderr).not.toMatch(/SECRET|5345435245/);
    }
    // What would open, lock or list a keychain is refused too.
    for (const verb of ['unlock-keychain', 'create-keychain', 'list-keychains', 'default-keychain', 'show-keychain-info']) expect(ask([verb]).status, verb).toBe(1);
    expect(s.securityCalls()).toBe('');
  }));

  it('K4. the keychain an earlier launch made is set aside, whole, with the list that named it', () => on('Darwin', (s) => {
    const keychains = path.join(s.sandbox, 'Library', 'Keychains');
    const preferences = path.join(s.sandbox, 'Library', 'Preferences');
    fs.mkdirSync(keychains, { recursive: true });
    fs.mkdirSync(preferences, { recursive: true });
    fs.writeFileSync(path.join(keychains, 'sandbox.keychain-db'), 'the old sign-in');
    fs.writeFileSync(path.join(preferences, 'com.apple.security.plist'), 'the old list');
    fs.writeFileSync(path.join(preferences, 'another.plist'), 'kept');
    launched(s);
    expect(fs.readdirSync(keychains)).toEqual([]);
    expect(fs.readdirSync(preferences)).toEqual(['another.plist']);
    const aside = path.join(s.sandbox, 'Library', 'Keychains-set-aside');
    const [when, ...others] = fs.readdirSync(aside);
    expect(others).toEqual([]);
    expect(fs.readFileSync(path.join(aside, when, 'sandbox.keychain-db'), 'utf8')).toBe('the old sign-in');
    expect(fs.readFileSync(path.join(aside, when, 'com.apple.security.plist'), 'utf8')).toBe('the old list');
    launched(s); // nothing left to set aside
    expect(fs.readdirSync(aside)).toEqual([when]);
    expect(s.securityCalls()).toBe('');
  }));

  const folders = ['Library', 'Library/Keychains', 'Library/Preferences', 'Library/Keychains-set-aside', '.no-keychain'];
  const files = ['.bash_profile', '.zprofile', '.bash_profile.new', '.zprofile.new', '.no-keychain/security'];
  it.each([...folders, ...files])('K5. refuses when the sandbox\'s %s is a link out of it: nothing of the owner\'s moved or written, no app', (link) => on('Darwin', (s) => {
    const own = path.join(s.home, 'own');
    if (files.includes(link)) fs.writeFileSync(own, '# the owner\'s\n');
    else {
      fs.mkdirSync(path.join(own, 'Keychains'), { recursive: true });
      for (const f of ['login.keychain-db', 'Keychains/login.keychain-db', 'com.apple.security.plist', 'security']) fs.writeFileSync(path.join(own, f), 'the owner\'s');
    }
    // A keychain of an earlier launch: something to set aside.
    if (!['Library', 'Library/Keychains'].includes(link)) {
      fs.mkdirSync(path.join(s.sandbox, 'Library', 'Keychains'), { recursive: true });
      fs.writeFileSync(path.join(s.sandbox, 'Library', 'Keychains', 'sandbox.keychain-db'), 'the old sign-in');
    }
    fs.mkdirSync(path.dirname(path.join(s.sandbox, link)), { recursive: true });
    fs.symlinkSync(own, path.join(s.sandbox, link));
    const before = snapshot(s.home);
    const run = s.launch();
    expect(run.status, run.stdout + run.stderr).toBe(1);
    expect(run.stdout).toContain('Refused');
    expect(s.appStarted()).toBe(false);
    expect(snapshot(s.home)).toEqual(before);
  }));

  it.each(['Darwin', 'Linux'])('K5. refuses a sandbox that is itself a link to the home, before anything is touched (%s)', (uname) => on(uname, (s) => {
    for (const f of ['Library/Keychains/login.keychain-db', 'Library/Preferences/com.apple.security.plist', '.zprofile', '.tars/agents.json']) {
      fs.mkdirSync(path.dirname(path.join(s.home, f)), { recursive: true });
      fs.writeFileSync(path.join(s.home, f), '# the owner\'s\n');
    }
    fs.symlinkSync(s.home, s.sandbox);
    const before = snapshot(s.home);
    const run = s.launch();
    expect(run.status, run.stdout + run.stderr).toBe(1);
    expect(run.stdout).toContain('Refused');
    expect(s.appStarted()).toBe(false);
    expect(snapshot(s.home)).toEqual(before);
  }));

  it('K6. git, Electron and gh do not reach a keychain either', () => on('Darwin', (s) => {
    const app = launched(s);
    expect(app.nosystem).toBe('1');
    expect(app.first).toBe('--use-mock-keychain');
    const gh = spawnSync(s.gh, ['auth', 'login'], { env: s.env, encoding: 'utf8' });
    expect(gh.stdout, gh.stderr).toBe('the real gh: auth login\n');
    expect(s.profile()).toContain('(deny process-exec (literal "/usr/bin/security"))');
  }));

  it('K7. keeps the sandbox\'s own profile, adds to it once, and does not start the app behind one that hides the stand-in', () => on('Darwin', (s) => {
    fs.mkdirSync(s.sandbox);
    const profile = path.join(s.sandbox, '.profile');
    fs.writeFileSync(profile, 'export MINE=1'); // no newline at its end
    launched(s);
    const once = fs.readFileSync(profile, 'utf8');
    expect(once).toContain('\nexport MINE=1\n');
    // bash reads the first of .bash_profile, .bash_login and .profile: a new one would hide it.
    expect(fs.existsSync(path.join(s.sandbox, '.bash_profile'))).toBe(false);
    launched(s);
    expect(fs.readFileSync(profile, 'utf8')).toBe(once);

    // One that puts the Mac's folders in front is put right by the line after it.
    fs.writeFileSync(profile, 'PATH=/usr/bin:/bin:$PATH\n');
    expect(launched(s).bash).toBe(s.standIn);

    fs.writeFileSync(profile, 'PATH=/usr/bin:/bin\nreturn 0\n');
    const run = s.launch();
    expect(run.status).toBe(1);
    expect(run.stdout).toContain('Refused');
    expect(s.appStarted()).toBe(false);
  }));

  it('K8. off macOS, changes nothing of this', () => on('Linux', (s) => {
    const app = launched(s);
    expect([app.nosystem, app.app]).toEqual(['', path.join(s.bin, 'security')]);
    expect(app.first).not.toContain('keychain');
    expect(fs.readdirSync(s.sandbox)).toEqual(['tars.log']);
    expect(s.securityCalls()).toBe('');
  }));

  it.skipIf(!fs.existsSync('/bin/zsh'))('K9. reads .zshrc as a terminal does: starts behind one that changes nothing, refuses behind one that hides the stand-in', () => on('Darwin', (s) => {
    fs.mkdirSync(s.sandbox);
    const zshrc = path.join(s.sandbox, '.zshrc');
    fs.writeFileSync(zshrc, 'echo a word of its own\n');
    launched(s);
    fs.writeFileSync(zshrc, 'export PATH=/usr/bin:/bin\n');
    const run = s.launch();
    expect(run.status, run.stdout + run.stderr).toBe(1);
    expect(run.stdout).toContain('Refused');
    expect(s.appStarted()).toBe(false);
  }));

  it('K10. the stand-in is already first for what a profile runs itself', () => on('Darwin', (s) => {
    fs.mkdirSync(s.sandbox);
    // Asked with `command -v`, which runs nothing: were it the Mac's, it would not be started here.
    for (const f of ['.bash_profile', '.zprofile']) fs.writeFileSync(path.join(s.sandbox, f), 'command -v security >> "$HOME/seen"\n');
    launched(s);
    const seen = fs.readFileSync(path.join(s.sandbox, 'seen'), 'utf8').trim().split('\n');
    expect([...new Set(seen)]).toEqual([s.standIn]);
  }));

  it('K11. a profile keeps its mode, and one the script makes is private', () => on('Darwin', (s) => {
    fs.mkdirSync(s.sandbox);
    const mode = (f: string) => (fs.statSync(path.join(s.sandbox, f)).mode & 0o777).toString(8);
    fs.writeFileSync(path.join(s.sandbox, '.bash_profile'), 'export TOKEN=x\n');
    for (const m of [0o600, 0o644, 0o400]) {
      fs.chmodSync(path.join(s.sandbox, '.bash_profile'), m);
      launched(s);
      expect(mode('.bash_profile')).toBe(m.toString(8));
    }
    expect(mode('.zprofile')).toBe('600');
    expect(fs.readdirSync(s.sandbox).filter((f) => f.endsWith('.new'))).toEqual([]);
  }));

  it('K12. names /usr/bin/security in the rule that forbids it, and nowhere else it could run', () => {
    const code = fs.readFileSync(script, 'utf8').split('\n').filter((l) => !/^\s*#/.test(l)).join('\n');
    expect(code.match(/\/security\b/g)?.length).toBeGreaterThan(1); // the stand-in's own path, at least
    expect(code.split('(deny process-exec (literal "/usr/bin/security"))')).toHaveLength(2);
    expect(code.match(/bin\/security/g)).toHaveLength(1);
  });
});

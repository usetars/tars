import { describe, it, expect, beforeEach, afterEach, afterAll, vi } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import {
  encodeProjectDirName,
  resolveResumeSessionId,
  consumeResumeSessionId,
  resetResumeTracking,
} from '../../electron/utils/resume-session';
import { PROJECT_REGISTRY_FILE } from '../../electron/constants';

/**
 * Resuming an agent's conversation after a restart.
 *
 * Updating Tars restarts Electron, which kills every PTY, and every agent came
 * back with an empty conversation. The session id was recorded but never
 * survived the restart: `currentSessionId` is ownership and is cleared on load
 * on purpose, so a second field records where the work got to.
 *
 * The part that has to be right is the refusal. `claude --resume <id>` exits
 * rather than starting when the transcript is gone, so an id that cannot be
 * backed by a file on disk must never reach the command line: an agent that
 * starts fresh is a worse outcome than resuming, and an agent that does not
 * start at all is much worse than both.
 *
 * A codex agent (2.0.4): codex keeps a session in its own rollout file,
 * $CODEX_HOME/sessions/<y>/<m>/<d>/rollout-<time>-<id>.jsonl, under the day it
 * began, which `codex resume <id>` continues (measured on 0.163). How it fails:
 * its id refused because no Claude transcript has it, so a codex agent began
 * anew after every restart; an id resumed whose rollout is gone; the rollout
 * looked for under today's folder only, when a session resumed days later
 * lives under the day it began; a Claude agent resumed on a codex rollout.
 *
 * A kilo agent (2.1.2): kilo keeps a session as a row of its own SQLite store,
 * which Tars does not open to check it, and its ids are `ses_` and 26 letters
 * or digits, never a UUID. `kilo -s <id>` on a session kilo no longer has shows
 * "Session not found" and opens on a new conversation (its TUI, read in its
 * code). How it fails: a kilo id refused because it is not a UUID, so a kilo
 * agent began anew after every restart; a kilo id refused because no Claude
 * transcript has it; something that only looks like a kilo id (another case, a
 * letter short, a quote, a line break and a flag after it) reaching `-s`; a
 * UUID handed to a kilo agent because a Claude transcript has it; a Claude
 * agent resumed on a kilo id.
 */

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'tars-resume-'));
const PROJECT = '/Users/you/tars';
const SESSION = '4ab31f00-ce51-4676-ab80-4023cf6e3f4e';

function writeTranscript(projectPath: string, sessionId: string) {
  const dir = path.join(home, '.claude', 'projects', encodeProjectDirName(projectPath));
  fs.mkdirSync(dir, { recursive: true });
  try {
    fs.writeFileSync(path.join(dir, `${sessionId}.jsonl`), '{"type":"user"}\n');
  } catch {
    // Hostile ids are also unwritable filenames, which is beside the point:
    // the assertion is that they are refused whatever is on disk.
  }
}

beforeEach(() => {
  fs.rmSync(path.join(home, '.claude'), { recursive: true, force: true });
  resetResumeTracking();
});

afterAll(() => fs.rmSync(home, { recursive: true, force: true }));

describe('finding the transcript', () => {
  it('encodes a project path the way Claude Code does', () => {
    // Both slashes and dots become dashes.
    expect(encodeProjectDirName('/Users/you/docs.octav.fi')).toBe('-Users-you-docs-octav-fi');
  });

  it('on Windows, names the folder as Claude does there; elsewhere, as before', () => {
    // Claude turns every character that is not a letter or a digit into a
    // dash: the drive's colon and every backslash too. The old rule kept them,
    // and named a folder Claude never writes.
    expect(encodeProjectDirName('C:\\Users\\you\\my project.x', 'win32')).toBe('C--Users-you-my-project-x');
    // darwin/linux: Claude Code's own rule too (measured on 2.1.296, 2026-10-13):
    // the `/` and `.` Tars read before missed every other character.
    expect(encodeProjectDirName('/Users/you/my project.x', 'darwin')).toBe('-Users-you-my-project-x');
    expect(encodeProjectDirName('/home/you/my_project', 'linux')).toBe('-home-you-my-project');
  });

  it('resumes when the transcript is on disk', () => {
    writeTranscript(PROJECT, SESSION);
    expect(resolveResumeSessionId({ resumableSessionId: SESSION, projectPath: PROJECT }, home)).toBe(SESSION);
  });

  it('refuses when the transcript has been cleaned up', () => {
    expect(resolveResumeSessionId({ resumableSessionId: SESSION, projectPath: PROJECT }, home)).toBeNull();
  });

  it('looks in the worktree, which is where an agent with one actually ran', () => {
    const worktree = '/Users/you/tars/.worktrees/feat-x';
    writeTranscript(worktree, SESSION);
    expect(
      resolveResumeSessionId({ resumableSessionId: SESSION, projectPath: PROJECT, worktreePath: worktree }, home),
    ).toBe(SESSION);
  });

  it('refuses when nothing was recorded', () => {
    expect(resolveResumeSessionId({ projectPath: PROJECT }, home)).toBeNull();
    expect(resolveResumeSessionId({ resumableSessionId: '', projectPath: PROJECT }, home)).toBeNull();
    expect(resolveResumeSessionId({ resumableSessionId: '   ', projectPath: PROJECT }, home)).toBeNull();
  });

  it('refuses anything that is not a session id, whatever is on disk', () => {
    // This value reaches a command line. A shape check is what keeps it from
    // being a flag, a path, or a shell fragment.
    for (const bad of ['../../etc/passwd', 'a b', "x'; rm -rf /", '--dangerously-skip-permissions', 'not-a-uuid']) {
      writeTranscript(PROJECT, bad);
      expect(resolveResumeSessionId({ resumableSessionId: bad, projectPath: PROJECT }, home)).toBeNull();
    }
  });
});

describe("a codex agent's session", () => {
  const CODEX = '01a14fb7-9e95-7c81-8980-2b82c8316805';
  const codexHome = path.join(home, '.codex');
  const rollout = (day: string) => {
    const dir = path.join(codexHome, 'sessions', ...day.split('/'));
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, `rollout-2026-10-15T09-00-00-${CODEX}.jsonl`), '{"type":"session_meta","payload":{}}\n');
  };
  beforeEach(() => {
    fs.rmSync(codexHome, { recursive: true, force: true });
    vi.stubEnv('CODEX_HOME', codexHome);
  });
  afterEach(() => vi.unstubAllEnvs());

  it('resumes when codex has its rollout, under the day it began', () => {
    rollout('2026/10/15');
    expect(resolveResumeSessionId({ provider: 'codex', resumableSessionId: CODEX, projectPath: PROJECT }, home)).toBe(CODEX);
    expect(consumeResumeSessionId({ id: 'cx', provider: 'codex', resumableSessionId: CODEX, projectPath: PROJECT }, home)).toBe(CODEX);
    expect(consumeResumeSessionId({ id: 'cx', provider: 'codex', resumableSessionId: CODEX, projectPath: PROJECT }, home)).toBeNull();
  });

  it('refuses when the rollout is gone, and a Claude agent never resumes on a rollout', () => {
    expect(resolveResumeSessionId({ provider: 'codex', resumableSessionId: CODEX, projectPath: PROJECT }, home)).toBeNull();
    rollout('2026/10/15');
    expect(resolveResumeSessionId({ provider: 'claude', resumableSessionId: CODEX, projectPath: PROJECT }, home)).toBeNull();
  });
});

describe("a kilo agent's session", () => {
  // A session id kilo 7.9.0 gave on the test VM (17/12).
  const KILO = 'ses_d7c91f7f9ffeCGWXoTIUhyM5Et';

  it('resumes a kilo session by its id, with no transcript of Claude\'s, once per run', () => {
    expect(resolveResumeSessionId({ provider: 'kilo', resumableSessionId: KILO, projectPath: PROJECT }, home)).toBe(KILO);
    expect(consumeResumeSessionId({ id: 'k1', provider: 'kilo', resumableSessionId: KILO, projectPath: PROJECT }, home)).toBe(KILO);
    expect(consumeResumeSessionId({ id: 'k1', provider: 'kilo', resumableSessionId: KILO, projectPath: PROJECT }, home)).toBeNull();
  });

  it('refuses what only looks like a kilo id, and a UUID, whatever is on disk', () => {
    for (const bad of [
      SESSION,
      'SES_d7c91f7f9ffeCGWXoTIUhyM5Et',
      'ses_d7c91f7f9ffeCGWXoTIUhyM5E',
      'ses_d7c91f7f9ffe-GWXoTIUhyM5Et',
      "ses_d7c91f7f9ffeCGWXoTIUhyM5Et'; rm -rf /",
      'ses_d7c91f7f9ffeCGWXoTIUhyM5Et\n--auto',
    ]) {
      writeTranscript(PROJECT, bad);
      expect(resolveResumeSessionId({ provider: 'kilo', resumableSessionId: bad, projectPath: PROJECT }, home), bad).toBeNull();
    }
  });

  it('never resumes a Claude agent on a kilo id', () => {
    writeTranscript(PROJECT, KILO);
    expect(resolveResumeSessionId({ provider: 'claude', resumableSessionId: KILO, projectPath: PROJECT }, home)).toBeNull();
    expect(resolveResumeSessionId({ resumableSessionId: KILO, projectPath: PROJECT }, home)).toBeNull();
  });
});

describe('resuming happens once per run', () => {
  it('resumes the first start and not the second', () => {
    writeTranscript(PROJECT, SESSION);
    const agent = { id: 'a1', resumableSessionId: SESSION, projectPath: PROJECT };

    // The restart: pick the conversation back up.
    expect(consumeResumeSessionId(agent, home)).toBe(SESSION);
    // Pressing Start again is a request for a fresh conversation, which is
    // what it has always meant.
    expect(consumeResumeSessionId(agent, home)).toBeNull();
  });

  it('tracks agents independently', () => {
    writeTranscript(PROJECT, SESSION);
    const a = { id: 'a1', resumableSessionId: SESSION, projectPath: PROJECT };
    const b = { id: 'b1', resumableSessionId: SESSION, projectPath: PROJECT };

    expect(consumeResumeSessionId(a, home)).toBe(SESSION);
    expect(consumeResumeSessionId(b, home)).toBe(SESSION);
  });
});

describe('a fork that has not written its transcript yet', () => {
  const FORK = '3b0f2a6f-15ee-487d-9e1a-728c0c122f53';

  it('resumes the session it continues', () => {
    // Claude Code writes a forked session's transcript at its first turn.
    writeTranscript(PROJECT, SESSION);
    expect(resolveResumeSessionId({ resumableSessionId: FORK, forkedFromSessionId: SESSION, projectPath: PROJECT }, home))
      .toBe(SESSION);
  });

  it('resumes the fork itself once it has one', () => {
    writeTranscript(PROJECT, SESSION);
    writeTranscript(PROJECT, FORK);
    expect(resolveResumeSessionId({ resumableSessionId: FORK, forkedFromSessionId: SESSION, projectPath: PROJECT }, home))
      .toBe(FORK);
  });

  it('holds the fallback to the same shape check', () => {
    expect(resolveResumeSessionId({ forkedFromSessionId: "x'; touch /tmp/owned; '", projectPath: PROJECT }, home)).toBeNull();
  });
});

describe('the wiring holds', () => {
  const read = (p: string) => fs.readFileSync(p, 'utf-8');

  it('records the session where a restart can still find it', () => {
    const hooks = read('electron/services/api-routes/hooks-routes.ts');
    // Both, together: currentSessionId is ownership, resumableSessionId is the
    // memory of where the work got to.
    expect(hooks).toContain('agent.resumableSessionId = session_id;');
  });

  it('keeps it across a load, unlike the ownership field', () => {
    const manager = read('electron/core/agent-manager.ts');
    expect(manager).toContain('agent.currentSessionId = undefined;');
    // If a future change starts clearing it here, resuming silently stops
    // working and nothing else fails.
    expect(manager).not.toContain('agent.resumableSessionId = undefined;');
  });

  it('every caller that builds a CLI command passes the resume id', () => {
    // Four call sites build the interactive command, and the failure mode for
    // this feature is a fifth one being added without it: everything keeps
    // working, and that agent quietly stops resuming.
    // bot-core.ts holds the two builders the chat bots share since D1 (Slack
    // asks them not to resume; the D1 contract pins that per bot).
    const callers = [
      'electron/handlers/ipc-handlers.ts',
      'electron/services/bot-core.ts',
      'electron/services/api-routes/agent-routes.ts',
    ];
    // Counted as calls rather than as one spelling of the argument: agent:start
    // resolves the id a line above its builder, because a restart names the
    // session to continue instead (start-launch-settings.test.ts checks that
    // the id then reaches the command line, for both).
    for (const file of callers) {
      const src = read(file);
      const builds = src.split('buildInteractiveCommand({').length - 1;
      const passes = src.split('consumeResumeSessionId(').length - 1;
      expect(passes, `${file} builds ${builds} commands but resolves the resume id ${passes} times`).toBe(builds);
    }
  });

  it('claude turns it into the flag its binary documents', async () => {
    // Read off the command it builds, not off its source: the flag now comes
    // from resumeFlags, shared by every provider on the claude binary
    // (providers/resume-flags.test.ts holds all fourteen to it).
    const { ClaudeProvider } = await import('../../electron/providers/claude-provider');
    const command = new ClaudeProvider().buildInteractiveCommand({
      binaryPath: '/usr/local/bin/claude', prompt: '', resumeSessionId: SESSION,
    });
    expect(command).toContain(` --resume '${SESSION}'`);
  });
});

/**
 * A project reached through a symlink.
 *
 * Claude Code files a transcript under the real path of the directory it runs
 * in; Tars looked under the path as it stored it. On a project reached through
 * a symlink (anything under /tmp, which is /private/tmp on macOS, or a linked
 * checkout) the two encode to different directories, so the first start after
 * launch, the settings restart and agent.restart all silently started a new
 * conversation (QA's gate of #138, seen in the app, and its unit test, here).
 *
 * How this can fail, written before the fix:
 * 1. the transcript claude filed under the real path is not found through the symlinked path;
 * 2. the saved spelling stops being looked under, and a transcript filed there is lost;
 * 3. a saved path that no longer exists throws while it is resolved, and fails the start instead of starting fresh;
 * 4. a worktree reached through a symlink, which is where such an agent ran, is not resolved either.
 */
describe('a project reached through a symlink', () => {
  let real = '';
  let link = '';

  beforeEach(() => {
    real = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'tars-resume-real-')));
    link = path.join(home, `project-link-${path.basename(real)}`);
    // A junction: a link to a directory that Windows lets any account make
    // (Developer Mode off, decision D4); the type is ignored off Windows.
    fs.symlinkSync(real, link, 'junction');
  });

  it('finds the transcript claude filed under the real path', () => {
    writeTranscript(real, SESSION);
    expect(resolveResumeSessionId({ resumableSessionId: SESSION, projectPath: real }, home), 'the real path').toBe(SESSION);
    expect(resolveResumeSessionId({ resumableSessionId: SESSION, projectPath: link }, home), 'through the symlink').toBe(SESSION);
  });

  it('still finds a transcript filed under the saved spelling', () => {
    writeTranscript(link, SESSION);
    expect(resolveResumeSessionId({ resumableSessionId: SESSION, projectPath: link }, home)).toBe(SESSION);
  });

  it('starts fresh, without throwing, when the saved path no longer exists', () => {
    writeTranscript(real, SESSION);
    const gone = path.join(home, 'nothing-here');
    expect(resolveResumeSessionId({ resumableSessionId: SESSION, projectPath: gone }, home)).toBeNull();
  });

  it('resolves a worktree reached through a symlink too', () => {
    const worktreeReal = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'tars-resume-worktree-')));
    const worktreeLink = path.join(home, `worktree-link-${path.basename(worktreeReal)}`);
    fs.symlinkSync(worktreeReal, worktreeLink, 'junction');
    writeTranscript(worktreeReal, SESSION);
    expect(resolveResumeSessionId({ resumableSessionId: SESSION, projectPath: link, worktreePath: worktreeLink }, home)).toBe(SESSION);
  });
});

/**
 * A grok agent (2.1.0, grok 2.0.21): grok keeps a session in its own folder, $GROK_HOME/sessions/<the folder it ran in,
 * URL-encoded>/<id>/ (or a slug and a hash for a long path, the real path in a `.cwd` file beside), with GROK_HOME
 * ~/.grok when unset (its docs, 17-sessions.md:18-27), or, run by its background service as it is in a terminal,
 * $GROK_HOME/agent-host/sessions/<id> (measured on 2.0.21), and `grok --resume <id>` continues it (17:105). How it fails:
 * its id refused because no Claude transcript has it, so a grok agent began anew after every restart; an id resumed
 * whose session folder is gone; the folder looked for under ~/.grok when GROK_HOME names another; looked for under one
 * spelling of the folder's name, when a long path is a slug; a grok session taken for a Claude agent's.
 */
describe("a grok agent's session", () => {
  const savedGrokHome = process.env.GROK_HOME;
  const grokSession = (grokHome: string, cwdDir: string, id: string) => {
    const dir = path.join(grokHome, 'sessions', cwdDir, id);
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'summary.json'), '{}');
  };
  beforeEach(() => {
    delete process.env.GROK_HOME;
    fs.rmSync(path.join(home, '.grok'), { recursive: true, force: true });
    fs.rmSync(path.join(home, 'grok-home'), { recursive: true, force: true });
  });
  afterEach(() => { if (savedGrokHome === undefined) delete process.env.GROK_HOME; else process.env.GROK_HOME = savedGrokHome; });

  it('resumes a session grok kept under ~/.grok, whatever the name of its folder', () => {
    grokSession(path.join(home, '.grok'), encodeURIComponent(PROJECT), SESSION);
    expect(resolveResumeSessionId({ provider: 'grok', resumableSessionId: SESSION, projectPath: PROJECT }, home)).toBe(SESSION);
    fs.rmSync(path.join(home, '.grok'), { recursive: true, force: true });
    grokSession(path.join(home, '.grok'), 'a-long-path-slug-3f9c2a', SESSION);
    expect(resolveResumeSessionId({ provider: 'grok', resumableSessionId: SESSION, projectPath: PROJECT }, home)).toBe(SESSION);
  });

  it('resumes a session grok 2.0.21 keeps under its background service (agent-host/sessions/<id>, measured)', () => {
    const dir = path.join(home, '.grok', 'agent-host', 'sessions', SESSION);
    fs.mkdirSync(dir, { recursive: true });
    expect(resolveResumeSessionId({ provider: 'grok', resumableSessionId: SESSION, projectPath: PROJECT }, home)).toBe(SESSION);
  });

  it('starts fresh when the session folder is gone', () => {
    fs.mkdirSync(path.join(home, '.grok', 'sessions', encodeURIComponent(PROJECT)), { recursive: true });
    expect(resolveResumeSessionId({ provider: 'grok', resumableSessionId: SESSION, projectPath: PROJECT }, home)).toBeNull();
  });

  it('looks under GROK_HOME when it names a folder, and not under ~/.grok', () => {
    const grokHome = path.join(home, 'grok-home');
    process.env.GROK_HOME = grokHome;
    grokSession(path.join(home, '.grok'), encodeURIComponent(PROJECT), SESSION);
    expect(resolveResumeSessionId({ provider: 'grok', resumableSessionId: SESSION, projectPath: PROJECT }, home)).toBeNull();
    grokSession(grokHome, encodeURIComponent(PROJECT), SESSION);
    expect(resolveResumeSessionId({ provider: 'grok', resumableSessionId: SESSION, projectPath: PROJECT }, home)).toBe(SESSION);
  });

  it('a grok session is no Claude transcript, and a Claude transcript no grok session', () => {
    grokSession(path.join(home, '.grok'), encodeURIComponent(PROJECT), SESSION);
    expect(resolveResumeSessionId({ resumableSessionId: SESSION, projectPath: PROJECT }, home)).toBeNull();
    fs.rmSync(path.join(home, '.grok'), { recursive: true, force: true });
    writeTranscript(PROJECT, SESSION);
    expect(resolveResumeSessionId({ provider: 'grok', resumableSessionId: SESSION, projectPath: PROJECT }, home)).toBeNull();
  });
});

/**
 * A Qwen Code agent whose project's folder was moved (3.0.0). Qwen Code opens a session only from the folder its first
 * line names (packages/core/src/services/sessionService.ts, sessionBelongsToCurrentProject), whatever folder its file is
 * in. How it fails: the id is handed to `--resume`, which refuses it, and the agent does not start; a session begun in the
 * new folder, or one of a project nobody moved, is not resumed either; nor one whose first line is long.
 */
describe("a Qwen Code session of a project that moved", () => {
  const WAS = '/Users/you/old/tars';
  const session = (folder: string, cwd: string, message = 'hi') => {
    const dir = path.join(home, '.qwen', 'projects', (process.platform === 'win32' ? folder.toLowerCase() : folder).replace(/[^a-zA-Z0-9]/g, '-'), 'chats');
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, `${SESSION}.jsonl`), `${JSON.stringify({ sessionId: SESSION, type: 'user', cwd, message })}\n${JSON.stringify({ sessionId: SESSION, type: 'assistant', cwd: PROJECT })}\n`);
  };
  const resumed = (over: Record<string, string> = {}) => resolveResumeSessionId({ provider: 'qwen-code', resumableSessionId: SESSION, projectPath: PROJECT, ...over }, home);
  const moved = () => {
    fs.mkdirSync(path.dirname(PROJECT_REGISTRY_FILE), { recursive: true });
    fs.writeFileSync(PROJECT_REGISTRY_FILE, JSON.stringify({ version: 1, projects: [{ path: PROJECT, formerPaths: [{ path: WAS }] }] }));
  };
  afterEach(() => { fs.rmSync(PROJECT_REGISTRY_FILE, { force: true }); fs.rmSync(path.join(home, '.qwen'), { recursive: true, force: true }); });

  it('is not handed to it when it began in the folder before', () => {
    session(PROJECT, WAS);
    moved();
    expect(resumed()).toBeNull();
    const worktree = `${PROJECT}/.worktrees/x`;
    session(worktree, `${WAS}/.worktrees/x`);
    fs.rmSync(path.join(home, '.qwen', 'projects', PROJECT.replace(/[^a-zA-Z0-9]/g, '-')), { recursive: true });
    expect(resumed({ worktreePath: worktree })).toBeNull();
  });

  it('is resumed when it began in the new one, or when nobody moved the project', () => {
    session(PROJECT, PROJECT);
    moved();
    expect(resumed()).toBe(SESSION);
    fs.rmSync(PROJECT_REGISTRY_FILE);
    session(PROJECT, '/Users/you/elsewhere');
    expect(resumed()).toBe(SESSION);
  });

  it('is told by its folder alone, however long its first message', () => {
    const long = `"cwd":"${WAS}" ${'x'.repeat(100_000)}`;
    moved();
    session(PROJECT, PROJECT, long);
    expect(resumed()).toBe(SESSION);
    session(PROJECT, WAS, long);
    expect(resumed()).toBeNull();
  });
});

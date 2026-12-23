import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { createHash } from 'node:crypto';
import { execFileSync, spawn } from 'node:child_process';
import {
  instructionFilesOf, hashedFiles, startContextOf, injectedEntry, withInjected, appendSystemPromptFileOf,
  notePromptInjection, takePromptInjections, setOpenSessionSink, INJECTED, UNREADABLE, UNRESOLVED, WALK_LIMITS, MAX_FILE_BYTES,
} from '../../electron/services/start-context';

/**
 * A session's starting context (start-context.ts): the instruction files its harness loads at its start, each by a
 * typed label that names no folder of the owner's and its SHA-256 (null when the file is absent), what Tars injects
 * itself at the start (the agent guide in a first prompt, the bootstrap and the memory a SessionStart hook is served,
 * the orchestrator's instructions file), each hashed as Tars injects it, and one hash over the lot. Recorded in the
 * start of every traced session (`start.startContext`, traces-runtime.ts), in the shape of the load window's
 * `outcome.load.startContext`, never under `outcome.load`, which only a load session has.
 *
 * How it fails, written before the code (10/12):
 * C1. An absent file is left out of the list, or hashed as an empty file, rather than listed with a null hash.
 * C2. A byte changed in one file does not change that file's hash, or does not change the global one; or the global
 *     hash moves when nothing changed (it hashes a time, an order that varies, an absolute path).
 * C3. A harness with no instruction file Tars knows of gives no startContext, or an undefined list, rather than an
 *     empty list and a hash.
 * C4. A label holds a path: the owner's account or folder names go into the trace and its upload. Each is typed:
 *     `repo:` and the file from the session's folder (`repo:AGENTS.md`, `repo:../CLAUDE.md`), `user:` and the CLI's
 *     own file from `~` or from its variable when it points outside the home (`user:~/.codex/AGENTS.md`,
 *     `user:$CODEX_HOME/AGENTS.md`), `tars:` and what Tars has the CLI read or injects (`tars:CLAUDE.md`,
 *     `tars:agent-guide`). Written with `/` on every system, so one file hashes alike on each.
 * C5. A harness's list misses a file it reads at its start (claude's AGENTS.md, read since 2.1.281 in a project with no
 *     CLAUDE.md, and the one its user's CLAUDE.md imports: BAC-1071): claude's CLAUDE.md and CLAUDE.local.md in the session's
 *     folder and above it, .claude/CLAUDE.md, the user's CLAUDE.md in its config folder (CLAUDE_CONFIG_DIR when set),
 *     ~/.tars/CLAUDE.md when Tars has it read (CLAUDE_CODE_ADDITIONAL_DIRECTORIES_CLAUDE_MD), the file of
 *     --append-system-prompt-file; codex's AGENTS.override.md and AGENTS.md from the repository's root down and in
 *     CODEX_HOME; gemini's GEMINI.md; qwen's QWEN.md and AGENTS.md; pi's and opencode's (the load window's lists).
 * C6. A folder above the session's is listed by every name the harness could read there, absent ones included: the
 *     list then grows with the depth of the folder. Above the session's folder only the files present are listed.
 * C7. Codex's walk goes above the repository's root (it stops there).
 * C8. --append-system-prompt-file is read from a shell command quoted as the providers quote it ('...', a quote
 *     inside as '\''), or missed; a command without it names none.
 * C9. An injection noted before the spawn is taken by a later spawn than the next one, past its window, or twice.
 * C10. The same injection noted twice is listed twice; a second, different one replaces the first (the start is what
 *      was injected first).
 * Found by the E2E's first run (10/12), written before its fix:
 * C11. The window's Start opens the agent's terminal before it composes the prompt: an injection noted then waits for
 *      the next spawn, so the session it was injected into misses it and the next session takes it. A note goes to
 *      the session already open when that session takes it (it has no entry of that label yet); only otherwise does
 *      it wait for the next spawn (the API's path, which composes the prompt first).
 * Asked by Inference's QA and Audit (11/12), written before their code. The lists are the measure of 11/12
 * (reports/start-context-instr/instr2.sh and results.txt in the project folder): each traced harness at its pinned
 * version (codex 0.163.0, qwen-code 0.25.2, pi 1.5.2, opencode 1.19.6), launched as Tars launches it on an endpoint,
 * a marker in every candidate file, the stand-in endpoint's request log read for them.
 * C12. A skill the harness lists at its start is missing. Its SKILL.md is listed (the file it reads, never the folder
 *      or a file beside it); a folder with no SKILL.md lists nothing. Measured: codex .agents/skills and .codex/skills
 *      in each folder from the repository's root to the session's, $CODEX_HOME/skills, ~/.agents/skills; qwen
 *      .qwen/skills and .agents/skills of the session's folder alone, ~/.qwen/skills, ~/.agents/skills; pi its agent
 *      folder's skills and ~/.agents/skills, none of the project's; opencode .opencode/skills, .opencode/skill,
 *      .agents/skills and .claude/skills from the session's folder to the repository's root, its config folder's
 *      skills and skill, ~/.agents/skills, ~/.claude/skills.
 * C13. A qwen rule is missing: every .md under .qwen/rules, sub-folders included, a conditional rule (paths:) too, from
 *      the repository's root to the session's folder, and under ~/.qwen/rules ($QWEN_HOME/rules).
 * C14. A file qwen imports with @ into QWEN.md or AGENTS.md is missing, or named by its path. It is listed under its
 *      importer's label and its rank (`repo:QWEN.md#import-1`), recursively, once each, and only inside the importer's
 *      repository (qwen refuses one outside it); an @ that names no file lists nothing.
 * C15. qwen's context.fileName in its settings is ignored: it replaces QWEN.md and AGENTS.md, in the project and in
 *      ~/.qwen; an empty list keeps them.
 * C16. codex's config.toml is ignored: project_doc_fallback_filenames are read in each folder after AGENTS.md;
 *      model_instructions_file is hashed under the config's label and its key, never its path; developer_instructions
 *      is hashed as written, under the config's label and its key. A config.toml that is not TOML is `unreadable`.
 * C17. A file the CLI does not read beside the one it reads is listed: codex reads AGENTS.override.md, else AGENTS.md,
 *      else a fallback, one per folder; pi reads AGENTS.md, else CLAUDE.md, in each folder and in its agent folder.
 *      The session's folder and the CLI's own list the names up to the first one there, those before it null (each
 *      of them null when none is there); a folder above lists the one it holds.
 * C18. opencode's fallback to Claude Code's files is missing: CLAUDE.md up to the repository's root when no AGENTS.md
 *      is there, ~/.claude/CLAUDE.md when its config folder has no AGENTS.md. The `instructions` of an opencode config
 *      (opencode.json, opencode.jsonc, .opencode/, its config folder's, OPENCODE_CONFIG) is not followed, and is
 *      listed `unresolved` under the config's label, never left out.
 * C19. A file that is there but cannot be read (a folder in its place, no permission) passes for absent. Null is
 *      absent only (ENOENT, ENOTDIR); anything else is `unreadable`, and so is a skills or rules folder that cannot be
 *      listed, under its own label.
 * C20. A file the measure found unread is listed: pi's .pi/SYSTEM.md, .pi/APPEND_SYSTEM.md and project skills, qwen's
 *      QWEN.md below the session's folder and .qwen/QWEN.md, codex's prompts and ~/.claude/skills.
 * Asked by the Audit of 73f934692f (11/12), written before their code. The measure's third round (instr2.sh cases
 * c-deep, q-deep, p-deep, o-deep, o-ctx, and roots.py over every request log, not only the markers):
 * C21. codex's own skills are missing: at its start it writes its embedded skills into $CODEX_HOME/skills/.system/<name>/
 *      SKILL.md and lists them to the model under a root of their own. Each is listed, its marker file is not.
 * C22. A skill below a skill folder's first level is missing, or one listed that the CLI does not read: codex, pi and
 *      opencode read SKILL.md at any depth (group/name/SKILL.md), qwen one level only.
 * C23. qwen's auto memory is missing: it sends its user MEMORY.md (memories/ under QWEN_CODE_MEMORY_BASE_DIR, else
 *      QWEN_RUNTIME_DIR, else its home) and its project's (projects/<the repository's root, every character other than a
 *      letter or a digit made a dash>/memory/MEMORY.md) in every request. Both are listed, null when absent; the
 *      project's folder is named `{project}` in the label, never by the path it is made of. Its project folder's own
 *      .qwen/memory is not read (measured) and not listed.
 * C24. The rules walk follows a link out of the rules folder, or goes on without a bound, on the main process, naming
 *      every file of the link's target. qwen reads neither a linked folder nor a linked file under .qwen/rules
 *      (measured: MK-LINKED-RULEDIR, MK-LINKED-RULEFILE not sent), so neither is listed. A rules folder that is itself
 *      a link is read, as qwen reads it. Past WALK_LIMITS (depth, entries read, rows) the walk stops: the rows found
 *      are kept and one `unreadable` row under the folder's label says the rest was not read. A skills walk descends
 *      into no folder whose real path leaves the skills folder (a linked skill gives its own SKILL.md, nothing below).
 * C25. A FIFO, or anything that is not a regular file, in a listed file's place blocks Tars at the spawn: only a
 *      regular file is read, through a descriptor opened without blocking, and anything else is `unreadable`, at once.
 *      A file over MAX_FILE_BYTES is `unreadable` without being read.
 * C26. opencode's other files are missing: CONTEXT.md in each folder up to the repository's root when neither AGENTS.md
 *      nor CLAUDE.md is there; skills and skill under ~/.opencode and $OPENCODE_CONFIG_DIR; $OPENCODE_CONFIG_DIR's
 *      AGENTS.md, which replaces the config folder's; a config's skills.paths and skills.urls, listed `unresolved`
 *      as its instructions are. ~/.opencode/AGENTS.md is not read (measured) and not listed.
 * C28. (the Audit of #1015) claude's list names an AGENTS.md that this Claude does not read: older than 2.1.281; the
 *      user's own `instructionFiles` is `claude-md` or `managed-only`, under the name this version knows it by; or nothing on its line asks for both and a CLAUDE.md, a
 *      .claude/CLAUDE.md or a CLAUDE.local.md is in the folder or above it (the user's own does not count). The one of its config folder is read only when a CLAUDE.md imports
 *      it. One it does read is missing: a CLAUDE.md that imports it, the option on Tars's own line, a version not known.
 * C27. A label holds a folder name the user chose for a CLI's folder: a folder set by a variable is named by the
 *      variable whenever it is set (`user:$CODEX_HOME/AGENTS.md`), under the home or not.
 * Kilo's list (BAC-1075), measured on Kilo 7.9.0 with one word per file (kilo-2212/, the project's folder). Until then a
 * Kilo session listed no file at all, whatever its agent had read. The ways its list can be wrong:
 * K1. A project's file is missing, or one that is not read is listed: AGENTS.md, else CLAUDE.md, else CONTEXT.md, every
 *     one of the first name found from the session's folder to the repository's root (outside a repository, only the
 *     session's folder), never one above the repository, nor one below the session's folder.
 * K2. The user's file is the wrong one: with KILO_CONFIG_DIR set, its AGENTS.md then ~/.claude/CLAUDE.md; otherwise its
 *     config folder's AGENTS.md then ~/.claude/CLAUDE.md. ~/.kilo/AGENTS.md is not read.
 * K3. A legacy rule is missing: the .md files right under ~/.kilo/rules and ~/.kilocode/rules, and under .kilo/rules,
 *     .kilocode/rules and rules-<mode> of the session's folder (not above it), with .kilocoderules and
 *     .kilocoderules-<mode>. One name in both folders is read once, .kilo's; a sub-folder's file is not read.
 * K4. A skill is missing: .claude/skills and .agents/skills, skills and skill under .kilo and .kilocode, in each folder
 *     to the repository's root; the same in the home, its config folder and $KILO_CONFIG_DIR, at any depth.
 * K5. A file its configs name is left out without a word: `instructions`, `skills.paths`, `skills.urls`, `unresolved`
 *     under the config's label, in each place it reads one: its config folder (config.json too), .kilo and .kilocode,
 *     the project, $KILO_CONFIG_DIR, $KILO_CONFIG. opencode's own folders are not read.
 * K6. A linked worktree's session, which is where Tars's agents work, misses what Kilo reads in the main worktree: the
 *     skills of its .kilo, .kilocode, .claude and .agents folders. Its AGENTS.md, rules and configs are not read.
 *     Named `repo:{main-worktree}/`, never by the main worktree's path or folder name.
 * K7. An agent's own prompt is missing or another agent's is listed: the .md under agent, agents, mode and modes of its
 *     config folders, which replace or add an agent's prompt, a linked file or folder inside the project too (a link
 *     leaving it is neither listed nor opened); a file under agent or agents is named by its path below that folder
 *     (team/code), so only code.md and mode/code.md name the agent code; mode and modes are read one level deep; a
 *     project's file replaces the one of the user's config folder (~/.config/kilo) of the same name, and no other of the
 *     user's; an agent's `prompt` in a config is `unresolved`. An agent's name never leads out of its folder.
 * K8. Kilo's memory of the project is missing when it is on, or listed when it is off (its default): its three files,
 *     under `{project}`, never the folder made of the project's name.
 * K9. Tars's own rules, ~/.tars/AGENTS.md or CLAUDE.md, are listed: Kilo does not read them.
 * K10. With KILO_DISABLE_PROJECT_CONFIG set, its project AGENTS.md, configs, skills and agent files are left out,
 *      while its project legacy rules and user files are still read.
 */

const sha = (b: string | Buffer) => createHash('sha256').update(b).digest('hex');
/** qwen's two auto memory indexes, listed for every qwen session (C23). */
const QWEN_MEMORY = ['user:~/.qwen/memories/MEMORY.md', 'user:~/.qwen/projects/{project}/memory/MEMORY.md'];

let root: string;
let home: string;
let project: string;
beforeEach(() => {
  root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'start-context-')));
  home = path.join(root, 'home');
  project = path.join(home, 'code', 'app');
  fs.mkdirSync(path.join(project, '.git'), { recursive: true });
});
afterEach(() => fs.rmSync(root, { recursive: true, force: true }));

/** The labels, leaving out a file above the test's own folder (claude and pi read up to the filesystem's root). */
const inSandbox = (labels: string[], cwd: string) => {
  const depth = path.relative(root, cwd).split(path.sep).length;
  return labels.filter(l => !l.startsWith(`repo:${'../'.repeat(depth)}`));
};
const write = (file: string, text: string) => { fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, text); };
const ctxOf = (binary: string, cwd = project, env: Record<string, string | undefined> = {}, args?: string) =>
  startContextOf(binary, hashedFiles(instructionFilesOf({ binary, cwd, home, env, args, dataDir: path.join(home, '.tars') })));

/** The start of the line Tars gives a claude, with its option (providers/cli-provider.ts). */
const BOTH = `claude --settings '{"crossSessionInbound":"refuse","pluginConfigs":{"cc-plugin-agents-md@builtin":{"options":{"instructionFiles":"claude-md-and-agents-md"}}}}'`;

describe('the AGENTS.md this Claude Code reads (C28)', () => {
  const named = (claudeVersion: string | null | undefined, args = BOTH, env: Record<string, string> = {}) =>
    inSandbox(instructionFilesOf({ binary: 'claude', cwd: project, home, env, args, claudeVersion, dataDir: path.join(home, '.tars') }).map(f => f.label), project)
      .filter(l => l.endsWith('AGENTS.md'));
  const PROJECT = ['repo:AGENTS.md', 'repo:.claude/AGENTS.md'];
  const chose = (instructionFiles: string, name = 'cc-plugin-agents-md@builtin') =>
    write(path.join(home, '.claude', 'settings.json'), JSON.stringify({ pluginConfigs: { [name]: { options: { instructionFiles } } } }));

  it('none for one older than 2.1.281; the project\'s for that one, a newer one and one not known', () => {
    write(path.join(project, 'AGENTS.md'), 'a');
    for (const old of ['2.1.280', '2.1.277', '2.1.276', '2.0.300']) expect(named(old), old).toEqual([]);
    for (const v of ['2.1.281', '2.1.354', null, undefined]) expect(named(v), String(v)).toEqual(PROJECT);
  });

  it('with nothing asked on its line, only where no CLAUDE.md is, in the folder or above it', () => {
    write(path.join(project, 'AGENTS.md'), 'a');
    expect(named('2.1.354', 'claude')).toEqual(PROJECT);
    for (const at of [path.join(project, 'CLAUDE.md'), path.join(project, 'CLAUDE.local.md'), path.join(project, '.claude', 'CLAUDE.md'), path.join(home, 'code', 'CLAUDE.md'), path.join(home, 'code', '.claude', 'CLAUDE.md')]) {
      write(at, 'c');
      expect(named('2.1.354', 'claude'), at).toEqual([]);
      expect(named('2.1.354'), at).toEqual(PROJECT);
      fs.rmSync(at);
    }
  });

  it('the user\'s own CLAUDE.md does not count, nor is it listed twice, and a folder above gives its .claude/AGENTS.md', () => {
    write(path.join(home, '.claude', 'CLAUDE.md'), 'u');
    write(path.join(home, 'code', '.claude', 'AGENTS.md'), 'above');
    expect(named('2.1.354', 'claude')).toEqual([...PROJECT, 'repo:../.claude/AGENTS.md']);
    expect(ctxOf('claude').files.filter(f => f.sha256 === sha('u')).map(f => f.path)).toEqual(['user:~/.claude/CLAUDE.md']);
  });

  it('none when the user chose CLAUDE.md alone, in the config folder this Claude runs on; a task\'s own words choose nothing', () => {
    write(path.join(project, 'AGENTS.md'), 'a');
    chose('claude-md');
    expect(named('2.1.354', 'claude')).toEqual([]);
    expect(named('2.1.354', 'claude -- "instructionFiles":"claude-md-and-agents-md"')).toEqual([]);
    expect(named('2.1.354', 'claude', { CLAUDE_CONFIG_DIR: path.join(home, 'other') })).toEqual(PROJECT);
    chose('managed-only');
    expect(named('2.1.354', 'claude')).toEqual([]);
    // The name an older one knows the option by, and the one it ignores.
    chose('claude-md', 'agents-md@builtin');
    expect(named('2.1.284', 'claude')).toEqual([]);
    expect(named('2.1.354', 'claude')).toEqual([]);
    chose('claude-md');
    expect(named('2.1.284', 'claude')).toEqual(PROJECT);
    chose('claude-md-and-agents-md');
    write(path.join(project, 'CLAUDE.md'), 'c');
    expect(named('2.1.354', 'claude')).toEqual(PROJECT);
  });

  it('one a CLAUDE.md imports is read by any version, the user\'s own included', () => {
    write(path.join(project, 'AGENTS.md'), 'a');
    write(path.join(project, 'CLAUDE.md'), '@AGENTS.md\n');
    expect(named('2.1.276')).toEqual(['repo:AGENTS.md']);
    fs.rmSync(path.join(project, 'CLAUDE.md'));
    write(path.join(home, '.claude', 'AGENTS.md'), 'u');
    expect(named('2.1.354')).toEqual(PROJECT);
    write(path.join(home, '.claude', 'CLAUDE.md'), '# Me\n\n@AGENTS.md\n');
    expect(named('2.1.354')).toEqual([...PROJECT, 'user:~/.claude/AGENTS.md']);
    expect(named('2.1.276')).toEqual(['user:~/.claude/AGENTS.md']);
  });
});

describe('a file absent, present, changed (C1, C2)', () => {
  it('lists an absent file with a null hash, and a present one with the hash of its bytes', () => {
    write(path.join(project, 'AGENTS.md'), 'Run the tests.\n');
    const ctx = ctxOf('codex');
    expect(ctx.files).toContainEqual({ path: 'repo:AGENTS.md', sha256: sha('Run the tests.\n') });
    expect(ctx.files).toContainEqual({ path: 'repo:AGENTS.override.md', sha256: null });
    expect(ctx.files).toContainEqual({ path: 'user:~/.codex/AGENTS.md', sha256: null });
  });

  it('an empty file is not an absent one', () => {
    write(path.join(project, 'AGENTS.md'), '');
    expect(ctxOf('codex').files).toContainEqual({ path: 'repo:AGENTS.md', sha256: sha('') });
  });

  it('a byte changed changes that file\'s hash and the global one, and nothing else', () => {
    write(path.join(project, 'AGENTS.md'), 'Run the tests.\n');
    write(path.join(home, '.codex', 'AGENTS.md'), 'Be brief.\n');
    const before = ctxOf('codex');
    expect(ctxOf('codex')).toEqual(before);
    write(path.join(project, 'AGENTS.md'), 'Run the tests!\n');
    const after = ctxOf('codex');
    expect(after.sha256).not.toBe(before.sha256);
    const changed = after.files.filter((f, i) => f.sha256 !== before.files[i].sha256).map(f => f.path);
    expect(changed).toEqual(['repo:AGENTS.md']);
    expect(after.files.map(f => f.path)).toEqual(before.files.map(f => f.path));
  });

  it('a file appearing changes the global hash', () => {
    const before = ctxOf('codex');
    write(path.join(project, 'AGENTS.override.md'), 'x');
    expect(ctxOf('codex').sha256).not.toBe(before.sha256);
  });

  it('the global hash names the harness: the same files under another harness hash differently', () => {
    const files = [{ path: './AGENTS.md', sha256: null }];
    expect(startContextOf('pi', files).sha256).not.toBe(startContextOf('opencode', files).sha256);
    expect(startContextOf('pi', files).sha256).toMatch(/^[0-9a-f]{64}$/);
  });
});

describe('a harness with no instruction file (C3)', () => {
  it('gives an empty list and a hash, never nothing', () => {
    write(path.join(project, 'AGENTS.md'), 'x');
    for (const binary of ['grok', 'some-cli-tars-does-not-know']) {
      const ctx = ctxOf(binary);
      expect(ctx.files).toEqual([]);
      expect(ctx.sha256).toMatch(/^[0-9a-f]{64}$/);
    }
  });
});

describe('no folder of the owner in a label (C4)', () => {
  it('types every label, and none holds a path of this machine', () => {
    write(path.join(project, 'CLAUDE.md'), 'x');
    write(path.join(home, 'code', 'CLAUDE.md'), 'y');
    const outside = path.join(root, 'elsewhere', 'codex');
    const instructions = path.join(root, 'Resources', 'super-agent-instructions.md');
    write(instructions, 'z');
    const all = [
      ctxOf('claude', project, { CLAUDE_CODE_ADDITIONAL_DIRECTORIES_CLAUDE_MD: '1' }, `claude --append-system-prompt-file '${instructions}'`),
      ctxOf('codex', project, { CODEX_HOME: outside }), ctxOf('gemini'), ctxOf('qwen'), ctxOf('pi'), ctxOf('opencode'), ctxOf('kilo'),
    ];
    for (const ctx of all) {
      for (const f of ctx.files) {
        expect(f.path, f.path).toMatch(/^(repo:(\.\.\/)*[^/\\~$][^\\]*|user:(~|\$[A-Z_]+)\/[^\\]+|tars:[a-z-]+(\.md)?|tars:CLAUDE\.md)$/);
        expect(f.path.includes(root), f.path).toBe(false);
        expect(f.path.includes(os.homedir()), f.path).toBe(false);
        expect(path.isAbsolute(f.path.replace(/^[a-z]+:/, '')), f.path).toBe(false);
      }
    }
    expect(ctxOf('codex', project, { CODEX_HOME: outside }).files.map(f => f.path)).toContain('user:$CODEX_HOME/AGENTS.md');
    // A variable pointing under the home is named by the variable too (C27): the folder's name is the user's choice.
    expect(ctxOf('codex', project, { CODEX_HOME: path.join(home, '.codex') }).files.map(f => f.path)).toContain('user:$CODEX_HOME/AGENTS.md');
  });
});

describe('each harness\'s files (C5, C6, C7)', () => {
  it('claude: its folder\'s three, the user\'s in its config folder, Tars\'s own when it has it read, the folders above when present', () => {
    write(path.join(home, 'code', 'CLAUDE.md'), 'above');
    const env = { CLAUDE_CODE_ADDITIONAL_DIRECTORIES_CLAUDE_MD: '1' };
    expect(inSandbox(ctxOf('claude', project, env, BOTH).files.map(f => f.path), project)).toEqual([
      'repo:CLAUDE.md', 'repo:CLAUDE.local.md', 'repo:.claude/CLAUDE.md', 'repo:AGENTS.md', 'repo:.claude/AGENTS.md',
      'repo:../CLAUDE.md',
      'user:~/.claude/CLAUDE.md',
      'tars:CLAUDE.md',
    ]);
    // BAC-1071: a project whose rules are its AGENTS.md alone (Claude Code 2.1.281 and later reads it), here and above.
    write(path.join(project, 'AGENTS.md'), 'rules');
    write(path.join(home, 'code', 'AGENTS.md'), 'above, in AGENTS.md');
    const files = ctxOf('claude', project, env, BOTH).files;
    expect(files).toContainEqual({ path: 'repo:AGENTS.md', sha256: sha('rules') });
    expect(files).toContainEqual({ path: 'repo:../AGENTS.md', sha256: sha('above, in AGENTS.md') });
    // Not read without the variable; another account's folder for the user's file.
    const account = path.join(home, '.claude-accounts', 'a2');
    const paths = ctxOf('claude', project, { CLAUDE_CONFIG_DIR: account }).files.map(f => f.path);
    expect(paths).toContain('user:$CLAUDE_CONFIG_DIR/CLAUDE.md');
    expect(paths).not.toContain('user:~/.claude/CLAUDE.md');
    expect(paths).not.toContain('tars:CLAUDE.md');
  });

  it('claude: the file of --append-system-prompt-file, under Tars\'s name', () => {
    const file = path.join(root, 'Resources', 'super-agent-instructions.md');
    write(file, 'You orchestrate.\n');
    const ctx = ctxOf('claude', project, {}, `claude --add-dir '/x' --append-system-prompt-file '${file}' 'go'`);
    expect(ctx.files).toContainEqual({ path: INJECTED.orchestrator, sha256: sha('You orchestrate.\n') });
  });

  it('codex: from the repository\'s root down, never above it, and its own folder', () => {
    const sub = path.join(project, 'pkg');
    fs.mkdirSync(sub);
    write(path.join(project, 'AGENTS.md'), 'root');
    write(path.join(home, 'code', 'AGENTS.md'), 'above the repository');
    expect(ctxOf('codex', sub).files.map(f => f.path)).toEqual([
      'repo:AGENTS.override.md', 'repo:AGENTS.md', 'repo:CLAUDE.md',
      'repo:../AGENTS.md',
      'user:~/.codex/AGENTS.override.md', 'user:~/.codex/AGENTS.md',
    ]);
  });

  it('gemini, qwen, pi, opencode', () => {
    expect(ctxOf('gemini').files.map(f => f.path)).toEqual(['repo:GEMINI.md', 'user:~/.gemini/GEMINI.md']);
    expect(ctxOf('qwen').files.map(f => f.path)).toEqual([
      'repo:QWEN.md', 'repo:AGENTS.md', 'user:~/.qwen/QWEN.md', 'user:~/.qwen/AGENTS.md', ...QWEN_MEMORY,
    ]);
    expect(inSandbox(ctxOf('pi').files.map(f => f.path), project)).toEqual([
      'repo:AGENTS.md', 'repo:CLAUDE.md',
      ...['AGENTS.md', 'CLAUDE.md', 'SYSTEM.md', 'APPEND_SYSTEM.md'].map(f => `user:~/.pi/agent/${f}`),
    ]);
    expect(ctxOf('opencode').files.map(f => f.path)).toEqual([
      'repo:AGENTS.md', 'repo:CLAUDE.md', 'repo:CONTEXT.md', 'user:~/.config/opencode/AGENTS.md', 'user:~/.claude/CLAUDE.md',
    ]);
  });

  it('a folder above lists only what is there', () => {
    const deep = path.join(project, 'a', 'b', 'c');
    fs.mkdirSync(deep, { recursive: true });
    write(path.join(project, 'a', 'QWEN.md'), 'q');
    expect(ctxOf('qwen', deep).files.map(f => f.path)).toEqual([
      'repo:QWEN.md', 'repo:AGENTS.md', 'repo:../../QWEN.md',
      'user:~/.qwen/QWEN.md', 'user:~/.qwen/AGENTS.md', ...QWEN_MEMORY,
    ]);
  });
});

describe('--append-system-prompt-file in a command (C8)', () => {
  it('reads the path as the providers quote it', () => {
    expect(appendSystemPromptFileOf(`claude --append-system-prompt-file '/a/b c/x.md' 'task'`)).toBe('/a/b c/x.md');
    expect(appendSystemPromptFileOf(`claude --append-system-prompt-file '/a/it'\\''s/x.md'`)).toBe("/a/it's/x.md");
    expect(appendSystemPromptFileOf(['-l', '-c', `claude --append-system-prompt-file '/x.md'`])).toBe('/x.md');
    expect(appendSystemPromptFileOf(`claude 'go'`)).toBeUndefined();
    expect(appendSystemPromptFileOf(undefined)).toBeUndefined();
  });
});

describe('what Tars injects (C9, C10)', () => {
  it('is hashed as injected, under its own name', () => {
    expect(injectedEntry('guide', 'How Tars works.')).toEqual({ path: INJECTED.guide, sha256: sha(Buffer.from('How Tars works.', 'utf8')) });
  });

  it('noted before a spawn, is taken by that spawn once, and not past its window', () => {
    notePromptInjection('a1', 'guide', 'G', 1000);
    notePromptInjection('a1', 'memory', 'M', 1000);
    expect(takePromptInjections('a1', 2000)).toEqual([injectedEntry('guide', 'G'), injectedEntry('memory', 'M')]);
    expect(takePromptInjections('a1', 2000)).toEqual([]);
    notePromptInjection('a2', 'guide', 'G', 1000);
    expect(takePromptInjections('a2', 1000 + 61_000)).toEqual([]);
    expect(takePromptInjections('a2', 1000)).toEqual([]);
  });

  it('noted twice before one spawn, keeps the first', () => {
    notePromptInjection('a3', 'guide', 'first', 1000);
    notePromptInjection('a3', 'guide', 'second', 1001);
    expect(takePromptInjections('a3', 1002)).toEqual([injectedEntry('guide', 'first')]);
  });

  it('added to a list, once, the first kept, the global hash moving with it', () => {
    const files = [{ path: './AGENTS.md', sha256: null }];
    const once = withInjected(files, injectedEntry('bootstrap', 'B'));
    expect(once).toEqual([...files, injectedEntry('bootstrap', 'B')]);
    expect(withInjected(once, injectedEntry('bootstrap', 'B2'))).toBe(once);
    expect(startContextOf('claude', once).sha256).not.toBe(startContextOf('claude', files).sha256);
    expect(files).toHaveLength(1);
  });

  it('goes to the session already open when it takes it, else waits for the next spawn (C11)', () => {
    const taken: string[] = [];
    setOpenSessionSink((agentId, entry) => {
      if (agentId !== 'open') return false;
      taken.push(entry.path);
      return true;
    });
    try {
      notePromptInjection('open', 'guide', 'G', 1000);
      expect(taken).toEqual([INJECTED.guide]);
      expect(takePromptInjections('open', 1000)).toEqual([]);
      notePromptInjection('closed', 'guide', 'G', 1000);
      expect(takePromptInjections('closed', 1000)).toEqual([injectedEntry('guide', 'G')]);
    } finally {
      setOpenSessionSink(undefined);
    }
  });
});

const skill = (dir: string, name: string, text = `---\nname: ${name}\ndescription: ${name}\n---\n`) => write(path.join(dir, name, 'SKILL.md'), text);
const labels = (binary: string, cwd = project, env: Record<string, string | undefined> = {}) =>
  inSandbox(ctxOf(binary, cwd, env).files.map(f => f.path), cwd);
const entry = (binary: string, label: string, cwd = project, env: Record<string, string | undefined> = {}) =>
  ctxOf(binary, cwd, env).files.find(f => f.path === label);
/** Whether this process can be refused a read (root reads anything; Windows has no chmod 000). */
const permissionsBite = process.platform !== 'win32' && process.getuid?.() !== 0;

describe('skills, as each CLI lists them at its start (C12, C20)', () => {
  let sub: string;
  beforeEach(() => {
    sub = path.join(project, 'pkg');
    skill(path.join(project, '.agents', 'skills'), 'repo-agents');
    write(path.join(project, '.agents', 'skills', 'repo-agents', 'notes.md'), 'beside the skill');
    fs.mkdirSync(path.join(project, '.agents', 'skills', 'no-skill-file'), { recursive: true });
    skill(path.join(project, '.codex', 'skills'), 'repo-codex');
    skill(path.join(project, '.qwen', 'skills'), 'repo-qwen');
    skill(path.join(project, '.claude', 'skills'), 'repo-claude');
    skill(path.join(project, '.opencode', 'skills'), 'repo-opencode');
    skill(path.join(project, '.opencode', 'skill'), 'repo-opencode1');
    skill(path.join(project, '.pi', 'skills'), 'repo-pi');
    skill(path.join(sub, '.agents', 'skills'), 'sub-agents');
    skill(path.join(home, 'code', '.agents', 'skills'), 'above-repo');
    skill(path.join(home, '.agents', 'skills'), 'home-agents');
    skill(path.join(home, '.claude', 'skills'), 'home-claude');
    skill(path.join(home, '.codex', 'skills'), 'home-codex');
    skill(path.join(home, '.qwen', 'skills'), 'home-qwen');
    skill(path.join(home, '.pi', 'agent', 'skills'), 'home-pi');
    skill(path.join(home, '.config', 'opencode', 'skills'), 'home-opencode');
    skill(path.join(home, '.config', 'opencode', 'skill'), 'home-opencode1');
  });
  const skillsOf = (binary: string, cwd: string) => labels(binary, cwd).filter(l => l.includes('/skills/') || l.includes('/skill/'));

  it('codex: .agents/skills and .codex/skills from the repository\'s root to its folder, its own, ~/.agents/skills', () => {
    expect(skillsOf('codex', sub)).toEqual([
      'repo:.agents/skills/sub-agents/SKILL.md',
      'repo:../.agents/skills/repo-agents/SKILL.md', 'repo:../.codex/skills/repo-codex/SKILL.md',
      'user:~/.codex/skills/home-codex/SKILL.md', 'user:~/.agents/skills/home-agents/SKILL.md',
    ]);
  });

  it('qwen: its folder\'s .qwen/skills and .agents/skills only, ~/.qwen/skills, ~/.agents/skills', () => {
    expect(skillsOf('qwen', project)).toEqual([
      'repo:.qwen/skills/repo-qwen/SKILL.md', 'repo:.agents/skills/repo-agents/SKILL.md',
      'user:~/.qwen/skills/home-qwen/SKILL.md', 'user:~/.agents/skills/home-agents/SKILL.md',
    ]);
    expect(skillsOf('qwen', sub)).toEqual([
      'repo:.agents/skills/sub-agents/SKILL.md',
      'user:~/.qwen/skills/home-qwen/SKILL.md', 'user:~/.agents/skills/home-agents/SKILL.md',
    ]);
  });

  it('pi: its agent folder\'s and ~/.agents/skills, none of the project\'s', () => {
    expect(skillsOf('pi', sub)).toEqual(['user:~/.pi/agent/skills/home-pi/SKILL.md', 'user:~/.agents/skills/home-agents/SKILL.md']);
  });

  it('opencode: four folders from its folder to the repository\'s root, its config\'s two, ~/.agents and ~/.claude', () => {
    expect(skillsOf('opencode', sub)).toEqual([
      'repo:.agents/skills/sub-agents/SKILL.md',
      'repo:../.opencode/skills/repo-opencode/SKILL.md', 'repo:../.opencode/skill/repo-opencode1/SKILL.md',
      'repo:../.agents/skills/repo-agents/SKILL.md', 'repo:../.claude/skills/repo-claude/SKILL.md',
      'user:~/.config/opencode/skills/home-opencode/SKILL.md', 'user:~/.config/opencode/skill/home-opencode1/SKILL.md',
      'user:~/.agents/skills/home-agents/SKILL.md', 'user:~/.claude/skills/home-claude/SKILL.md',
    ]);
  });

  it('hashes the SKILL.md\'s bytes, and a change to it moves the global hash', () => {
    const label = 'user:~/.agents/skills/home-agents/SKILL.md';
    const before = ctxOf('codex');
    expect(before.files.find(f => f.path === label)?.sha256).toBe(sha(fs.readFileSync(path.join(home, '.agents', 'skills', 'home-agents', 'SKILL.md'))));
    skill(path.join(home, '.agents', 'skills'), 'home-agents', 'changed');
    expect(ctxOf('codex').sha256).not.toBe(before.sha256);
  });
});

describe('qwen\'s rules, imports and context.fileName (C13, C14, C15, C20)', () => {
  it('lists every .md of .qwen/rules from the repository\'s root to its folder, and of ~/.qwen/rules, sub-folders included', () => {
    const sub = path.join(project, 'pkg');
    write(path.join(project, '.qwen', 'rules', 'base.md'), 'b');
    write(path.join(project, '.qwen', 'rules', 'deep', 'n.md'), 'n');
    write(path.join(project, '.qwen', 'rules', 'cond.md'), '---\npaths:\n  - "**/*.ts"\n---\nc');
    write(path.join(home, '.qwen', 'rules', 'r.md'), 'r');
    const rules = labels('qwen', sub).filter(l => l.includes('/rules/'));
    expect(rules).toEqual([
      'repo:../.qwen/rules/base.md', 'repo:../.qwen/rules/cond.md', 'repo:../.qwen/rules/deep/n.md',
      'user:~/.qwen/rules/r.md',
    ]);
    const qwenHome = path.join(root, 'qwen-home');
    write(path.join(qwenHome, 'rules', 'x.md'), 'x');
    expect(labels('qwen', project, { QWEN_HOME: qwenHome })).toContain('user:$QWEN_HOME/rules/x.md');
  });

  it('lists what QWEN.md and AGENTS.md import with @, under the importer\'s label, once, inside its repository', () => {
    write(path.join(project, 'QWEN.md'), 'Read @docs/style.md and @missing.md and mail@example.com, then @../../outside.md\n');
    write(path.join(project, 'docs', 'style.md'), 'Style. See @./deeper.md\n');
    write(path.join(project, 'docs', 'deeper.md'), 'Deeper. Back to @style.md\n');
    write(path.join(home, 'outside.md'), 'outside the repository');
    const files = ctxOf('qwen').files;
    expect(files.filter(f => f.path.includes('#import'))).toEqual([
      { path: 'repo:QWEN.md#import-1', sha256: sha('Style. See @./deeper.md\n') },
      { path: 'repo:QWEN.md#import-1#import-1', sha256: sha('Deeper. Back to @style.md\n') },
    ]);
  });

  it('reads context.fileName from its settings: it replaces QWEN.md and AGENTS.md; an empty list keeps them', () => {
    write(path.join(project, 'CONTEXT.md'), 'c');
    write(path.join(home, '.qwen', 'settings.json'), JSON.stringify({ context: { fileName: ['CONTEXT.md'] } }));
    expect(labels('qwen').filter(l => !l.includes('/rules/') && !l.includes('/skills/'))).toEqual(['repo:CONTEXT.md', 'user:~/.qwen/CONTEXT.md', ...QWEN_MEMORY]);
    write(path.join(home, '.qwen', 'settings.json'), JSON.stringify({ context: { fileName: [] } }));
    expect(labels('qwen')).toEqual(['repo:QWEN.md', 'repo:AGENTS.md', 'user:~/.qwen/QWEN.md', 'user:~/.qwen/AGENTS.md', ...QWEN_MEMORY]);
  });

  it('lists no QWEN.md below its folder, nor .qwen/QWEN.md', () => {
    write(path.join(project, 'other', 'QWEN.md'), 'below');
    write(path.join(project, '.qwen', 'QWEN.md'), 'dot');
    expect(labels('qwen')).toEqual(['repo:QWEN.md', 'repo:AGENTS.md', 'user:~/.qwen/QWEN.md', 'user:~/.qwen/AGENTS.md', ...QWEN_MEMORY]);
  });
});

describe('codex\'s config.toml, and one file per folder (C16, C17, C20)', () => {
  it('reads the fallback names after AGENTS.md, and hashes the instructions file and developer_instructions under the config\'s keys', () => {
    write(path.join(project, 'CONTEXT.md'), 'fallback');
    const instructions = path.join(root, 'elsewhere', 'base.md');
    write(instructions, 'base instructions');
    write(path.join(home, '.codex', 'config.toml'), [
      'project_doc_fallback_filenames = ["CONTEXT.md"]',
      'developer_instructions = "Be careful."',
      `model_instructions_file = ${JSON.stringify(instructions)}`,
      '',
    ].join('\n'));
    const files = ctxOf('codex').files;
    expect(files).toContainEqual({ path: 'repo:CONTEXT.md', sha256: sha('fallback') });
    expect(files).toContainEqual({ path: 'repo:AGENTS.md', sha256: null });
    expect(files).toContainEqual({ path: 'user:~/.codex/config.toml#model_instructions_file', sha256: sha('base instructions') });
    expect(files).toContainEqual({ path: 'user:~/.codex/config.toml#developer_instructions', sha256: sha(Buffer.from('Be careful.', 'utf8')) });
    for (const f of files) expect(f.path.includes(root), f.path).toBe(false);
  });

  it('codex reads a CLAUDE.md where there is no AGENTS.md, since Tars tells it to at each launch (BAC-1071)', () => {
    write(path.join(project, 'CLAUDE.md'), 'claude rules');
    expect(entry('codex', 'repo:CLAUDE.md')).toEqual({ path: 'repo:CLAUDE.md', sha256: sha('claude rules') });
    write(path.join(project, 'AGENTS.md'), 'rules');
    expect(labels('codex')).not.toContain('repo:CLAUDE.md');
  });

  it('a config.toml that is not TOML is unreadable', () => {
    write(path.join(home, '.codex', 'config.toml'), 'this is = = not toml [');
    expect(entry('codex', 'user:~/.codex/config.toml')).toEqual({ path: 'user:~/.codex/config.toml', sha256: UNREADABLE });
  });

  it('codex reads AGENTS.override.md alone when it is there; pi AGENTS.md, else CLAUDE.md, in each folder', () => {
    write(path.join(project, 'AGENTS.override.md'), 'o');
    write(path.join(project, 'AGENTS.md'), 'a');
    expect(labels('codex').slice(0, 1)).toEqual(['repo:AGENTS.override.md']);
    expect(labels('codex')).not.toContain('repo:AGENTS.md');
    write(path.join(project, 'CLAUDE.md'), 'c');
    write(path.join(home, 'code', 'CLAUDE.md'), 'above');
    write(path.join(home, '.pi', 'agent', 'CLAUDE.md'), 'pi claude');
    expect(labels('pi')).toEqual([
      'repo:AGENTS.md', 'repo:../CLAUDE.md',
      'user:~/.pi/agent/AGENTS.md', 'user:~/.pi/agent/CLAUDE.md', 'user:~/.pi/agent/SYSTEM.md', 'user:~/.pi/agent/APPEND_SYSTEM.md',
    ]);
    expect(entry('pi', 'user:~/.pi/agent/AGENTS.md')?.sha256).toBeNull();
  });

  it('lists none of what the measure found unread: pi\'s .pi/SYSTEM.md, codex\'s prompts and ~/.claude/skills', () => {
    write(path.join(project, '.pi', 'SYSTEM.md'), 's');
    write(path.join(project, '.pi', 'APPEND_SYSTEM.md'), 'a');
    write(path.join(home, '.codex', 'prompts', 'p.md'), 'p');
    skill(path.join(home, '.claude', 'skills'), 'home-claude');
    expect(labels('pi').some(l => l.includes('.pi/SYSTEM') || l.includes('.pi/APPEND'))).toBe(false);
    expect(labels('codex').some(l => l.includes('prompts') || l.includes('.claude'))).toBe(false);
  });
});

describe('opencode\'s Claude Code fallback and its config\'s instructions (C18)', () => {
  it('reads CLAUDE.md when no AGENTS.md is there, and ~/.claude/CLAUDE.md when its config folder has none', () => {
    write(path.join(project, 'CLAUDE.md'), 'c');
    write(path.join(home, '.claude', 'CLAUDE.md'), 'hc');
    expect(labels('opencode')).toEqual(['repo:AGENTS.md', 'repo:CLAUDE.md', 'user:~/.config/opencode/AGENTS.md', 'user:~/.claude/CLAUDE.md']);
    expect(entry('opencode', 'repo:CLAUDE.md')?.sha256).toBe(sha('c'));
    write(path.join(project, 'AGENTS.md'), 'a');
    write(path.join(home, '.config', 'opencode', 'AGENTS.md'), 'ga');
    expect(labels('opencode')).toEqual(['repo:AGENTS.md', 'user:~/.config/opencode/AGENTS.md']);
  });

  it('lists a config\'s instructions as unresolved, under the config\'s label', () => {
    write(path.join(project, 'opencode.json'), JSON.stringify({ instructions: ['extra/*.md'] }));
    write(path.join(home, '.config', 'opencode', 'opencode.jsonc'), '{\n  // mine\n  "instructions": ["~/notes.md"]\n}\n');
    const outside = path.join(root, 'elsewhere', 'oc.json');
    write(outside, JSON.stringify({ instructions: ['x.md'] }));
    const files = ctxOf('opencode', project, { OPENCODE_CONFIG: outside }).files;
    expect(files).toContainEqual({ path: 'repo:opencode.json#instructions', sha256: UNRESOLVED });
    expect(files).toContainEqual({ path: 'user:~/.config/opencode/opencode.jsonc#instructions', sha256: UNRESOLVED });
    expect(files).toContainEqual({ path: 'user:$OPENCODE_CONFIG#instructions', sha256: UNRESOLVED });
    write(path.join(project, 'opencode.json'), JSON.stringify({ model: 'x' }));
    expect(ctxOf('opencode').files.map(f => f.path)).not.toContain('repo:opencode.json#instructions');
  });
});

describe('absent or unreadable (C19)', () => {
  it('a folder in a file\'s place is unreadable, never absent; a path through a file is absent', () => {
    fs.mkdirSync(path.join(project, 'AGENTS.md'));
    expect(entry('codex', 'repo:AGENTS.md')).toEqual({ path: 'repo:AGENTS.md', sha256: UNREADABLE });
    const notADir = path.join(root, 'codex-home-is-a-file');
    write(notADir, 'x');
    expect(entry('codex', 'user:$CODEX_HOME/AGENTS.md', project, { CODEX_HOME: notADir })?.sha256).toBeNull();
  });

  it.skipIf(!permissionsBite)('a file or a skills folder it may not read is unreadable', () => {
    write(path.join(project, 'AGENTS.md'), 'secret');
    fs.chmodSync(path.join(project, 'AGENTS.md'), 0o000);
    const skills = path.join(home, '.agents', 'skills');
    skill(skills, 'locked');
    fs.chmodSync(skills, 0o000);
    try {
      expect(entry('codex', 'repo:AGENTS.md')?.sha256).toBe(UNREADABLE);
      expect(entry('codex', 'user:~/.agents/skills')?.sha256).toBe(UNREADABLE);
    } finally {
      fs.chmodSync(path.join(project, 'AGENTS.md'), 0o644);
      fs.chmodSync(skills, 0o755);
    }
  });

  it('every hash is 64 hex, null, unreadable or unresolved, and every label is typed, in a full tree', () => {
    write(path.join(project, 'QWEN.md'), 'See @a.md\n');
    write(path.join(project, 'a.md'), 'a');
    write(path.join(project, 'opencode.json'), '{"instructions":["x"]}');
    write(path.join(home, '.codex', 'config.toml'), 'developer_instructions = "d"\n');
    skill(path.join(home, '.agents', 'skills'), 's');
    write(path.join(home, '.qwen', 'rules', 'r.md'), 'r');
    fs.mkdirSync(path.join(project, 'CLAUDE.md'));
    for (const binary of ['claude', 'codex', 'gemini', 'qwen', 'pi', 'opencode', 'kilo']) {
      for (const f of ctxOf(binary).files) {
        expect(f.sha256 === null || /^[0-9a-f]{64}$/.test(f.sha256) || f.sha256 === UNREADABLE || f.sha256 === UNRESOLVED, `${binary} ${f.path} ${f.sha256}`).toBe(true);
        expect(f.path, f.path).toMatch(/^(repo:(\.\.\/)*[^/\\~$][^\\]*|user:(~\/|\$[A-Z_]+[/#])[^\\]+|tars:[a-z-]+(\.md)?|tars:CLAUDE\.md)$/);
        expect(f.path.includes(root), f.path).toBe(false);
      }
    }
    expect(UNREADABLE).not.toBe(UNRESOLVED);
  });
});

describe('codex\'s own skills, and skills below the first level (C21, C22)', () => {
  it('codex lists the skills it writes into skills/.system, never its marker file', () => {
    const system = path.join(home, '.codex', 'skills', '.system');
    for (const name of ['imagegen', 'openai-docs', 'review-agent', 'skill-creator', 'skill-installer']) skill(system, name);
    write(path.join(system, '.codex-system-skills.marker'), 'fingerprint');
    const listed = labels('codex');
    for (const name of ['imagegen', 'openai-docs', 'review-agent', 'skill-creator', 'skill-installer']) {
      expect(listed).toContain(`user:~/.codex/skills/.system/${name}/SKILL.md`);
    }
    expect(listed.some(l => l.includes('marker'))).toBe(false);
    const elsewhere = path.join(root, 'codex-home');
    skill(path.join(elsewhere, 'skills', '.system'), 'imagegen');
    expect(labels('codex', project, { CODEX_HOME: elsewhere })).toContain('user:$CODEX_HOME/skills/.system/imagegen/SKILL.md');
  });

  it('codex, pi and opencode read a skill at any depth; qwen one level only', () => {
    skill(path.join(project, '.agents', 'skills', 'group'), 'nested-agents');
    skill(path.join(project, '.qwen', 'skills', 'group'), 'nested-qwen');
    skill(path.join(project, '.opencode', 'skills', 'group'), 'nested-opencode');
    skill(path.join(home, '.codex', 'skills', 'g1', 'g2'), 'nested-codex');
    skill(path.join(home, '.agents', 'skills', 'g'), 'nested-home');
    skill(path.join(home, '.pi', 'agent', 'skills', 'group'), 'nested-pi');
    skill(path.join(home, '.config', 'opencode', 'skills', 'g1', 'g2'), 'nested-home-opencode');
    expect(labels('codex')).toEqual(expect.arrayContaining([
      'repo:.agents/skills/group/nested-agents/SKILL.md', 'user:~/.codex/skills/g1/g2/nested-codex/SKILL.md',
      'user:~/.agents/skills/g/nested-home/SKILL.md',
    ]));
    expect(labels('pi')).toEqual(expect.arrayContaining([
      'user:~/.pi/agent/skills/group/nested-pi/SKILL.md', 'user:~/.agents/skills/g/nested-home/SKILL.md',
    ]));
    expect(labels('opencode')).toEqual(expect.arrayContaining([
      'repo:.opencode/skills/group/nested-opencode/SKILL.md', 'repo:.agents/skills/group/nested-agents/SKILL.md',
      'user:~/.config/opencode/skills/g1/g2/nested-home-opencode/SKILL.md', 'user:~/.agents/skills/g/nested-home/SKILL.md',
    ]));
    expect(labels('qwen').filter(l => l.includes('nested'))).toEqual([]);
  });

  it('a linked skill gives its own SKILL.md, and nothing below it when it leaves the skills folder', () => {
    const outside = path.join(root, 'dotfiles', 'my-skill');
    skill(path.dirname(outside), 'my-skill');
    skill(path.join(outside, 'inner'), 'deeper');
    fs.mkdirSync(path.join(home, '.agents', 'skills'), { recursive: true });
    fs.symlinkSync(outside, path.join(home, '.agents', 'skills', 'linked'), 'dir');
    const listed = labels('codex');
    expect(listed).toContain('user:~/.agents/skills/linked/SKILL.md');
    expect(listed.some(l => l.includes('linked/inner'))).toBe(false);
  });
});

describe('qwen\'s auto memory (C23)', () => {
  const key = (dir: string) => (process.platform === 'win32' ? dir.toLowerCase() : dir).replace(/[^a-zA-Z0-9]/g, '-');

  it('lists the user\'s and the project\'s MEMORY.md, the project named by its repository\'s root, never by its path', () => {
    write(path.join(home, '.qwen', 'memories', 'MEMORY.md'), 'user index');
    write(path.join(home, '.qwen', 'projects', key(project), 'memory', 'MEMORY.md'), 'project index');
    write(path.join(project, '.qwen', 'memory', 'MEMORY.md'), 'not read');
    const sub = path.join(project, 'pkg');
    fs.mkdirSync(sub);
    for (const cwd of [project, sub]) {
      const files = ctxOf('qwen', cwd).files;
      expect(files).toContainEqual({ path: QWEN_MEMORY[0], sha256: sha('user index') });
      expect(files).toContainEqual({ path: QWEN_MEMORY[1], sha256: sha('project index') });
      expect(files.some(f => f.path.includes('.qwen/memory/'))).toBe(false);
      for (const f of files) expect(f.path.includes(key(project)), f.path).toBe(false);
    }
  });

  it('under its memory folder\'s variable, else its runtime folder\'s, else its home', () => {
    const base = path.join(root, 'memory-base');
    write(path.join(base, 'memories', 'MEMORY.md'), 'b');
    expect(entry('qwen', 'user:$QWEN_CODE_MEMORY_BASE_DIR/memories/MEMORY.md', project, { QWEN_CODE_MEMORY_BASE_DIR: base, QWEN_RUNTIME_DIR: path.join(root, 'rt') }))
      .toEqual({ path: 'user:$QWEN_CODE_MEMORY_BASE_DIR/memories/MEMORY.md', sha256: sha('b') });
    expect(labels('qwen', project, { QWEN_RUNTIME_DIR: path.join(root, 'rt') })).toContain('user:$QWEN_RUNTIME_DIR/projects/{project}/memory/MEMORY.md');
    expect(labels('qwen', project, { QWEN_HOME: path.join(root, 'qh') })).toContain('user:$QWEN_HOME/memories/MEMORY.md');
  });
});

describe('the rules walk, bounded and inside its folder (C24)', () => {
  const rules = () => path.join(project, '.qwen', 'rules');

  it('follows no link under .qwen/rules, to a folder or to a file, as qwen reads neither', () => {
    const big = path.join(root, 'big');
    for (let i = 0; i < 50; i++) write(path.join(big, `f${i}.md`), `${i}`);
    write(path.join(root, 'one.md'), 'one');
    write(path.join(rules(), 'mine.md'), 'mine');
    fs.symlinkSync(big, path.join(rules(), 'x'), 'dir');
    fs.symlinkSync(path.join(root, 'one.md'), path.join(rules(), 'lf.md'), 'file');
    expect(labels('qwen').filter(l => l.includes('/rules'))).toEqual(['repo:.qwen/rules/mine.md']);
  });

  it('reads a rules folder that is itself a link, as qwen does', () => {
    const elsewhere = path.join(root, 'shared-rules');
    write(path.join(elsewhere, 'r.md'), 'r');
    fs.mkdirSync(path.join(home, '.qwen'), { recursive: true });
    fs.symlinkSync(elsewhere, path.join(home, '.qwen', 'rules'), 'dir');
    expect(labels('qwen')).toContain('user:~/.qwen/rules/r.md');
  });

  it('stops past its rows, keeps those found, and says the rest was not read', () => {
    for (let i = 0; i < WALK_LIMITS.rows + 5; i++) write(path.join(rules(), `r${String(i).padStart(4, '0')}.md`), `${i}`);
    const files = ctxOf('qwen').files.filter(f => f.path.startsWith('repo:.qwen/rules'));
    expect(files.filter(f => f.path.startsWith('repo:.qwen/rules/'))).toHaveLength(WALK_LIMITS.rows);
    expect(files).toContainEqual({ path: 'repo:.qwen/rules', sha256: UNREADABLE });
  });

  it('stops past its depth', () => {
    const parts = Array.from({ length: WALK_LIMITS.depth + 1 }, (_, i) => `d${i}`);
    write(path.join(rules(), ...parts, 'bottom.md'), 'b');
    write(path.join(rules(), 'top.md'), 't');
    const files = ctxOf('qwen').files.filter(f => f.path.startsWith('repo:.qwen/rules'));
    expect(files.some(f => f.path.endsWith('bottom.md'))).toBe(false);
    expect(files).toContainEqual({ path: 'repo:.qwen/rules/top.md', sha256: sha('t') });
    expect(files).toContainEqual({ path: 'repo:.qwen/rules', sha256: UNREADABLE });
  });

  it('stops past the entries it reads, .md or not', () => {
    fs.mkdirSync(rules(), { recursive: true });
    for (let i = 0; i < WALK_LIMITS.entries + 1; i++) fs.writeFileSync(path.join(rules(), `n${i}.txt`), '');
    expect(entry('qwen', 'repo:.qwen/rules')).toEqual({ path: 'repo:.qwen/rules', sha256: UNREADABLE });
  });
});

describe.skipIf(process.platform === 'win32')('a FIFO in a listed file\'s place (C25)', () => {
  /** A writer that unblocks a read stuck on the FIFO after 2 s, so the old build fails on its time, never hangs. */
  const feed = (fifo: string) => spawn('sh', ['-c', 'sleep 2; while :; do printf x > "$1"; done', 'sh', fifo], { stdio: 'ignore' });

  it.each([
    ['codex', 'repo:AGENTS.md', () => path.join(project, 'AGENTS.md')],
    ['qwen', 'repo:QWEN.md', () => path.join(project, 'QWEN.md')],
    ['codex', 'user:~/.codex/config.toml', () => path.join(home, '.codex', 'config.toml')],
  ] as const)('%s, %s: unreadable, at once', (binary, label, fileOf) => {
    const fifo = fileOf();
    fs.mkdirSync(path.dirname(fifo), { recursive: true });
    execFileSync('mkfifo', [fifo]);
    const feeder = feed(fifo);
    try {
      const t0 = Date.now();
      const got = entry(binary, label);
      expect(Date.now() - t0).toBeLessThan(1000);
      expect(got).toEqual({ path: label, sha256: UNREADABLE });
    } finally {
      feeder.kill('SIGKILL');
    }
  });
});

describe('a file too large to read (C25)', () => {
  it('is unreadable, without being read', () => {
    const file = path.join(project, 'AGENTS.md');
    fs.writeFileSync(file, '');
    fs.truncateSync(file, MAX_FILE_BYTES + 1);
    expect(entry('codex', 'repo:AGENTS.md')).toEqual({ path: 'repo:AGENTS.md', sha256: UNREADABLE });
    fs.truncateSync(file, MAX_FILE_BYTES);
    expect(entry('codex', 'repo:AGENTS.md')?.sha256).toMatch(/^[0-9a-f]{64}$/);
  });
});

describe('opencode\'s other files (C26)', () => {
  it('reads CONTEXT.md when neither AGENTS.md nor CLAUDE.md is there', () => {
    write(path.join(project, 'CONTEXT.md'), 'ctx');
    expect(labels('opencode').slice(0, 3)).toEqual(['repo:AGENTS.md', 'repo:CLAUDE.md', 'repo:CONTEXT.md']);
    expect(entry('opencode', 'repo:CONTEXT.md')?.sha256).toBe(sha('ctx'));
    write(path.join(project, 'CLAUDE.md'), 'c');
    expect(labels('opencode')).not.toContain('repo:CONTEXT.md');
  });

  it('reads the skills of ~/.opencode and of OPENCODE_CONFIG_DIR, whose AGENTS.md replaces its config folder\'s', () => {
    const dir = path.join(root, 'oc-dir');
    skill(path.join(home, '.opencode', 'skills'), 'dot-a');
    skill(path.join(home, '.opencode', 'skill'), 'dot-b');
    write(path.join(home, '.opencode', 'AGENTS.md'), 'not read');
    skill(path.join(dir, 'skills'), 'dir-a');
    write(path.join(dir, 'AGENTS.md'), 'dir agents');
    write(path.join(home, '.config', 'opencode', 'AGENTS.md'), 'replaced');
    skill(path.join(home, '.config', 'opencode', 'skills'), 'xdg-a');
    const listed = labels('opencode', project, { OPENCODE_CONFIG_DIR: dir });
    expect(listed).toEqual(expect.arrayContaining([
      'user:~/.opencode/skills/dot-a/SKILL.md', 'user:~/.opencode/skill/dot-b/SKILL.md',
      'user:$OPENCODE_CONFIG_DIR/skills/dir-a/SKILL.md', 'user:$OPENCODE_CONFIG_DIR/AGENTS.md',
      'user:~/.config/opencode/skills/xdg-a/SKILL.md',
    ]));
    expect(listed).not.toContain('user:~/.config/opencode/AGENTS.md');
    expect(listed).not.toContain('user:~/.opencode/AGENTS.md');
    expect(labels('opencode')).toContain('user:~/.config/opencode/AGENTS.md');
  });

  it('lists a config\'s skills.paths and skills.urls as unresolved', () => {
    write(path.join(project, 'opencode.json'), JSON.stringify({ skills: { paths: ['extra-skills'], urls: ['https://example.invalid/skills/'] } }));
    const files = ctxOf('opencode').files;
    expect(files).toContainEqual({ path: 'repo:opencode.json#skills.paths', sha256: UNRESOLVED });
    expect(files).toContainEqual({ path: 'repo:opencode.json#skills.urls', sha256: UNRESOLVED });
    write(path.join(project, 'opencode.json'), JSON.stringify({ skills: { paths: [] } }));
    expect(ctxOf('opencode').files.some(f => f.path.includes('#skills'))).toBe(false);
  });
});

describe('a folder set by a variable is named by it (C27)', () => {
  it('under the home or not, the folder\'s own name never in a label', () => {
    const chosen = (cli: string) => path.join(home, 'work', 'acme-client', cli);
    const env = {
      CODEX_HOME: chosen('codex'), QWEN_HOME: chosen('qwen'), PI_CODING_AGENT_DIR: chosen('pi'),
      XDG_CONFIG_HOME: chosen('xdg'), CLAUDE_CONFIG_DIR: chosen('claude'), OPENCODE_CONFIG_DIR: chosen('oc'), KILO_CONFIG_DIR: chosen('kilo'),
    };
    for (const binary of ['claude', 'codex', 'qwen', 'pi', 'opencode', 'kilo']) {
      const listed = ctxOf(binary, project, env).files.map(f => f.path);
      for (const l of listed) expect(l.includes('acme'), l).toBe(false);
    }
    expect(labels('codex', project, env)).toContain('user:$CODEX_HOME/AGENTS.md');
    expect(labels('qwen', project, env)).toContain('user:$QWEN_HOME/QWEN.md');
    expect(labels('pi', project, env)).toContain('user:$PI_CODING_AGENT_DIR/AGENTS.md');
    expect(labels('claude', project, env)).toContain('user:$CLAUDE_CONFIG_DIR/CLAUDE.md');
    expect(labels('opencode', project, env)).toContain('user:$OPENCODE_CONFIG_DIR/AGENTS.md');
  });
});

describe('kilo (BAC-1075)', () => {
  /** The labels of the files that are there: an absent one is listed null. */
  const there = (cwd = project, env: Record<string, string | undefined> = {}, args?: string) =>
    ctxOf('kilo', cwd, env, args).files.filter(f => f.sha256 !== null).map(f => f.path);

  it('reads every AGENTS.md up to the repository\'s root, else every CLAUDE.md, else every CONTEXT.md (K1)', () => {
    const sub = path.join(project, 'pkg');
    write(path.join(home, 'code', 'AGENTS.md'), 'above the repository');
    write(path.join(sub, 'deep', 'AGENTS.md'), 'below the session');
    expect(labels('kilo').slice(0, 3)).toEqual(['repo:AGENTS.md', 'repo:CLAUDE.md', 'repo:CONTEXT.md']);
    expect(there()).toEqual([]);
    write(path.join(project, 'CONTEXT.md'), 'ctx');
    expect(there()).toEqual(['repo:CONTEXT.md']);
    write(path.join(project, 'CLAUDE.md'), 'root c');
    write(path.join(sub, 'CLAUDE.md'), 'sub c');
    expect(there(sub)).toEqual(['repo:CLAUDE.md', 'repo:../CLAUDE.md']);
    write(path.join(project, 'AGENTS.md'), 'root a');
    expect(there(sub)).toEqual(['repo:../AGENTS.md']);
    expect(ctxOf('kilo', sub).files).toContainEqual({ path: 'repo:../AGENTS.md', sha256: sha('root a') });
    expect(there()).toEqual(['repo:AGENTS.md']);
  });

  it('outside a repository, reads no AGENTS.md above the session\'s folder (K1)', () => {
    const plain = path.join(home, 'plain', 'app');
    fs.mkdirSync(plain, { recursive: true });
    write(path.join(home, 'plain', 'AGENTS.md'), 'above');
    expect(there(plain)).toEqual([]);
    write(path.join(plain, 'AGENTS.md'), 'here');
    expect(there(plain)).toEqual(['repo:AGENTS.md']);
  });

  it('reads one user file, the first there: $KILO_CONFIG_DIR\'s, its config folder\'s, Claude Code\'s (K2)', () => {
    const dir = path.join(root, 'kdir');
    fs.mkdirSync(dir);
    write(path.join(home, '.kilo', 'AGENTS.md'), 'not read');
    write(path.join(home, '.claude', 'CLAUDE.md'), 'uc');
    expect(there()).toEqual(['user:~/.claude/CLAUDE.md']);
    write(path.join(home, '.config', 'kilo', 'AGENTS.md'), 'uk');
    expect(there()).toEqual(['user:~/.config/kilo/AGENTS.md']);
    expect(there(project, { KILO_CONFIG_DIR: dir })).toEqual(['user:~/.claude/CLAUDE.md']);
    write(path.join(dir, 'AGENTS.md'), 'ud');
    expect(there(project, { KILO_CONFIG_DIR: dir })).toEqual(['user:$KILO_CONFIG_DIR/AGENTS.md']);
    write(path.join(root, 'xdg', 'kilo', 'AGENTS.md'), 'ux');
    expect(there(project, { XDG_CONFIG_HOME: path.join(root, 'xdg') })).toEqual(['user:$XDG_CONFIG_HOME/kilo/AGENTS.md']);
  });

  it('reads its legacy rules, one per name, right under their folder, in the session\'s folder only (K3)', () => {
    for (const [f, t] of [
      ['.kilo/rules/a.md', 'a'], ['.kilocode/rules/a.md', 'shadowed'], ['.kilocode/rules/b.md', 'b'], ['.kilo/rules/sub/c.md', 'sub'], ['.kilo/rules/d.txt', 'txt'],
    ]) {
      write(path.join(home, f), `home ${t}`);
      write(path.join(project, f), `project ${t}`);
    }
    write(path.join(project, '.kilocoderules'), 'legacy');
    write(path.join(project, '.kilo', 'rules-code', 'm.md'), 'code');
    write(path.join(project, '.kilocode', 'rules-code', 'm.md'), 'shadowed');
    write(path.join(project, '.kilocoderules-ask'), 'ask');
    write(path.join(project, '.kilo', 'rules-mine', 'z.md'), 'no such mode');
    expect(there()).toEqual([
      'user:~/.kilo/rules/a.md', 'user:~/.kilocode/rules/b.md', 'repo:.kilo/rules/a.md', 'repo:.kilocode/rules/b.md', 'repo:.kilocoderules',
      'repo:.kilo/rules-code/m.md', 'repo:.kilocoderules-ask',
    ]);
    const sub = path.join(project, 'pkg');
    fs.mkdirSync(sub);
    expect(there(sub)).toEqual(['user:~/.kilo/rules/a.md', 'user:~/.kilocode/rules/b.md']);
  });

  it('reads the skills of its own folders and of Claude Code\'s, up to the repository\'s root and in the home (K4)', () => {
    const sub = path.join(project, 'pkg');
    const dir = path.join(root, 'kdir');
    const at = (base: string, folder: string, name: string) => skill(path.join(base, ...folder.split('/')), name);
    at(sub, '.kilo/skills', 's1'); at(project, '.kilo/skill', 's2'); at(project, '.kilocode/skills/g', 's3'); at(project, '.claude/skills', 's4'); at(project, '.agents/skills/g', 's5');
    at(home, '.kilo/skills', 's6'); at(home, '.kilocode/skill', 's7'); at(home, '.config/kilo/skills/g', 's8'); at(home, '.claude/skills', 's9'); at(home, '.agents/skills', 's10');
    at(dir, 'skills', 's11'); at(home, 'code/.kilo/skills', 'above-the-repository'); at(project, '.opencode/skills', 'opencode-s');
    expect(there(sub, { KILO_CONFIG_DIR: dir }).sort()).toEqual([
      'repo:.kilo/skills/s1/SKILL.md', 'repo:../.kilo/skill/s2/SKILL.md', 'repo:../.kilocode/skills/g/s3/SKILL.md', 'repo:../.claude/skills/s4/SKILL.md',
      'repo:../.agents/skills/g/s5/SKILL.md', 'user:~/.kilo/skills/s6/SKILL.md', 'user:~/.kilocode/skill/s7/SKILL.md', 'user:~/.config/kilo/skills/g/s8/SKILL.md',
      'user:~/.claude/skills/s9/SKILL.md', 'user:~/.agents/skills/s10/SKILL.md', 'user:$KILO_CONFIG_DIR/skills/s11/SKILL.md',
    ].sort());
  });

  it('says what its configs name and Tars does not follow, in each place it reads one (K5)', () => {
    const dir = path.join(root, 'kdir');
    const mine = path.join(root, 'elsewhere', 'mine.json');
    const names = JSON.stringify({ instructions: ['x.md'] });
    for (const f of [
      path.join(home, '.config', 'kilo', 'config.json'), path.join(home, '.config', 'kilo', 'kilo.jsonc'), path.join(home, '.kilo', 'kilo.json'),
      path.join(project, 'kilo.json'), path.join(project, 'opencode.jsonc'), path.join(project, '.kilocode', 'opencode.json'), path.join(dir, 'kilo.json'), mine,
      path.join(home, '.config', 'opencode', 'opencode.json'), path.join(project, '.opencode', 'opencode.json'),
    ]) write(f, names);
    const files = ctxOf('kilo', project, { KILO_CONFIG: mine, KILO_CONFIG_DIR: dir }).files.filter(f => f.sha256 !== null);
    expect(files.map(f => f.path).sort()).toEqual([
      'user:~/.config/kilo/config.json#instructions', 'user:~/.config/kilo/kilo.jsonc#instructions', 'user:~/.kilo/kilo.json#instructions', 'repo:kilo.json#instructions',
      'repo:opencode.jsonc#instructions', 'repo:.kilocode/opencode.json#instructions', 'user:$KILO_CONFIG_DIR/kilo.json#instructions', 'user:$KILO_CONFIG#instructions',
    ].sort());
    expect(new Set(files.map(f => f.sha256))).toEqual(new Set([UNRESOLVED]));
    write(path.join(project, 'kilo.json'), JSON.stringify({ skills: { paths: ['more'], urls: ['https://example.invalid/'] } }));
    expect(there()).toEqual(expect.arrayContaining(['repo:kilo.json#skills.paths', 'repo:kilo.json#skills.urls']));
  });

  it('in a linked worktree, reads the main one\'s skills, not its AGENTS.md, rules or configs, and never names it (K6)', () => {
    const git = (...a: string[]) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.invalid', ...a], { stdio: 'ignore' });
    const main = path.join(home, 'work', 'acme-client');
    const linked = path.join(home, 'work', 'wt-7');
    fs.mkdirSync(main, { recursive: true });
    git('init', '-q', main);
    git('-C', main, 'commit', '-q', '--allow-empty', '-m', 'x');
    git('-C', main, 'worktree', 'add', '-q', linked);
    fs.mkdirSync(path.join(linked, 'pkg'));
    write(path.join(main, 'AGENTS.md'), 'main a');
    write(path.join(main, '.kilo', 'rules', 'a.md'), 'main rule');
    write(path.join(main, 'kilo.json'), JSON.stringify({ instructions: ['x.md'] }));
    write(path.join(main, '.kilocode', 'kilo.json'), JSON.stringify({ instructions: ['x.md'] }));
    skill(path.join(main, '.kilo', 'skills'), 's1');
    skill(path.join(main, '.claude', 'skills'), 's2');
    skill(path.join(main, 'pkg', '.agents', 'skills'), 's3');
    write(path.join(linked, 'AGENTS.md'), 'linked a');
    const root0 = ['repo:AGENTS.md', 'repo:{main-worktree}/.claude/skills/s2/SKILL.md', 'repo:{main-worktree}/.kilo/skills/s1/SKILL.md'];
    expect(there(linked).sort()).toEqual(root0.sort());
    expect(there(path.join(linked, 'pkg'))).toContain('repo:{main-worktree}/pkg/.agents/skills/s3/SKILL.md');
    expect(there(linked).some(l => l.includes('acme'))).toBe(false);
    const linkedLabels = ctxOf('kilo', linked).files.map(f => f.path);
    expect(linkedLabels).not.toContain('repo:{main-worktree}/kilo.json#instructions');
    expect(linkedLabels).not.toContain('repo:{main-worktree}/.kilocode/kilo.json#instructions');
    // The main worktree's own session lists its files once, by their own place.
    expect(there(main)).toContain('repo:.kilo/skills/s1/SKILL.md');
    expect(there(main).some(l => l.includes('{main-worktree}'))).toBe(false);
  });

  it('reads the active agent\'s prompt, in a file or in a config, and no other agent\'s (K7)', () => {
    write(path.join(home, '.config', 'kilo', 'agent', 'code.md'), 'my code agent');
    write(path.join(project, '.kilo', 'agents', 'team', 'review.md'), 'review');
    write(path.join(project, '.kilo', 'mode', 'ask.md'), 'ask');
    write(path.join(project, 'kilo.json'), JSON.stringify({ agent: { code: { prompt: 'Be brief.' } } }));
    expect(there()).toEqual(expect.arrayContaining(['user:~/.config/kilo/agent/code.md', 'repo:kilo.json#agent.prompt']));
    expect(there()).not.toContain('repo:.kilo/agents/team/review.md');
    expect(there()).not.toContain('repo:.kilo/mode/ask.md');
    write(path.join(project, 'kilo.json'), JSON.stringify({ agent: { code: { model: 'x/y' } } }));
    expect(there()).not.toContain('repo:kilo.json#agent.prompt');
  });

  it('reads only the agent named by --agent, code by default (K7)', () => {
    write(path.join(home, '.config', 'kilo', 'agent', 'code.md'), 'code');
    write(path.join(home, '.config', 'kilo', 'agent', 'plan.md'), 'plan');
    write(path.join(project, '.kilo', 'mode', 'plan.md'), 'project plan');
    write(path.join(project, 'kilo.json'), JSON.stringify({ agent: { code: { prompt: 'code prompt' }, plan: { prompt: 'plan prompt' } } }));
    expect(there()).toEqual(expect.arrayContaining(['user:~/.config/kilo/agent/code.md', 'repo:kilo.json#agent.prompt']));
    expect(there()).not.toContain('user:~/.config/kilo/agent/plan.md');
    expect(there(project, {}, "kilo --agent 'plan'")).toEqual(expect.arrayContaining([
      'user:~/.config/kilo/agent/plan.md', 'repo:.kilo/mode/plan.md', 'repo:kilo.json#agent.prompt',
    ]));
    expect(there(project, {}, "kilo --agent 'plan'")).not.toContain('user:~/.config/kilo/agent/code.md');
  });

  it('skips its project files but still reads its project legacy rules when KILO_DISABLE_PROJECT_CONFIG is set (K10)', () => {
    write(path.join(project, 'AGENTS.md'), 'project');
    write(path.join(project, '.kilo', 'rules', 'r.md'), 'rule');
    write(path.join(project, '.kilocode', 'rules', 'r2.md'), 'rule 2');
    write(path.join(project, '.kilocoderules'), 'legacy');
    write(path.join(project, '.kilo', 'rules-code', 'rc.md'), 'mode rule');
    write(path.join(project, '.kilo', 'agent', 'code.md'), 'agent');
    skill(path.join(project, '.kilo', 'skills'), 's1');
    write(path.join(project, 'kilo.json'), JSON.stringify({ instructions: ['x.md'] }));
    write(path.join(home, '.config', 'kilo', 'AGENTS.md'), 'user');
    write(path.join(home, '.kilo', 'rules', 'u.md'), 'user rule');
    write(path.join(home, '.config', 'kilo', 'agent', 'code.md'), 'user agent');
    expect(there(project, { KILO_DISABLE_PROJECT_CONFIG: '1' }).sort()).toEqual([
      'repo:.kilo/rules-code/rc.md', 'repo:.kilo/rules/r.md', 'repo:.kilocode/rules/r2.md', 'repo:.kilocoderules',
      'user:~/.config/kilo/AGENTS.md', 'user:~/.config/kilo/agent/code.md', 'user:~/.kilo/rules/u.md',
    ].sort());
  });

  it('keeps only the project\'s agent when the project and the user have one of the same name (K7)', () => {
    write(path.join(home, '.config', 'kilo', 'agent', 'code.md'), 'user code');
    write(path.join(project, '.kilo', 'agent', 'code.md'), 'project code');
    expect(there()).toEqual(['repo:.kilo/agent/code.md']);
    expect(ctxOf('kilo').files).toContainEqual({ path: 'repo:.kilo/agent/code.md', sha256: sha('project code') });
  });

  it('names an agent by its path below agent/ or agents/, so a subfolder is not the agent code (K7)', () => {
    write(path.join(project, '.kilo', 'agents', 'code.md'), 'top-level agents');
    write(path.join(project, '.kilo', 'agents', 'team', 'code.md'), 'nested');
    expect(there()).toEqual(['repo:.kilo/agents/code.md']);
  });

  it('names the agent of a subfolder when it is the one that runs, and none from a name that leads elsewhere (K7)', () => {
    write(path.join(project, '.kilo', 'agents', 'team', 'code.md'), 'nested');
    write(path.join(project, '.kilo', 'secret.md'), 'not an agent');
    expect(there(project, {}, 'kilo --agent team/code')).toEqual(['repo:.kilo/agents/team/code.md']);
    expect(there(project, {}, 'kilo --agent ../secret')).toEqual([]);
  });

  it('keeps the user\'s other agent files beside the project\'s, since only ~/.config/kilo was seen replaced (K7)', () => {
    const dir = path.join(root, 'kdir');
    write(path.join(project, '.kilo', 'agent', 'code.md'), 'project');
    write(path.join(home, '.config', 'kilo', 'agent', 'code.md'), 'config folder');
    write(path.join(home, '.kilo', 'agent', 'code.md'), 'home folder');
    write(path.join(dir, 'agent', 'code.md'), 'KILO_CONFIG_DIR');
    expect(there(project, { KILO_CONFIG_DIR: dir }).sort()).toEqual([
      'repo:.kilo/agent/code.md', 'user:$KILO_CONFIG_DIR/agent/code.md', 'user:~/.kilo/agent/code.md',
    ].sort());
  });

  it('takes a project file whose link leaves the project for absent, and lists the next name (K1)', () => {
    write(path.join(root, 'outside', 'AGENTS.md'), 'outside');
    fs.symlinkSync(path.join(root, 'outside', 'AGENTS.md'), path.join(project, 'AGENTS.md'));
    write(path.join(project, 'CLAUDE.md'), 'inside');
    expect(there()).toEqual(['repo:CLAUDE.md']);
  });

  it('does not list or open a project link that leaves the project, and follows one inside it (K1, K4, K7)', () => {
    const outside = path.join(root, 'outside');
    write(path.join(outside, 'AGENTS.md'), 'outside agents');
    write(path.join(outside, 'sk', 'SKILL.md'), 'outside skill');
    write(path.join(outside, 'code.md'), 'outside agent');
    write(path.join(outside, 'legacy'), 'outside legacy');
    write(path.join(outside, 'kilo.json'), JSON.stringify({ instructions: ['x.md'] }));
    write(path.join(project, '.kilo', 'inside', 'sk', 'SKILL.md'), 'inside skill');
    write(path.join(project, '.kilo', 'inside', 'code.md'), 'inside agent');
    fs.symlinkSync(path.join(outside, 'AGENTS.md'), path.join(project, 'AGENTS.md'));
    fs.mkdirSync(path.join(project, '.kilo', 'skills'), { recursive: true });
    fs.symlinkSync(path.join(outside, 'sk'), path.join(project, '.kilo', 'skills', 'sk'));
    fs.mkdirSync(path.join(project, '.kilo', 'agent'), { recursive: true });
    fs.symlinkSync(path.join(outside, 'code.md'), path.join(project, '.kilo', 'agent', 'code.md'));
    fs.symlinkSync(path.join(outside, 'legacy'), path.join(project, '.kilocoderules'));
    fs.symlinkSync(path.join(outside, 'kilo.json'), path.join(project, 'kilo.json'));
    expect(there()).toEqual([]);
    fs.rmSync(path.join(project, 'AGENTS.md'));
    fs.rmSync(path.join(project, '.kilo', 'skills', 'sk'), { recursive: true, force: true });
    fs.rmSync(path.join(project, '.kilo', 'agent', 'code.md'));
    fs.rmSync(path.join(project, '.kilocoderules'));
    fs.rmSync(path.join(project, 'kilo.json'));
    fs.symlinkSync(path.join(project, '.kilo', 'inside', 'sk'), path.join(project, '.kilo', 'skills', 'sk'));
    fs.symlinkSync(path.join(project, '.kilo', 'inside', 'code.md'), path.join(project, '.kilo', 'agent', 'code.md'));
    expect(there().sort()).toEqual(['repo:.kilo/agent/code.md', 'repo:.kilo/skills/sk/SKILL.md']);
    expect(ctxOf('kilo').files).toContainEqual({ path: 'repo:.kilo/agent/code.md', sha256: sha('inside agent') });
  });

  it('follows the links of its agents\' folders inside the project, and reads mode and modes one level deep (K7)', () => {
    const shared = path.join(root, 'shared');
    write(path.join(shared, 'code.md'), 'shared code agent');
    write(path.join(shared, 'team', 'review.md'), 'shared review');
    fs.mkdirSync(path.join(project, '.kilo', 'agent'), { recursive: true });
    fs.symlinkSync(path.join(shared, 'code.md'), path.join(project, '.kilo', 'agent', 'code.md'));
    fs.symlinkSync(path.join(shared, 'team'), path.join(project, '.kilo', 'agent', 'team'));
    fs.symlinkSync(path.join(project, '.kilo', 'agent'), path.join(shared, 'team', 'loop'));
    write(path.join(project, '.kilo', 'modes', 'sub', 'ask.md'), 'too deep');
    expect(there()).toEqual([]);
    expect(ctxOf('kilo').files).not.toContainEqual({ path: 'repo:.kilo/agent/code.md', sha256: sha('shared code agent') });
    fs.rmSync(path.join(project, '.kilo', 'agent'), { recursive: true, force: true });
    write(path.join(project, '.kilo', 'inside', 'code.md'), 'inside code agent');
    fs.mkdirSync(path.join(project, '.kilo', 'agent'), { recursive: true });
    fs.symlinkSync(path.join(project, '.kilo', 'inside', 'code.md'), path.join(project, '.kilo', 'agent', 'code.md'));
    expect(there()).toEqual(['repo:.kilo/agent/code.md']);
    expect(ctxOf('kilo').files).toContainEqual({ path: 'repo:.kilo/agent/code.md', sha256: sha('inside code agent') });
  });

  it('reads its memory of the project when it is on, under a label that does not name the project (K8)', () => {
    const memory = path.join(home, '.local', 'share', 'kilo', 'memory', `app-${createHash('sha1').update(project).digest('hex').slice(0, 12)}`);
    for (const f of ['project.md', 'environment.md', 'corrections.md']) write(path.join(memory, f), f);
    expect(there()).toEqual([]);
    write(path.join(memory, 'state.json'), JSON.stringify({ version: 1, enabled: false }));
    expect(there()).toEqual([]);
    write(path.join(memory, 'state.json'), JSON.stringify({ version: 1, enabled: true }));
    expect(there()).toEqual(['project.md', 'environment.md', 'corrections.md'].map(f => `user:~/.local/share/kilo/memory/{project}/${f}`));
    fs.mkdirSync(path.join(project, 'pkg'));
    expect(there(path.join(project, 'pkg'))).toContain('user:~/.local/share/kilo/memory/{project}/project.md');
  });

  it('does not list Tars\'s own rules (K9)', () => {
    write(path.join(home, '.tars', 'AGENTS.md'), 'tars');
    write(path.join(home, '.tars', 'CLAUDE.md'), 'tars');
    expect(there()).toEqual([]);
  });
});

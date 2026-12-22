import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { DATA_DIR, PRIVATE_DIR, VAULT_DIR } from '../constants';
import { isUnder, samePath } from '../platform/path-compare';
import { isHardLinkInto, isWithinDir } from './path-identity';
import { inCredentialPlace, landsUnderSafeRoot, realTarget } from './real-target';

/**
 * What the window may read, write, and have local-file:// serve (the Audit's
 * Holes 1 and 2, 2.0.4). The window is the renderer: a page with an XSS, or a
 * dependency of it gone bad, holds every channel the preload hands it, and
 * these three took paths.
 *
 * Writes: the instruction files the Brain edits, by name, and nothing else:
 * the CLAUDE.md and the AGENTS.md (BAC-1071) of ~/.claude, of ~/.tars, and of
 * a project or its .claude, and a project's AGENTS.override.md. fs:write-text-file wrote any text under ~/.dorothy,
 * ~/.claude, ~/.codex, ~/.gemini, ~/.grok and every project: statusline.sh
 * (which Claude Code runs), bin/tars-mcp-node (which every Tars MCP server
 * runs on), a CLI's hooks or config, a project's git hooks. One call from a
 * compromised page ran code in every agent.
 *
 * Reads (fs:read-text-file): what the Brain and the code panel show, under the
 * CLIs' folders and the projects, and of ~/.tars only those two. Never a
 * secret: nothing under ~/.tars-private, the settings or a copy of them, the
 * shared token, the Hermes files, a CLI's own credentials, by name, by real
 * path, or through a hard link into the private folder.
 *
 * local-file:// (no page uses it in 2.0.4; the vault's previews go through
 * /api/local-file): the vault's attachments, the project-files folders and
 * Claude Code's memory folders, and nothing else.
 */

/** Files that hold a credential wherever they are, by their last name. */
const SECRET_NAMES = new Set([
  'app-settings.json', 'settings-secrets.json', 'api-token', 'hermes-connection.json', 'hermes-session.json',
  'hermes-token', 'hermes-webhook-secret', 'sentry-token',
  // The CLIs' own: Claude Code's on Linux, codex's, gemini's.
  '.credentials.json', 'auth.json', 'oauth_creds.json', 'google_accounts.json',
  '.env', '.netrc', '.git-credentials', '.npmrc', '.pypirc', '.pgpass', 'credentials', 'credentials.json', 'id_rsa', 'id_ed25519',
]);

const nameIsSecret = (p: string) => {
  const name = path.basename(p).toLowerCase();
  return SECRET_NAMES.has(name) || name.startsWith('app-settings.json.') || name.startsWith('settings-secrets.json.')
    // .env.local, .env.production: a project's keys, as .env holds them (the Audit's L1 on #466).
    || name.startsWith('.env.');
};

/**
 * A CLI's settings that hold a key: Claude Code's settings.json and
 * settings.local.json, whose `env` may set ANTHROPIC_API_KEY, in ~/.claude or
 * a project's .claude, and Grok CLI's user-settings.json, where it keeps its
 * API key (the Audit's L1 on #466). No page reads one.
 */
const cliSettingsWithKey = (p: string) => {
  const name = path.basename(p).toLowerCase();
  const dir = path.basename(path.dirname(p)).toLowerCase();
  return (dir === '.claude' && (name === 'settings.json' || name === 'settings.local.json'))
    || (dir === '.grok' && name === 'user-settings.json');
};

/** A file the window must never get, judged as spelled, where it really lies, and by inode. */
export function isSecretFile(target: string): boolean {
  const resolved = path.resolve(target);
  const real = realTarget(resolved);
  if (!real) return true;
  if (nameIsSecret(resolved) || nameIsSecret(real) || cliSettingsWithKey(resolved) || cliSettingsWithKey(real)) return true;
  if (isUnder(resolved, PRIVATE_DIR) || samePath(resolved, PRIVATE_DIR) || isWithinDir(real, PRIVATE_DIR)) return true;
  return isHardLinkInto(real, PRIVATE_DIR);
}

const home = () => os.homedir();
const inside = (root: string, p: string) => samePath(root, p) || isUnder(p, root);
/** A project folder the window may reach: none that is ~/.tars, ~/.tars-private or in them. */
const projectRoots = (projects: string[]) => projects.filter((p) => typeof p === 'string' && p
  && !inside(DATA_DIR, path.resolve(p)) && !inside(PRIVATE_DIR, path.resolve(p)));

/**
 * A folder a page may add as a project: one that exists, none of Tars's own
 * folders, and no folder of credentials or one inside it, as spelled or where
 * it really lies. A page added any folder as a project and then read it (the
 * Audit's L1 on #466). The projects' list lives in ~/.tars, which every
 * agent can write, so a read judges its own target too (windowMayRead).
 */
export function mayBeProject(p: unknown): boolean {
  if (typeof p !== 'string' || !p) return false;
  const resolved = path.resolve(p);
  if (projectRoots([resolved]).length === 0) return false;
  const real = realTarget(resolved);
  return !!real && !inCredentialPlace(resolved, real);
}

/** The two names an instructions file has: every CLI but Claude Code's, and Claude Code's own. */
const INSTRUCTION_NAMES = ['CLAUDE.md', 'AGENTS.md'];

/** Of ~/.tars, its two instruction files, neither leading to another file: every agent can write there. */
function isTarsInstructions(resolved: string, real: string | null | undefined): boolean {
  const dir = realTarget(DATA_DIR);
  return !!real && !!dir && INSTRUCTION_NAMES.some((n) => samePath(resolved, path.join(DATA_DIR, n)))
    && INSTRUCTION_NAMES.some((n) => samePath(real, path.join(dir, n)));
}

export function windowMayRead(target: string, projects: string[]): boolean {
  const resolved = path.resolve(target);
  if (isSecretFile(resolved)) return false;
  const real = realTarget(resolved);
  if (isTarsInstructions(resolved, real)) return true;
  if (!real || isWithinDir(real, DATA_DIR)) return false;
  // The target's own place, never the list's: a project on a mount gone
  // offline is not looked at to read another (fs-roots-home.test.ts, 7).
  if (inCredentialPlace(resolved, real)) return false;
  const roots = [path.join(home(), '.claude'), path.join(home(), '.codex'), path.join(home(), '.gemini'), path.join(home(), '.grok'), ...projectRoots(projects)];
  return landsUnderSafeRoot(resolved, roots, inside, { linkedMarkdown: true });
}

/** The instruction files the Brain edits, and only those. */
export function instructionFiles(projects: string[]): string[] {
  const roots = projectRoots(projects);
  return [
    ...[path.join(home(), '.claude'), DATA_DIR, ...roots.flatMap((p) => [p, path.join(p, '.claude')])]
      .flatMap((dir) => INSTRUCTION_NAMES.map((n) => path.join(dir, n))),
    // What Codex and Pi read before a project's AGENTS.md, at its root.
    ...roots.map((p) => path.join(p, 'AGENTS.override.md')),
  ];
}

export function windowMayWrite(target: string, projects: string[]): boolean {
  const resolved = path.resolve(target);
  if (!instructionFiles(projects).some((f) => samePath(f, resolved))) return false;
  if (isSecretFile(resolved)) return false;
  // Followed as the write follows it: what it really writes is a markdown file.
  const real = realTarget(resolved);
  if (isUnder(resolved, DATA_DIR)) return isTarsInstructions(resolved, real);
  return !!real && real.toLowerCase().endsWith('.md');
}

/**
 * The file that holds a CLAUDE.md's text: the AGENTS.md beside it when all it says is `@AGENTS.md`, the line by which
 * Claude Code reads that file, else itself. A link is followed by the read and the write themselves.
 */
export function instructionTarget(file: string): string {
  if (path.basename(file) !== 'CLAUDE.md') return file;
  try {
    const at = fs.lstatSync(file).isSymbolicLink() ? fs.realpathSync(file) : file;
    const stat = fs.statSync(at);
    if (!stat.isFile() || stat.size > 100 || !/^@(\.\/)?AGENTS\.md$/.test(fs.readFileSync(at, 'utf8').trim())) return file;
    const leads = path.join(path.dirname(at), 'AGENTS.md');
    return fs.existsSync(leads) ? leads : file;
  } catch {
    return file;
  }
}

/**
 * The file the Brain shows and saves for one it may touch: the text behind the line, when the window may both read and
 * write it, else the file asked for. The same answer for both, or a save would write one file's text over the other.
 */
export function editedFile(file: string, projects: string[]): string {
  const leads = instructionTarget(file);
  return windowMayRead(leads, projects) && windowMayWrite(leads, projects) ? leads : file;
}

export function localFileServes(target: string): boolean {
  const resolved = path.resolve(target);
  if (isSecretFile(resolved)) return false;
  const roots = [path.join(VAULT_DIR, 'attachments'), path.join(DATA_DIR, 'project-files')];
  // ~/.claude/projects/<project>/memory/..., as spelled and where it really lies.
  const projectsDir = path.join(home(), '.claude', 'projects');
  const memory = (p: string, dir: string | undefined) => {
    if (!dir || !isUnder(p, dir)) return false;
    const parts = path.relative(dir, p).split(path.sep);
    return parts.length >= 3 && parts[1] === 'memory';
  };
  const real = realTarget(resolved);
  if (!real) return false;
  const served = landsUnderSafeRoot(resolved, roots, inside)
    || (memory(resolved, projectsDir) && memory(real, realTarget(projectsDir)));
  if (!served) return false;
  // A file with a second name may be that of anything (SECURITY.md §5).
  try {
    return fs.statSync(real).nlink < 2;
  } catch {
    return true;
  }
}

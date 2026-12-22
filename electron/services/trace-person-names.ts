import { execFileHeld } from '../core/held-exec';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { safeGit } from '../utils/safe-git';
import { usablePersonName } from './trace-scrub';

export { usablePersonName };

/**
 * The names Tars knows, which the upload masks as `<PERSON_n>` (trace-scrub.ts, trace feature B3, 27/11):
 *
 * - the authors and committers of the project's git history, every branch, as written and as its .mailmap maps
 *   them (`git log --all`, the newest 20,000 commits, through safe-git: execFile, an argv array, no program of the
 *   repository's run);
 * - the account's own name: git's `user.name` as the project's folder reads it, the full name the system keeps
 *   (`id -F` on macOS, the passwd entry's comment on Linux; none read on Windows), and the login name.
 *
 * Not used: GitHub handles, the co-authors a commit message names, names typed in chats or channels, agents' names,
 * the labels of the Claude accounts, an address book (Tars has none). A name no person has (a bot, a service, a
 * generic account) or too short to be told from a word is left out (usablePersonName).
 *
 * Read off the upload's path: the uploader prepares a project's names before it builds that project's session
 * (preparePersonNames), and the scrubber reads them from the cache, so building a session stays synchronous.
 */

export interface NameSources {
  /** The login name, or undefined. */
  login(): string | undefined;
  /** The account's full name as the system keeps it, or undefined. */
  fullName(): Promise<string | undefined>;
  /** The addresses of the Claude accounts signed in on this computer (claudeAccountEmails); none when not given. */
  accountEmails?(): string[];
}

/**
 * The address each Claude config folder is signed in with: `oauthAccount.emailAddress` of `~/.claude.json` and of each
 * `~/.claude-accounts/<id>/.claude.json`, the one field read, and nothing written. Claude Code puts it in a session's
 * first message (`userEmail`), so a traced session's upload masks it (the Audit's M2 on #932). A folder with no such
 * file, a file that is not JSON or names no account, gives none.
 */
export function claudeAccountEmails(home: string = os.homedir()): string[] {
  const files = [path.join(home, '.claude.json')];
  try {
    for (const e of fs.readdirSync(path.join(home, '.claude-accounts'), { withFileTypes: true })) {
      if (e.isDirectory()) files.push(path.join(home, '.claude-accounts', e.name, '.claude.json'));
    }
  } catch { /* no other account */ }
  const out: string[] = [];
  for (const file of files) {
    try {
      const address = (JSON.parse(fs.readFileSync(file, 'utf8')) as { oauthAccount?: { emailAddress?: unknown } })?.oauthAccount?.emailAddress;
      if (typeof address === 'string' && address.includes('@')) out.push(address.trim());
    } catch { /* none here */ }
  }
  return out;
}

function run(file: string, args: string[]): Promise<string | undefined> {
  return new Promise((resolve) => {
    execFileHeld(file, args, { encoding: 'utf8', timeout: 3000, windowsHide: true }, (err, stdout) => resolve(err ? undefined : String(stdout).trim() || undefined));
  });
}

/** The account's full name: macOS's `id -F`, the comment of Linux's passwd entry; none on Windows. */
async function systemFullName(): Promise<string | undefined> {
  if (process.platform === 'darwin') return run('/usr/bin/id', ['-F']);
  if (process.platform !== 'linux') return undefined;
  let uid: number;
  try { uid = os.userInfo().uid; } catch { return undefined; }
  const entry = await run('getent', ['passwd', String(uid)]);
  const comment = entry?.split(':')[4];
  return comment?.split(',')[0]?.trim() || undefined;
}

export const systemNameSources: NameSources = {
  login: () => { try { return os.userInfo().username; } catch { return undefined; } },
  fullName: systemFullName,
  accountEmails: () => claudeAccountEmails(),
};

const MAX_NAMES = 2000;

/**
 * A project's names, apart: the account's own (masked whole and by their parts) and the other people's (whole only,
 * the Audit's M3 at 38ccde8cb). A name that is both is the account's.
 */
export interface PersonNames {
  own: string[];
  others: string[];
  /** The account's own addresses: its Claude accounts' and the project's git user.email, masked whatever their form. */
  emails: string[];
}

const NONE: PersonNames = { own: [], others: [], emails: [] };

/** The names Tars knows for a project: its git history's people and the account's own name, usable ones only. */
export async function personNamesOf(projectPath: string, sources: NameSources = systemNameSources): Promise<PersonNames> {
  const git = (args: string[]) => safeGit(projectPath, args, { timeout: 10_000, maxBuffer: 32 * 1024 * 1024 }).then(r => r.stdout, () => '');
  const [history, userName, fullName, userEmail] = await Promise.all([
    git(['log', '--all', '-n', '20000', '--format=%an%x1f%aN%x1f%cn%x1f%cN']),
    git(['config', '--get', 'user.name']),
    sources.fullName().catch(() => undefined),
    git(['config', '--get', 'user.email']),
  ]);
  let accounts: string[] = [];
  try { accounts = sources.accountEmails?.() ?? []; } catch { /* none */ }
  const emails = [...new Set([userEmail.trim(), ...accounts].filter(a => a.includes('@')))];
  const usable = (raw: unknown): string | undefined => {
    if (typeof raw !== 'string') return undefined;
    const name = raw.normalize('NFC').trim().replace(/\s+/g, ' ');
    return name && usablePersonName(name) ? name : undefined;
  };
  const own = new Set([userName, fullName, sources.login()].map(usable).filter((n): n is string => !!n));
  const others = new Set<string>();
  for (const raw of history.split(/[\n\x1f]/)) {
    const name = usable(raw);
    if (name && !own.has(name)) others.add(name);
    if (others.size >= MAX_NAMES) break;
  }
  return { own: [...own], others: [...others], emails };
}

/** How long a project's names are kept before they are read again. */
const TTL_MS = 10 * 60_000;
const cache = new Map<string, { at: number; names: PersonNames }>();
const reading = new Map<string, Promise<PersonNames>>();

/** A project's names, read now unless read in the last ten minutes. Never rejects. */
export function preparePersonNames(projectPath: string, now = Date.now()): Promise<PersonNames> {
  const held = cache.get(projectPath);
  if (held && now - held.at < TTL_MS) return Promise.resolve(held.names);
  const pending = reading.get(projectPath);
  if (pending) return pending;
  const read = personNamesOf(projectPath)
    .catch(() => NONE)
    .then((names) => { cache.set(projectPath, { at: Date.now(), names }); reading.delete(projectPath); return names; });
  reading.set(projectPath, read);
  return read;
}

/** The names last read for a project, none when never read. */
export function cachedPersonNames(projectPath: string): PersonNames {
  return cache.get(projectPath)?.names ?? NONE;
}

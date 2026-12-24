import * as path from 'path';
import { isUnder, pathKey, samePath } from '../../platform/path-compare';
import { lessonTrusted, signLesson, type Lesson } from '../../services/lessons';

/**
 * Everything Tars keeps a project's path in, and what each becomes once the project's folder is found somewhere else
 * (services/project-locate.ts). One list: a file Tars will keep one day is added to FILES, or to KEPT_AS_IT_IS with its
 * reason, or project-move-places.test.ts fails. Only a path is changed, in the field that holds it: never the words of a
 * message, a lesson or a note, whatever folder they name.
 */

/** Why nothing was moved, as the window says it after "Not moved: ". */
export class MoveRefused extends Error {}

export interface Mover {
  from: string;
  to: string;
  platform: NodeJS.Platform;
  /** The path in the new folder, of one that is the project's folder or in it; any other as it is. */
  at(p: string): string;
}

export function moverOf(o: { from: string; to: string; realFrom?: string; realTo?: string; platform?: NodeJS.Platform }): Mover {
  const platform = o.platform ?? process.platform;
  const p = platform === 'win32' ? path.win32 : path.posix;
  const roots: Array<[string, string]> = [[o.from, o.to]];
  // What a CLI wrote under the folder's real path, when a link led to it.
  if (o.realFrom && !samePath(o.realFrom, o.from, platform)) roots.push([o.realFrom, o.realTo ?? o.to]);
  const at = (value: string): string => {
    for (const [from, to] of roots) {
      if (!value) return value;
      if (samePath(value, from, platform)) return platform !== 'win32' && value.endsWith('/') && !to.endsWith('/') ? `${to}/` : to;
      if (isUnder(value, from, platform)) return p.join(to, p.relative(from, value)) + (platform !== 'win32' && value.endsWith('/') ? '/' : '');
    }
    return value;
  };
  return { from: o.from, to: o.to, platform, at };
}

export interface FileContext {
  /** What signs the lessons; undefined while it is not loaded. */
  lessonsKey(): Buffer | undefined;
  now: number;
  moveId: string;
  /** The project's folder, and those of the projects inside it, as they were. */
  projects: readonly string[];
}

export interface FilePlace {
  /** Its folder: ~/.tars, or ~/.tars-private, whose files are the account's alone (0600). */
  in: 'data' | 'private';
  name: string;
  /** A file of this name in each folder of this one, rather than one file. */
  each?: string;
  /** Made when there is none. */
  made?: true;
  /** One that does not parse is left as it is, rather than stopping the move: a copy Tars reads only when the file is lost. */
  spare?: true;
  /** What it holds then. Throws MoveRefused. */
  move(held: unknown, m: Mover, ctx: FileContext): unknown;
}

type Obj = Record<string, unknown>;
const isObj = (v: unknown): v is Obj => !!v && typeof v === 'object' && !Array.isArray(v);
const str = (v: unknown, m: Mover) => (typeof v === 'string' ? m.at(v) : v);
const each = (v: unknown, f: (x: unknown) => unknown) => (Array.isArray(v) ? v.map(f) : v);
const paths = (v: unknown, m: Mover) => (Array.isArray(v) ? [...new Set(v.map(x => str(x, m)))] : v);
/** An object with each of these fields changed, where it has it, and every other as it is, in its place. */
const change = (o: unknown, fields: Record<string, (v: unknown) => unknown>): unknown =>
  (isObj(o) ? Object.fromEntries(Object.entries(o).map(([k, v]) => [k, Object.hasOwn(fields, k) ? fields[k](v) : v])) : o);

const taken = (what: string, m: Mover) => new MoveRefused(`Tars already keeps ${what} for ${m.to}. Rename the project's folder, then choose it again.`);

/** One project under two names, a link's and its own, would become one record: neither is dropped. */
const underTwoNames = (what: string) => new MoveRefused(`Tars keeps ${what} for it under two names. Nothing was changed.`);

/** A record whose keys are projects. One already there under the new path is another project's: never merged with. */
const keyed = (v: unknown, m: Mover, what: string, keyOf = (k: string, at: Mover['at']) => at(k)): unknown => {
  if (!isObj(v)) return v;
  const there = Object.keys(v);
  const at = there.map(k => keyOf(k, m.at)).filter((next, i) => next !== there[i]).map(next => pathKey(next, m.platform));
  if (new Set(at).size < at.length) throw underTwoNames(what);
  return Object.fromEntries(Object.entries(v).map(([k, held]) => {
    const next = keyOf(k, m.at);
    if (next !== k && there.some(t => t !== k && (t === next || samePath(t, next, m.platform)))) throw taken(what, m);
    return [next, held];
  }));
};
/** Two lists of one project each, in one file, would become one. */
const notBoth = (list: unknown, field: string, m: Mover, what: string) => {
  const at = new Set((Array.isArray(list) ? list : []).flatMap(x => (isObj(x) && typeof x[field] === 'string' ? [x[field] as string] : [])));
  const others = new Set([...at].filter(p => m.at(p) === p).map(p => pathKey(p, m.platform)));
  if ([...at].some(p => m.at(p) !== p && others.has(pathKey(m.at(p), m.platform)))) throw taken(what, m);
};

/** What an agent's record holds a path in. Its `remote.folder` is on another computer. */
export const AGENT_PATHS = ['projectPath', 'secondaryProjectPath', 'worktreePath', 'ptyCwd', 'cliPath'] as const;
/** What the settings hold one in. */
export const SETTINGS_PATHS = ['defaultProjectPath', 'sentryTriageProject', 'favoriteProjects', 'hiddenProjects', 'obsidianVaultPaths', 'cliPaths'] as const;

export const agentMoved = (agent: unknown, m: Mover): unknown => change(agent, {
  ...Object.fromEntries(AGENT_PATHS.map(k => [k, (v: unknown) => str(v, m)])),
  obsidianVaultPaths: v => paths(v, m),
});
const agentsFile = (held: unknown, m: Mover) => (Array.isArray(held)
  ? held.map(a => agentMoved(a, m))
  : change(held, { agents: v => each(v, a => agentMoved(a, m)) }));

const PROJECT_ROOM = 'project:';
const roomAt = (id: string, at: Mover['at']) => (id.startsWith(PROJECT_ROOM) ? PROJECT_ROOM + at(id.slice(PROJECT_ROOM.length)) : id);
const inRoom = (v: unknown, m: Mover) => each(v, x => change(x, { roomId: id => (typeof id === 'string' ? roomAt(id, m.at) : id) }));

/** The project's lessons, each signed again: the project is in what is signed. One that was not valid stays refused. */
function lessonsMoved(held: unknown, m: Mover, ctx: FileContext): unknown {
  if (!isObj(held) || (held.version !== undefined && held.version !== 1)) throw new MoveRefused('its lessons were written by a newer version of Tars.');
  const signedWith = ctx.lessonsKey();
  // One that is not valid is nobody's: it may stay where it is.
  notBoth(signedWith && Array.isArray(held.lessons) ? held.lessons.filter(l => isObj(l) && lessonTrusted(l as unknown as Lesson, signedWith)) : held.lessons, 'projectPath', m, 'lessons');
  const ofProject = (x: unknown) => change(x, { projectPath: v => str(v, m) });
  const lesson = (l: unknown): unknown => {
    const next = ofProject(l) as Lesson;
    if (!isObj(l) || next.projectPath === l.projectPath) return l;
    if (!signedWith) throw new MoveRefused('its lessons cannot be signed again: Tars could not open the key that signs them. Restart Tars, then try again.');
    return lessonTrusted(l as unknown as Lesson, signedWith) ? { ...next, tripwire: signLesson(next, signedWith) } : l;
  };
  return change(held, { lessons: v => each(v, lesson), refusals: v => each(v, ofProject), summaries: v => each(v, ofProject) });
}

/** The project's record (core/project-former-paths.ts): where it is now, and the path all that is not rewritten names. */
function registryMoved(held: unknown, m: Mover, ctx: FileContext): unknown {
  const file: Obj = isObj(held) ? held : { version: 1 };
  if (file.version !== undefined && file.version !== 1) throw new MoveRefused('its history was written by a newer version of Tars.');
  const records = (Array.isArray(file.projects) ? file.projects : []) as unknown[];
  notBoth(records, 'path', m, 'a history');
  const pathOf = (r: unknown) => (isObj(r) && typeof r.path === 'string' ? r.path : '');
  const moved = (r: Obj, was: string): Obj => ({
    ...r, path: m.at(was),
    formerPaths: [
      ...(Array.isArray(r.formerPaths) ? r.formerPaths : []).filter(f => !(isObj(f) && typeof f.path === 'string' && [was, m.at(was)].some(p => samePath(f.path as string, p, m.platform)))),
      { path: was, until: new Date(ctx.now).toISOString(), moveId: ctx.moveId },
    ],
  });
  const isIts = (r: unknown) => m.at(pathOf(r)) !== pathOf(r);
  const unrecorded = ctx.projects.filter(p => !records.some(r => samePath(pathOf(r), p, m.platform)));
  const at = [...records.filter(isIts).map(pathOf), ...unrecorded].map(p => pathKey(m.at(p), m.platform));
  if (new Set(at).size < at.length) throw underTwoNames('a history');
  return { ...file, projects: [...records.map(r => (isIts(r) ? moved(r as Obj, pathOf(r)) : r)), ...unrecorded.map(p => moved({}, p))] };
}

export const FILES: readonly FilePlace[] = [
  { in: 'data', name: 'agents.json', move: agentsFile },
  { in: 'data', name: 'agents.backup.json', spare: true, move: agentsFile },
  { in: 'data', name: 'projects.json', move: paths },
  {
    // A folder taken off Tars once, and chosen now: it is back.
    in: 'data', name: 'removed-projects.json',
    move: (held, m) => each(Array.isArray(held) ? held.filter(e => !(isObj(e) && typeof e.path === 'string' && samePath(e.path, m.to, m.platform))) : held, e => change(e, { path: v => str(v, m) })),
  },
  {
    in: 'data', name: 'app-settings.json',
    move: (held, m) => change(held, {
      defaultProjectPath: v => str(v, m), sentryTriageProject: v => str(v, m),
      favoriteProjects: v => paths(v, m), hiddenProjects: v => paths(v, m), obsidianVaultPaths: v => paths(v, m),
      cliPaths: v => (isObj(v) ? Object.fromEntries(Object.entries(v).map(([k, p]) => [k, Array.isArray(p) ? paths(p, m) : str(p, m)])) : v),
    }),
  },
  {
    in: 'data', name: 'chats.json',
    move: (held, m) => {
      if (isObj(held)) notBoth(held.chats, 'projectPath', m, 'chats');
      return change(held, {
        numbers: v => keyed(v, m, 'chats'),
        chats: v => each(v, c => change(c, {
          projectPath: p => str(p, m),
          sessionFolders: f => (isObj(f) ? Object.fromEntries(Object.entries(f).map(([id, list]) => [id, paths(list, m)])) : f),
        })),
      });
    },
  },
  {
    in: 'data', name: 'bus.json',
    move: (held, m) => {
      if (isObj(held)) {
        const rooms = [held.threads, held.messages].flatMap(v => (Array.isArray(v) ? v : [])).map(x => (isObj(x) ? x.roomId : undefined));
        notBoth(rooms.flatMap(r => (typeof r === 'string' && r.startsWith(PROJECT_ROOM) ? [{ path: r.slice(PROJECT_ROOM.length) }] : [])), 'path', m, 'messages');
      }
      return change(held, { memberOverrides: v => keyed(v, m, 'messages', roomAt), threads: v => inRoom(v, m), messages: v => inRoom(v, m) });
    },
  },
  {
    // A load window's record: what its cleanup removes is found by these paths.
    in: 'data', name: 'run.json', each: 'load-runs',
    move: (held, m) => change(held, Object.fromEntries(['tasks', 'refusedProjects', 'agents', 'worktrees']
      .map(k => [k, (v: unknown) => each(v, x => change(x, { project: p => str(p, m), path: p => str(p, m) }))]))),
  },
  { in: 'private', name: 'lessons.json', move: lessonsMoved },
  { in: 'private', name: 'lesson-correctors.json', move: (held, m) => change(held, { projects: v => keyed(v, m, 'correctors'), removed: v => keyed(v, m, 'correctors') }) },
  { in: 'private', name: 'lesson-default-correctors.json', move: (held, m) => change(held, { bound: v => keyed(v, m, 'correctors') }) },
  { in: 'private', name: 'hermes-gateways.json', move: (held, m) => change(held, { gateways: v => each(v, g => change(g, { projects: p => paths(p, m) })) }) },
  {
    in: 'private', name: 'load-grants.json',
    move: (held, m) => {
      if (isObj(held)) notBoth(held.projects, 'path', m, 'a load window');
      return change(held, { projects: v => each(v, g => change(g, { path: p => str(p, m) })) });
    },
  },
  { in: 'private', name: 'user-questions.json', move: (held, m) => each(held, q => change(q, { projectPath: v => str(v, m) })) },
  {
    in: 'private', name: 'sentry-go-aheads.json',
    move: (held, m) => change(held, { issues: v => (isObj(v) ? Object.fromEntries(Object.entries(v).map(([id, g]) => [id, change(g, { project: p => str(p, m) })])) : v) }),
  },
  { in: 'private', name: 'relay-sent.json', move: (held, m) => each(held, s => change(s, { projectPath: v => str(v, m) })) },
  { in: 'private', name: 'relay-outbox.json', move: (held, m) => each(held, w => change(w, { message: x => change(x, { projectPath: v => str(v, m) }) })) },
  { in: 'private', name: 'project-registry.json', made: true, move: registryMoved },
];

/** Folders of ~/.tars whose entries are named after a project (move.ts renames them), and the one `each` looks in. */
export const FOLDERS: readonly string[] = ['project-files', 'observations', 'load-runs'];

const RECORD = 'a record of what was: it is read by the project\'s former paths';
const NO_PROJECT = 'it names no project\'s folder';
const BY_AGENT = 'it is kept per agent, by its id, which does not change';
const SECRET = 'a secret, or whether one was asked for: no path in it';

/** What Tars writes beside them, by name, and why it is not changed. */
export const KEPT_AS_IT_IS: Readonly<Record<string, string>> = {
  'task-ledger.jsonl': RECORD, 'usage-ledger.jsonl': RECORD, traces: RECORD, 'message-search.db': RECORD,
  'overseer.json': 'the super chat\'s own conversation: what was said then',
  'overseer-hermes-session.json': NO_PROJECT, 'overseer-hermes-sessions.json': NO_PROJECT,
  'agent-queues.json': BY_AGENT, 'agent-inbox.json': BY_AGENT, 'agent-output': BY_AGENT, tmp: BY_AGENT, pi: BY_AGENT, 'qwen-code': BY_AGENT, 'task-texts.jsonl': BY_AGENT, 'task-results.jsonl': BY_AGENT,
  'request-receipts.jsonl': BY_AGENT, 'permission-decisions.jsonl': BY_AGENT, 'remote-launch': BY_AGENT, 'traces-training.json': BY_AGENT,
  'sessions-index.json': 'found again from each program\'s own sessions', 'session-folders.json': 'found again from each program\'s own sessions',
  'load-pools': 'a list of tasks its author wrote, approved as it is: a folder that is no project of Tars\'s is refused, and named',
  'load-approved.json': 'which lists of tasks were approved, by their content', 'load-set-aside.json': 'which lists of tasks were set aside, by their name',
  'memory-guard.json': 'when a memory that grew too long was last said: said once more, at worst',
  'kanban-tasks.json': 'read once, to give Hermes the tasks of an older Tars: Hermes keeps them by the former paths', 'kanban-moved-to-hermes.json': NO_PROJECT,
  vault: 'documents people and agents wrote', 'vault.db': 'documents people and agents wrote', 'CLAUDE.md': NO_PROJECT, 'bus-files': 'files sent in a chat, named by their message',
  'templates.json': NO_PROJECT, 'templates.backup.json': NO_PROJECT, 'team-templates.json': NO_PROJECT,
  'acp-registry.json': NO_PROJECT, 'amp-settings.json': NO_PROJECT, 'kilo-mcp.json': NO_PROJECT, 'mcp-servers-runtime.json': NO_PROJECT, bin: NO_PROJECT, scripts: NO_PROJECT, 'statusline.sh': NO_PROJECT,
  'carry-over.json': NO_PROJECT, 'claude-accounts.json': NO_PROJECT, 'rate-limits.json': NO_PROJECT, 'rate-limits.d': NO_PROJECT, 'token-stats.json': NO_PROJECT,
  'cli-updates.log': NO_PROJECT, logs: 'what happened, as it was written then', 'health-samples.jsonl': NO_PROJECT, 'run-state.json': NO_PROJECT, machines: NO_PROJECT, 'remote-hosts.json': NO_PROJECT,
  'error-reports.json': NO_PROJECT, 'error-triage.json': NO_PROJECT, 'event-reports.json': NO_PROJECT, 'github-watch.json': NO_PROJECT, 'relay-state.json': NO_PROJECT, 'telegram-sent.json': NO_PROJECT,
  'model-catalog.json': NO_PROJECT, 'model-catalog.meta.json': NO_PROJECT, 'skills-marketplace.json': NO_PROJECT, 'overseer-runs.json': RECORD,
  'owner-switches.json': NO_PROJECT, 'endpoint-approvals.json': NO_PROJECT, 'hidden-settings-reset.json': NO_PROJECT, 'private-names.txt': NO_PROJECT,
  'traces-install.json': NO_PROJECT, 'traces-endpoint-no-asked.json': NO_PROJECT, 'traces-training-allowed.json': NO_PROJECT, 'traces-two-switches-asked.json': NO_PROJECT, 'traces-upload-consent': NO_PROJECT,
  'api-token': SECRET, 'api-token-rotated': SECRET, 'bridge-token': SECRET, 'endpoint-keys': SECRET, 'hermes-connection.json': SECRET, 'hermes-session.json': SECRET, 'hermes-token': SECRET,
  'hermes-webhook-secret': SECRET, 'lessons-key.sealed': SECRET, 'sentry-token': SECRET, 'settings-secrets.json': SECRET, 'traces-reader-token': SECRET,
  'project-moves': 'a move under way, and what puts it back (move.ts)',
};

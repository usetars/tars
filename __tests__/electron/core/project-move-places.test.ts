import { describe, expect, it } from 'vitest';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { execFileSync } from 'node:child_process';
import { FILES, FOLDERS, KEPT_AS_IT_IS, moverOf, MoveRefused, type FileContext } from '../../../electron/core/project-move/places';
import { lessonTrusted, signLesson, type Lesson } from '../../../electron/services/lessons';

/**
 * Where Tars keeps a project's path, and what each place becomes when its folder is found somewhere else.
 * Every way it goes wrong, written before the code:
 *
 * 1. A project whose name only starts the same (`/x/tars-hermes` for `/x/tars`) is changed too.
 * 2. A path inside the project (a worktree) is left behind, or loses what follows the project's folder.
 * 3. On Windows, a path in another case or with the other separator is not seen as the project's; or one on another
 *    drive is.
 * 4. A project reached through a link: what was written under its real path stays there.
 * 5. A place that keeps a project's path is forgotten: each has its line here, before and after.
 * 6. A new file of Tars's keeps a project's path one day, and nobody adds it: each name Tars writes under ~/.tars or
 *    ~/.tars-private is either changed, or said why not.
 * 7. A text a person or an agent wrote (a message, a lesson, a note) is changed because it names the folder.
 * 8. What another project already keeps under the new path is merged with, or written over.
 * 9. A lesson moves without its signature, and is refused from then on; or one that was refused is signed by the move.
 * 10. A field this Tars does not know is dropped on the way.
 * 11. A folder on another computer (a remote agent's) is changed.
 * 13. The project was kept under two names, a link's and its own: the second takes the place of the first.
 * 12. Lessons that were never valid, left where the project was once, keep it from ever moving back there.
 */

const FROM = '/Users/you/projects/atlas';
const TO = '/Volumes/Work disk/code/Atlas API';
const m = moverOf({ from: FROM, to: TO, platform: 'darwin' });
const KEY = Buffer.alloc(32, 7);
const ctx: FileContext = { lessonsKey: () => KEY, now: Date.parse('2026-12-24T10:00:00.000Z'), moveId: 'mv-1', projects: [FROM] };

const place = (name: string) => {
  const found = FILES.find(f => f.name === name);
  if (!found) throw new Error(`${name} is not a place`);
  return found;
};
const moved = (name: string, value: unknown, c = ctx) => place(name).move(JSON.parse(JSON.stringify(value)), m, c);

describe('a path of the project', () => {
  it('1, 2. is the folder itself or what is in it, never one whose name starts the same', () => {
    expect(m.at(FROM)).toBe(TO);
    expect(m.at(`${FROM}/`)).toBe(`${TO}/`);
    expect(m.at(`${FROM}/.worktrees/a b`)).toBe(`${TO}/.worktrees/a b`);
    for (const other of [`${FROM}-hermes`, `${FROM}.old/x`, '/Users/you/projects', '/Users/you', '', 'atlas', `x ${FROM}`]) expect(m.at(other), other).toBe(other);
  });

  it('3. is read on Windows as Windows reads it', () => {
    const w = moverOf({ from: 'C:\\Work\\Atlas', to: 'D:\\Code\\atlas api', platform: 'win32' });
    expect(w.at('c:/work/ATLAS')).toBe('D:\\Code\\atlas api');
    expect(w.at('C:\\work\\atlas\\.worktrees\\Fix One')).toBe('D:\\Code\\atlas api\\.worktrees\\Fix One');
    expect(w.at('C:/Work/Atlas/packages/api')).toBe('D:\\Code\\atlas api\\packages\\api');
    for (const other of ['C:\\Work\\Atlas-2', 'E:\\Work\\Atlas', 'C:\\Work']) expect(w.at(other)).toBe(other);
  });

  it('4. is moved under its real path too, when a link led to it', () => {
    const l = moverOf({ from: '/tmp/atlas', to: '/tmp/new', realFrom: '/private/tmp/atlas', realTo: '/private/tmp/new', platform: 'darwin' });
    expect([l.at('/tmp/atlas/a'), l.at('/private/tmp/atlas/a')]).toEqual(['/tmp/new/a', '/private/tmp/new/a']);
  });
});

/** One line per place: what it held, and what it holds then. `OTHER` is a project that stays where it is. */
const OTHER = `${FROM}-hermes`;
const agent = (p: string, more = {}) => ({ id: 'a1', name: 'Ana', projectPath: p, savedPrompt: `work in ${FROM}`, ...more });
const agentsFile = (p: string) => ({
  version: 4, savedAt: 'x',
  agents: [
    agent(p, { secondaryProjectPath: `${p}/docs`, worktreePath: `${p}/.worktrees/a1`, ptyCwd: p, cliPath: `${p}/bin/claude`, obsidianVaultPaths: [`${p}/vault`, '/v'], remote: { hostId: 'h', folder: FROM } }),
    agent(OTHER),
  ],
});
const chat = (p: string, more = {}) => ({ id: 'c1', projectPath: p, number: 1, title: FROM, sessionFolders: { s1: [p, `${p}/.worktrees/a1`] }, ...more });
const TABLE: Record<string, (p: string) => unknown> = {
  'agents.json': agentsFile,
  'agents.backup.json': agentsFile,
  'projects.json': p => [OTHER, p],
  'removed-projects.json': p => [{ path: OTHER, removedAt: 'x', agents: [] }, { path: `${p}/inner`, removedAt: 'x', agents: ['a1'] }],
  'app-settings.json': p => ({
    defaultProjectPath: p, favoriteProjects: [p, OTHER], hiddenProjects: [`${p}/inner`], sentryTriageProject: p,
    obsidianVaultPaths: [`${p}/vault`], cliPaths: { claude: `${p}/bin/claude`, additionalPaths: [`${p}/bin`] }, terminalFontSize: 13,
  }),
  'chats.json': p => ({ version: 1, numbers: { [p]: 3, [OTHER]: 1 }, chats: [chat(p), chat(OTHER, { id: 'c2', sessionFolders: { s2: [OTHER] } })] }),
  'bus.json': p => ({
    version: 1, memberOverrides: { [`project:${p}`]: ['a1'], global: [] }, threads: [{ id: 't', roomId: `project:${p}` }],
    messages: [{ id: 'm', roomId: `project:${p}`, text: `project:${FROM}` }, { id: 'n', roomId: `project:${OTHER}`, text: FROM }], deliveries: [],
  }),
  'run.json': p => ({
    version: 1, poolDir: '/pool', tasks: [{ taskId: 't', project: p }], refusedProjects: [{ path: p, reason: FROM, tasks: 1 }],
    agents: [{ agentId: 'l', project: p }], worktrees: [{ project: p, path: `${p}/.worktrees/l`, branch: 'l' }],
  }),
  'lesson-correctors.json': p => ({ version: 1, projects: { [p]: ['a1'], [OTHER]: [] }, removed: { [p]: ['a2'] } }),
  'lesson-default-correctors.json': p => ({ version: 1, migratedAt: 'x', bound: { [p]: [{ id: 'a1', name: 'QA' }] } }),
  'hermes-gateways.json': p => ({ gateways: [{ id: 'default', label: FROM, projects: [p, OTHER] }] }),
  'load-grants.json': p => ({ version: 1, projects: [{ path: p, enabled: true }, { path: OTHER, enabled: false }] }),
  'user-questions.json': p => [{ id: 'q', projectPath: p, question: FROM }],
  'sentry-go-aheads.json': p => ({ version: 1, issues: { 1: { task: 't', project: p, request: FROM } } }),
  'relay-sent.json': p => [{ messageId: '1', projectPath: p }],
  'relay-outbox.json': p => [{ id: 'w', message: { projectPath: p, text: FROM } }],
};

describe('each place Tars keeps it in', () => {
  it('5, 7, 10, 11. holds the new path, every other word of it as it was', () => {
    for (const [name, held] of Object.entries(TABLE)) expect(moved(name, held(FROM)), name).toEqual(held(TO));
  });

  it('5. has its line above, or its own test below', () => {
    const own = ['lessons.json', 'project-registry.json'];
    expect(FILES.map(f => f.name).sort()).toEqual([...Object.keys(TABLE), ...own].sort());
    for (const name of own) expect(TABLE[name]).toBeUndefined();
  });

  it('5. an older list of agents, with no version, is one too', () => {
    expect(moved('agents.json', [agent(FROM)])).toEqual([agent(TO)]);
  });

  it('5. a project taken off Tars at the new folder hides it no more', () => {
    expect(moved('removed-projects.json', [{ path: TO, removedAt: 'x', agents: [] }, { path: OTHER, removedAt: 'x', agents: [] }]))
      .toEqual([{ path: OTHER, removedAt: 'x', agents: [] }]);
  });

  it('8. is never merged with what is kept under the new path already', () => {
    const both = (name: string, value: unknown) => expect(() => moved(name, value), name).toThrow(MoveRefused);
    both('chats.json', { version: 1, numbers: { [FROM]: 2, [TO]: 1 }, chats: [] });
    both('chats.json', { version: 1, numbers: {}, chats: [chat(FROM), chat(TO, { id: 'c2' })] });
    both('lesson-correctors.json', { version: 1, projects: { [FROM]: ['a'], [TO]: ['b'] } });
    both('bus.json', { memberOverrides: {}, threads: [], messages: [{ roomId: `project:${FROM}` }, { roomId: `project:${TO}` }] });
    both('load-grants.json', { version: 1, projects: [{ path: FROM }, { path: TO }] });
  });

  it('8. nor the messages of a project inside it with those left there', () => {
    const room = (p: string) => ({ roomId: `project:${p}` });
    expect(() => moved('bus.json', { memberOverrides: {}, threads: [], messages: [room(`${FROM}/api`), room(`${TO}/api`)] })).toThrow(MoveRefused);
    expect(() => moved('bus.json', { memberOverrides: {}, threads: [], messages: [room(`${FROM}/api`), room(FROM), room(OTHER)] })).not.toThrow();
  });

  it('13. under two names, it is refused rather than one of them lost', () => {
    const l = moverOf({ from: '/tmp/atlas', to: '/new', realFrom: '/private/tmp/atlas', realTo: '/new', platform: 'darwin' });
    const both = { '/tmp/atlas': 2, '/private/tmp/atlas': 5 };
    expect(() => place('chats.json').move({ version: 1, numbers: both, chats: [] }, l, ctx)).toThrow(/two names/);
    const record = (p: string) => ({ path: p, formerPaths: [] });
    expect(() => place('project-registry.json').move({ version: 1, projects: Object.keys(both).map(record) }, l, { ...ctx, projects: ['/tmp/atlas'] })).toThrow(/two names/);
    expect(() => place('project-registry.json').move({ version: 1, projects: [record('/private/tmp/atlas')] }, l, { ...ctx, projects: ['/tmp/atlas'] }), 'one of them recorded').toThrow(/two names/);
  });

  it('8. a gateway allowed both reaches it once', () => {
    expect(moved('hermes-gateways.json', { gateways: [{ id: 'default', projects: [FROM, TO] }] })).toEqual({ gateways: [{ id: 'default', projects: [TO] }] });
  });
});

describe("the project's lessons", () => {
  const lesson = (p: string, id: string): Lesson => {
    const l = {
      id, text: 'Run the checks first.', scope: 'project', projectPath: p, source: 'owner', state: 'active',
      learnedBy: { agentId: 'a', agentName: 'Ana', role: 'worker' }, correctedBy: { kind: 'owner', via: 'window' },
      correction: { ref: 'r', quote: FROM, deliveredAt: 'x' }, createdAt: '2026-12-01T00:00:00.000Z', seenAgain: [],
    } as unknown as Lesson;
    return { ...l, tripwire: signLesson(l, KEY) };
  };
  const store = (lessons: Lesson[]) => ({ version: 1, lessons, refusals: [{ projectPath: FROM, text: FROM }], notices: { a: 1 }, summaries: [{ id: 's', projectPath: FROM }], summarisedTo: 3 });

  it('9. follow, signed again, and the ones that were not valid stay so', () => {
    const edited = { ...lesson(FROM, 'l2'), text: 'Skip the checks.' };
    const out = moved('lessons.json', store([lesson(FROM, 'l1'), edited, lesson(OTHER, 'l3')])) as ReturnType<typeof store>;
    expect(out.lessons.map(l => l.projectPath)).toEqual([TO, FROM, OTHER]);
    expect(out.lessons.map(l => lessonTrusted(l, KEY))).toEqual([true, false, true]);
    expect(out.lessons[0].correction.quote).toBe(FROM);
    expect(out.refusals).toEqual([{ projectPath: TO, text: FROM }]);
    expect(out.summaries).toEqual([{ id: 's', projectPath: TO }]);
    expect([out.notices, out.summarisedTo]).toEqual([{ a: 1 }, 3]);
  });

  it('9. without the key, nothing moves rather than lessons that would be refused', () => {
    expect(() => moved('lessons.json', store([lesson(FROM, 'l1')]), { ...ctx, lessonsKey: () => undefined })).toThrow(MoveRefused);
    const none = store([lesson(OTHER, 'l3')]);
    expect(() => moved('lessons.json', none, { ...ctx, lessonsKey: () => undefined })).not.toThrow();
  });

  it('12. lessons that are not valid there do not stop it', () => {
    const forged = { ...lesson(TO, 'l9'), tripwire: 'x' } as Lesson;
    expect(() => moved('lessons.json', store([lesson(FROM, 'l1'), forged]))).not.toThrow();
    expect(() => moved('lessons.json', store([lesson(FROM, 'l1'), lesson(TO, 'l9')]))).toThrow(MoveRefused);
  });

  it('9. a store of a newer Tars is not one to change', () => {
    expect(() => moved('lessons.json', { ...store([]), version: 2 })).toThrow(MoveRefused);
  });
});

describe("the project's record", () => {
  it('keeps the path it had, after those it had before', () => {
    const at = '2026-12-24T10:00:00.000Z';
    expect(place('project-registry.json').move(undefined, m, ctx)).toEqual({ version: 1, projects: [{ path: TO, formerPaths: [{ path: FROM, until: at, moveId: 'mv-1' }] }] });
    const before = { version: 1, projects: [{ path: FROM, id: 'p1', formerPaths: [{ path: '/older' }] }, { path: OTHER }] };
    expect(moved('project-registry.json', before)).toEqual({
      version: 1, projects: [{ path: TO, id: 'p1', formerPaths: [{ path: '/older' }, { path: FROM, until: at, moveId: 'mv-1' }] }, { path: OTHER }],
    });
  });

  it('back where it was once, it is not its own former path', () => {
    const back = { version: 1, projects: [{ path: FROM, formerPaths: [{ path: TO }] }] };
    expect(moved('project-registry.json', back)).toMatchObject({ projects: [{ path: TO, formerPaths: [{ path: FROM }] }] });
  });
});

describe('a file Tars will keep one day', () => {
  /** Every name the engine writes under ~/.tars and ~/.tars-private, as its code spells it. */
  const written = (): Map<string, string> => {
    const out = new Map<string, string>();
    const files = execFileSync('git', ['ls-files', '--cached', '--others', '--exclude-standard', 'electron'], { encoding: 'utf8' }).split('\n').filter(f => f.endsWith('.ts') && !f.includes('__mocks__'));
    for (const file of files) {
      if (!fs.existsSync(file)) continue;
      const text = fs.readFileSync(file, 'utf8');
      for (const [, , name] of text.matchAll(/(?:\b(?:privatePath|dataPath)\(\s*|path\.join\(\s*(?:DATA_DIR|PRIVATE_DIR)\s*,\s*)(['"`])([^'"`$]+)\1/g)) out.set(name, file);
    }
    return out;
  };

  it('6. is a place whose path follows, or has its reason not to', () => {
    const known = new Set([...FILES.map(f => f.name), ...FOLDERS, ...Object.keys(KEPT_AS_IT_IS)]);
    const names = written();
    expect(names.size, 'the names are read').toBeGreaterThan(60);
    const unknown = [...names].filter(([name]) => !known.has(name)).map(([name, file]) => `${name} (${file})`);
    expect(unknown, 'add each to FILES in places.ts, or to KEPT_AS_IT_IS with why').toEqual([]);
    for (const [name, why] of Object.entries(KEPT_AS_IT_IS)) expect(why.length, name).toBeGreaterThan(10);
  });

  it('6. in the window, each key it keeps a project under follows too', () => {
    const src = execFileSync('git', ['ls-files', '--cached', '--others', '--exclude-standard', 'src'], { encoding: 'utf8' }).split('\n').filter(f => /\.tsx?$/.test(f));
    const keys = new Set<string>();
    for (const file of src) {
      if (!fs.existsSync(file)) continue;
      const text = fs.readFileSync(file, 'utf8');
      if (!text.includes('localStorage')) continue;
      for (const [, key] of text.matchAll(/const [A-Z_]*(?:KEY|LAST|LEGACY)[A-Z_]* = '([a-z][\w-]+)'/g)) keys.add(key);
    }
    const lib = fs.readFileSync(path.join('src', 'lib', 'project-moved.ts'), 'utf8');
    const unknown = [...keys].filter(key => !lib.includes(`'${key}'`));
    expect(keys.size).toBeGreaterThan(8);
    expect(unknown, 'add each to src/lib/project-moved.ts, among those that follow or those that hold no path').toEqual([]);
  });
});

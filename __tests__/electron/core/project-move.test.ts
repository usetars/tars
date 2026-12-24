import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import * as crypto from 'node:crypto';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { moveProject, movingSteps, planMove, realOf, recoverMoves, sameInode, type MoveDeps, type Moved } from '../../../electron/core/project-move/move';
import { encodeClaudeProjectDir } from '../../../electron/platform/claude-project-dir';
import { projectFilesKey } from '../../../electron/utils/project-files';

/**
 * A project's folder found somewhere else, everything Tars and the programs keep under its path following it. On
 * invented folders of a throwaway home. Every way it goes wrong, written before the code:
 *
 * 1. The conversations of Claude Code or Qwen Code, and the memory beside them, stay under the old name: every agent
 *    starts on an empty conversation, and nothing says so. Those of a worktree, or of a folder inside the project, too.
 * 2. A folder already has the new name: something in it is written over, or lost; or the move is refused, though each
 *    conversation has a name of its own and the two can be put together (Claude Code). Two files of one name are refused,
 *    named, with what to do; so is a program whose conversations nobody has seen put together (Qwen Code).
 * 3. The folder of a project whose name only starts the same is renamed with it; or one that two projects share.
 * 4. The trust and the MCP servers the project has in Claude Code's own file are lost, or what the user set for the new
 *    folder is written over.
 * 5. A conversation is opened, or a file in it changed or deleted.
 * 6. A step fails and what came before it stays moved: at each step in turn, every file and folder is as it was.
 * 7. Tars stops in the middle, at each step in turn: the next start leaves half of it, or takes a finished one back.
 * 8. What another program wrote after the move is taken back with it.
 * 9. A file Tars cannot read is found once others are written.
 * 10. A step cannot be taken back: it is forgotten, or tried on what has changed since.
 * 11. The stores Tars holds in memory go on with the old path, and write it over the files at their next save.
 * 12. The project's reports and observations stay under the old path's name.
 * 13. The copies kept meanwhile stay on the disk, or are readable by other accounts.
 * 14. A move that finds nothing to rename, a project no program ever worked in, is refused.
 * 15. Claude Code's file names the project twice, in two spellings: the move is refused, or one of the two is lost.
 * 16. A project inside the one that moved keeps its reports, its observations or its record under the old path.
 * 17. A project moved back to where it was once is given the settings it had then, not those it has now.
 * 19. What is kept for the project is in two folders, under a link's name and the real one: one of the two is lost, or
 *     the refusal names a project that is not there.
 * 20. The project is a link whose folder moved: what a program wrote under the folder's own path stays there.
 * 21. A project moved up into its parent, where one inside it takes the name it had: the two are put together.
 * 22. A file appears under the new name between the plan and its step: it is written over.
 * 23. The reason is a code, or a word of the code's: nobody knows what to do.
 * 24. A step whose new name an earlier one frees has not run when the move stops: the two names are both there, it is
 *     taken for one that cannot be taken back, and no project can be moved any more.
 * 18. Something is said to be back as it was, when another program changed it meanwhile and it was left.
 */

let home: string;
let from: string;
let to: string;
let adopted: number;
let flushed: number;

const at = (...p: string[]) => path.join(home, ...p);
const write = (file: string, held: unknown) => {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, typeof held === 'string' ? held : `${JSON.stringify(held, null, 2)}\n`);
};
const read = (file: string) => JSON.parse(fs.readFileSync(file, 'utf8'));
const claude = (folder: string, ...p: string[]) => at('.claude', 'projects', encodeClaudeProjectDir(folder), ...p);
const qwen = (folder: string, ...p: string[]) => at('.qwen', 'projects', folder.replace(/[^a-zA-Z0-9]/g, '-'), ...p);
/** Every file under the home, by its content; every folder, by its name. */
const all = (dir = home, out: Record<string, string> = {}): Record<string, string> => {
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) { out[`${p}/`] = ''; all(p, out); } else out[p] = crypto.createHash('sha256').update(fs.readFileSync(p)).digest('hex');
  }
  return out;
};

const deps = (over: Partial<MoveDeps> = {}): MoveDeps => ({
  dataDir: at('.tars'), privateDir: at('.tars-private'), claudeJson: at('.claude.json'),
  claudeRoots: () => [at('.claude', 'projects')], qwenRoot: () => at('.qwen', 'projects'),
  folders: () => [`${from}/.worktrees/fix_one`], projects: () => [from, `${from}-hermes`],
  lessonsKey: () => undefined, now: () => Date.parse('2026-12-24T10:00:00.000Z'),
  flush: () => { flushed += 1; }, adopt: () => { adopted += 1; }, ...over,
});
const move = (over: Partial<MoveDeps> = {}): Moved => moveProject({ from, to }, deps(over));

beforeEach(() => {
  home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'tars-move-')));
  from = at('projects', 'atlas');
  to = at('code', 'Atlas API');
  adopted = 0;
  flushed = 0;
  fs.mkdirSync(path.join(to, '.git'), { recursive: true });
  for (const [folder, id] of [[from, 's1'], [`${from}/.worktrees/fix_one`, 's2'], [`${from}/packages/api`, 's3'], [`${from}-hermes`, 's4']]) {
    // Not JSON: a reader of a conversation would stop on it.
    write(claude(folder, `${id}.jsonl`), `not read ${id}`);
  }
  write(claude(from, 'memory', 'MEMORY.md'), 'never on Fridays');
  write(qwen(from, 'chats', 's5.jsonl'), 'not read s5');
  write(at('.claude.json'), {
    userID: 'u', projects: {
      [from]: { hasTrustDialogAccepted: true, mcpServers: { db: { command: 'x' } } },
      [`${from}/packages/api`]: { hasTrustDialogAccepted: true }, [`${from}-hermes`]: { mcpServers: { own: {} } },
    },
  });
  write(at('.tars', 'agents.json'), { version: 4, agents: [{ id: 'a', projectPath: from, worktreePath: `${from}/.worktrees/fix_one` }, { id: 'b', projectPath: `${from}-hermes` }] });
  write(at('.tars', 'projects.json'), [from, `${from}-hermes`]);
  write(at('.tars', 'load-runs', 'r1', 'run.json'), { version: 1, agents: [], tasks: [], refusedProjects: [], worktrees: [{ project: from, path: `${from}/.worktrees/l` }] });
  write(at('.tars', 'project-files', projectFilesKey(from)!, 'reports', 'r.md'), 'a report');
  write(at('.tars', 'observations', `${from.replace(/[^a-zA-Z0-9]/g, '-')}.jsonl`), '{}');
  write(at('.tars-private', 'hermes-gateways.json'), { gateways: [{ id: 'default', projects: [from] }] });
});
afterEach(() => { fs.rmSync(home, { recursive: true, force: true }); });

describe('everything under its path', () => {
  it('1, 3, 5, 12. follows, and nothing of another project', () => {
    const contents = Object.values(all()).filter(Boolean);
    expect(move()).toMatchObject({ ok: true, conversations: 4 });
    expect(fs.readFileSync(claude(to, 's1.jsonl'), 'utf8')).toBe('not read s1');
    expect(fs.readFileSync(claude(to, 'memory', 'MEMORY.md'), 'utf8')).toBe('never on Fridays');
    expect(fs.existsSync(claude(path.join(to, '.worktrees', 'fix_one'), 's2.jsonl'))).toBe(true);
    expect(fs.existsSync(claude(`${to}/packages/api`, 's3.jsonl'))).toBe(true);
    expect(fs.existsSync(qwen(to, 'chats', 's5.jsonl'))).toBe(true);
    expect(fs.existsSync(claude(from))).toBe(false);
    expect(fs.existsSync(claude(`${from}-hermes`, 's4.jsonl'))).toBe(true);
    expect(fs.existsSync(at('.tars', 'project-files', projectFilesKey(to)!, 'reports', 'r.md'))).toBe(true);
    expect(fs.existsSync(at('.tars', 'observations', `${to.replace(/[^a-zA-Z0-9]/g, '-')}.jsonl`))).toBe(true);
    expect(read(at('.tars', 'agents.json')).agents).toEqual([{ id: 'a', projectPath: to, worktreePath: path.join(to, '.worktrees', 'fix_one') }, { id: 'b', projectPath: `${from}-hermes` }]);
    expect(read(at('.tars', 'load-runs', 'r1', 'run.json')).worktrees).toEqual([{ project: to, path: path.join(to, '.worktrees', 'l') }]);
    expect(read(at('.tars-private', 'project-registry.json')).projects[0]).toMatchObject({ path: to, formerPaths: [{ path: from }] });
    // What was there is still there, whole: five files were rewritten, and one made.
    const now = Object.values(all());
    expect(contents.filter(c => !now.includes(c))).toHaveLength(5);
  });

  it('4. its trust and its MCP servers are in the new folder\'s entry, the old one left', () => {
    move();
    const { projects, userID } = read(at('.claude.json'));
    expect(userID).toBe('u');
    expect(projects[to]).toEqual({ hasTrustDialogAccepted: true, mcpServers: { db: { command: 'x' } } });
    expect(projects[path.join(to, 'packages', 'api')]).toEqual({ hasTrustDialogAccepted: true });
    expect(projects[from].mcpServers).toEqual({ db: { command: 'x' } });
    expect(projects[`${from}-hermes`]).toEqual({ mcpServers: { own: {} } });
  });

  it('4. what the user set for the new folder stays, only what it lacks is added', () => {
    const held = read(at('.claude.json'));
    held.projects[to] = { mcpServers: {}, allowedTools: ['Bash'], hasTrustDialogAccepted: false };
    write(at('.claude.json'), held);
    move();
    expect(read(at('.claude.json')).projects[to]).toEqual({ mcpServers: { db: { command: 'x' } }, allowedTools: ['Bash'], hasTrustDialogAccepted: false });
  });

  it('11, 13. what memory holds is written first, read again after, and no copy is left', () => {
    move();
    expect([flushed, adopted]).toEqual([1, 1]);
    expect(fs.readdirSync(at('.tars-private', 'project-moves'))).toEqual([]);
  });

  it('15. a project Claude Code names twice moves, with what each of the two held', () => {
    const held = read(at('.claude.json'));
    // With a last slash here; on Windows, in another case too.
    held.projects[`${from}/`] = { mcpServers: { second: {} }, allowedTools: ['Bash'] };
    write(at('.claude.json'), held);
    expect(move()).toMatchObject({ ok: true, conversations: 4 });
    const { projects } = read(at('.claude.json'));
    const mine = Object.keys(projects).filter(k => k.replace(/\/$/, '') === to);
    expect(mine).toHaveLength(1);
    expect(projects[mine[0]]).toEqual({ hasTrustDialogAccepted: true, mcpServers: { db: { command: 'x' }, second: {} }, allowedTools: ['Bash'] });
  });

  it('16. a project inside it follows whole', () => {
    const inside = `${from}/packages/api`;
    write(at('.tars', 'project-files', projectFilesKey(inside)!, 'reports', 'i.md'), 'its report');
    write(at('.tars', 'observations', `${inside.replace(/[^a-zA-Z0-9]/g, '-')}.jsonl`), '{"i":1}');
    write(at('.tars-private', 'project-registry.json'), { version: 1, projects: [{ path: inside, formerPaths: [{ path: '/older' }] }] });
    expect(move({ projects: () => [from, inside, `${from}-hermes`] })).toMatchObject({ ok: true });
    const there = path.join(to, 'packages', 'api');
    expect(fs.readFileSync(at('.tars', 'project-files', projectFilesKey(there)!, 'reports', 'i.md'), 'utf8')).toBe('its report');
    expect(fs.existsSync(at('.tars', 'observations', `${there.replace(/[^a-zA-Z0-9]/g, '-')}.jsonl`))).toBe(true);
    const records = read(at('.tars-private', 'project-registry.json')).projects as Array<{ path: string; formerPaths: Array<{ path: string }> }>;
    expect(Object.fromEntries(records.map(r => [r.path, r.formerPaths.map(f => f.path)]))).toEqual({ [there]: ['/older', inside], [to]: [from] });
  });

  it('17. moved back, it keeps the settings it has now', () => {
    expect(move()).toMatchObject({ ok: true });
    const held = read(at('.claude.json'));
    held.projects[to].mcpServers = { added: {} };
    write(at('.claude.json'), held);
    expect(moveProject({ from: to, to: from }, deps({ folders: () => [], projects: () => [to, `${from}-hermes`] }))).toMatchObject({ ok: true });
    expect(read(at('.claude.json')).projects[from]).toEqual({ hasTrustDialogAccepted: true, mcpServers: { added: {} } });
    expect(fs.existsSync(claude(from, 's1.jsonl'))).toBe(true);
  });

  it('20. a link whose folder moved: what was written under the folder\'s own path follows', () => {
    if (process.platform === 'win32') return;
    const link = at('link');
    fs.symlinkSync(from, link);
    expect(moveProject({ from: link, to }, deps({ projects: () => [link, `${from}-hermes`] }))).toMatchObject({ ok: true });
    expect(fs.readFileSync(claude(to, 's1.jsonl'), 'utf8')).toBe('not read s1');
  });

  it('20. a link is read from where it is, through the links that lead to it', () => {
    if (process.platform === 'win32') return;
    fs.mkdirSync(at('deep', 'dir'), { recursive: true });
    fs.symlinkSync(at('deep', 'dir'), at('short'));
    fs.symlinkSync(path.join('..', 'gone'), at('deep', 'dir', 'atlas'));
    expect(realOf(at('short', 'atlas'))).toBe(at('deep', 'gone'));
    fs.symlinkSync(at('round'), at('round'));
    expect(realOf(at('round', 'x')), 'a link to itself ends').toBe(at('round', 'x'));
  });

  it('14. a project no program worked in moves too', () => {
    for (const dir of ['.claude', '.qwen']) fs.rmSync(at(dir), { recursive: true });
    fs.rmSync(at('.claude.json'));
    expect(move()).toMatchObject({ ok: true, conversations: 0 });
    expect(fs.existsSync(at('.claude.json'))).toBe(false);
  });
});

describe('a folder the programs already know', () => {
  it('2. each conversation goes in one by one, those there and what they hold untouched', () => {
    write(claude(to, 's9.jsonl'), 'begun there');
    write(claude(to, 'memory', 'new.md'), 'learnt there');
    write(claude(from, 's1', 'subagents', 'a.jsonl'), 'its helper');
    // A list some versions of Claude Code keep of a folder's sessions: each stays where it is.
    write(claude(from, 'sessions-index.json'), 'the old list');
    write(claude(to, 'sessions-index.json'), 'the new list');
    write(at('.tars', 'project-files', projectFilesKey(to)!, 'reports', 'other.md'), 'made there');
    const before = Object.values(all()).filter(Boolean);
    expect(move()).toMatchObject({ ok: true });
    const held = (name: string, ...p: string[]) => fs.readFileSync(claude(to, name, ...p), 'utf8');
    expect([held('s9.jsonl'), held('s1.jsonl'), held('memory', 'new.md'), held('memory', 'MEMORY.md'), held('s1', 'subagents', 'a.jsonl'), held('sessions-index.json')])
      .toEqual(['begun there', 'not read s1', 'learnt there', 'never on Fridays', 'its helper', 'the new list']);
    expect(fs.readFileSync(claude(from, 'sessions-index.json'), 'utf8')).toBe('the old list');
    expect(fs.readdirSync(at('.tars', 'project-files', projectFilesKey(to)!, 'reports')).sort()).toEqual(['other.md', 'r.md']);
    const now = Object.values(all());
    expect(before.filter(c => !now.includes(c)), 'five files were rewritten, none lost').toHaveLength(5);
  });

  it('6, 7. a step fails, or Tars stops, in the middle of it: every file is where it was', () => {
    write(claude(to, 's9.jsonl'), 'begun there');
    write(claude(to, 'memory', 'new.md'), 'learnt there');
    const before = all();
    atEachStep((beforeStep, n) => {
      const done = move({ beforeStep });
      if (done.ok) return false;
      expect(apart(all()), `step ${n}`).toEqual(before);
      return true;
    });
    expect(moveProject({ from: to, to: from }, deps({ folders: () => [], projects: () => [to, `${from}-hermes`] })), 'and back again').toMatchObject({ ok: true });
    expect(fs.readFileSync(claude(from, 's9.jsonl'), 'utf8')).toBe('begun there');
  });

  it('19. two names of the project, a link\'s and its own: both are put in the new one', () => {
    const own = at('disk', 'atlas');
    const realpath = (p: string) => { if (p === from) return own; if (p === to || p === home) return p; throw new Error('ENOENT'); };
    write(claude(own, 's8.jsonl'), 'by its own path');
    expect(move({ realpath })).toMatchObject({ ok: true });
    expect([fs.readFileSync(claude(to, 's8.jsonl'), 'utf8'), fs.readFileSync(claude(to, 's1.jsonl'), 'utf8')]).toEqual(['by its own path', 'not read s1']);
  });

  it('21. moved up into its parent, one inside it takes the name it had, whichever comes first', () => {
    const inner = path.join(from, 'atlas');
    write(claude(inner, 's7.jsonl'), 'of the one inside');
    const up = path.dirname(from);
    for (const folders of [[inner], [inner, from]]) {
      const steps = planMove({ from, to: up }, deps({ folders: () => folders, projects: () => [from] })).steps.filter(s => s.kind === 'folder');
      expect(steps.filter(s => s.from.includes(`${path.sep}.claude${path.sep}`)).map(s => [s.from, s.to])).toEqual(expect.arrayContaining([[claude(from), claude(up)], [claude(inner), claude(from)]]));
    }
    expect(moveProject({ from, to: up }, deps({ folders: () => [inner], projects: () => [from] }))).toMatchObject({ ok: true });
    expect(fs.readdirSync(claude(from))).toEqual(['s7.jsonl']);
    expect(fs.existsSync(claude(up, 's1.jsonl'))).toBe(true);
  });

  it('22. what appears there meanwhile is not written over', () => {
    write(claude(to, 's9.jsonl'), 'begun there');
    const made = claude(to, 's1.jsonl');
    const done = move({ beforeStep: n => { if (n === 0) fs.writeFileSync(made, 'made meanwhile'); } });
    expect(done).toMatchObject({ ok: false });
    expect(fs.readFileSync(made, 'utf8')).toBe('made meanwhile');
    expect(fs.readFileSync(claude(from, 's1.jsonl'), 'utf8')).toBe('not read s1');
  });
});

describe('what stops it, before anything changes', () => {
  const refused = (why: RegExp, over: Partial<MoveDeps> = {}) => {
    const before = all();
    expect(move(over)).toMatchObject({ ok: false, code: 'refused', error: expect.stringMatching(why) });
    expect(all()).toEqual(before);
    expect(adopted).toBe(0);
  };

  it('2. two files of one name: the one there already is named, with what to do', () => {
    write(claude(to, 'memory', 'MEMORY.md'), 'only on Mondays');
    refused(/^Claude Code has memory.MEMORY\.md for both folders\. Rename .*Atlas-API.memory.MEMORY\.md, then try again\.$/);
  });
  it('2. a file where the other has a folder', () => {
    write(claude(to, 'memory'), 'a file');
    refused(/^Claude Code has memory for both folders\./);
  });
  it('2. Qwen Code, whose conversations nobody has seen put together', () => {
    fs.mkdirSync(qwen(to), { recursive: true });
    refused(/^Qwen Code already keeps conversations for .*Atlas API, and Tars cannot put the two together\. Rename the project's folder, then choose it again\.$/);
  });
  it('2. a report of one name, or its observations', () => {
    write(at('.tars', 'project-files', projectFilesKey(to)!, 'reports', 'r.md'), 'another');
    refused(/^Tars has reports.r\.md for both folders\. Rename /);
    fs.rmSync(at('.tars', 'project-files', projectFilesKey(to)!), { recursive: true });
    write(at('.tars', 'observations', `${to.replace(/[^a-zA-Z0-9]/g, '-')}.jsonl`), '{}');
    refused(/^Tars has observations for both folders\. Rename /);
  });
  it('19. Qwen Code\'s, under two names of it: neither is lost', () => {
    // As a link would: the folder's own path is another.
    const own = at('disk', 'atlas');
    const realpath = (p: string) => { if (p === from) return own; if (p === to || p === home) return p; throw new Error('ENOENT'); };
    fs.mkdirSync(qwen(own), { recursive: true });
    refused(/^Qwen Code keeps its conversations under two names, and Tars cannot put the two together\.$/, { realpath });
  });
  it('3. another project shares the name its conversations are kept under', () => {
    refused(/shares/, { projects: () => [from, at('projects.atlas')] });
  });
  it('9. a file cannot be read, whichever comes last', () => {
    for (const file of [at('.claude.json'), at('.tars', 'agents.json'), at('.tars-private', 'hermes-gateways.json')]) {
      const held = fs.readFileSync(file, 'utf8');
      fs.writeFileSync(file, '{ "half');
      refused(new RegExp(`${path.basename(file).replace(/\./g, '\\.')} could not be read`));
      fs.writeFileSync(file, held);
    }
  });
  it('9. but a spare copy that is damaged is left as it is', () => {
    write(at('.tars', 'agents.backup.json'), '{ "half');
    expect(move()).toMatchObject({ ok: true });
    expect(fs.readFileSync(at('.tars', 'agents.backup.json'), 'utf8')).toBe('{ "half');
  });
});

/** Runs a move that stops at its nth step, until one goes through: how many there are is found, not written here. */
const atEachStep = (one: (stopAt: (step: number) => void, n: number) => boolean) => {
  let n = 0;
  while (one((step) => { if (step === n) throw new Error('ENOSPC: no space left on device'); }, n)) n += 1;
  expect(n, 'steps tried').toBeGreaterThan(9);
};
/** Tars stopped once `n` steps are done; false when there were no more than that. Nothing after it runs, as with a kill. */
const stopAfter = (n: number, kind?: string): boolean => {
  const steps = movingSteps(planMove({ from, to }, deps()), deps());
  for (let done = 0; ; done += 1) {
    const next = steps.next();
    if (next.done) return false;
    if (kind ? next.value.kind === kind : done === n) return true;
  }
};
const apart = (held: Record<string, string>) => { delete held[`${at('.tars-private', 'project-moves')}/`]; return held; };

describe('all of it or nothing', () => {
  it('6. a step fails: everything is as it was, and memory reads it again', () => {
    const before = all();
    atEachStep((beforeStep, n) => {
      adopted = 0;
      const done = move({ beforeStep });
      if (done.ok) return false;
      expect(done, `step ${n}`).toMatchObject({ code: 'failed', error: expect.stringMatching(/Everything is back as it was\.$/) });
      expect(apart(all()), `step ${n}`).toEqual(before);
      expect(adopted).toBe(1);
      return true;
    });
  });

  it('23. the reason is said in words, never by a code', () => {
    for (const [code, words] of [['EACCES', 'permission denied'], ['EPERM', 'permission denied'], ['ENOSPC', 'the disk is full'], ['EROFS', 'the disk is read only'], ['EBUSY', 'another program is using one of its files'], ['EIO', 'the disk answered with an error']]) {
      const done = move({ beforeStep: () => { throw Object.assign(new Error(`${code}: rename '/a' -> '/b'`), { code }); } });
      expect(done).toEqual({ ok: false, code: 'failed', error: `${words}. Everything is back as it was.` });
    }
  });

  it('18. what another program changed meanwhile is left, and named', () => {
    const file = at('.tars', 'projects.json');
    let steps = 0;
    const done = move({ beforeStep: () => {
      if (read(file)[0] !== to) return;
      steps += 1;
      fs.writeFileSync(file, '["/changed"]');
      throw new Error('no');
    } });
    expect(steps).toBe(1);
    expect(done).toMatchObject({ ok: false, code: 'failed', error: expect.stringMatching(/Everything is back as it was, but projects\.json, which another program changed meanwhile\.$/) });
    expect(fs.readFileSync(file, 'utf8')).toBe('["/changed"]');
    expect(fs.existsSync(claude(from, 's1.jsonl'))).toBe(true);
  });

  it('6. so does what memory cannot read again', () => {
    const before = read(at('.tars', 'agents.json'));
    let first = true;
    const done = move({ adopt: () => { if (first) { first = false; throw new Error('no'); } adopted += 1; } });
    expect(done).toMatchObject({ ok: false, code: 'failed' });
    expect(read(at('.tars', 'agents.json'))).toEqual(before);
    expect(adopted).toBe(1);
  });

  it('7. Tars stops at any step: the next start puts all of it back', () => {
    const before = all();
    let n = 0;
    for (; stopAfter(n); n += 1) {
      expect(recoverMoves(deps()), `step ${n}`).toEqual({ putBack: [{ from, to }], stuck: [] });
      expect(apart(all()), `step ${n}`).toEqual(before);
    }
    expect(n).toBeGreaterThan(9);
    // The one that finished is not taken back.
    expect(recoverMoves(deps())).toEqual({ putBack: [], stuck: [] });
    expect(fs.existsSync(claude(to, 's1.jsonl'))).toBe(true);
  });

  it('24. nor is one stuck whose new name an earlier step was to free: failed, or stopped, at each step', () => {
    const inner = path.join(from, 'atlas');
    write(claude(inner, 's7.jsonl'), 'of the one inside');
    const request = { from, to: path.dirname(from) };
    const over = { folders: () => [inner], projects: () => [from] };
    const before = all();
    const count = planMove(request, deps(over)).steps.length;
    for (let n = 0; n < count; n += 1) {
      const beforeStep = (step: number) => { if (step === n) throw new Error('no'); };
      expect(moveProject(request, deps({ ...over, beforeStep })), `failed at step ${n}`).toMatchObject({ ok: false, code: 'failed' });
      expect(apart(all()), `failed at step ${n}`).toEqual(before);
      const steps = movingSteps(planMove(request, deps(over)), deps(over));
      for (let done = 0; done <= n; done += 1) steps.next();
      expect(recoverMoves(deps()), `stopped at step ${n}`).toEqual({ putBack: [request], stuck: [] });
      expect(apart(all()), `stopped at step ${n}`).toEqual(before);
    }
  });

  it('24. a name somebody made again is still not taken for a step that has not run', () => {
    expect(stopAfter(1)).toBe(true);
    write(claude(from, 'new.jsonl'), 'made again');
    expect(recoverMoves(deps()).stuck).toEqual([{ from, to }]);
    expect(fs.readFileSync(claude(from, 'new.jsonl'), 'utf8')).toBe('made again');
    expect(fs.readFileSync(claude(to, 's1.jsonl'), 'utf8')).toBe('not read s1');
  });

  it('24. a disk that numbers no file says nothing of which it is', () => {
    expect([sameInode('7', '7'), sameInode('7', '8'), sameInode('0', '0')]).toEqual([true, false, false]);
  });

  it('13. what is kept meanwhile is the account\'s alone', () => {
    if (process.platform === 'win32') return;
    expect(stopAfter(5)).toBe(true);
    const dir = at('.tars-private', 'project-moves');
    const [id] = fs.readdirSync(dir);
    expect(fs.readdirSync(path.join(dir, id)).length).toBeGreaterThan(3);
    for (const name of fs.readdirSync(path.join(dir, id))) expect(fs.statSync(path.join(dir, id, name)).mode & 0o077, name).toBe(0);
  });

  it('8. what Claude Code wrote since stays', () => {
    expect(stopAfter(0, 'file'), 'its own file is written before Tars\'s').toBe(true);
    const held = read(at('.claude.json'));
    expect(held.projects[to]).toBeDefined();
    held.projects[to].lastCost = 3;
    write(at('.claude.json'), held);
    expect(recoverMoves(deps()).stuck).toEqual([]);
    const { projects } = read(at('.claude.json'));
    expect(projects[to]).toMatchObject({ lastCost: 3 });
    expect(projects[path.join(to, 'packages', 'api')], 'what nobody touched goes').toBeUndefined();
    expect(read(at('.tars', 'projects.json'))[0]).toBe(from);
  });

  it('10. a step that cannot be taken back is kept, said, and tried again at the next start', () => {
    expect(stopAfter(1)).toBe(true);
    expect(fs.existsSync(claude(from)), 'the first step renames the project\'s conversations').toBe(false);
    fs.renameSync(claude(to), at('elsewhere'));
    expect(recoverMoves(deps())).toEqual({ putBack: [], stuck: [{ from, to }] });
    fs.renameSync(at('elsewhere'), claude(to));
    expect(recoverMoves(deps())).toEqual({ putBack: [{ from, to }], stuck: [] });
    expect(fs.readFileSync(claude(from, 's1.jsonl'), 'utf8')).toBe('not read s1');
  });
});

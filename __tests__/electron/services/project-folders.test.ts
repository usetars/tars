/**
 * Which of Tars's projects have no folder on the disk any more (electron/services/project-folders.ts): asked of the disk,
 * while Tars is open, for every project, with agents or not.
 *
 * How it fails, written before the code:
 * 1. A project with no agent, only added or only with chats, is never looked at: it leaves the list, or looks fine.
 * 2. A folder that goes while Tars is open is said at the next start only; or one that is back stays missing.
 * 3. A folder that cannot be read, or a disk that does not answer, is said to be gone.
 * 4. An agent's record does not follow: it says its folder is gone, or there, when the project's page says otherwise.
 * 5. Nobody is told; or everybody is, at every look, with nothing new.
 * 6. A look that began before the project was moved says that its new folder, or the one it left, is missing.
 * 7. Looks pile up on a disk that is slow to answer.
 * 8. One project written with a last slash is there twice.
 * 9. A project the user removed is back by the chats kept with it: missing, or in the way of another that moved.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { createProjectFolders, isGone, projectsOfChats, type FolderAgent, type MissingProject, type ProjectFoldersDeps } from '../../../electron/services/project-folders';

const T = Date.parse('2026-12-06T17:02:00.000Z');
let home: string;
let added: string[];
let fleet: FolderAgent[];
let chats: string[];
let told: MissingProject[][];
let saved: number;

const at = (...names: string[]) => path.join(home, ...names);
const folders = (over: Partial<ProjectFoldersDeps> = {}) => createProjectFolders({
  added: () => added, agents: () => fleet, chats: () => chats, now: () => T,
  agentsChanged: () => { saved++; }, changed: list => { told.push(list); }, ...over,
});

beforeEach(() => {
  home = fs.mkdtempSync(path.join(os.tmpdir(), 'tars-project-folders-'));
  fs.mkdirSync(at('here'));
  [added, fleet, chats, told, saved] = [[], [], [], [], 0];
});
afterEach(() => fs.rmSync(home, { recursive: true, force: true }));

describe('the projects whose folder is gone', () => {
  it('1, 8. every one, with an agent or not, each once, and whether it was added', async () => {
    added = [at('here'), at('alone')];
    chats = [at('talked'), at('here')];
    fleet = [{ projectPath: `${at('alone')}${path.sep}` }, { projectPath: at('worked') }];
    expect(await folders().list()).toEqual([
      { path: at('alone'), added: true }, { path: at('worked'), added: false }, { path: at('talked'), added: false },
    ]);
  });

  it('2, 5. one that goes while Tars is open, then comes back, each said once', async () => {
    added = [at('here')];
    const watch = folders();
    await watch.look();
    expect(told).toEqual([]);
    fs.renameSync(at('here'), at('moved'));
    await watch.look();
    await watch.look();
    expect(told).toEqual([[{ path: at('here'), added: true }]]);
    fs.renameSync(at('moved'), at('here'));
    await watch.look();
    expect(told).toEqual([[{ path: at('here'), added: true }], []]);
  });

  it('9. a project of chats is one until it is removed', () => {
    const talks = [at('talked'), at('gone'), '', at('talked')].map(projectPath => ({ projectPath }));
    expect(projectsOfChats(talks, [`${at('gone')}${path.sep}`])).toEqual([at('talked')]);
  });

  it('3. only what the disk says is not there', async () => {
    fs.writeFileSync(at('file'), '');
    expect(await isGone(at('nowhere'))).toBe(true);
    expect(await isGone(at('file', 'inside'))).toBe(true);
    expect(await isGone(at('here'))).toBe(false);
    for (const code of ['EACCES', 'EIO', 'ETIMEDOUT']) {
      expect(await isGone(at('here'), async () => { throw Object.assign(new Error(code), { code }); }), code).toBe(false);
    }
  });

  it('4. its agents say so too, since when, and that it is back', async () => {
    fs.mkdirSync(at('here', 'wt'));
    fleet = [{ projectPath: at('here') }, { projectPath: at('here'), worktreePath: at('here', 'wt') }];
    const watch = folders();
    await watch.look();
    expect(saved).toBe(0);
    fs.rmdirSync(at('here', 'wt'));
    await watch.look();
    expect(fleet.map(a => [!!a.pathMissing, a.projectMissingSince])).toEqual([[false, undefined], [true, undefined]]);
    expect(told, 'the window reads its agents again').toEqual([[]]);
    fs.rmdirSync(at('here'));
    await watch.look();
    expect(fleet.map(a => [a.pathMissing, a.projectMissingSince])).toEqual([[true, new Date(T).toISOString()], [true, new Date(T).toISOString()]]);
    fs.mkdirSync(at('here'));
    await watch.look();
    expect(fleet.map(a => [a.pathMissing, a.projectMissingSince])).toEqual([[false, undefined], [true, undefined]]);
    expect(saved).toBe(3);
  });

  it('6. a project moved while the disk was asked', async () => {
    added = [at('old')];
    fleet = [{ projectPath: at('old') }];
    const watch = folders({
      isGone: async p => { added = [at('new')]; fleet = [{ projectPath: at('new') }]; return p === at('old'); },
    });
    expect(await watch.list()).toEqual([]);
    expect(fleet[0].pathMissing).toBeUndefined();
    expect([told, saved]).toEqual([[], 0]);
  });

  it('7. one look at a time', async () => {
    added = [at('here')];
    let answer = (gone: boolean) => { void gone; };
    const asked = vi.fn(() => new Promise<boolean>(resolve => { answer = resolve; }));
    const watch = folders({ isGone: asked });
    const looks = [watch.look(), watch.look(), watch.look()];
    expect(asked).toHaveBeenCalledTimes(1);
    answer(true);
    await Promise.all(looks);
    expect(told).toEqual([[{ path: at('here'), added: true }]]);
  });
});

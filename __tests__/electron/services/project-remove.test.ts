/**
 * Taking a project off Tars: its chats settled, its agents deleted or stopped, its folder out of the list and kept out
 * (electron/services/project-remove.ts, removed-projects.ts; the Projects page of 3.0.0). The folder itself is never
 * touched.
 *
 * How it fails, written before the code:
 * 1. Something changes on a refusal: a chat settled, an agent stopped, the list written.
 * 2. A folder that was never added is taken off, or a relative path, or with no word on what becomes of the agents.
 * 3. The folder leaves the list though an agent is still there: nothing says it, and nothing can finish the work.
 * 4. A second call cannot finish what a first one left.
 * 5. An agent of a folder inside the project goes with it, or one whose path is written with a last slash stays.
 * 6. An agent made while the others go is left behind.
 * 7. The workers go before their orchestrator, which hands them work, or makes others, meanwhile.
 * 8. The project comes back at once: Claude Code knows its folder, and the list reads that too.
 * 9. Added again, or given a new agent, it stays hidden for good; or the agents a "stop" left there bring it back.
 * 10. A chat that cannot be settled leaves the others settled, and the project half removed.
 * 11. Two calls at once for the same project.
 * 12. The project's own files are touched, or a folder that is gone from the disk cannot be removed.
 * 17. The page of a project whose folder is missing offers to remove it, and it is refused: only its agents knew it.
 * 13. "Remove" deletes agents in a build whose removal may lose work (BAC-1172): refused there, "stop" allowed.
 * 14. It stays the default project, or in the hidden ones.
 * 15. The list of removed projects does not survive a restart, or an unreadable one stops everything.
 * 16. An agent that left the fleet before its removal failed is said to be there still, for ever.
 */
import { describe, it, expect, beforeEach } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { createProjectRemoval, type ProjectRemovalDeps } from '../../../electron/services/project-remove';
import { createRemovedProjects, type RemovedProjects } from '../../../electron/services/removed-projects';

interface FakeAgent { id: string; name: string; projectPath: string; status: string; role?: string; kind?: string }

let dir: string;
let alpha: string;
let beta: string;
let list: string[];
let fleet: Map<string, FakeAgent>;
let chats: Array<{ id: string; projectPath: string; settledAt: string | null }>;
let done: string[];
let forgotten: string[];
let told: string[][];
let removed: RemovedProjects;

const agent = (id: string, projectPath: string, over: Partial<FakeAgent> = {}) => { fleet.set(id, { id, name: id.toUpperCase(), projectPath, status: 'running', ...over }); };
const store = () => createRemovedProjects({ file: path.join(dir, 'removed.json'), agents: () => fleet.values(), changed: l => told.push(l) });

const removal = (over: Partial<ProjectRemovalDeps> = {}) => createProjectRemoval({
  projects: () => list,
  writeProjects: l => { list = l; removed.forget(l); },
  agents: () => [...fleet.values()],
  chats: () => ({ problem: null, chats }),
  settle: (id, settled) => { const c = chats.find(x => x.id === id)!; c.settledAt = settled ? 'now' : null; done.push(`${settled ? 'settle' : 'unsettle'} ${id}`); return null; },
  mayDelete: () => true,
  deleteAgent: async id => { done.push(`delete ${id}`); fleet.delete(id); return {}; },
  stopAgent: async id => { done.push(`stop ${id}`); fleet.get(id)!.status = 'stopped'; },
  removed,
  missing: () => [],
  forgetSettings: p => { forgotten.push(p); },
  ...over,
});

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tars-project-remove-'));
  alpha = path.join(dir, 'alpha');
  beta = path.join(dir, 'beta');
  fs.mkdirSync(alpha);
  fs.writeFileSync(path.join(alpha, 'a.txt'), 'mine');
  list = [alpha, beta];
  fleet = new Map();
  chats = [];
  done = [];
  forgotten = [];
  told = [];
  removed = store();
});

const untouched = () => { expect(done).toEqual([]); expect(list).toEqual([alpha, beta]); expect(removed.list()).toEqual([]); };

describe('what is refused changes nothing', () => {
  it('2. a path that is not whole, or no word on the agents', async () => {
    const r = removal();
    for (const params of [undefined, {}, { path: 'alpha', agents: 'stop' }, { path: alpha }, { path: alpha, agents: 'keep' }, { path: 7, agents: 'stop' }]) {
      expect(await r.remove(params)).toMatchObject({ success: false, code: 'invalid' });
    }
    untouched();
  });

  it('2. a folder that was not added', async () => {
    agent('a', path.join(dir, 'other'));
    expect(await removal().remove({ path: path.join(dir, 'other'), agents: 'stop' })).toEqual({ success: false, code: 'not-added', error: 'Only a folder you added can be removed.' });
    untouched();
  });

  it('10. chats that cannot be written, known before or found on the way', async () => {
    chats = [{ id: 'c1', projectPath: alpha, settledAt: null }, { id: 'c2', projectPath: alpha, settledAt: null }];
    agent('a', alpha);
    expect(await removal({ chats: () => ({ problem: 'chats.json could not be read', chats: [] }) }).remove({ path: alpha, agents: 'stop' })).toMatchObject({ success: false, code: 'chats-unavailable' });
    untouched();
    const r = removal({ settle: (id, settled) => { if (id === 'c2') return 'the disk is full'; chats.find(c => c.id === id)!.settledAt = settled ? 'now' : null; return null; } });
    expect(await r.remove({ path: alpha, agents: 'stop' })).toMatchObject({ success: false, code: 'chats-unavailable', error: expect.stringContaining('the disk is full') });
    expect(chats.map(c => c.settledAt)).toEqual([null, null]);
    untouched();
  });

  it('13. deleting the agents, in a build that may lose their work; with no agent there, nothing is at risk', async () => {
    agent('a', alpha);
    expect(await removal({ mayDelete: () => false }).remove({ path: alpha, agents: 'remove' }))
      .toMatchObject({ success: false, code: 'busy', error: 'Tars can\'t remove this project yet: its agents may hold work that isn\'t saved.' });
    untouched();
    expect(await removal({ mayDelete: () => false }).remove({ path: alpha, agents: 'stop' })).toMatchObject({ success: true });
    expect(await removal({ mayDelete: () => false }).remove({ path: beta, agents: 'remove' })).toMatchObject({ success: true, agents: 0 });
  });

  it('11. a second call while the first runs', async () => {
    agent('a', alpha);
    let go!: () => void;
    const r = removal({ stopAgent: id => new Promise<void>(res => { go = () => { fleet.get(id)!.status = 'stopped'; res(); }; }) });
    const first = r.remove({ path: alpha, agents: 'stop' });
    expect(await r.remove({ path: `${alpha}/`, agents: 'stop' })).toMatchObject({ success: false, code: 'busy' });
    go();
    expect(await first).toMatchObject({ success: true });
    expect(await r.remove({ path: alpha, agents: 'stop' })).toMatchObject({ code: 'not-added' });
  });
});

describe('a removal', () => {
  it('5, 7, 14. chats, then the orchestrator, then the others, then the list; this folder\'s alone', async () => {
    agent('w', alpha);
    agent('lead', `${alpha}/`, { role: 'orchestrator' });
    agent('inside', path.join(alpha, 'packages', 'x'));
    agent('b', beta);
    chats = [{ id: 'c1', projectPath: alpha, settledAt: null }, { id: 'c2', projectPath: alpha, settledAt: 'before' }, { id: 'c3', projectPath: beta, settledAt: null }];
    const r = await removal({ deleteAgent: async id => { done.push(`delete ${id}`); expect(list).toContain(alpha); fleet.delete(id); return id === 'w' ? { savedTo: 'wip/w' } : {}; } }).remove({ path: `${alpha}/`, agents: 'remove' });
    expect(r).toEqual({ success: true, path: alpha, agents: 2, chats: 1, kept: [{ name: 'W', savedTo: 'wip/w' }] });
    expect(done).toEqual(['settle c1', 'delete lead', 'delete w']);
    expect([...fleet.keys()]).toEqual(['inside', 'b']);
    expect(list).toEqual([beta]);
    expect(forgotten).toEqual([alpha]);
    expect(told).toEqual([[alpha]]);
  });

  it('12. its files stay, and a folder gone from the disk is removed as any other', async () => {
    expect(await removal().remove({ path: alpha, agents: 'stop' })).toMatchObject({ success: true });
    expect(fs.readFileSync(path.join(alpha, 'a.txt'), 'utf8')).toBe('mine');
    expect(await removal().remove({ path: beta, agents: 'stop' })).toMatchObject({ success: true, path: beta });
  });

  it('17. one whose folder is missing is removed though nobody added it', async () => {
    const gone = path.join(dir, 'gone');
    agent('a', gone);
    expect(await removal({ missing: () => [gone] }).remove({ path: gone, agents: 'remove' })).toMatchObject({ success: true, path: gone, agents: 1 });
    expect([list, removed.has(gone)]).toEqual([[alpha, beta], true]);
  });

  it('3, 4. an agent that does not go: the folder stays, it is named, and a second call finishes', async () => {
    agent('a', alpha);
    agent('b', alpha);
    let stuck = true;
    const r = removal({ deleteAgent: async id => { if (id === 'b' && stuck) throw new Error('locked'); fleet.delete(id); return {}; } });
    expect(await r.remove({ path: alpha, agents: 'remove' })).toMatchObject({ success: false, code: 'partial', left: ['B'] });
    expect(list).toContain(alpha);
    expect(removed.list()).toEqual([]);
    stuck = false;
    expect(await r.remove({ path: alpha, agents: 'remove' })).toMatchObject({ success: true, agents: 1 });
    expect(list).toEqual([beta]);
  });

  it('3. one that a stop did not stop, too; one stopped already is not stopped again', async () => {
    agent('a', alpha);
    agent('s', alpha, { status: 'stopped' });
    expect(await removal({ stopAgent: async id => { done.push(id); } }).remove({ path: alpha, agents: 'stop' })).toMatchObject({ code: 'partial', left: ['A'] });
    expect(done).toEqual(['a']);
  });

  it('6. an agent made while the others go goes too', async () => {
    agent('a', alpha);
    const r = removal({ deleteAgent: async id => { fleet.delete(id); if (id === 'a') agent('late', alpha); return {}; } });
    expect(await r.remove({ path: alpha, agents: 'remove' })).toMatchObject({ success: true, agents: 2 });
    expect(fleet.size).toBe(0);
  });

  it('16. one that left the fleet before its removal failed has gone, and what was not finished is said', async () => {
    agent('a', alpha);
    const r = removal({ deleteAgent: async id => { fleet.delete(id); throw new Error('git is gone'); } });
    expect(await r.remove({ path: alpha, agents: 'remove' })).toMatchObject({ success: true, agents: 1, kept: [{ name: 'A', worktreeKept: expect.stringContaining('git is gone') }] });
  });

  it('3. a list that cannot be written: the project is not said to be removed', async () => {
    const r = removal({ writeProjects: () => { throw new Error('ENOSPC'); } });
    expect(await r.remove({ path: alpha, agents: 'stop' })).toMatchObject({ success: false, code: 'partial', left: [] });
    expect(removed.list()).toEqual([]);
  });
});

describe('the projects removed', () => {
  it('8, 15. are kept from one run to the next', async () => {
    await removal().remove({ path: alpha, agents: 'stop' });
    expect(store().list()).toEqual([alpha]);
    expect(store().has(`${alpha}/`)).toBe(true);
    expect(store().has(beta)).toBe(false);
  });

  it('9. one added again is no longer one, and it is said once', async () => {
    await removal().remove({ path: alpha, agents: 'stop' });
    told = [];
    removed.forget([beta]);
    expect(told).toEqual([]);
    removed.forget([`${alpha}/`, beta]);
    expect(told).toEqual([[]]);
    expect(store().list()).toEqual([]);
  });

  it('9. the agents a stop left there keep it removed, a new one brings it back', async () => {
    agent('old', alpha);
    await removal().remove({ path: alpha, agents: 'stop' });
    removed.refresh();
    expect(removed.list()).toEqual([alpha]);
    agent('elsewhere', beta);
    expect(removed.list()).toEqual([alpha]);
    agent('new', alpha);
    removed.refresh();
    expect(told.at(-1)).toEqual([]);
    expect(removed.list()).toEqual([]);
  });

  it('15. a file that is not one is read as none', () => {
    for (const text of ['nonsense', '{}', '[1, {"path": 3}, null]']) {
      fs.writeFileSync(path.join(dir, 'removed.json'), text);
      expect(store().list()).toEqual([]);
    }
  });
});

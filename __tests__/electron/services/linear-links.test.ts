/**
 * What Tars keeps of Linear beside the key: who is connected, the team of each project, and the agent of each issue
 * (electron/services/linear/links.ts, ~/.tars-private/linear.json).
 *
 * How it fails, written before the code:
 * 1. The file is one an agent can read or write, or its folder is.
 * 2. A link does not outlive a restart, or a disconnection.
 * 3. The links of one workspace show in another the user connects next.
 * 4. An issue has two agents, or a project two teams.
 * 5. A file that does not parse stops Tars, or is written over and lost.
 * 6. A file a newer Tars wrote, or one that cannot be read, is written over.
 * 7. A write that fails is said to be done, and what Tars holds differs from its file.
 * 8. An entry of another shape reaches the window.
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { createLinearLinks } from '../../../electron/services/linear/links';

let dir: string;
let file: string;
beforeEach(() => { dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tars-linear-links-')); file = path.join(dir, 'private', 'linear.json'); });
afterEach(() => { fs.rmSync(dir, { recursive: true, force: true }); });

const atlas = { workspace: { id: 'w1', name: 'Atlas' }, user: { id: 'u1', name: 'Sam', email: 'sam@atlas.example' } };
const harbor = { workspace: { id: 'w2', name: 'Harbor' }, user: { id: 'u2', name: 'Sam', email: null } };
const eng = { id: 't1', key: 'ENG', name: 'Engineering' };
const ops = { id: 't2', key: 'OPS', name: 'Operations' };
const link = (issueId: string, agentId: string) => ({ issueId, identifier: `ENG-${issueId}`, agentId, agentName: agentId.toUpperCase(), at: '2026-12-22T10:00:00.000Z' });
const connected = () => { const l = createLinearLinks(file); l.setIdentity(atlas); return l; };

describe('what Tars keeps of Linear', () => {
  it.skipIf(process.platform === 'win32')('1. in a file and a folder for the user alone', () => {
    connected();
    expect(fs.statSync(file).mode & 0o777).toBe(0o600);
    expect(fs.statSync(path.dirname(file)).mode & 0o777).toBe(0o700);
  });

  it('2. a team and an agent are there after a restart, and after a disconnection', () => {
    const l = connected();
    l.setTeam('/p/atlas', eng);
    l.setLink(link('1', 'a'));
    const again = createLinearLinks(file);
    expect(again.identity()).toEqual(atlas);
    expect(again.projects()).toEqual([{ projectPath: '/p/atlas', team: eng }]);
    expect(again.links()).toEqual([link('1', 'a')]);
    again.setIdentity(null);
    expect(again.identity()).toBeNull();
    expect([again.projects(), again.links()]).toEqual([[], []]);
    again.setIdentity(atlas);
    expect(again.links()).toEqual([link('1', 'a')]);
  });

  it('3. each workspace has its own', () => {
    const l = connected();
    l.setTeam('/p/atlas', eng);
    l.setLink(link('1', 'a'));
    l.setIdentity(harbor);
    expect([l.projects(), l.links()]).toEqual([[], []]);
    l.setIdentity(atlas);
    expect(l.projects()).toHaveLength(1);
  });

  it('4. an issue has one agent and a project one team; none takes it away', () => {
    const l = connected();
    l.setLink(link('1', 'a')); l.setLink(link('1', 'b')); l.setLink(link('2', 'b'));
    expect(l.links().map(x => [x.issueId, x.agentId])).toEqual([['1', 'b'], ['2', 'b']]);
    l.dropLink('1');
    expect(l.links().map(x => x.issueId)).toEqual(['2']);
    l.setTeam('/p/atlas', eng); l.setTeam('/p/atlas/', ops); l.setTeam('/p/side', ops);
    expect(l.projects().map(p => [p.projectPath, p.team.key])).toEqual([['/p/atlas', 'OPS'], ['/p/side', 'OPS']]);
    l.setTeam('/p/atlas', null);
    expect(l.projects().map(p => p.projectPath)).toEqual(['/p/side']);
  });

  it('5. a file that does not parse is kept aside, and Tars starts from nothing', () => {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, '{ broken');
    const l = createLinearLinks(file);
    expect(l.identity()).toBeNull();
    l.setIdentity(atlas);
    const aside = fs.readdirSync(path.dirname(file)).filter(n => n.startsWith('linear.json.unreadable-'));
    expect(aside).toHaveLength(1);
    expect(fs.readFileSync(path.join(path.dirname(file), aside[0]), 'utf8')).toBe('{ broken');
  });

  it('6. a newer Tars\'s file, or one that cannot be read, is not written over', () => {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, JSON.stringify({ version: 2, more: true }));
    expect(() => createLinearLinks(file).setIdentity(atlas)).toThrow(/newer/);
    expect(JSON.parse(fs.readFileSync(file, 'utf8'))).toEqual({ version: 2, more: true });
    fs.rmSync(file);
    fs.mkdirSync(file);
    expect(() => createLinearLinks(file).setIdentity(atlas)).toThrow();
    expect(fs.statSync(file).isDirectory()).toBe(true);
  });

  it('7. a write that fails throws, and nothing is held that the file does not say', () => {
    const l = connected();
    fs.rmSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(path.dirname(file), 'a file where the folder was');
    expect(() => l.setLink(link('1', 'a'))).toThrow();
    expect(l.links()).toEqual([]);
  });

  it('8. an entry of another shape is left out', () => {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, JSON.stringify({ version: 1, identity: atlas, workspaces: { w1: {
      projects: [{ projectPath: '/p/atlas', team: eng }, { projectPath: 'relative', team: eng }, { projectPath: '/p/x' }, null],
      links: [link('1', 'a'), { issueId: 3 }, 'x'],
    } } }));
    const l = createLinearLinks(file);
    expect(l.projects()).toEqual([{ projectPath: '/p/atlas', team: eng }]);
    expect(l.links()).toEqual([link('1', 'a')]);
  });
});

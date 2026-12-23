import * as fs from 'fs';
import * as path from 'path';
import { writeSecretFileSync } from '../../utils/secret-file';
import type { LinearLink, LinearStatus } from './types';

/**
 * What Tars keeps of Linear beside the key: who is connected, the team of each project and the agent of each issue, by
 * workspace. In ~/.tars-private, which no agent is handed: an agent able to write it could give itself another's issue.
 * The projects and the links outlive a disconnection, and show only while their workspace is the one connected.
 */

export type LinearIdentity = { workspace: NonNullable<LinearStatus['workspace']>; user: NonNullable<LinearStatus['user']> };
type ProjectTeam = LinearStatus['projects'][number];
interface Kept { projects: ProjectTeam[]; links: LinearLink[] }
interface File { version: 1; identity: LinearIdentity | null; workspaces: Record<string, Kept> }

/** Every write throws when it cannot be kept, and leaves what was there. */
export interface LinearLinks {
  identity(): LinearIdentity | null;
  setIdentity(identity: LinearIdentity | null): void;
  projects(): ProjectTeam[];
  setTeam(projectPath: string, team: ProjectTeam['team'] | null): void;
  links(): LinearLink[];
  setLink(link: LinearLink): void;
  dropLink(issueId: string): void;
}

const isObject = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);
const texts = (v: unknown, ...keys: string[]): v is Record<string, string> => isObject(v) && keys.every(k => typeof v[k] === 'string' && !!v[k]);
const list = (v: unknown): unknown[] => (Array.isArray(v) ? v : []);
const same = (a: string, b: string) => path.resolve(a) === path.resolve(b);

function identityOf(v: unknown): LinearIdentity | null {
  if (!isObject(v)) return null;
  const { workspace, user } = v;
  if (!texts(workspace, 'id', 'name') || !texts(user, 'id', 'name')) return null;
  return { workspace: { id: workspace.id, name: workspace.name }, user: { id: user.id, name: user.name, email: typeof user.email === 'string' ? user.email : null } };
}

function keptOf(v: unknown): Kept {
  if (!isObject(v)) return { projects: [], links: [] };
  return {
    projects: list(v.projects).flatMap((p): ProjectTeam[] => (isObject(p) && typeof p.projectPath === 'string' && path.isAbsolute(p.projectPath) && texts(p.team, 'id', 'key', 'name')
      ? [{ projectPath: p.projectPath, team: { id: p.team.id, key: p.team.key, name: p.team.name } }] : [])),
    links: list(v.links).flatMap((l): LinearLink[] => (texts(l, 'issueId', 'identifier', 'agentId', 'agentName', 'at')
      ? [{ issueId: l.issueId, identifier: l.identifier, agentId: l.agentId, agentName: l.agentName, at: l.at }] : [])),
  };
}

export function createLinearLinks(file: string): LinearLinks {
  let held: File = { version: 1, identity: null, workspaces: {} };
  /** Why the file must not be written over, or null. */
  let locked: string | null = null;

  try {
    const text = fs.readFileSync(file, 'utf8');
    let parsed: unknown;
    try { parsed = JSON.parse(text); } catch { parsed = undefined; }
    if (isObject(parsed) && typeof parsed.version === 'number' && parsed.version > 1) {
      locked = 'Its links to Linear were written by a newer version of Tars.';
    } else if (isObject(parsed)) {
      held = { version: 1, identity: identityOf(parsed.identity), workspaces: isObject(parsed.workspaces) ? Object.fromEntries(Object.entries(parsed.workspaces).map(([id, w]) => [id, keptOf(w)])) : {} };
    } else {
      fs.renameSync(file, `${file}.unreadable-${Date.now()}`);
      console.error('[linear] the links to Linear did not parse: they were kept aside, beside the file');
    }
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'ENOENT') locked = `Its links to Linear cannot be read (${(err as NodeJS.ErrnoException).code ?? 'unknown'}).`;
  }

  const keep = (next: File) => {
    if (locked) throw new Error(locked);
    writeSecretFileSync(file, `${JSON.stringify(next, null, 2)}\n`);
    held = next;
  };
  const mine = (): Kept => (held.identity && held.workspaces[held.identity.workspace.id]) || { projects: [], links: [] };
  const change = (next: Partial<Kept>) => {
    if (!held.identity) throw new Error('No workspace is connected.');
    keep({ ...held, workspaces: { ...held.workspaces, [held.identity.workspace.id]: { ...mine(), ...next } } });
  };

  return {
    identity: () => held.identity,
    setIdentity: identity => {
      if (JSON.stringify(identity) !== JSON.stringify(held.identity)) keep({ ...held, identity });
    },
    projects: () => mine().projects,
    setTeam: (projectPath, team) => {
      const folder = path.resolve(projectPath);
      const at = mine().projects.findIndex(p => same(p.projectPath, folder));
      const next = [...mine().projects];
      if (team && at >= 0) next[at] = { projectPath: folder, team };
      else if (team) next.push({ projectPath: folder, team });
      else if (at >= 0) next.splice(at, 1);
      else return;
      change({ projects: next });
    },
    links: () => mine().links,
    setLink: link => {
      const at = mine().links.findIndex(l => l.issueId === link.issueId);
      const next = [...mine().links];
      if (at >= 0) next[at] = link; else next.push(link);
      change({ links: next });
    },
    dropLink: issueId => {
      const next = mine().links.filter(l => l.issueId !== issueId);
      if (next.length !== mine().links.length) change({ links: next });
    },
  };
}

/**
 * What this window keeps under a project's path, moved to follow its folder once main has moved the rest
 * (window.electronAPI.projects.locate). project-move-places.test.ts fails while a key of the window's is in neither list.
 */

type Kept = Pick<Storage, 'getItem' | 'setItem'>;
type Obj = Record<string, unknown>;
const isObj = (v: unknown): v is Obj => !!v && typeof v === 'object' && !Array.isArray(v);

/** The path once its project moved: the folder itself, or a project inside it; any other as it is. */
const at = (p: unknown, from: string, to: string) =>
  (typeof p === 'string' && (p === from || (p.startsWith(from) && /[\\/]/.test(p[from.length]))) ? to + p.slice(from.length) : p);

/** A record by project: what the new folder has already stays. */
const byProject = (held: unknown, from: string, to: string): unknown => {
  if (!isObj(held)) return held;
  return Object.fromEntries(Object.entries(held).flatMap(([k, v]) => {
    const next = at(k, from, to) as string;
    return next !== k && Object.hasOwn(held, next) ? [] : [[next, v]];
  }));
};

const FOLLOWS: Record<string, (held: unknown, from: string, to: string) => unknown> = {
  'terminals-project-tab-order': (held, from, to) => (Array.isArray(held) ? [...new Set(held.map(p => at(p, from, to)))] : held),
  'terminals-grid-layouts': byProject,
  'terminals-hidden-agents': byProject,
  'tars-dashboard-board-layout': byProject,
  'terminals-tab-manager': (held, from, to) => (isObj(held) && isObj(held.activeTab) && Object.hasOwn(held.activeTab, 'projectPath')
    ? { ...held, activeTab: { ...held.activeTab, projectPath: at(held.activeTab.projectPath, from, to) } } : held),
};
/** The project Home opened on last: its path alone. */
const HOME = 'tars-home-project';

/** The window's other keys: no project's path in them, or one read once and gone. */
export const HOLDS_NO_PROJECT = [
  'tars-theme', 'tars-sidebar-folded', 'tars-setup', 'vault-read-docs', 'vault-notes-moved', 'terminals-rgl-tab-', 'dorothy-custom-projects',
] as const;

export function projectMoved(from: string, to: string, kept: Kept = window.localStorage): void {
  for (const [key, move] of Object.entries(FOLLOWS)) {
    try {
      const text = kept.getItem(key);
      if (!text) continue;
      const next = JSON.stringify(move(JSON.parse(text), from, to));
      if (next !== JSON.stringify(JSON.parse(text))) kept.setItem(key, next);
    } catch { /* not what the window writes, or a storage that refuses: the project opens as a new one there */ }
  }
  try {
    const home = kept.getItem(HOME);
    const next = at(home, from, to);
    if (typeof next === 'string' && next !== home) kept.setItem(HOME, next);
  } catch { /* Home opens on the most recent project */ }
}

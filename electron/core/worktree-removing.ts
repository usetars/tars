import * as path from 'path';
import { pathKey } from '../platform/path-compare';

/**
 * The worktrees git is deleting now, by pathKey (core/agent-remove.ts marks them): an agent is never handed one
 * (core/agent-worktree.ts). On its own so that what sets an agent's worktree does not load what removes an agent.
 */
const removing = new Set<string>();

export function worktreeBeingRemoved(folder: string): boolean {
  return removing.has(pathKey(path.resolve(folder)));
}

/** Marks a folder as being deleted, until the function it returns is called. */
export function markRemoving(folder: string): () => void {
  const key = pathKey(path.resolve(folder));
  removing.add(key);
  return () => { removing.delete(key); };
}

import * as fs from 'fs';
import type { AgentStatus } from '../types';

type Folders = Pick<AgentStatus, 'projectPath' | 'worktreePath' | 'pathMissing' | 'projectMissingSince'>;

/**
 * Whether the folder an agent works in is gone, noted on it; and since when its project's own is, which its project's
 * page says and offers to find again. A worktree that is gone leaves its project where it is.
 */
export function noteFolder(agent: Folders, now = Date.now(), exists: (p: string) => boolean = fs.existsSync): boolean {
  agent.pathMissing = !exists(agent.worktreePath || agent.projectPath);
  const gone = !!agent.projectPath && !exists(agent.projectPath);
  agent.projectMissingSince = gone ? agent.projectMissingSince ?? new Date(now).toISOString() : undefined;
  return agent.pathMissing;
}

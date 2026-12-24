import * as fs from 'fs';
import type { AgentStatus } from '../types';

type Folders = Pick<AgentStatus, 'projectPath' | 'worktreePath' | 'pathMissing' | 'projectMissingSince'> & Partial<Pick<AgentStatus, 'status' | 'currentTask'>>;

/**
 * Whether the folder an agent works in is gone, noted on it; and since when its project's own is, which its project's
 * page says and offers to find again. A worktree that is gone leaves its project where it is. What a start said when it
 * found no folder goes once the folder is back.
 */
export function noteFolder(agent: Folders, now = Date.now(), exists: (p: string) => boolean = fs.existsSync): boolean {
  const wasGone = agent.pathMissing;
  agent.pathMissing = !exists(agent.worktreePath || agent.projectPath);
  const gone = !!agent.projectPath && !exists(agent.projectPath);
  agent.projectMissingSince = gone ? agent.projectMissingSince ?? new Date(now).toISOString() : undefined;
  if (wasGone && !agent.pathMissing && agent.status === 'error' && agent.currentTask?.startsWith('Folder not found')) {
    agent.status = 'idle';
    agent.currentTask = '';
  }
  return agent.pathMissing;
}

/**
 * Whether an agent's folder is gone, and since when its project's is (electron/core/agent-folder.ts). Written before
 * the code. How it fails:
 * 1. The moment moves at each start: "since" is then the last start, never when the folder went.
 * 2. It stays after the folder is back, or found somewhere else.
 * 4. The folder is back and the agent still fails for it, or an error that is about something else is wiped.
 * 3. A worktree that is gone is taken for its project's folder: the page would offer to find a folder that is there.
 */
import { describe, expect, it } from 'vitest';
import { noteFolder } from '../../../electron/core/agent-folder';

const T = Date.parse('2026-12-06T17:02:00.000Z');
const there = (...folders: string[]) => (p: string) => folders.includes(p);

describe('an agent whose folder is gone', () => {
  it('1, 2. keeps the moment its project\'s was first missed, until it is there again', () => {
    const agent: Parameters<typeof noteFolder>[0] = { projectPath: '/p/atlas' };
    expect(noteFolder(agent, T, there())).toBe(true);
    noteFolder(agent, T + 86_400_000, there());
    expect(agent).toMatchObject({ pathMissing: true, projectMissingSince: '2026-12-06T17:02:00.000Z' });
    expect(noteFolder(agent, T, there('/p/atlas'))).toBe(false);
    expect(agent.projectMissingSince).toBeUndefined();
  });

  it('4. no longer fails for a folder that is back, and for nothing else', () => {
    const lost: Parameters<typeof noteFolder>[0] = { projectPath: '/p/atlas', pathMissing: true, status: 'error', currentTask: 'Folder not found: /p/atlas' };
    noteFolder(lost, T, there());
    expect(lost.status).toBe('error');
    noteFolder(lost, T, there('/p/atlas'));
    expect(lost).toMatchObject({ status: 'idle', currentTask: '' });
    const failed: Parameters<typeof noteFolder>[0] = { projectPath: '/p/atlas', pathMissing: true, status: 'error', currentTask: 'Write the notes' };
    noteFolder(failed, T, there('/p/atlas'));
    expect(failed).toMatchObject({ status: 'error', currentTask: 'Write the notes' });
  });

  it('3. says nothing of its project when only its worktree went', () => {
    const agent: Parameters<typeof noteFolder>[0] = { projectPath: '/p/atlas', worktreePath: '/p/atlas/.worktrees/a' };
    expect(noteFolder(agent, T, there('/p/atlas'))).toBe(true);
    expect(agent.projectMissingSince).toBeUndefined();
  });
});

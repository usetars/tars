import { Notification } from 'electron';
import { safeGitDetached } from '../utils/safe-git';
import { broadcastToAllWindows } from '../utils/broadcast';
import * as fs from 'fs';
import type { AgentStatus } from '../types';
import { agents, saveAgents } from './agent-manager';
import { ptyProcesses, endTerminalTree } from './pty-manager';
import { terminalIsTheCli } from './agent-pty';
import { noteTarsEnding } from '../services/traces-runtime';
import { endWorkerRequests } from './task-requests';
import { forgetRestart } from './agent-restart';
import { stopAcpRuns } from '../services/acp/delegate';
import { dropPermissionAsks } from '../services/permission-asks';
import { ignoredNotCaches, saveUncommittedWork, submodulesWithWork } from '../services/save-worktree-work';
import { gitRefusal } from './chat-slots';
import { endBornOf, noteEndAsked, remoteLeft } from './agent-stop';
import { folderUsers, userInside } from './worktree-users';
import { markRemoving } from './worktree-removing';
import { endRemoteSession } from '../services/remote-agents';

export interface RemovedAgent {
  success: true;
  /** The branch its uncommitted work was saved on. */
  savedTo?: string;
  /** Why its worktree was kept, when it was. */
  worktreeKept?: string;
  /**
   * Where its worktree is still being deleted, when git had not finished after REMOVAL_WAIT_MS: Delete answers then,
   * and a removal that fails later is told on agent:worktree-kept (BAC-647).
   */
  worktreeRemoving?: string;
  /** What it started outside its terminal, ended and kept, as a stop says it (agent-stop.ts, endBornOf). */
  processes?: AgentStatus['stopProcesses'];
}

/**
 * An agent deleted, with its worktree: what `agent:remove` does from the
 * window, and what deleting a chat does to the chat's runner
 * (services/chat-runners.ts). Moved here from the handler so both go the
 * same way.
 *
 * Its delegated runs and permission questions end with it; its terminal's
 * whole tree is ended, as a stop ends it; its uncommitted work is saved on wip/<name> first, without asking
 * (JeanBrasse, 05/10), since `--force` below removes whatever was not committed. A
 * save that fails keeps the worktree where it is, and says so, as do files git
 * ignores that are not caches, a repository of its own inside it, and a
 * submodule holding work no remote has (#312, #335), and so does a removal git
 * refuses (a locked worktree, the Audit's L1 on #398). What it was asked and
 * will never finish is told to each requester (the Audit's R3).
 * The worktree itself is deleted by a git of its own, which Delete waits for REMOVAL_WAIT_MS and no longer (BAC-647).
 *
 * Out of the fleet first, before anything is awaited (the Audit's L1 on #533): while its terminal's tree ends, a
 * start would have given it a new terminal, left with no agent. And a worktree another agent of the fleet works in
 * (the window lets two agents share one) is kept, with that agent's name, and nothing saved in this one's (M1):
 * removing it took the folder from under an agent still running there. So is one a chat, a project or another agent
 * works in, or in a folder inside it, links followed, looked at again right before git runs (BAC-648).
 */
export async function removeAgent(id: string): Promise<RemovedAgent> {
  const agent = agents.get(id);
  agents.delete(id);
  noteEndAsked(id);
  if (agent) await stopAcpRuns(agent.id, 'the agent was deleted');
  dropPermissionAsks(id);
  if (agent?.ptyId) {
    const ptyProcess = ptyProcesses.get(agent.ptyId);
    ptyProcesses.delete(agent.ptyId);
    // Nullify so pending onExit callbacks won't mutate state
    agent.ptyId = undefined;
    agent.remoteLink = undefined;
    // Its whole tree, as a stop ends it (pty-manager.ts): the hangup alone left a CLI deaf to it, and its child,
    // running with no agent to name them (the Audit's L4 on #523).
    if (ptyProcess) {
      // Its traced session told first: the cut of a request in flight is Tars's (trace feature B3).
      noteTarsEnding(id, 'remove');
      await endTerminalTree(ptyProcess, undefined, terminalIsTheCli(ptyProcess) === true);
    }
  }
  // Its CLI on a remote host, which outlives its ssh in tmux (services/remote-agents.ts), and said when the host could
  // not be reached, as a stop says it (the Audit's L4 on #600).
  const leftOnHost = agent?.remote ? remoteLeft(await endRemoteSession(agent)) : undefined;
  // What it started outside its terminal, as a stop ends it: once it has left the fleet, nothing would ever
  // name it again (the Audit's Info 2 on #523; Tars's own e2e left 20 `my-cli` orphans that way).
  const born = agent ? await endBornOf(agent) : undefined;
  const processes = leftOnHost ? { ended: born?.ended ?? [], kept: [...(born?.kept ?? []), leftOnHost], containers: born?.containers ?? [] } : born;

  let savedTo: string | undefined;
  // A folder the agent took as it was (a clone, another task's worktree) is not Tars's to delete (BAC-927).
  let worktreeKept = agent?.worktreePath
    ? (agent.worktreeTaken ? `Tars did not make it (it was taken as it was), so its worktree was kept at ${agent.worktreePath}` : keptForUsers(agent.worktreePath))
    : undefined;
  if (!worktreeKept && agent?.worktreePath && agent?.branchName && fs.existsSync(agent.worktreePath)) {
    try {
      const saved = await saveUncommittedWork(agent.worktreePath, agent.name || agent.id);
      savedTo = saved?.branch;
      if (savedTo) console.log(`[agent:remove] ${agent.name}'s uncommitted work saved on ${savedTo}`);
      // What git ignores, a .env or an e2e run, no commit keeps: the
      // worktree stays, rebuildable caches aside (the Audit's gate of #312).
      // And a git repository of its own, which the save could only point at.
      if (saved?.nestedRepos.length) {
        worktreeKept = `it holds git repositories of its own, which no commit of the worktree keeps (${saved.nestedRepos.slice(0, 5).join(', ')}), so its worktree was kept at ${agent.worktreePath}`;
        console.warn(`[agent:remove] ${worktreeKept}`);
      }
      // A submodule's commits and changes live in the worktree's own git
      // store, which the removal deletes, and no remote may have them.
      const submodules = worktreeKept ? [] : await submodulesWithWork(agent.worktreePath);
      if (submodules.length) {
        worktreeKept = `its submodules hold work no remote has (${submodules.slice(0, 5).join(', ')}), which removing the worktree would lose, so its worktree was kept at ${agent.worktreePath}`;
        console.warn(`[agent:remove] ${worktreeKept}`);
      }
      const ignored = worktreeKept ? [] : await ignoredNotCaches(agent.worktreePath);
      if (ignored.length) {
        const named = ignored.slice(0, 5).join(', ') + (ignored.length > 5 ? ` and ${ignored.length - 5} more` : '');
        worktreeKept = `it holds files git ignores, which no commit keeps (${named}), so its worktree was kept at ${agent.worktreePath}`;
        console.warn(`[agent:remove] ${worktreeKept}`);
      }
    } catch (err) {
      worktreeKept = `its uncommitted work could not be saved (${err instanceof Error ? err.message : String(err)}), so its worktree was kept at ${agent.worktreePath}`;
      console.warn(`[agent:remove] ${worktreeKept}`);
    }
  }

  // Its worktree, by a git of its own (BAC-647): Delete waits for it a moment, and past that answers while it goes on.
  // Who uses it is looked at again right before that git starts, with nothing awaited between (BAC-648): an agent may
  // have come to work in it while its terminal ended, its work was saved, or git read the repository's filters (T3
  // Code's #49599).
  let worktreeRemoving: string | undefined;
  if (agent?.worktreePath && agent?.branchName && !worktreeKept) {
    const folder = agent.worktreePath;
    const removal = removeWorktree(agent.projectPath, folder, () => keptForUsers(folder));
    let timer: NodeJS.Timeout | undefined;
    const ended = await Promise.race([removal, new Promise<'later'>(r => { timer = setTimeout(() => r('later'), REMOVAL_WAIT_MS); })]);
    clearTimeout(timer);
    if (ended !== 'later') worktreeKept = ended.kept;
    else {
      worktreeRemoving = agent.worktreePath;
      const who = { agentId: agent.id, name: agent.name || agent.id };
      void removal.then(({ kept }) => { if (kept) tellKept({ ...who, worktreeKept: kept }); });
    }
  }

  // What it was asked and will never finish, each requester told (the Audit's R3).
  if (agent) endWorkerRequests(agent, 'deleted', { withLinked: true });
  forgetRestart(id);

  // Save agents to disk
  saveAgents();

  return { success: true, ...(savedTo ? { savedTo } : {}), ...(worktreeKept ? { worktreeKept } : {}), ...(worktreeRemoving ? { worktreeRemoving } : {}), ...(processes ? { processes } : {}) };
}

/**
 * Why a worktree is kept for what still uses it (core/worktree-users.ts): another agent, a chat's runner, a project of
 * the Projects list or another agent's project, working in it or in a folder inside it, links followed (BAC-648).
 */
function keptForUsers(folder: string): string | undefined {
  const user = userInside(folder, folderUsers(agents.values()));
  if (!user) return undefined;
  const kept = `${user.who} works in ${user.folder}, so its worktree was kept at ${folder}`;
  console.warn(`[agent:remove] ${kept}`);
  return kept;
}

/**
 * How long Delete waits for git before it answers (BAC-647). A small worktree, or a refusal git gives at once (a
 * locked worktree), is in the answer as it always was; a large one is deleted after it, while the window and the
 * local API go on answering: git ran in Tars's main process (execFileSync), which nothing else could use until it
 * had deleted every file of a node_modules.
 */
export const REMOVAL_WAIT_MS = 2_000;

/**
 * `git worktree remove --force`, in a process group of its own (safeGitDetached): a quit of Tars, or a signal to its
 * group, does not stop it halfway, so a worktree is never left half deleted by Tars going. Never rejects: why the
 * folder was kept, or nothing. On Windows a file another program holds open cannot be deleted: git says so, and its
 * reason is the one said, the folder kept with what could not go. `lastLook` is asked right before git starts (who
 * uses the folder, BAC-648): its reason keeps the folder, and git is never started.
 */
async function removeWorktree(projectPath: string, folder: string, lastLook: () => string | undefined): Promise<{ kept?: string }> {
  const done = markRemoving(folder);
  try {
    console.log(`Removing worktree at ${folder}`);
    // argv, not a shell string (an apostrophe in the project path once made this fail silently), in the C locale:
    // gitRefusal reads git's "fatal:", which a translated git would not write.
    const { code, stderr, refused } = await safeGitDetached(projectPath, ['worktree', 'remove', folder, '--force'], { env: { LC_ALL: 'C' }, lastLook });
    if (refused) return { kept: refused };
    if (code === 0) {
      console.log('Worktree removed successfully');
      return {};
    }
    // The agent is gone all the same; its folder, when there is one, stays, and the window says why. A worktree
    // already gone (removed outside Tars, or moved then pruned: "is not a working tree") keeps nothing.
    const reason = gitRefusal(stderr);
    console.warn(`[agent:remove] git worktree remove ${folder}: ${reason}`);
    return fs.existsSync(folder) ? { kept: `git could not remove it (${reason}), so its worktree was kept at ${folder}` } : {};
  } finally {
    done();
  }
}

/** A removal that failed after Delete answered, said once: to the window, and as a notification, in one sentence. */
function tellKept(notice: { agentId: string; name: string; worktreeKept: string }): void {
  console.warn(`[agent:remove] ${notice.name}: ${notice.worktreeKept}`);
  broadcastToAllWindows('agent:worktree-kept', notice);
  try {
    if (Notification.isSupported()) new Notification({ title: 'Tars: a worktree was kept', body: `${notice.name} is deleted, but ${notice.worktreeKept}.` }).show();
  } catch (err) {
    console.warn(`[agent:remove] the notification could not be shown: ${err instanceof Error ? err.message : String(err)}`);
  }
}

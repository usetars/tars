import * as os from 'os';
import * as path from 'path';
import { DATA_DIR, PRIVATE_DIR } from '../constants';
import { openOnItsConversation } from '../core/agent-asleep';
import { sessionStarting } from '../core/agent-launch';
import { agentsLoadFailure, readAgentPaths, settleAgents } from '../core/agent-manager';
import { removeAgent } from '../core/agent-remove';
import { stopAgent } from '../core/agent-stop';
import { moveProject, whyNotMoved, type MoveDeps } from '../core/project-move/move';
import { ptyProcesses } from '../core/pty-manager';
import { host } from '../host/host';
import { codexHome } from '../providers/codex-cli';
import { agentStatusEmitter, emitAgentStatus } from '../services/agent-events';
import { agentsHeldBack, sleepNow } from '../services/agent-sleep';
import { loadAppSettings } from '../services/app-settings';
import { reloadBus, settleBus } from '../services/bus-store';
import { allChats, chatRunBy, removeRunnerOf } from '../services/chat-runners';
import { lessonsKey, lessonsStore, resetLessonsStore } from '../services/lessons-runtime';
import { createProjectFolders, LOOK_EVERY_MS, projectsOfChats } from '../services/project-folders';
import { createProjectLocate } from '../services/project-locate';
import { createProjectRemoval } from '../services/project-remove';
import { folderIssueOf } from '../services/recent-conversations';
import { createRemovedProjects, sameFolder, type RemovedProjects } from '../services/removed-projects';
import type { AgentStatus, AppSettings } from '../types';
import { scheduleTick } from '../utils/agents-tick';
import { broadcastToAllWindows } from '../utils/broadcast';
import { safeGit } from '../utils/safe-git';
import { mayBeProject } from '../utils/window-file-access';
import { liveChatStore, reloadLiveChats, settleLiveChat } from './chat-handlers';
import { ownClaudeRoots } from './conversations-handlers';

/**
 * The window's channels for taking a project off Tars: projects:remove, projects:removed, and the event
 * 'projects:removed-changed' (services/project-remove.ts, services/removed-projects.ts); for those whose folder is gone:
 * projects:missing and 'projects:missing-changed' (services/project-folders.ts); and for one whose folder was moved:
 * projects:locate (services/project-locate.ts), the owner's click alone. IPC only: no route of the local API and
 * no MCP tool reaches them (conversations-ipc-only.test.ts).
 */

/**
 * A project's agents are deleted with it only where deleting an agent keeps every commit of its worktree. True once
 * BAC-1172 is merged here (agent-remove-saves-work.test.ts, 17, guards it); false, 'remove' is refused.
 */
const DELETING_KEEPS_COMMITS: boolean = false;

export interface ProjectsHandlerDeps {
  agents: Map<string, AgentStatus>;
  saveAgents(): void;
  readProjects(): string[];
  writeProjects(list: string[]): void;
  getAppSettings(): AppSettings;
  setAppSettings(settings: AppSettings): void;
  saveAppSettings(settings: AppSettings): void;
}

/** Why no chat can be settled now, or null. A file set aside or repaired leaves chats that can. */
function chatsProblem(): string | null {
  const store = liveChatStore();
  if (!store) return 'the chats are not loaded yet.';
  const kind = store.problem()?.kind;
  if (kind === 'newer') return 'they were written by a newer version of Tars.';
  return kind === 'unreadable' ? 'their file could not be read.' : null;
}

export function registerProjectsHandlers(deps: ProjectsHandlerDeps): RemovedProjects {
  const { agents } = deps;
  const removed = createRemovedProjects({
    file: path.join(DATA_DIR, 'removed-projects.json'),
    agents: () => agents.values(),
    changed: list => broadcastToAllWindows('projects:removed-changed', list),
  });
  agentStatusEmitter.on('fleet-change', () => removed.refresh());

  const chatProjects = () => projectsOfChats(liveChatStore()?.list().chats ?? [], removed.list());
  const folders = createProjectFolders({
    added: deps.readProjects,
    agents: () => [...agents.values()],
    chats: chatProjects,
    agentsChanged: () => { deps.saveAgents(); scheduleTick(); },
    changed: list => broadcastToAllWindows('projects:missing-changed', list),
  });
  const lookAgain = () => folders.look().then(() => location.lookedAgain()).catch(err => console.warn('[projects] the folders could not be looked at:', err));
  setInterval(() => void lookAgain(), LOOK_EVERY_MS).unref();

  const announce = (agent: AgentStatus) => {
    broadcastToAllWindows('agent:status', { type: 'status', agentId: agent.id, status: agent.status, timestamp: agent.lastActivity });
    scheduleTick();
  };
  const removal = createProjectRemoval({
    projects: () => deps.readProjects(),
    writeProjects: list => deps.writeProjects(list),
    agents: () => [...agents.values()],
    chats: () => ({ problem: chatsProblem(), chats: allChats() }),
    settle: (chatId, settled) => {
      const result = settleLiveChat(chatId, settled);
      return 'error' in result ? result.reason : null;
    },
    mayDelete: () => DELETING_KEEPS_COMMITS,
    deleteAgent: async id => {
      // A chat's runner goes as its chat's deletion takes it, with what it was granted; its chat, settled, stays.
      const chat = agents.get(id)?.kind === 'chat' ? allChats().find(c => c.runnerId === id) : undefined;
      if (chat) {
        const gone = await removeRunnerOf(chat);
        if (!agents.has(id)) return gone;
      }
      const { savedTo, worktreeKept } = await removeAgent(id);
      emitAgentStatus(id);
      scheduleTick();
      return { savedTo, worktreeKept };
    },
    stopAgent: async id => {
      const agent = agents.get(id);
      if (agent) await stopAgent(agent, { by: 'you', reason: 'its project was removed from Tars' }, { save: deps.saveAgents, announce });
    },
    removed,
    missing: () => folders.known().map(p => p.path),
    forgetSettings: folder => {
      const settings = deps.getAppSettings();
      const hidden = settings.hiddenProjects ?? [];
      const isDefault = !!settings.defaultProjectPath && sameFolder(settings.defaultProjectPath, folder);
      if (!isDefault && !hidden.some(p => sameFolder(p, folder))) return;
      const next: AppSettings = { ...settings, hiddenProjects: hidden.filter(p => !sameFolder(p, folder)), ...(isDefault ? { defaultProjectPath: '' } : {}) };
      deps.setAppSettings(next);
      deps.saveAppSettings(next);
    },
  });

  // What Tars holds in memory of the files a move rewrites (core/project-move/places.ts): written before it, read after.
  const moveDeps: Omit<MoveDeps, 'folders' | 'projects'> = {
    dataDir: DATA_DIR,
    privateDir: PRIVATE_DIR,
    claudeJson: path.join(os.homedir(), '.claude.json'),
    claudeRoots: () => [path.join(os.homedir(), '.claude', 'projects'), ...ownClaudeRoots().map(r => r.dir)],
    qwenRoot: () => path.join(os.homedir(), '.qwen', 'projects'),
    lessonsKey,
    flush: () => { settleAgents(); settleBus(); lessonsStore().flush(); },
    adopt: () => {
      loadAppSettings();
      readAgentPaths();
      reloadBus();
      resetLessonsStore();
      reloadLiveChats();
      removed.reload();
    },
  };
  const location = createProjectLocate({
    projects: () => [...new Set([...deps.readProjects(), ...chatProjects()])],
    agents: () => [...agents.values()].map(a => ({ ...a, chat: a.kind === 'chat' ? chatRunBy(a)?.title : undefined })),
    sessionFolders: () => (liveChatStore()?.list().chats ?? []).flatMap(c => Object.values(c.sessionFolders ?? {}).flat()),
    open: ({ id }) => {
      const agent = agents.get(id);
      return !!agent && (sessionStarting(agent) || (!!agent.ptyId && ptyProcesses.has(agent.ptyId)));
    },
    working: list => agentsHeldBack(list.flatMap(a => agents.get(a.id) ?? [])),
    close: async ({ id }) => {
      const agent = agents.get(id);
      if (agent) await sleepNow(agent, 'its project\'s folder is being found again');
    },
    reopen: async ({ id }) => {
      const agent = agents.get(id);
      const answer = agent && await openOnItsConversation(agent);
      if (answer && !answer.success) throw new Error(answer.error);
    },
    notAProject: folder => folderIssueOf(folder, { home: os.homedir(), codexHome: codexHome() }) ?? (mayBeProject(folder) ? null : 'it holds credentials, or files of Tars\'s own'),
    problem: () => {
      if (agentsLoadFailure()) return 'its agents could not be read.';
      const chats = chatsProblem();
      return chats && `its chats cannot be changed now: ${chats}`;
    },
    repair: async (folder, worktrees) => { await safeGit(folder, ['worktree', 'repair', ...worktrees], { env: { LC_ALL: 'C' } }); },
    check: (request, folders, projects) => whyNotMoved(request, { ...moveDeps, folders: () => folders, projects: () => projects }),
    move: (request, folders, projects) => moveProject(request, { ...moveDeps, folders: () => folders, projects: () => projects }),
  });

  host().handle('projects:locate', async (event, params: unknown) => {
    if (!host().fromOwner(event)) return { success: false, code: 'refused', error: 'only you can say where a project is.' };
    const answer = await location.locate(params);
    if (answer.success) void lookAgain();
    // Every window reads the fleet, the projects and the settings again: they name another folder.
    if (answer.success) broadcastToAllWindows('projects:moved', { from: path.resolve((params as { path: string }).path), to: answer.path });
    return answer;
  });
  // Asked by Stop before it cuts an agent at rest: the process table as it is now, by the rule of the move above.
  host().handle('agent:held-back', async (_event, id: unknown) => {
    const agent = typeof id === 'string' ? agents.get(id) : undefined;
    return agent ? (await agentsHeldBack([agent]))[0]?.why ?? null : null;
  });
  host().handle('projects:missing', () => folders.list());
  host().handle('projects:remove', (_event, params: unknown) => removal.remove(params));
  host().handle('projects:removed', async () => removed.list());
  return removed;
}

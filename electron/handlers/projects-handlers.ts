import * as path from 'path';
import { DATA_DIR } from '../constants';
import { removeAgent } from '../core/agent-remove';
import { stopAgent } from '../core/agent-stop';
import { host } from '../host/host';
import { agentStatusEmitter, emitAgentStatus } from '../services/agent-events';
import { allChats, removeRunnerOf } from '../services/chat-runners';
import { createProjectRemoval } from '../services/project-remove';
import { createRemovedProjects, sameFolder, type RemovedProjects } from '../services/removed-projects';
import type { AgentStatus, AppSettings } from '../types';
import { scheduleTick } from '../utils/agents-tick';
import { broadcastToAllWindows } from '../utils/broadcast';
import { liveChatStore, settleLiveChat } from './chat-handlers';

/**
 * The window's channels for taking a project off Tars: projects:remove, projects:removed, and the event
 * 'projects:removed-changed' (services/project-remove.ts, services/removed-projects.ts). IPC only: no route of the
 * local API and no MCP tool reaches them (conversations-ipc-only.test.ts).
 */

/**
 * Whether deleting an agent keeps every commit of its worktree. Not yet: one made on a detached HEAD, with nothing
 * uncommitted beside it, goes with the worktree (BAC-1172; agent-remove-saves-work.test.ts, 17). Until that is merged
 * a project is removed with its agents stopped, never deleted.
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

  host().handle('projects:remove', (_event, params: unknown) => removal.remove(params));
  host().handle('projects:removed', async () => removed.list());
  return removed;
}

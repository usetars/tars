import * as os from 'os';
import * as path from 'path';
import { DATA_DIR } from '../constants';
import { host } from '../host/host';
import { codexHome } from '../providers/codex-cli';
import { messageSearchSecrets } from '../services/message-search-secrets';
import { createProjectSessions, type ProjectSessions } from '../services/project-sessions';
import type { AgentStatus } from '../types';
import { heldSessions, ownClaudeRoots } from './conversations-handlers';

/**
 * The window's channels for the conversations the CLIs keep of a project, read only: sessions:list and sessions:read
 * (services/project-sessions.ts). IPC only: no route of the local API and no MCP tool reaches them
 * (conversations-ipc-only.test.ts), so no agent reads the user's other conversations.
 */

export interface SessionsHandlerDeps {
  agents: Map<string, AgentStatus>;
  readProjects(): string[];
  /** The projects the user removed. */
  removed(): string[];
}

/** How long the secrets gathered for the masking are kept: the search asks at each pause of the typing. */
const SECRETS_MS = 30_000;

export function registerSessionsHandlers(deps: SessionsHandlerDeps): ProjectSessions {
  const home = os.homedir();
  let kept: { key: string; at: number; values: Promise<string[]> } | null = null;
  const secrets = (projects: string[]): Promise<string[]> => {
    const key = [...projects].sort().join('\0');
    if (kept && kept.key === key && Date.now() - kept.at < SECRETS_MS) return kept.values;
    const values = messageSearchSecrets(projects).then(s => [...(s.knownSecrets ?? []), ...(s.envValues ?? [])]);
    kept = { key, at: Date.now(), values };
    values.catch(() => { kept = null; });
    return values;
  };
  const sessions = createProjectSessions({
    home,
    claudeRoots: () => [path.join(home, '.claude', 'projects'), ...ownClaudeRoots().map(r => r.dir)],
    codexHome: () => codexHome(),
    piRoot: () => path.join(DATA_DIR, 'pi', 'sessions'),
    projects: () => [...new Set([...deps.readProjects(), ...[...deps.agents.values()].map(a => a.projectPath)])].filter(p => !!p),
    removed: () => deps.removed(),
    agents: () => [...deps.agents.values()].filter(a => !!a.projectPath).map(a => ({ id: a.id, name: a.name || a.id, projectPath: a.projectPath, ...(a.worktreePath ? { worktreePath: a.worktreePath } : {}) })),
    held: () => heldSessions(deps.agents.values()),
    secrets,
  });
  host().handle('sessions:list', (_event, params: unknown) => sessions.list(params as Parameters<ProjectSessions['list']>[0]));
  host().handle('sessions:read', (_event, params: unknown) => sessions.read(params as Parameters<ProjectSessions['read']>[0]));
  return sessions;
}

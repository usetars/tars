import * as os from 'os';
import * as path from 'path';
import { DATA_DIR, PROJECT_REGISTRY_FILE, SESSION_FOLDERS_FILE, SESSIONS_INDEX_FILE } from '../constants';
import { formerPathsOf } from '../core/project-former-paths';
import { host } from '../host/host';
import { codexHome } from '../providers/codex-cli';
import { grokHome } from '../providers/grok-home';
import { opencodeDbPath } from '../providers/opencode-cli';
import { agyCliDir } from '../services/antigravity';
import { messageSearchSecrets } from '../services/message-search-secrets';
import { createProjectSessions, type ProjectSessions } from '../services/project-sessions';
import type { AgentStatus, AppSettings } from '../types';
import { detectCLIPathsCached } from './cli-paths-handlers';
import { heldSessions, ownClaudeRoots } from './conversations-handlers';

/**
 * The window's channels for the conversations the CLIs keep of a project, read only: sessions:list, sessions:read and
 * sessions:last (services/project-sessions.ts). Registering them reads nothing: the first page that asks does. IPC only: no route of the local API and no MCP tool reaches them
 * (conversations-ipc-only.test.ts), so no agent reads the user's other conversations.
 */

export interface SessionsHandlerDeps {
  agents: Map<string, AgentStatus>;
  readProjects(): string[];
  /** The projects the user removed. */
  removed(): string[];
  getAppSettings(): AppSettings;
}

/** How long the secrets gathered for the masking are kept: the search asks at each pause of the typing. */
const SECRETS_MS = 30_000;

export function registerSessionsHandlers(deps: SessionsHandlerDeps): ProjectSessions {
  const home = os.homedir();
  // A project's page, the search and what is kept each ask for their own projects.
  const kept = new Map<string, { at: number; values: Promise<string[]> }>();
  const secrets = (projects: string[]): Promise<string[]> => {
    const key = [...projects].sort().join('\0');
    for (const [k, v] of kept) if (Date.now() - v.at >= SECRETS_MS) kept.delete(k);
    const known = kept.get(key);
    if (known) return known.values;
    const values = messageSearchSecrets(projects).then(s => [...(s.knownSecrets ?? []), ...(s.envValues ?? [])]);
    kept.set(key, { at: Date.now(), values });
    values.catch(() => { kept.delete(key); });
    return values;
  };
  const sessions = createProjectSessions({
    home,
    claudeRoots: () => [path.join(home, '.claude', 'projects'), ...ownClaudeRoots().map(r => r.dir)],
    codexHome: () => codexHome(),
    piRoot: () => path.join(DATA_DIR, 'pi', 'sessions'),
    piOwnRoot: () => path.join(process.env.PI_CODING_AGENT_DIR || path.join(home, '.pi', 'agent'), 'sessions'),
    qwenRoot: () => path.join(home, '.qwen', 'projects'),
    grokHome: () => grokHome(),
    agyBrain: () => path.join(agyCliDir(home), 'brain'),
    databases: () => [{ provider: 'opencode', file: opencodeDbPath() }, { provider: 'kilo', file: opencodeDbPath(process.env, home, 'kilo') }],
    ampHere: async () => !!(await detectCLIPathsCached(deps.getAppSettings().cliPaths)).amp,
    projects: () => [...new Set([...deps.readProjects(), ...[...deps.agents.values()].map(a => a.projectPath)])].filter(p => !!p),
    removed: () => deps.removed(),
    formerPaths: project => formerPathsOf(project, PROJECT_REGISTRY_FILE, [...deps.readProjects(), ...[...deps.agents.values()].map(a => a.projectPath)]),
    agents: () => [...deps.agents.values()].filter(a => !!a.projectPath).map(a => ({ id: a.id, name: a.name || a.id, projectPath: a.projectPath, provider: a.provider, ...(a.worktreePath ? { worktreePath: a.worktreePath } : {}) })),
    held: () => heldSessions(deps.agents.values()),
    secrets,
    indexFile: SESSIONS_INDEX_FILE,
    foldersFile: SESSION_FOLDERS_FILE,
  });
  host().handle('sessions:list', (_event, params: unknown) => sessions.list(params as Parameters<ProjectSessions['list']>[0]));
  host().handle('sessions:read', (_event, params: unknown) => sessions.read(params as Parameters<ProjectSessions['read']>[0]));
  host().handle('sessions:last', () => sessions.last());
  return sessions;
}

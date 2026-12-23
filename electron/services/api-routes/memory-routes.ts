import * as fs from 'fs';
import * as path from 'path';
import { DATA_DIR } from '../../constants';
import { RouteApp, RouteContext, RouteRequest } from './types';
import {
  assembleDigest,
  hookMemory,
  searchMemory,
  writeMemory,
  memoryStatus,
  needsPromptInjection,
  type MemorySettings,
  type MemorySourceId,
  type MemoryWriteTarget,
} from '../memory-hub';
import { bootstrapTaken, HOOK_TEXT_MAX_CHARS } from '../agent-guide';
import { getProvider } from '../../providers';
import { usableHermesConnection } from '../hermes-config';
import { noteHookInjection } from '../traces-runtime';
import { isOverseerHermesSession } from '../overseer-store';
import { spellingsOf } from '../../utils/resume-session';
import { agents } from '../../core/agent-manager';
import { callerId, callerProject } from './utils';

/**
 * Memory over HTTP, for agents rather than for the renderer.
 *
 * - session-start hooks GET /api/memory/context for the digest to inject.
 * - the memory MCP server (which every CLI gets, not just Claude) calls
 *   /search, /write and /context on behalf of whatever agent invoked it.
 * - post-tool-use hooks POST /remember into the observation ledger.
 */

const OBSERVATIONS_DIR = path.join(DATA_DIR, 'observations');
const LEDGER_MAX_LINES = 1000;
const LEDGER_TRIM_TO = 500;

function ledgerPathFor(projectPath: string): string {
  return path.join(OBSERVATIONS_DIR, `${projectPath.replace(/[^a-zA-Z0-9]/g, '-')}.jsonl`);
}

interface Observation {
  ts: string;
  agentId: string;
  type: string;
  content: string;
}

function memorySettings(ctx: RouteContext): MemorySettings {
  const s = ctx.getAppSettings() as unknown as MemorySettings;
  return {
    memoryGbrainEnabled: s.memoryGbrainEnabled,
    memoryGbrainMcpUrl: s.memoryGbrainMcpUrl,
    memoryGbrainAuthToken: s.memoryGbrainAuthToken,
    memoryHonchoEnabled: s.memoryHonchoEnabled,
    memoryHonchoMcpUrl: s.memoryHonchoMcpUrl,
    memoryHonchoApiKey: s.memoryHonchoApiKey,
  };
}

const VALID_SOURCES: MemorySourceId[] = ['project', 'observations', 'hermes', 'gbrain', 'honcho'];

function parseSources(raw: string | null): MemorySourceId[] | undefined {
  if (!raw) return undefined;
  const wanted = raw.split(',').map(s => s.trim()).filter(s => VALID_SOURCES.includes(s as MemorySourceId));
  return wanted.length > 0 ? (wanted as MemorySourceId[]) : undefined;
}

/** Whether two spellings name the same project (a trailing separator, a link). */
function sameProject(a: string, b: string): boolean {
  const own = new Set(spellingsOf(path.resolve(b)));
  return spellingsOf(path.resolve(a)).some(s => own.has(s));
}

/**
 * The project a memory write or an observation goes to: the calling agent's own, as its token names it. A project
 * the call names is only checked against it, each in its spellings (a trailing separator, a link): another one is
 * refused, as is a call with no agent behind it. Tars itself (the internal pass) writes where it names.
 */
function ownProject(req: RouteRequest): { project: string; agentId?: string } | { error: string } {
  const named = typeof req.body.project_path === 'string' ? req.body.project_path.trim() : '';
  if (req.internal) return named ? { project: named } : { error: 'project_path is required' };
  const agentId = callerId(req);
  const project = callerProject(req);
  if (!agentId || !project) return { error: 'Only an agent writes memory here, with its own token.' };
  if (named && !sameProject(named, project)) {
    return { error: `An agent writes memory in its own project only (${project}).` };
  }
  return { project, agentId };
}

/**
 * The project a memory read goes to: the calling agent's own, as its token names it, whatever the call names.
 * Tars itself (the internal pass) reads where it names, and a call with no agent behind it keeps reading the
 * project it names.
 */
function readProject(req: RouteRequest): string | undefined {
  const named = req.url.searchParams.get('project_path')?.trim() || undefined;
  if (req.internal) return named;
  if (callerId(req)) return callerProject(req);
  return named;
}

/** The memories every project and session reads: the owner's to write, never an agent's through this route. */
const SHARED_TARGETS: MemoryWriteTarget[] = ['hermes', 'gbrain', 'honcho', 'obsidian'];

export function registerMemoryRoutes(app: RouteApp, ctx: RouteContext): void {
  // The block injected at session start: project memory, recent activity,
  // Hermes' own memory files, and a pointer to the connected backends.
  app.get('/api/memory/context', async (req, sendJson) => {
    const projectPath = readProject(req) || '';
    if (!projectPath) {
      sendJson({ context: '' });
      return;
    }
    try {
      const ask = { projectPath, settings: memorySettings(ctx), hermes: usableHermesConnection() };
      // The hook names its agent, or its session when Tars did not start it, and says the bootstrap and this in one
      // text, which its CLI cuts past a size; memory_read names none, and is answered everything.
      const id = callerId(req);
      const agent = id ? agents.get(id) : undefined;
      const context = req.url.searchParams.get('agent_id') === null ? await assembleDigest(ask) : await hookMemory({
        ...ask, max: HOOK_TEXT_MAX_CHARS, taken: agent ? bootstrapTaken(agent) : 0,
        // Claude Code loads its project's MEMORY.md itself, on every account (its projects folder is one).
        withoutIndex: !needsPromptInjection(getProvider(agent?.provider).configDir),
      });
      // Part of what the agent's session starts from, served to its own hook (services/start-context.ts).
      if (id && context.trim()) noteHookInjection(id, 'memory', context);
      sendJson({ context });
    } catch (err) {
      console.error('memory/context failed:', err);
      sendJson({ context: '' });
    }
  });

  // Federated search across every configured source.
  app.get('/api/memory/search', async (req, sendJson) => {
    const query = req.url.searchParams.get('q') || '';
    if (!query.trim()) {
      sendJson({ error: 'q is required' }, 400);
      return;
    }
    // Absent, it is the default: Number(null) is 0, which is finite, and read
    // as a limit it cut every search that named none to one hit.
    const rawLimit = req.url.searchParams.get('limit');
    const limitParam = rawLimit === null || rawLimit.trim() === '' ? NaN : Number(rawLimit);
    try {
      const result = await searchMemory({
        query,
        projectPath: readProject(req),
        settings: memorySettings(ctx),
        hermes: usableHermesConnection(),
        sources: parseSources(req.url.searchParams.get('sources')),
        limit: Number.isFinite(limitParam) ? Math.min(Math.max(limitParam, 1), 50) : 10,
        // An agent asks here: never the super chat's sessions, which are JeanBrasse's
        // conversation (SECURITY.md §5), nor a hit that names no session and so
        // cannot be told apart from them (the Audit's table, #13).
        hideHermesSession: id => !id || isOverseerHermesSession(id),
      });
      sendJson(result);
    } catch (err) {
      console.error('memory/search failed:', err);
      sendJson({ hits: [], errors: [{ source: 'project', error: String(err) }] });
    }
  });

  // Which sources are actually reachable: probed, not inferred from settings.
  app.get('/api/memory/status', async (req, sendJson) => {
    try {
      sendJson({
        sources: await memoryStatus({
          settings: memorySettings(ctx),
          hermes: usableHermesConnection(),
          projectPath: req.url.searchParams.get('project_path') || undefined,
        }),
      });
    } catch (err) {
      sendJson({ sources: [], error: String(err) }, 500);
    }
  });

  /**
   * An agent recording something worth keeping past this session.
   *
   * `to` chooses the memory. It used to be project-only, so an agent asked to
   * put something in Hermes or gbrain wrote it into the project file instead
   * and reported success. Each target answers for itself, and the response
   * carries `success: true` when at least one accepted the write, with the
   * per-target detail alongside, because two out of three is an outcome rather
   * than a failure.
   */
  const WRITE_TARGETS: MemoryWriteTarget[] = ['project', 'hermes', 'gbrain', 'honcho'];

  app.post('/api/memory/write', async (req, sendJson) => {
    const own = ownProject(req);
    if ('error' in own) {
      sendJson({ success: false, error: own.error }, 403);
      return;
    }
    const projectPath = own.project;
    const content = typeof req.body.content === 'string' ? req.body.content : '';
    const file = typeof req.body.file === 'string' ? req.body.file : 'MEMORY.md';

    const asked = typeof req.body.to === 'string'
      ? req.body.to.split(',').map((s: string) => s.trim())
      : Array.isArray(req.body.to) ? req.body.to.map(String) : [];
    const unknown = asked.filter((t: string) => !WRITE_TARGETS.includes(t as MemoryWriteTarget));
    if (unknown.length) {
      sendJson({ success: false, error: `Unknown memory target(s): ${unknown.join(', ')}. Write to your project's memory: project.` }, 400);
      return;
    }
    const targets = (asked.length ? asked : ['project']) as MemoryWriteTarget[];
    const shared = req.internal ? [] : targets.filter(t => SHARED_TARGETS.includes(t));
    if (shared.length) {
      sendJson({ success: false, error: `${shared.join(', ')}: a shared memory, which every project reads, is the owner's to write. Write to your project's memory.` }, 403);
      return;
    }

    if (!content.trim()) {
      sendJson({ success: false, error: 'content is required' }, 400);
      return;
    }

    const results = await writeMemory({
      content: content.slice(0, 20_000),
      targets,
      projectPath,
      settings: memorySettings(ctx),
      hermes: usableHermesConnection(),
      file,
    });

    const written = results.filter((r: { success: boolean }) => r.success);
    sendJson({
      success: written.length > 0,
      results,
      // Kept so the older single-target callers still read a path out of this.
      path: written[0]?.path,
      error: written.length ? undefined : results.map(r => `${r.target}: ${r.error}`).join('; '),
    });
  });

  // Observation capture from post-tool-use hooks.
  app.post('/api/memory/remember', (req, sendJson) => {
    const own = ownProject(req);
    if ('error' in own) {
      sendJson({ success: false, error: own.error }, 403);
      return;
    }
    const agentId = own.agentId ?? (typeof req.body.agent_id === 'string' ? req.body.agent_id : '');
    const projectPath = own.project;
    const content = typeof req.body.content === 'string' ? req.body.content.slice(0, 500) : '';
    const type = typeof req.body.type === 'string' ? req.body.type.slice(0, 40) : 'observation';

    if (!projectPath || !content) {
      sendJson({ success: false, error: 'project_path and content are required' }, 400);
      return;
    }

    try {
      fs.mkdirSync(OBSERVATIONS_DIR, { recursive: true });
      const p = ledgerPathFor(projectPath);
      const record: Observation = { ts: new Date().toISOString(), agentId, type, content };
      fs.appendFileSync(p, JSON.stringify(record) + '\n');

      // Cap the ledger so years of tool uses don't accumulate unbounded
      const lines = fs.readFileSync(p, 'utf-8').trim().split('\n');
      if (lines.length > LEDGER_MAX_LINES) {
        fs.writeFileSync(p, lines.slice(-LEDGER_TRIM_TO).join('\n') + '\n');
      }

      sendJson({ success: true });
    } catch (err) {
      console.error('memory/remember failed:', err);
      sendJson({ success: false, error: String(err) }, 500);
    }
  });
}

import { validateEndpointChoice } from '../services/inference-endpoints';
import { readAppSettingsFromDisk } from '../providers/cli-provider';
import * as fs from 'fs';
import * as path from 'path';
import { agents, saveAgents, killStalePty } from './agent-manager';
import { ptyProcesses } from './pty-manager';
import { killPty } from './pty-kill';
import { cliRunningIn } from './agent-pty';
import { sessionStarting } from './agent-launch';
import { orchestratorMoved } from './chat-identity';
import { launchSettings, changedLaunchSettings, restartForSettings, type RestartOutcome } from './agent-restart';
import { assignRole, requestedRole } from './agent-role';
import { planModeRefusal } from '../providers/plan-mode';
import { endpointAutoRefusal } from '../providers/endpoint-auto';
import { notOfferedRefusal, unnamedCliRefusal } from '../providers/not-offered';
import { agyModelRefusal } from '../providers/agy-models';
import { skillsProblem } from '../utils/skill-name';
import { getProvider } from '../providers';
import { newConversationOnNextStart } from '../utils/resume-session';
import { handedFolderProblem } from '../utils/handed-folder';
import { settleWorktree, type SettledWorktree, type WorktreeRefusalCode } from './agent-worktree';
import { samePath } from '../platform/path-compare';
import { worktreeFolderOf } from '../utils/worktree-path';
import type { AgentStatus, AppSettings, WorktreeConfig, AgentCharacter, AgentProvider, AgentPermissionMode, AgentEffort, AgentRole } from '../types';
import { parseAgentRemote, type AgentRemote } from './remote-launch';
import { allRemoteHosts } from '../services/placement-hosts';
import { endRemoteSession, type RemoteEnd } from '../services/remote-agents';

/**
 * An agent's settings changed: the one way in, for the window (agent:update)
 * and for an orchestrator (POST /api/agents/:id/update, the update_agent
 * tool). The window's handler was this body; update_agent takes it as it is
 * rather than a copy of it, which would drift.
 *
 * Every check first, git's included: a save refused changes nothing on the
 * record and kills no terminal. Then the save, which nothing refuses. Then
 * what the CLI only reads at launch is applied by restarting it, at a moment
 * that cuts nothing (core/agent-restart.ts).
 *
 * The two callers differ in one thing. The window ends the terminal a change
 * of provider, CLI path or project needs, whatever runs in it: the user who
 * saves sees what that cuts. An orchestrator does not, so its calls pass
 * `endsNoCli`, and such a change is refused while a CLI runs or starts in the
 * agent's terminal. A worktree is refused under a working CLI for both
 * (BAC-927): the window ended it, and the agent's work went on in a folder
 * it no longer had.
 */

export interface AgentUpdate {
  id: string;
  projectPath?: string;
  skills?: string[];
  secondaryProjectPath?: string | null;
  permissionMode?: AgentPermissionMode;
  effort?: AgentEffort | null;
  name?: string;
  character?: AgentCharacter;
  model?: string | null;
  provider?: AgentProvider;
  localModel?: string | null;
  savedPrompt?: string | null;
  obsidianVaultPaths?: string[];
  /**
   * Its own worktree (core/agent-worktree.ts): `enabled` false takes it away (nothing deleted); else `branchName` names
   * a folder under the project's .worktrees, taken as it is when it is there, made as a new git worktree only with
   * `create`.
   */
  worktree?: WorktreeConfig;
  /** The Orchestrator toggle. See core/agent-role.ts. */
  role?: AgentRole;
  /** The toggle's old name, read when `role` is absent. */
  orchestratorMode?: boolean;
  cliPath?: string | null;
  /** The inference endpoint its harness runs on, or null for none (services/inference-endpoints.ts). */
  endpointId?: string | null;
  /** An earlier 2.1.0 build's own trace switch: kept, decides nothing since the two switches (services/trace-gate.ts). */
  traces?: boolean;
  /** 2.0.7: a remote host of the owner's and a folder under its work root (core/remote-launch.ts), or null for this computer. */
  remote?: { hostId: string; folder?: string } | null;
}

export interface AgentUpdateOptions {
  /** Refuse a change that needs a new terminal while a CLI runs or starts in the agent's, rather than end it. */
  endsNoCli?: boolean;
  /** Asked over the local API: a CLI it changes is not the user's choice (services/pick-cli.ts). */
  byAgent?: true;
  /** The settings an endpoint is checked against: the app's own, as the caller holds them (else read from disk). */
  settings?: AppSettings;
}

export type AgentUpdateResult =
  | { success: false; error: string; code?: 'cli_running' | WorktreeRefusalCode }
  | {
    success: true;
    agent: AgentStatus;
    /** The fields of the record this changed. */
    changed: string[];
    /** What the CLI reads at launch that changed (core/agent-restart.ts). */
    changedAtLaunch: string[];
    /** What became of the restart they asked for, when they asked for one. */
    restart?: RestartOutcome;
    /** Its worktree, when this changed it: a folder taken as it is, a new one made, or none any more. */
    worktree?: SettledWorktree | { outcome: 'removed' };
    /** A move away from a host: whether its session there was ended (the Audit's M1 on #600), and if not, why. */
    formerPlace?: RemoteEnd;
  };

/**
 * A CLI at work in the agent's terminal: one runs there, or a launch is under
 * way (sessionStarting, core/agent-launch.ts), whose bare shell is about to
 * take it. Not a launch a stop has ended since: stop_agent leaves it marked
 * for up to CLI_BOOT_MS, and the agent stopped so that its CLI could be
 * changed read as starting one.
 */
export function cliAtWork(agent: AgentStatus): boolean {
  if (cliRunningIn(agent.ptyId ? ptyProcesses.get(agent.ptyId) : undefined)) return true;
  return agent.status !== 'stopped' && sessionStarting(agent);
}

/** The record's fields an update can change, compared before and after for `changed`. */
const FIELDS = [
  'name', 'character', 'provider', 'model', 'localModel', 'effort', 'permissionMode', 'cliPath', 'skills',
  'projectPath', 'secondaryProjectPath', 'obsidianVaultPaths', 'savedPrompt', 'worktreePath', 'branchName', 'role',
  'endpointId', 'traces',
  'projectPath', 'secondaryProjectPath', 'obsidianVaultPaths', 'savedPrompt', 'worktreePath', 'branchName', 'role',
  'endpointId', 'traces', 'remote',
] as const;

export async function updateAgent(params: AgentUpdate, opts: AgentUpdateOptions = {}): Promise<AgentUpdateResult> {
  const agent = agents.get(params.id);
  if (!agent) {
    return { success: false, error: 'Agent not found' };
  }
  // A chat's runner takes its settings from the project's orchestrator at
  // each launch (services/chat-runners.ts): changed here, its role would take
  // the orchestrator's place, its project would lose its worktree, and the
  // rest would be undone at its next send (the Audit's M2 on #379).
  if (agent.kind === 'chat') {
    return { success: false, error: `${agent.name || agent.id} runs a chat: its settings are the project's orchestrator's. Change them there.` };
  }
  // A provider that takes no new agent takes no agent of another one either; one already on it keeps it.
  const notOffered = notOfferedRefusal(params.provider, agent.provider)
    ?? (params.provider === undefined || params.provider === agent.provider ? null : unnamedCliRefusal(params.provider));
  if (notOffered) return { success: false, error: `Not saved: ${notOffered}.` };
  // Moved to another CLI with no model named: the one it ran on goes with it only where the new CLI runs it too.
  if (params.provider !== undefined && params.provider !== agent.provider && params.model === undefined) {
    params = { ...params, model: modelAfterMove(agent, params.provider, params.endpointId === undefined ? agent.endpointId : params.endpointId ?? undefined) };
  }
  // Plan on a provider that has none, set here or kept across a move to it, would run as normal (the Audit's Low 2 on #407).
  if (params.provider !== undefined || params.permissionMode !== undefined) {
    const noPlan = planModeRefusal(params.provider ?? agent.provider, params.permissionMode ?? agent.permissionMode);
    if (noPlan) return { success: false, error: noPlan };
  }
  // A model agy's account does not run would make agy exit at its next start: refused here, nothing saved, rather than
  // dropped at that launch with the orchestrator who asked none the wiser (BAC-701, providers/agy-models.ts).
  if (params.model && (params.provider ?? agent.provider) === 'antigravity') {
    const refused = agyModelRefusal(params.model);
    if (refused) return { success: false, error: `Not saved: ${refused.replace(/, so agy starts on its own choice$/, '')}.` };
  }
  let role: AgentRole | undefined;
  try {
    role = requestedRole(params);
  } catch (err) {
    return { success: false, error: err instanceof Error ? err.message : String(err) };
  }
  // Every check first, git's included: a save refused changes nothing on the record and kills no terminal, as
  // the Agents page tells the user ("Not saved: <reason>. Your changes are still here."). The name, the CLI and
  // the rest used to be written, and a terminal killed for a new provider or CLI, before git ran, and a refusal
  // undid none of it (the Audit's MEDIUM on #403).
  if (params.skills !== undefined) {
    const skillsWrong = skillsProblem(params.skills);
    if (skillsWrong) return { success: false, error: `Not saved: ${skillsWrong}.` };
  }
  // An endpoint, its harness and its model, checked together whenever one of them moves for an agent on one
  // (services/inference-endpoints.ts): approved, one of the five harnesses, a model it lists.
  const endpointAfter = params.endpointId === undefined ? agent.endpointId : params.endpointId ?? undefined;
  if (params.endpointId !== undefined || (endpointAfter && (params.provider !== undefined || params.model !== undefined))) {
    const wrong = validateEndpointChoice(opts.settings ?? (readAppSettingsFromDisk() as AppSettings), {
      endpointId: endpointAfter, provider: params.provider ?? agent.provider, model: params.model === undefined ? agent.model : params.model,
    });
    if (wrong) return { success: false, error: `Not saved: ${wrong}` };
  }
  // Claude Code's auto mode asks a classifier an inference endpoint never answers (BAC-964).
  if (params.provider !== undefined || params.permissionMode !== undefined || params.endpointId !== undefined) {
    const noAuto = endpointAutoRefusal(params.provider ?? agent.provider, params.permissionMode ?? agent.permissionMode, endpointAfter);
    if (noAuto) return { success: false, error: `Not saved: ${noAuto}` };
  }
  if (params.traces !== undefined && typeof params.traces !== 'boolean') return { success: false, error: 'Not saved: traces is on or off.' };
  const moving = params.projectPath !== undefined && params.projectPath !== agent.projectPath;
  if (moving && !fs.existsSync(params.projectPath!)) {
    return { success: false, error: 'Project path does not exist' };
  }
  // Never ~/.tars-private, from the window as from update_agent (the Audit's L4 on #480).
  const handed = params.secondaryProjectPath ? handedFolderProblem(params.secondaryProjectPath) : null;
  if (handed) return { success: false, error: `Not saved: ${handed}.` };
  if (params.secondaryProjectPath && !fs.existsSync(params.secondaryProjectPath)) {
    return { success: false, error: 'Secondary project path does not exist' };
  }
  // Its worktree: set, changed or taken away (BAC-927). A move detaches the old one, so a worktree with a move is set
  // in the new project, as it always was.
  const wt = params.worktree;
  const worktreeProject = moving ? params.projectPath! : agent.projectPath;
  const wtValue = typeof wt?.branchName === 'string' ? wt.branchName.trim() : '';
  const named = wt?.enabled && wtValue ? worktreeFolderOf(worktreeProject, wtValue) : undefined;
  if (named && 'code' in named) return { success: false, error: named.error, code: named.code };
  // The folder it has already: nothing to change.
  const settingWorktree = !!named && (moving || !agent.worktreePath || !samePath(agent.worktreePath, named.folder));
  const removingWorktree = !!(wt && !wt.enabled && agent.worktreePath && !moving);
  // Where its CLI runs (2.0.7): a remote host of the owner's, checked against the hosts the owner added.
  let remote: AgentRemote | null | undefined;
  if (params.remote !== undefined) {
    const asked = parseAgentRemote(params.remote, allRemoteHosts(), params.projectPath ?? agent.projectPath);
    if (!asked.ok) return { success: false, error: `Not saved: ${asked.error}` };
    remote = asked.remote;
  }
  const placing = remote !== undefined && JSON.stringify(remote ?? undefined) !== JSON.stringify(agent.remote);
  // A move while a CLI works, whoever asks, the window too (the Audit's M1 on #600): ending the terminal here would
  // leave a turn on a host going on there, out of every stop's reach.
  if (placing && !opts.endsNoCli && cliAtWork(agent)) {
    return {
      success: false,
      code: 'cli_running',
      error: `A CLI works in the terminal of "${agent.name || agent.id}": stop the agent before moving it to another place, `
        + 'or its turn would go on where it runs now, out of Tars\'s reach. Nothing was changed.',
    };
  }
  // Last of the checks, before the one that writes: what would end the terminal, while a CLI is at work in it.
  const ending = [
    ...(opts.endsNoCli && params.provider !== undefined && params.provider !== agent.provider ? ['provider'] : []),
    ...(opts.endsNoCli && params.cliPath !== undefined && (params.cliPath ?? undefined) !== agent.cliPath ? ['CLI path'] : []),
    ...(opts.endsNoCli && endpointTerminalChanges(agent, params) ? ['endpoint'] : []),
    ...(opts.endsNoCli && placing ? ['remote host'] : []),
    ...(opts.endsNoCli && moving ? ['project'] : []),
    // The window too: its save ended the CLI at work, which went on in a folder the agent no longer had.
    ...((settingWorktree && !moving) || removingWorktree ? ['worktree'] : []),
  ];
  if (ending.length > 0 && cliAtWork(agent)) {
    return {
      success: false,
      code: 'cli_running',
      error: opts.endsNoCli
        ? `A CLI runs in the terminal of "${agent.name || agent.id}", and a new ${ending.join(' and ')} needs a new one: `
          + 'ending it would cut what it is doing. Stop the agent with stop_agent once its work is done, then change it; '
          + 'its next start runs the new CLI. Nothing was changed.'
        : `"${agent.name || agent.id}" is at work, and a new worktree needs a new terminal, which would cut what it is doing. `
          + 'Stop the agent once its work is done, then change its worktree.',
    };
  }
  // The worktree, the one check that writes: a folder there taken as it is, or a new one made when asked for, before
  // the record changes, in the project the agent will be in.
  let worktree: SettledWorktree | undefined;
  if (settingWorktree) {
    const settled = await settleWorktree(worktreeProject, wtValue, { create: wt!.create === true });
    if ('code' in settled) {
      // The window's form has no way yet to ask for a new worktree on an agent that exists: say what it can do.
      const error = settled.code === 'worktree_missing' && !opts.endsNoCli
        ? `There is no folder named "${wtValue}" in ${worktreeProject}${path.sep}.worktrees, so nothing was set and nothing was made. `
          + 'Type the exact name of a clone or a worktree that is there. For a new worktree, create a new agent with its own worktree, '
          + 'or ask your orchestrator to make one for this agent'
        : settled.error;
      return { success: false, error, code: settled.code };
    }
    worktree = settled;
  }
  // What the running CLI was started with, as far as this edit can change it.
  const launchBefore = launchSettings(agent);
  const binaryBefore = getProvider(agent.provider).binaryName;
  const before = FIELDS.map(field => JSON.stringify(agent[field]));

  // Then the save, which nothing refuses any more.
  if (moving) {
    agent.projectPath = params.projectPath!;
    agent.pathMissing = false;
    // The old worktree belongs to the previous repository. Detach it so the
    // agent works directly in the new project (a new worktree can be set up
    // via the worktree param).
    agent.worktreePath = undefined;
    agent.branchName = undefined;
    agent.worktreeTaken = undefined;
    // BUG 4: any live PTY still has the old repo as cwd.
    killStalePty(agent);
    agent.status = 'idle';
    agent.currentTask = undefined;
  }
  if (params.skills !== undefined) {
    agent.skills = params.skills;
  }
  if (params.secondaryProjectPath !== undefined) {
    agent.secondaryProjectPath = params.secondaryProjectPath === null ? undefined : params.secondaryProjectPath;
  }
  if (params.permissionMode !== undefined) {
    agent.permissionMode = params.permissionMode;
  }
  if (params.effort !== undefined) {
    agent.effort = params.effort === null ? undefined : params.effort;
  }
  if (params.name !== undefined) {
    // Only the name: the role is the toggle's (core/agent-role.ts).
    agent.name = params.name;
  }
  if (params.character !== undefined) {
    agent.character = params.character;
  }
  // The endpoint session (its token, its model, whether it is traced) is minted with the terminal
  // (core/agent-pty.ts): a new endpoint or model needs a new terminal, as a new provider does.
  if (endpointTerminalChanges(agent, params) && agent.ptyId) {
    const stale = ptyProcesses.get(agent.ptyId);
    if (stale) {
      killPty(stale);
      ptyProcesses.delete(agent.ptyId);
    }
    agent.ptyId = undefined;
    agent.remoteLink = undefined;
    agent.ptyCwd = undefined;
    agent.status = 'idle';
    agent.currentTask = undefined;
  }
  if (params.endpointId !== undefined) agent.endpointId = params.endpointId ?? undefined;
  if (params.traces !== undefined) agent.traces = params.traces;
  if (params.model !== undefined) {
    agent.model = params.model === null ? undefined : params.model;
  }
  if (params.provider !== undefined) {
    if (params.provider !== agent.provider && agent.ptyId) {
      // The live PTY still carries the OLD provider's ANTHROPIC_* env.
      // Messages would silently route to the previous vendor. Kill it so
      // the next start/dispatch respawns with the new provider's env.
      const staleProviderPty = ptyProcesses.get(agent.ptyId);
      if (staleProviderPty) {
        killPty(staleProviderPty);
        ptyProcesses.delete(agent.ptyId);
      }
      agent.ptyId = undefined;
      agent.remoteLink = undefined;
      agent.ptyCwd = undefined;
      agent.status = 'idle';
      agent.currentTask = undefined;
    }
    if (params.provider !== agent.provider) {
      agent.cliByAgent = opts.byAgent;
      agent.cliChosenAt = opts.byAgent ? undefined : new Date().toISOString();
    }
    agent.provider = params.provider;
  }
  if (params.localModel !== undefined) {
    agent.localModel = params.localModel === null ? undefined : params.localModel;
  }
  if (params.savedPrompt !== undefined) {
    agent.savedPrompt = params.savedPrompt === null ? undefined : params.savedPrompt;
  }
  if (params.obsidianVaultPaths !== undefined) {
    agent.obsidianVaultPaths = params.obsidianVaultPaths;
  }
  let formerPlace: RemoteEnd | undefined;
  if (placing) {
    // A terminal started here, or on the former host, is not where its CLI must run now: ended, as for a new binary.
    if (agent.ptyId) {
      const stale = ptyProcesses.get(agent.ptyId);
      if (stale) {
        killPty(stale);
        ptyProcesses.delete(agent.ptyId);
      }
      agent.ptyId = undefined;
      agent.remoteLink = undefined;
      agent.ptyCwd = undefined;
      agent.status = 'idle';
      agent.currentTask = undefined;
    }
    // And its session on the former host (the Audit's M1 on #600): once the place changes, no stop reaches it there.
    const former = agent.remote;
    agent.remote = remote ?? undefined;
    if (former) formerPlace = await endRemoteSession(agent, former);
  }
  if (params.cliPath !== undefined) {
    const newCliPath = params.cliPath === null ? undefined : params.cliPath;
    if (newCliPath !== agent.cliPath && agent.ptyId) {
      // Same reasoning as a provider change: the running PTY was spawned
      // with the old binary.
      const staleCliPty = ptyProcesses.get(agent.ptyId);
      if (staleCliPty) {
        killPty(staleCliPty);
        ptyProcesses.delete(agent.ptyId);
      }
      agent.ptyId = undefined;
      agent.remoteLink = undefined;
      agent.ptyCwd = undefined;
      agent.status = 'idle';
      agent.currentTask = undefined;
    }
    agent.cliPath = newCliPath;
  }
  if (worktree || removingWorktree) {
    agent.worktreePath = worktree?.worktreePath;
    agent.branchName = worktree?.branchName;
    // A folder it took is never removed with it (core/agent-remove.ts); one Tars made is, as always.
    agent.worktreeTaken = worktree?.outcome === 'existing' ? true : undefined;
    // BUG 4: the terminal (a bare shell: a CLI at work was refused above) was spawned in the old folder. It is ended
    // so that the next start spawns in the new one; otherwise writes leak into the old folder.
    killStalePty(agent);
    if (agent.status !== 'stopped') agent.status = 'idle';
    agent.currentTask = undefined;
    // A new folder, a new conversation, whatever the CLI: a conversation stays with the folder it was had in, and
    // codex would resume its last one in the new folder.
    newConversationOnNextStart(agent.id);
  }

  // Last, once the project is settled: an orchestrator, whether the toggle
  // was just switched on or it has just moved in, is its project's only one.
  const demoted = assignRole(agent, role ?? (agent.role === 'orchestrator' ? 'orchestrator' : 'worker'), agents.values());

  // Another CLI starts a new conversation, even the first start of a run or a wake: no CLI continues another one's,
  // and the last session on record is the CLI it left's, or one the new CLI had before the agent left it. Here, for
  // the window as for update_agent: only the route kept this rule, and a move in the window resumed that session.
  if (getProvider(agent.provider).binaryName !== binaryBefore) newConversationOnNextStart(agent.id);

  agent.lastActivity = new Date().toISOString();
  saveAgents();
  // The role moved: its project's Main follows the orchestrator (core/chat-identity.ts).
  orchestratorMoved();

  // A model, an effort or another flag the CLI only reads when it starts is
  // applied by restarting it, at a moment that cuts nothing: see
  // core/agent-restart.ts. Saving it used to change the record and leave the
  // CLI running on the old value until somebody relaunched it by hand. The
  // orchestrator this one replaced goes back to work as a worker the same way.
  const changedAtLaunch = changedLaunchSettings(launchBefore, launchSettings(agent));
  const restart = changedAtLaunch.length > 0 ? restartForSettings(agent.id, changedAtLaunch) : undefined;
  for (const other of demoted) restartForSettings(other.id, ['orchestrator']);

  const changed = FIELDS.filter((field, i) => JSON.stringify(agent[field]) !== before[i]);
  return {
    success: true, agent, changed, changedAtLaunch, ...(restart ? { restart } : {}),
    ...(worktree ? { worktree } : removingWorktree ? { worktree: { outcome: 'removed' as const } } : {}),
    ...(formerPlace ? { formerPlace } : {}),
  };
}

/**
 * The model an agent moved to `provider` starts on when the move names none: an endpoint's model stays (the model is
 * the endpoint's, checked against its list by validateEndpointChoice), as does one the new CLI lists, and an agy
 * account runs; any other is dropped (null), and the new CLI starts on its own. Kept whatever it is, Claude Code's
 * `opus` would reach codex as `--model 'opus'` and fail its first turn; dropped whatever it is, as update_agent's route
 * did, a model the new CLI runs was lost, and a move between two harnesses of an endpoint was refused, the endpoint
 * listing no model "" (BAC-906 line 11).
 */
function modelAfterMove(agent: AgentStatus, provider: AgentProvider, endpointId: string | undefined): string | null {
  const model = agent.model;
  if (!model || model === 'default') return null;
  if (endpointId) return model;
  let listed: boolean;
  try {
    listed = getProvider(provider).getModels().some(m => m.id === model);
  } catch {
    listed = false;
  }
  if (!listed) return null;
  return provider === 'antigravity' && agyModelRefusal(model) ? null : model;
}

/**
 * Whether this update changes what an endpoint session was minted with: the endpoint, or its model while on one. An
 * agent's own `traces` decides nothing since the two switches (trace-gate.ts, 18/12), so it ends no terminal.
 */
function endpointTerminalChanges(agent: AgentStatus, params: AgentUpdate): boolean {
  const after = params.endpointId === undefined ? agent.endpointId : params.endpointId ?? undefined;
  if (after !== agent.endpointId) return true;
  if (!after) return false;
  return params.model !== undefined && (params.model ?? undefined) !== agent.model;
}

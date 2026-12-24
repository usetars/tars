/**
 * The engine's start, apart from the program it runs in (3.0.0, BAC-615): what main.ts did before it opened its window,
 * and the helpers both halves of the start share. Electron is not known here: what it answers is asked of host().
 *
 * In order: openEngine() as the program loads, prepareEngine() once it is ready, then the window if there is one, then
 * the rest of the start, still in main.ts. Loading this file starts nothing.
 */
import { onRelayReply, relayEnabled, relaySend, relayWasSent, tellUser } from '../services/hermes-relay';
import * as path from 'path';

// Types
import type { AppSettings, AgentStatus } from '../types';

// Constants
import { APP_SETTINGS_FILE, API_TOKEN_FILE, DATA_DIR, DATA_DIR_MOVE, DATA_DIR_REWRITTEN, KANBAN_FILE, PRIVATE_DIR, dataPath } from '../constants';
import { ipcChannels } from '../services/health/ipc-times';
import { startHealthMonitor, pageOf } from '../services/health/monitor';
import { readSamples, type Vocabulary } from '../services/health/samples';
import { APP_PAGES } from '../services/health/pages';
import { registerDiagnosticHandlers } from '../handlers/diagnostic-handlers';

// Core modules

import {
  agents,
  loadAgents,
  saveAgents,
  initAgentPty,
  handleStatusChangeNotification,
} from '../core/agent-manager';

import { recoverMoves } from '../core/project-move/move';
import { ptyProcesses, quickPtyProcesses, skillPtyProcesses, pluginPtyProcesses } from '../core/pty-manager';
import { ensureLessonsKey } from '../services/lessons-runtime';
import { migrateDefaultCorrectors } from '../services/default-correctors';
import { startErrorReports } from '../services/error-reports';

import { broadcastToAllWindows } from '../utils/broadcast';
import { readTerminals, useTestPtyMax } from '../core/pty-spawn';
import { ptyTestMax, terminalsNearFullNote } from '../core/pty-pool';
import { readFleetResources } from '../services/fleet-resources-runtime';

// Services
import { startApiServer, getApiServerState, apiServerEmitter } from '../services/api-server';
import { registerApiStateHandlers } from '../handlers/api-state-handlers';
import { getEndpointProxyState, endpointProxyEmitter } from '../services/endpoint-proxy';
import { registerEndpointProxyStateHandlers } from '../handlers/endpoint-proxy-state-handlers';
import { startOpenAIBridgeServer } from '../services/openai-bridge';
import { ensureEndpointProxy, startTracesRuntime } from '../services/traces-runtime';
import {
  initSlackBot,
  getSlackApp,
  getSlackResponseChannel,
  getSlackResponseThreadTs,
} from '../services/slack-bot';
import { initDiscordBot } from '../services/discord-bot';
import {
  getClaudeSettings,
  getClaudeStatsNow,
  getClaudeProjects,
  getClaudePlugins,
  getClaudeSkills,
  getClaudeHistory,
} from '../services/claude-service';
import { startAgentAutosave } from '../core/agent-manager';
import { getMcpOrchestratorPath } from '../services/mcp-orchestrator';

// Handlers
import type { IpcHandlerDependencies } from '../handlers/ipc-handlers';
import { noteApiPhase } from '../core/api-listening';
import { migrateOverseerOutOfAgentReach } from '../services/overseer';
import { migrateWebhookSecretOutOfAgentReach } from '../services/hermes-webhook-secret';
import { tellLeadOfQuestion, tellLeadRefused } from '../services/agent-watch';
import { oneTaskQueue } from '../core/one-task';
import { beginRun, endStep, noteSkipped, noteStep, recordHeld, startNotice, type PreviousRun } from '../services/run-state';
import { getProvider } from '../providers';
import { migrateLocalTasks, setKanbanAgentDirectory } from '../services/kanban-board';
import { hermesKanban, tellOrchestratorAsTars } from '../services/api-routes/kanban-routes';
import { startErrorTriage } from '../services/error-triage';
import { getAppSettings, loadAppSettings, onAppSettingsChange, saveAppSettings, setAppSettings, writeAppSettings } from '../services/app-settings';
import { SECRETS_FILE } from '../services/settings-secrets';
import { loadChromeSwitch } from '../services/chrome-without-asking';
import { loadLeadsSwitch, onDecision } from '../services/lead-answers';
import { setPermissionNotices } from '../services/permission-asks';
import { agentStatusEmitter } from '../services/agent-events';
import { createKeepAwake } from '../services/keep-awake';
import { sweepRunTokenFolders } from '../services/acp/run-token-file';
import { ensureSecretFileMode, narrowDataDir, closeSecretsToOtherAccounts } from '../utils/secret-file';
import { HERMES_CONNECTION_FILE, configuredHermesConnection } from '../services/hermes-config';
import { createHermesSessionWatch, setHermesSessionWatch } from '../services/hermes-session-watch';
import { probeHermes } from '../services/hermes-client';

import { emit } from './events';
import { host } from './host';

// Utils
import {
  sendNotification,
  isSuperAgent,
  ensureDataDir,
  ensureAgentInstructions,
  migrateFromClaudeManager,
} from '../utils';
import { TOOL_TOPIC } from '../services/agent-guide';
import { getAllProviders } from '../providers';

/** The computer kept awake while an agent works, per keepAwake (services/keep-awake.ts). Made by openEngine. */
let keepAwake: ReturnType<typeof createKeepAwake>;
/** Off unless the user turned them on; followed live (services/error-reports). Started by openEngine. */
let errorReports: ReturnType<typeof startErrorReports> | undefined;

/** What the program the engine runs in gives its error reports: neither exists without it. */
export interface ReportsOfTheProgram {
  /** Handed to the SDK, which would otherwise show its own error box (core/uncaught-guard.ts). */
  onFatalError: (error: Error) => void;
  /** Guards what a window sends the SDK. */
  guardRenderer: () => void;
}

/**
 * The first of the engine's calls, once, as the program loads and before it is ready: the settings, then what follows
 * them. Loading this file starts nothing: the program's own guards run before this.
 */
export function openEngine(program: ReportsOfTheProgram): ReturnType<typeof startErrorReports> {
  loadAppSettings();
  keepAwake = createKeepAwake({ blocker: host().sleepBlocker, settings: getAppSettings, agents: () => agents.values() });
  const reports = startErrorReports(() => getAppSettings().errorReportsEnabled === true, process.platform, {
    onFatalError: program.onFatalError,
    // What an agent tool error may name (2.0.4): Tars's own tools and the CLIs it runs.
    vocabulary: { tools: new Set(Object.keys(TOOL_TOPIC)), clis: new Set(getAllProviders().map(provider => provider.id)) },
    channels: ipcChannels.known(),
    guardRenderer: program.guardRenderer,
  });
  errorReports = reports;
  // Both follow the settings, whoever changes them.
  onAppSettingsChange(() => { void reports.sync(); keepAwake.sync(); });
  return reports;
}

export function startKeepAwake(): void {
  // Every status change the fleet announces, and every 30 s for a path that announces none.
  agentStatusEmitter.on('fleet-change', () => keepAwake.sync());
  setInterval(() => keepAwake.sync(), 30_000).unref?.();
  host().handle('keepAwake:state', () => keepAwake.state());
  keepAwake.sync();
}

let previousRun: PreviousRun | null = null;
let startupSafeMode = false;
const startupSkipped: string[] = [];

/** Whether this launch leaves a heavy startup step out: every one in safe mode, else those the last launch died in. */
function skipsStartupStep(name: string): boolean {
  return startupSafeMode || previousRun?.diedInSteps.includes(name) === true;
}

function markStartupStepSkipped(name: string): void {
  noteSkipped(name);
  if (!startupSkipped.includes(name)) startupSkipped.push(name);
}

/** Under DOROTHY_E2E only, never in a packaged build: a spec kills the process inside a named startup step. */
function maybeKillInStartupStep(name: string): void {
  if (process.env.DOROTHY_E2E === '1' && !host().isPackaged && process.env.DOROTHY_E2E_KILL_STEP === name) {
    process.kill(process.pid, 'SIGKILL');
  }
}

/**
 * Runs one heavy startup step in the safe-start record: skipped in safe mode or after the last launch died in it,
 * on the record while it runs (services/run-state.ts). A failure is logged, never a reason to abort the launch.
 */
export function runStartupStep(name: string, work: () => unknown): void {
  if (skipsStartupStep(name)) {
    markStartupStepSkipped(name);
    return;
  }
  noteStep(name);
  maybeKillInStartupStep(name);
  let result: unknown;
  try {
    result = work();
  } catch (err) {
    endStep(name);
    console.error(`[startup] ${name} failed:`, err);
    return;
  }
  if (result && typeof (result as PromiseLike<unknown>).then === 'function') {
    void Promise.resolve(result)
      .catch(err => console.error(`[startup] ${name} failed:`, err))
      .finally(() => endStep(name));
  } else endStep(name);
}

/** The health samples, ~/.tars, on this machine only (services/health/samples.ts). */
const HEALTH_FILE = dataPath('health-samples.jsonl');
/** Every 5 minutes; a test run may ask for a shorter period (DOROTHY_HEALTH_EVERY_MS, under DOROTHY_E2E only). */
function healthEveryMs(): number {
  const asked = Number(process.env.DOROTHY_HEALTH_EVERY_MS);
  return process.env.DOROTHY_E2E === '1' && Number.isFinite(asked) && asked >= 200 ? asked : 5 * 60_000;
}

/** How often every project's MEMORY.md is read against Claude Code's limits: 5 minutes, or a test's own (200 ms at least). */
export function memoryGuardEveryMs(): number {
  const asked = Number(process.env.DOROTHY_MEMORY_GUARD_EVERY_MS);
  return process.env.DOROTHY_E2E === '1' && Number.isFinite(asked) && asked >= 200 ? asked : 5 * 60_000;
}

// ============== Notification Handler Wrapper ==============

export function handleStatusChangeNotificationWrapper(agent: AgentStatus, newStatus: string) {
  handleStatusChangeNotification(
    agent,
    newStatus,
    getAppSettings(),
    sendNotification,
  );
}

// ============== IPC Handler Dependencies ==============

export function createIpcDependencies(): IpcHandlerDependencies {
  return {
    // State
    ptyProcesses,
    agents,
    skillPtyProcesses,
    quickPtyProcesses,
    pluginPtyProcesses,

    // Functions
    getAppSettings,
    setAppSettings,
    saveAppSettings,
    writeAppSettings,
    saveAgents,
    initAgentPty: (agent: AgentStatus) => initAgentPty(
      agent,
      handleStatusChangeNotificationWrapper,
      saveAgents
    ),
    handleStatusChangeNotification: handleStatusChangeNotificationWrapper,
    isSuperAgent,
    getMcpOrchestratorPath,
    initSlackBot: startSlackBot,
    initDiscordBot: startDiscordBot,
    getSlackApp,

    // Claude data functions. The page's stats come at once, as last computed,
    // and are computed again behind it once a minute old.
    getClaudeSettings,
    getClaudeStats: getClaudeStatsNow,
    getClaudeProjects,
    getClaudePlugins,
    getClaudeSkills,
    getClaudeHistory,
  };
}

/** A bot's own change of the settings: the channel it was last spoken to in. */
function keepBotSettings(settings: AppSettings) {
  setAppSettings(settings);
  saveAppSettings(settings);
}

/** The Slack bot on the settings as they are now. */
export function startSlackBot() {
  initSlackBot(getAppSettings, keepBotSettings);
}

/** The Discord bot, the same way. */
export function startDiscordBot() {
  initDiscordBot(getAppSettings, keepBotSettings);
}

// ============== API Server Initialization ==============

/** The local API on its port: at launch, and again on the window's Retry once it gave the port up. */
function startTarsApi() {
  startApiServer(
    getAppSettings(),
    getSlackApp,
    getSlackResponseChannel(),
    getSlackResponseThreadTs(),
    handleStatusChangeNotificationWrapper,
    sendNotification,
    (agent: AgentStatus) => initAgentPty(
      agent,
      handleStatusChangeNotificationWrapper,
      saveAgents
    ),
    getAppSettings
  );
}

export function initApiServer() {
  startTarsApi();
  // Loopback-only, always on: it is a no-op until a Venice or custom-vendor
  // agent's PTY is spawned with the bridge's URL baked into ANTHROPIC_BASE_URL.
  // See services/openai-bridge.ts for why this cannot just be another /api/*
  // route, and for the addressing scheme that lets one server serve both.
  startOpenAIBridgeServer();
  // The endpoint proxy and the trace store (services/traces-runtime.ts): loopback, the proxy binds at launch when
  // an approved endpoint exists and an install with no endpoint binds no port of it. Traces are written only for
  // the projects and agents the user opted in.
  startTracesRuntime({
    getSettings: getAppSettings,
    setSettings: setAppSettings,
    writeSettings: writeAppSettings,
    getAgent: (id) => agents.get(id),
    clientVersion: host().version,
    launchedBinary: (agent) => agent.cliPath || getProvider(agent.provider).resolveBinaryPath(getAppSettings()),
    power: host().power,
    systemVersion: () => host().systemVersion,
    locale: () => host().locale,
    packaged: host().isPackaged,
    queue: oneTaskQueue,
    emit: (channel, payload) => emit(channel, [payload], 'main'),
    startupSweep: {
      skip: skipsStartupStep('traces-sweep'),
      begin: () => { noteStep('traces-sweep'); maybeKillInStartupStep('traces-sweep'); },
      end: () => endStep('traces-sweep'),
      skipped: () => markStartupStepSkipped('traces-sweep'),
    },
  });
  ensureEndpointProxy();
  // The names the board shows, whether or not the migration below is skipped.
  setKanbanAgentDirectory(id => agents.get(id));
  runStartupStep('kanban-migrate', () => moveLocalKanbanToHermes());
  // Sentry's new errors, as parked tasks on the board of the project named in
  // Settings, told to its orchestrator. Does nothing until the token, the
  // project, error reports and Hermes are all there (services/error-triage.ts).
  startErrorTriage({
    settings: getAppSettings, hermes: hermesKanban, tell: tellOrchestratorAsTars,
    relay: { enabled: relayEnabled, send: relaySend, wasSent: relayWasSent, onReply: onRelayReply, tellUser },
    onFleetChange: listener => agentStatusEmitter.on('fleet-change', listener),
  });
}

/**
 * The agents' kanban is the Hermes board now (services/kanban-board.ts). The
 * open tasks of the old local board, which no page shows, move there once,
 * parked, on their project; ~/.tars/kanban-tasks.json stays as it is, the
 * backup. Whatever Hermes did not take is tried again at the next launch.
 */
function moveLocalKanbanToHermes(): Promise<void> {
  const hermes = hermesKanban();
  if (!hermes) return Promise.resolve();
  if ('unusable' in hermes) {
    console.warn(`[kanban] local board not moved to Hermes: ${hermes.unusable}`);
    return Promise.resolve();
  }
  return migrateLocalTasks(hermes, KANBAN_FILE, path.join(DATA_DIR, 'kanban-moved-to-hermes.json')).then(r => {
    if (r.moved || r.errors.length) {
      console.log(`[kanban] local board to Hermes: ${r.moved} moved, ${r.skipped} already there${r.errors.length ? `, ${r.errors.length} left for the next launch: ${r.errors.join('; ')}` : ''}`);
    }
  }, err => { console.warn('[kanban] local board to Hermes: not attempted:', err); });
}

/**
 * Tars's Hermes session, asked every half hour (services/hermes-session-watch.ts):
 * each check is a signed-in request, which keeps the session renewed, and finds it
 * when the gateway ended it. Only for a gateway a connection file names: none is
 * asked for a sandbox or a test home with no file. A test run may ask for a
 * shorter period (DOROTHY_HERMES_SESSION_EVERY_MS, under DOROTHY_E2E only).
 */
function hermesSessionEveryMs(): number {
  const asked = Number(process.env.DOROTHY_HERMES_SESSION_EVERY_MS);
  return process.env.DOROTHY_E2E === '1' && Number.isFinite(asked) && asked >= 200 ? asked : 30 * 60_000;
}

export function startHermesSessionWatch() {
  const watch = createHermesSessionWatch({
    check: async () => {
      const configured = configuredHermesConnection();
      if (!configured || 'unusable' in configured) return { configured: false, reachable: false, authRequired: false, signedIn: false };
      const p = await probeHermes(configured.conn);
      return { configured: true, reachable: p.reachable, authRequired: p.authRequired, signedIn: p.signedIn, version: p.version };
    },
    everyMs: hermesSessionEveryMs(),
    onChange: state => broadcastToAllWindows('hermes:session:state', state),
  });
  setHermesSessionWatch(watch);
  watch.start();
}

// ============== The start, before the window ==============

/** What the preparation read that the rest of the start needs. */
export interface PreparedEngine {
  /** How the last run ended, null when it quit cleanly. */
  previousRun: PreviousRun | null;
  /** That run's health samples, read before this run's first. */
  lastRunSamples: ReturnType<typeof readSamples>;
  /** What a health report may name. */
  healthWords: Vocabulary;
}

/**
 * The second of the engine's calls, once the program is ready and before it opens a window: the data folder, the
 * owner's switches, the agents, and what is asked of the API before it runs. Its steps are in an order that matters,
 * each said where it is.
 */
export async function prepareEngine(): Promise<PreparedEngine> {
  if (!errorReports) throw new Error('The engine is not open yet: openEngine() comes before prepareEngine()');
  // No agent's CLI starts until this Tars listens on its port (core/api-listening.ts): "stopped" lets a start through,
  // and the window and the IPC come up before initApiServer, so the API reads "starting" from here (the Audit's L3 on
  // #541).
  noteApiPhase('starting');

  // Ensure data directory exists
  ensureDataDir();

  // A project's folder being found again when the last run stopped: put back whole, before anything reads what it
  // changed (core/project-move/move.ts). The settings were read already, as the program loaded.
  const { putBack, stuck } = recoverMoves({ privateDir: PRIVATE_DIR });
  if (putBack.length) loadAppSettings();
  for (const m of putBack) console.warn(`[project-move] ${m.from} was being moved to ${m.to} when Tars stopped: all of it is back`);
  for (const m of stuck) console.error(`[project-move] ${m.from} was being moved to ${m.to}: some of it could not be put back, tried again at the next start`);

  // Narrow the credential files on installs that predate the 0600 write.
  // A `mode` passed to writeFileSync only applies at creation, so an
  // app-settings.json already sitting at 0644 would keep it forever.
  for (const secret of [APP_SETTINGS_FILE, SECRETS_FILE, HERMES_CONNECTION_FILE, API_TOKEN_FILE, HEALTH_FILE]) {
    ensureSecretFileMode(secret);
  }
  // And the directory itself with everything in it: the fleet, the board, the
  // ledger and the vault were readable by every account on the machine.
  narrowDataDir(DATA_DIR);

  // Take JeanBrasse's conversation with the super chat out of ~/.tars, which is
  // the directory every agent is handed. Here rather than on the first read of
  // it: a run in which the Chat is never opened would otherwise leave the file
  // sitting there for its whole length.
  migrateOverseerOutOfAgentReach();
  // And the Hermes webhook secret, for the same reason: through the webhook it
  // gives any agent of any project work, and ~/.tars is one `cat` away.
  migrateWebhookSecretOutOfAgentReach();
  // Windows: the modes above do nothing there; an access list does the same,
  // set in the background (it never rejects, each failure is logged).
  // The health samples too: the privacy page says they are readable by the
  // user's account only.
  void closeSecretsToOtherAccounts([APP_SETTINGS_FILE, SECRETS_FILE, HERMES_CONNECTION_FILE, API_TOKEN_FILE, HEALTH_FILE], PRIVATE_DIR);

  // Write Tars's CLAUDE.md to ~/.tars/ so all spawned agents can load it
  ensureAgentInstructions();

  // Install/update statusline script if enabled (ensures script is always up-to-date after app updates)
  // statusLineEnabled defaults to true for new users
  try {
    const { enableStatusLine, disableStatusLine } = await import('../utils/statusline');
    // Only an explicit choice acts here. This runs on every launch and is not
    // a user action: it exists to refresh the script after an update. Reading
    // an absent setting as "off" turned that refresh into a deletion in
    // another program's configuration file, once per launch, for anyone who
    // had never opened that switch.
    if (getAppSettings().statusLineEnabled === true) {
      enableStatusLine();
    } else if (getAppSettings().statusLineEnabled === false) {
      disableStatusLine();
    }
  } catch {
    // ignore statusline errors on startup
  }

  // Migrate data from ~/.claude-manager if it exists (rebrand migration)
  migrateFromClaudeManager();

  // ~/.dorothy became ~/.tars as constants loaded (core/data-dir-move.ts), and
  // the old path was rewritten where Tars wrote it: said once here.
  if (DATA_DIR_MOVE.did !== 'none' && DATA_DIR_MOVE.did !== 'already') {
    console.log(`[data-dir] ${DATA_DIR_MOVE.did}: ${DATA_DIR}${DATA_DIR_MOVE.why ? ` (${DATA_DIR_MOVE.why})` : ''}`);
  }
  if (DATA_DIR_REWRITTEN.length) console.log(`[data-dir] ~/.dorothy rewritten to ~/.tars in ${DATA_DIR_REWRITTEN.length} file(s)`);

  // An E2E spec's full pool of terminals, before any agent starts: under DOROTHY_E2E only, never in a packaged build
  // (core/pty-pool.ts ptyTestMax).
  useTestPtyMax(ptyTestMax(process.env, host().isPackaged));

  // The owner's switch, Claude in Chrome acts without asking, read once here, before any agent is loaded or launched:
  // a write to its file during the run changes nothing until the next start (services/chrome-without-asking.ts).
  loadChromeSwitch();
  // And the owner's switch, leads answer their workers' questions (BAC-906), the same way and for the same reason.
  loadLeadsSwitch();
  // A worker's question now its lead's: the lead is told to read it with its tool; refused at the delay, the lead
  // and the person are told (services/lead-answers.ts). Each decision reaches the window as it is written.
  setPermissionNotices({
    askedLead: (worker, lead) => tellLeadOfQuestion(lead.id, worker),
    expired: (worker, lead, subject, atTerminal) => {
      if (lead) tellLeadRefused(lead.id, worker, atTerminal);
      sendNotification(`${worker.name || worker.id}: ${atTerminal ? 'a question waits in its terminal' : 'a permission question refused'}`,
        atTerminal ? `Nobody answered it in time: it waits for you in the agent's terminal: ${subject.slice(0, 160)}`
          : `Nobody answered it in time, so Tars refused it: ${subject.slice(0, 160)}`, worker.id, getAppSettings());
    },
  });
  onDecision((entry) => broadcastToAllWindows('agent:permissionDecided', entry));
  // The key that signs the lessons, when one was made before (services/lessons-runtime.ts): unsealed before any
  // session is given its lessons, waited for 3 s at most, since the system's store may ask the owner first.
  await Promise.race([ensureLessonsKey(false), new Promise<void>((resolve) => { setTimeout(resolve, 3000).unref?.(); })]);
  // Load agents from disk
  loadAgents();
  // Once, at this version's first launch, the reviewers named before it become their project's correctors: here,
  // before the API server answers, so no name given over it is taken for an old one (services/default-correctors.ts).
  migrateDefaultCorrectors(agents.values());
  // Whether the last run stopped abruptly, and who was working then, read
  // before this run's record replaces it (services/run-state.ts).
  previousRun = beginRun({ appVersion: host().version });
  startupSafeMode = previousRun?.safeMode === true;
  const holdAsked = Number(process.env.DOROTHY_E2E_START_HOLD_MS);
  const holdMs = process.env.DOROTHY_E2E === '1' && !host().isPackaged && Number.isFinite(holdAsked) && holdAsked >= 200 ? holdAsked : 120_000;
  setTimeout(() => recordHeld(), holdMs).unref?.();
  // And the run token folders a delegated run or a crash left behind (services/acp/run-token-file.ts).
  runStartupStep('run-token-sweep', () => sweepRunTokenFolders());
  // A run that did not quit is reported once, at this launch, when error
  // reports are on (services/health/abrupt-end.ts): its samples are read here,
  // before this run's first, and sent once every handler is registered, below.
  const lastRunSamples = previousRun ? readSamples(HEALTH_FILE) : [];
  // What leaves names only the channels this Tars registered and the app's
  // pages: the samples file is in ~/.tars, which agents may write.
  const healthWords: Vocabulary = { channels: ipcChannels.known(), pages: APP_PAGES };
  startHealthMonitor({
    file: HEALTH_FILE,
    everyMs: healthEveryMs(),
    agents: () => ({ total: agents.size, running: [...agents.values()].filter((a) => a.status === 'running').length }),
    page: () => pageOf(host().shownPage()),
    // Each agent's whole tree, weighed on the same sample (services/health/machine.ts, 2.0.5).
    agentTerminals: () => [...agents.values()].flatMap((a) => {
      const terminal = a.ptyId ? ptyProcesses.get(a.ptyId) : undefined;
      return terminal ? [{ id: a.id, pid: terminal.pid }] : [];
    }),
    // The machine's terminals on the same sample; past 80 % of its limit the window and every project's
    // orchestrator are told, once (core/pty-pool.ts, 2.0.6: the leak that filled macOS's 511 on 28-29/10).
    terminals: readTerminals,
    onTerminalsNearFull: (pool) => {
      void readFleetResources().then((r) => broadcastToAllWindows('resources:changed', r)).catch(() => undefined);
      const note = terminalsNearFullNote(pool);
      for (const project of new Set([...agents.values()].map((a) => a.projectPath))) void tellOrchestratorAsTars(project, note);
    },
  });
  registerDiagnosticHandlers({ reports: errorReports, samplesFile: HEALTH_FILE, known: healthWords });
  // The local API's state, the process holding its port, and Retry (handlers/api-state-handlers.ts).
  registerApiStateHandlers({
    ipc: host(),
    getState: getApiServerState,
    retry: startTarsApi,
    subscribe: (listener) => { apiServerEmitter.on('state', listener); },
    send: (channel, payload) => broadcastToAllWindows(channel, payload),
  });
  // The endpoint proxy's state, so the window can warn while it retries its port or after it gave up
  // (handlers/endpoint-proxy-state-handlers.ts).
  registerEndpointProxyStateHandlers({
    ipc: host(),
    getState: getEndpointProxyState,
    subscribe: (listener) => { endpointProxyEmitter.on('state', listener); },
    send: (channel, payload) => broadcastToAllWindows(channel, payload),
  });
  // Bound how much a crash can lose: PTY-driven fields reach disk on a timer.
  startAgentAutosave();
  return { previousRun, lastRunSamples, healthWords };
}

/** What the user is told of the startup steps this launch left out, once it has started; null when it left none. */
export function startupNotice(): ReturnType<typeof startNotice> {
  return startNotice({ safeMode: startupSafeMode, shortCrashes: previousRun?.shortCrashes ?? 0, skipped: startupSkipped });
}

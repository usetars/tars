import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import ts from 'typescript';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

/**
 * The rest of the engine's start, and its end, taken out of main.ts (3.0.0, S4 of splitting it, BAC-615): startEngine()
 * once the window is open, endEngine() and closeEngine() at the quit (electron/host/engine.ts).
 *
 * Every way it can fail, written before the code (2026-12-23):
 *  1. A registration, a service or a watch of the start is lost in the move, or two change places: a button with no
 *     answer, an agent started before its account is known, a resume before the API that its hooks post to.
 *  2. The window's page asks before it is answered: something waits between the window and the last registration.
 *  3. The rest of the start runs before the preparation, or before the window; or the app's own part (its dialogs, its
 *     updates) is no longer started.
 *  4. A step of the quit is lost or moved: a watch runs on over terminals that are ending, or posts to one.
 *  5. What is only in memory is lost at the quit: the Chat's last message, what an agent did since the last save, a
 *     message handed to one. The first pass must have written them all before it first gives the event loop back, since
 *     a system that shuts down may leave it no more time than that.
 *  6. One step that throws takes the ones after it with it.
 *  7. The run is marked as ended cleanly before the rest is written, or never: the next launch then resumes nobody, or
 *     everybody.
 *  8. The quit no longer waits for the commands and the trace store; or a failure while it waits holds it for good.
 *  9. The two passes are no longer two: the API or the vault is closed while the terminals still end, the quit starts
 *     again at each click, or never goes through.
 * 10. The engine closes something of the desktop's: the tray.
 */

// Any name asked of it throws: the engine ends here with no Electron at all.
vi.mock('electron', () => ({}));

const held = vi.hoisted(() => {
  const gate = () => {
    let open = () => {};
    const promise = new Promise<void>((resolve) => { open = resolve; });
    return { promise, open: () => open() };
  };
  return { probes: gate(), traces: gate(), asked: [] as string[] };
});
vi.mock('../../../electron/core/version-probe', async (importOriginal) => ({
  ...await importOriginal<typeof import('../../../electron/core/version-probe')>(),
  endVersionProbes: () => { held.asked.push('probes'); return held.probes.promise; },
}));
vi.mock('../../../electron/services/traces-runtime', async (importOriginal) => ({
  ...await importOriginal<typeof import('../../../electron/services/traces-runtime')>(),
  flushTraces: (ms: number) => { held.asked.push(`traces ${ms}`); return held.traces.promise.then(() => { throw new Error('the store failed'); }); },
}));
vi.mock('../../../electron/services/mcp-shared', async (importOriginal) => ({
  ...await importOriginal<typeof import('../../../electron/services/mcp-shared')>(),
  stopSharedMcp: () => { held.asked.push('mcp'); throw new Error('a step that fails'); },
}));

import { AGENTS_FILE, BUS_FILE, DATA_DIR, PRIVATE_DIR } from '../../../electron/constants';
import { agents } from '../../../electron/core/agent-manager';
import { runShutdownSteps } from '../../../electron/core/shutdown';
import { closeEngine, endEngine, openEngine, prepareEngine } from '../../../electron/host/engine';
import { setHost } from '../../../electron/host/host';
import { agentInbox, INBOX_FILE, inboxJournalOf } from '../../../electron/services/agent-inbox';
import { appendMessage, projectRoomId } from '../../../electron/services/bus-store';
import { RUN_STATE_FILE } from '../../../electron/services/run-state';
import { TestHost } from '../../setup/test-host';

const ELECTRON = path.resolve(__dirname, '../../../electron');
const source = (file: string) => fs.readFileSync(path.join(ELECTRON, file), 'utf8');
const parse = (file: string) => ts.createSourceFile(file, source(file), ts.ScriptTarget.ES2022, true);
const isFunction = (node: ts.Node) => ts.isArrowFunction(node) || ts.isFunctionExpression(node) || ts.isFunctionDeclaration(node);

/** What a list of statements calls, in the order it is written, the bodies of the functions it hands over left out. */
function calls(nodes: readonly ts.Node[]): string[] {
  const out: string[] = [];
  const visit = (node: ts.Node): void => {
    if (isFunction(node)) return;
    if (ts.isCallExpression(node)) out.push(node.expression.getText());
    ts.forEachChild(node, visit);
  };
  nodes.forEach(visit);
  return out;
}

/** Whether a statement waits, at its own level. */
function waits(statement: ts.Node): boolean {
  let found = false;
  const visit = (node: ts.Node): void => {
    if (isFunction(node)) return;
    if (ts.isAwaitExpression(node)) found = true;
    ts.forEachChild(node, visit);
  };
  visit(statement);
  return found;
}

const engine = parse('host/engine.ts');
const main = parse('main.ts');
const bodyOf = (name: string) => engine.statements.find((s): s is ts.FunctionDeclaration => ts.isFunctionDeclaration(s) && s.name?.text === name)!.body!.statements;

/** The steps one of the two passes hands runShutdownSteps: each one's name and what it runs. */
function stepsOf(name: string): [string, string][] {
  const lists: [string, string][][] = [];
  const visit = (node: ts.Node): void => {
    if (ts.isCallExpression(node) && node.expression.getText() === 'runShutdownSteps' && ts.isArrayLiteralExpression(node.arguments[0])) {
      lists.push(node.arguments[0].elements.map((e) => {
        const [label, run] = (e as ts.ArrayLiteralExpression).elements;
        return [(label as ts.StringLiteral).text, run.getText()];
      }));
    }
    ts.forEachChild(node, visit);
  };
  bodyOf(name).forEach(visit);
  expect(lists, `${name} runs one list of steps`).toHaveLength(1);
  return lists[0];
}

describe('the rest of the start, in the text', () => {
  it('1: each registration, service and watch, once, in its order', () => {
    const steps = ['createIpcDependencies', 'registerIpcHandlers', 'registerMcpOrchestratorHandlers', 'registerCLIPathsHandlers', 'registerTemplateHandlers',
      'registerTeamTemplateHandlers', 'registerProjectSetupHandlers', 'registerHermesHandlers', 'registerDiscordHandlers', 'registerClaudeAccountsHandlers',
      'host().onForeground', 'setAccountEnvResolver', 'claudeAccounts.refreshAll', 'registerOverseerHandlers', 'registerBusHandlers', 'registerChatHandlers',
      'startOverseerWatch', 'initVaultDb', 'registerVaultHandlers', 'registerVaultProjectFilesHandlers', 'registerReviewHandlers', 'registerAgentQueueHandlers',
      'registerLessonsHandlers', 'setLessonNotifier', 'startLessonSummaries', 'startHermesRelay', 'startRelayRouting', 'onRelayStatus', 'startHermesSessionWatch',
      'startSlackBot', 'startDiscordBot', 'initApiServer', 'errorReports.sendHealth', 'startRestartRecovery', 'startAgentWatch', 'setMessageRecorder',
      'onAgentsLoadedLate', 'settleAgents', 'startTaskWatch', 'startStallWatch', 'startSleepWatch', 'startLoadWatch', 'startBornWatch', 'startMemoryGuard',
      'startKeepAwake', 'installSlotShims', 'startHeavySlot', 'host().handle', 'host().handle', 'startMachineAlerts', 'host().handle', 'startStatusWatch',
      'startPiSessionWatch', 'startAgyDialogWatch', 'startCodexSessionWatch', 'startScreenQuestions', 'startTmpRetention', 'setFieldProbe', 'wireDialogProbe',
      'setHeldDialogAlert', 'createOwnerAnswers', 'onDialogKeys', 'watchInterruptedTurns', 'loadCatalog', 'runStartupStep', 'setupMcpOrchestrator',
      'setupMemoryBackends', 'configureStatusHooks', 'removeLegacyHookLogs', 'startCliUpdates', 'startGithubWatch', 'startupNotice', 'sendNotification'];
    expect(calls(bodyOf('startEngine')).filter(name => steps.includes(name))).toEqual(steps);
  });

  it('1: nothing of it is left in main.ts, which starts the window\'s own part', () => {
    const left = calls(main.statements.flatMap((s) => {
      const bodies: ts.Node[] = [];
      const visit = (node: ts.Node): void => { if (ts.isBlock(node)) bodies.push(...node.statements); ts.forEachChild(node, visit); };
      visit(s);
      return bodies;
    }));
    expect([...new Set(left.filter(name => /^(register|start|init|setup|restore|watch|load|run)[A-Z]/.test(name)))].sort())
      .toEqual(['initAutoUpdater', 'initTray', 'registerDesktopRequests', 'runShutdownSteps', 'setupProtocolHandler', 'startEngine', 'watchAgentsLoad']);
  });

  it('2: nothing waits before the last registration: the page\'s first request finds its answer', () => {
    const statements = bodyOf('startEngine');
    const first = statements.findIndex(waits);
    expect(statements[first].getText()).toBe('await configureStatusHooks();');
    expect(calls(statements.slice(first)).filter(name => /^register|\.handle$/.test(name))).toEqual([]);
  });

  it('2, 3: main.ts opens the window, answers for the desktop, then starts the engine, and waits for nothing between', () => {
    let ready: ts.ArrowFunction | undefined;
    const visit = (node: ts.Node): void => {
      if (ts.isCallExpression(node) && node.expression.getText() === 'app.whenReady().then') ready = node.arguments[0] as ts.ArrowFunction;
      ts.forEachChild(node, visit);
    };
    visit(main);
    const statements = (ready!.body as ts.Block).statements;
    const order = ['prepareEngine', 'createWindow', 'registerDesktopRequests', 'startEngine', 'initAutoUpdater', 'setMainWindowGetter'];
    expect(calls(statements).filter(name => order.includes(name))).toEqual(order);
    expect(statements.filter(waits).map(s => s.getText())).toEqual(['const prepared = await prepareEngine();', 'await startEngine(prepared);']);
  });
});

describe('the quit, in the text', () => {
  it('4, 7: the first pass, whole and in its order: the writes first, the run marked last', () => {
    const steps = stepsOf('endEngine');
    expect(steps.map(([name]) => name)).toEqual(['flushBus', 'saveAgents', 'endAcpRunsOnQuit', 'endPermissionAsks', 'stopSharedMcp', 'stopAgentAutosave',
      'stopOverseerWatch', 'stopStallWatch', 'stopStatusNotifications', 'stopErrorTriage', 'stopSleepWatch', 'stopStatusWatch', 'stopBornWatch', 'stopHeavySlot',
      'stopTmpRetention', 'endUsageProbes', 'endVersionProbes', 'endAuthCommands', 'flushAgentInbox', 'flushLessons', 'endRestartRecovery']);
    // Each runs what it is named after; the agents' save is the quit's own, and the inbox names no function.
    const named = steps.filter(([name]) => !['saveAgents', 'flushAgentInbox'].includes(name));
    expect(named.filter(([name, run]) => !new RegExp(`\\b${name}\\b`).test(run))).toEqual([]);
    expect(Object.fromEntries(steps)).toMatchObject({ saveAgents: 'flushAgents', flushAgentInbox: '() => agentInbox().flush()', endRestartRecovery: '() => endRestartRecovery(recovery)' });
  });

  it('4, 9: the second pass, whole and in its order', () => {
    expect(stepsOf('closeEngine')).toEqual(['stopApiServer', 'stopAgentWatch', 'closeVaultDb', 'stopOpenAIBridgeServer', 'stopTracesRuntime'].map(name => [name, name]));
  });

  it('10: the tray is the app\'s', () => {
    expect(source('host/engine.ts').replace(/\/\*[\s\S]*?\*\/|\/\/.*/g, '')).not.toMatch(/tray/i);
  });
});

describe('main.ts\'s own part of the quit', () => {
  /** main.ts's before-quit, run as it is written, over stand-ins: main.ts itself starts the app when it is loaded. */
  function quitOf(end: () => Promise<void>) {
    const text = source('main.ts');
    const from = text.indexOf('let terminalsEnded = false;');
    const to = text.indexOf('\n});\n', text.indexOf("app.on('before-quit'"));
    expect(from).toBeGreaterThan(-1);
    expect(to).toBeGreaterThan(from);
    const did: string[] = [];
    let handler: (event: { preventDefault(): void }) => void = () => {};
    const app = { on: (_name: string, fn: typeof handler) => { handler = fn; }, quit: () => { did.push('quit'); } };
    const quiet = { log: () => {}, error: (...args: unknown[]) => { did.push(`error: ${args.map(String).join(' ')}`); } };
    new Function('app', 'endEngine', 'closeEngine', 'destroyTray', 'runShutdownSteps', 'console', ts.transpile(text.slice(from, to + 5), { target: ts.ScriptTarget.ES2022 }))(
      app, () => { did.push('end'); return end(); }, () => { did.push('close'); }, () => { did.push('tray'); throw new Error('no tray'); }, runShutdownSteps, quiet);
    return { did, ask: () => handler({ preventDefault: () => { did.push('held'); } }) };
  }

  it('9: holds the quit while the engine ends, once however often it is asked, then lets it through and closes', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    let ended = () => {};
    const { did, ask } = quitOf(() => new Promise<void>((resolve) => { ended = resolve; }));
    ask();
    // The engine's writes first, then the tray, whose failure holds nothing.
    expect(did).toEqual(['held', 'end', 'tray']);
    ask();
    await new Promise(resolve => setTimeout(resolve, 10));
    expect(did).toEqual(['held', 'end', 'tray', 'held']);
    ended();
    await vi.waitFor(() => expect(did.at(-1)).toBe('quit'));
    ask();
    expect(did).toEqual(['held', 'end', 'tray', 'held', 'quit', 'close']);
    vi.restoreAllMocks();
  });

  it('8: goes through when the engine\'s end fails, and says why', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const { did, ask } = quitOf(() => Promise.reject(new Error('it broke')));
    ask();
    await vi.waitFor(() => expect(did.at(-1)).toBe('quit'));
    expect(did.filter(d => d.startsWith('error:'))).toEqual([expect.stringContaining('it broke')]);
    vi.restoreAllMocks();
  });
});

describe('the end, with no window and no Electron', () => {
  const project = fs.mkdtempSync(path.join(os.tmpdir(), 'tars-engine-end-project-'));
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'tars-engine-end-host-'));
  const read = (file: string) => (fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : '');
  /** What is on the disk as endEngine() first gives the event loop back, and how the quit stood at each moment after. */
  let atOnce: { bus: string; agents: string; inbox: string; journal: boolean; run: { cleanExit?: boolean } };
  let before: { bus: string; agents: string; inbox: string; run: { cleanExit?: boolean } };
  const stood: [string, boolean][] = [];

  beforeAll(async () => {
    for (const method of ['log', 'warn', 'error'] as const) vi.spyOn(console, method).mockImplementation(() => {});
    setHost(new TestHost(root, { version: '3.0.0' }));
    fs.mkdirSync(DATA_DIR, { recursive: true });
    fs.mkdirSync(PRIVATE_DIR, { recursive: true });
    fs.writeFileSync(AGENTS_FILE, JSON.stringify({ version: 4, agents: [{
      id: 'a1', name: 'Ada', projectPath: project, status: 'idle', provider: 'claude', skills: [], output: [], lastActivity: new Date().toISOString(),
    }] }));
    openEngine({ onFatalError: () => {}, guardRenderer: () => {} });
    await prepareEngine();

    // All of it in one run of the event loop, as a click on Quit in the middle of a turn: nothing has been saved yet.
    agents.get('a1')!.currentTask = 'the work in hand at the quit';
    agentInbox().add('a1', { sender: { kind: 'tars' }, header: 'From Tars', text: 'the message handed over at the quit' });
    appendMessage({ roomId: projectRoomId(project), authorKind: 'human', authorId: 'human', authorName: 'User', text: 'the last message of the Chat' });
    const now = () => ({ bus: read(BUS_FILE), agents: read(AGENTS_FILE), inbox: read(INBOX_FILE()), run: JSON.parse(read(RUN_STATE_FILE)) as { cleanExit?: boolean } });
    before = now();
    let done = false;
    const ended = endEngine().then(() => { done = true; });
    atOnce = { ...now(), journal: fs.existsSync(inboxJournalOf(INBOX_FILE())) };

    const settle = () => new Promise(resolve => setTimeout(resolve, 50));
    await settle();
    stood.push([held.asked.join(', '), done]);
    held.probes.open();
    await vi.waitFor(() => expect(held.asked).toContain('traces 3000'));
    await settle();
    stood.push([held.asked.join(', '), done]);
    held.traces.open();
    await ended;
    stood.push([held.asked.join(', '), done]);
  }, 60_000);

  afterAll(() => {
    closeEngine();
    vi.restoreAllMocks();
    fs.rmSync(project, { recursive: true, force: true });
    fs.rmSync(root, { recursive: true, force: true });
  });

  it('5: what was only in memory is on the disk before the quit first waits', () => {
    // The witness: none of it was there.
    expect(before.bus).not.toContain('the last message of the Chat');
    expect(before.agents).not.toContain('the work in hand at the quit');
    expect(before.inbox).not.toContain('the message handed over at the quit');
    expect(atOnce.bus).toContain('the last message of the Chat');
    expect(atOnce.agents).toContain('the work in hand at the quit');
    expect(atOnce.inbox).toContain('the message handed over at the quit');
    expect(atOnce.journal, 'the inbox\'s journal is folded into its file').toBe(false);
  });

  it('6, 7: the run is marked as ended cleanly, though a step before it threw', () => {
    expect(held.asked).toContain('mcp');
    expect(before.run.cleanExit).toBe(false);
    expect(atOnce.run.cleanExit).toBe(true);
  });

  it('8: it waits for the commands, then for the trace store, and a store that fails does not hold it', () => {
    expect(stood).toEqual([['mcp, probes', false], ['mcp, probes, traces 3000', false], ['mcp, probes, traces 3000', true]]);
  });
});

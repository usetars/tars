import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import ts from 'typescript';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

/**
 * The engine's half of the start, taken out of main.ts (3.0.0, S3 of splitting it, BAC-615): openEngine() as the
 * program loads, prepareEngine() once it is ready and before it opens a window (electron/host/engine.ts).
 *
 * Every way it can fail, written before the code (2026-12-23):
 *  1. A step is lost in the move, or two change places: agents loaded before the owner's switches are read, the
 *     correctors bound before the fleet is there, the last run's samples read after this run's first.
 *  2. The window opens, or a request is answered, before the engine is prepared; or main.ts prepares it before the
 *     single instance is claimed, and a second launch writes in the first one's folder.
 *  3. Loading the file starts something: the program's guards (sandbox, compile cache, uncaught errors) would come after.
 *  4. The preparation asks Electron, or a window, for something: it could not run without one.
 *  5. Prepared before it is open, it goes on with settings nobody read, and writes.
 *  6. The two halves no longer share what the first one read: a startup step the last launch died in runs again, or the
 *     user is not told of it, or the rest of the start does not get the last run and its samples.
 *  7. A setting changed after the start is no longer followed: the computer sleeps while told not to, the error reports
 *     stay off, or the program's own guards never reach them.
 *  8. An answer of this half is lost or given twice.
 */

// Any name asked of it throws: the engine runs here with no Electron at all.
vi.mock('electron', () => ({}));

import { AGENTS_FILE, DATA_DIR, PRIVATE_DIR, dataPath } from '../../../electron/constants';
import { agents } from '../../../electron/core/agent-manager';
import { openEngine, prepareEngine, runStartupStep, startKeepAwake, startupNotice, type PreparedEngine } from '../../../electron/host/engine';
import { setHost } from '../../../electron/host/host';
import { getAppSettings, setAppSettings } from '../../../electron/services/app-settings';
import { RUN_STATE_FILE } from '../../../electron/services/run-state';
import { TestHost } from '../../setup/test-host';

const ELECTRON = path.resolve(__dirname, '../../../electron');
const parse = (file: string) => ts.createSourceFile(file, fs.readFileSync(path.join(ELECTRON, file), 'utf8'), ts.ScriptTarget.ES2022, true);

/** What a list of statements calls, in the order it is written, the bodies of the functions it hands over left out. */
function calls(nodes: readonly ts.Node[]): string[] {
  const out: string[] = [];
  const visit = (node: ts.Node): void => {
    if (ts.isArrowFunction(node) || ts.isFunctionExpression(node) || ts.isFunctionDeclaration(node)) return;
    if (ts.isCallExpression(node)) out.push(node.expression.getText());
    ts.forEachChild(node, visit);
  };
  nodes.forEach(visit);
  return out;
}

describe('the order, in the text', () => {
  const engine = parse('host/engine.ts');
  const main = parse('main.ts');

  it('1: each step before the window, once, in its order', () => {
    const steps = ['noteApiPhase', 'ensureDataDir', 'ensureSecretFileMode', 'narrowDataDir', 'migrateOverseerOutOfAgentReach',
      'migrateWebhookSecretOutOfAgentReach', 'closeSecretsToOtherAccounts', 'ensureAgentInstructions', 'enableStatusLine', 'disableStatusLine',
      'migrateFromClaudeManager', 'useTestPtyMax', 'loadChromeSwitch', 'loadLeadsSwitch', 'setPermissionNotices', 'onDecision', 'ensureLessonsKey',
      'loadAgents', 'migrateDefaultCorrectors', 'beginRun', 'runStartupStep', 'readSamples', 'startHealthMonitor', 'registerDiagnosticHandlers',
      'registerApiStateHandlers', 'registerEndpointProxyStateHandlers', 'startAgentAutosave'];
    const prepare = engine.statements.find((s): s is ts.FunctionDeclaration => ts.isFunctionDeclaration(s) && s.name?.text === 'prepareEngine')!;
    expect(calls(prepare.body!.statements).filter(name => steps.includes(name))).toEqual(steps);
  });

  it('2: main.ts opens it as it loads, before the single instance is claimed, and prepares it before the window', () => {
    const loading = calls(main.statements);
    expect(loading.filter(name => name === 'openEngine')).toHaveLength(1);
    for (const before of ['showEngineEvents', 'setMainWindow']) expect(loading.indexOf(before), before).toBeLessThan(loading.indexOf('openEngine'));
    expect(loading.indexOf('setMainWindow')).toBeGreaterThan(-1);
    expect(loading.indexOf('openEngine')).toBeLessThan(loading.indexOf('claimSingleInstance'));

    let ready: ts.ArrowFunction | undefined;
    const visit = (node: ts.Node): void => {
      if (ts.isCallExpression(node) && node.expression.getText() === 'app.whenReady().then') ready = node.arguments[0] as ts.ArrowFunction;
      ts.forEachChild(node, visit);
    };
    visit(main);
    const statements = (ready!.body as ts.Block).statements;
    expect(statements[0].getText()).toBe('if (!isPrimaryInstance) return;');
    expect(calls(statements).filter(name => name !== 'console.log')[0]).toBe('prepareEngine');
    expect(statements.filter(s => /\bprepareEngine\(/.test(s.getText())).map(s => /= await prepareEngine\(\);$/.test(s.getText()))).toEqual([true]);
    expect(calls(statements)).toContain('createWindow');
  });

  it('3: loading it starts nothing: it declares, and calls no more than a path', () => {
    const others = engine.statements.filter(s => !(ts.isImportDeclaration(s) || ts.isFunctionDeclaration(s) || ts.isInterfaceDeclaration(s) || ts.isVariableStatement(s)));
    expect(others.map(s => s.getText())).toEqual([]);
    expect(calls(engine.statements.filter(ts.isVariableStatement))).toEqual(['dataPath']);
  });
});

describe('the start, with no window and no Electron', () => {
  const now = Date.now();
  const lastSample = { at: now - 60_000, heapUsedMb: 10, heapTotalMb: 20, rssMb: 30, loopP50Ms: 1, loopP95Ms: 2, slowest: [], agents: 1, running: 1, page: '/usage' };
  const project = fs.mkdtempSync(path.join(os.tmpdir(), 'tars-engine-project-'));
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'tars-engine-host-'));
  const blocked: string[] = [];
  const sdk = { asked: 0, options: undefined as undefined | { onFatalError?: unknown } };
  const program = { onFatalError: vi.fn(), guardRenderer: vi.fn() };
  const host = Object.assign(new TestHost(root, { version: '3.0.0' }), {
    sleepBlocker: { start: (type: string) => { blocked.push(type); return 1; }, stop: () => {}, isStarted: () => true },
    errorReportsSdk: async () => {
      sdk.asked++;
      const nothing = () => ({});
      return {
        init: (options: { onFatalError?: unknown }) => { sdk.options = options; },
        captureException: () => '', captureEvent: () => '', flush: async () => true,
        onUncaughtExceptionIntegration: nothing, onUnhandledRejectionIntegration: nothing, linkedErrorsIntegration: nothing,
        IPCMode: { Classic: 1 }, makeElectronTransport: nothing,
      };
    },
  });
  let early: unknown;
  let wroteEarly: boolean;
  let prepared: PreparedEngine;

  beforeAll(async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    vi.spyOn(console, 'log').mockImplementation(() => {});
    setHost(host as never);
    early = await prepareEngine().catch((err: unknown) => err);
    wroteEarly = fs.existsSync(RUN_STATE_FILE) || agents.size > 0 || host.answers.size > 0;

    fs.mkdirSync(DATA_DIR, { recursive: true });
    fs.mkdirSync(PRIVATE_DIR, { recursive: true });
    fs.writeFileSync(AGENTS_FILE, JSON.stringify({ version: 4, agents: [{
      id: 'a1', name: 'Ada', projectPath: project, status: 'idle', provider: 'claude', skills: [], output: [], lastActivity: new Date(now).toISOString(),
    }] }));
    // A launch that died while it cleaned up the traces, a second ago.
    fs.writeFileSync(RUN_STATE_FILE, JSON.stringify({
      version: 1, appVersion: '2.9.9', pid: 0, startedAt: now - 5_000, lastWriteAt: now - 1_000, cleanExit: false,
      resumed: [], working: [{ agentId: 'a1', status: 'running' }], shortCrashes: 0, safeMode: false, steps: ['traces-sweep'], skippedSteps: [],
    }));
    fs.writeFileSync(dataPath('health-samples.jsonl'), `${JSON.stringify(lastSample)}\n`);
    openEngine(program);
    prepared = await prepareEngine();
  }, 60_000);

  afterAll(() => {
    vi.restoreAllMocks();
    fs.rmSync(project, { recursive: true, force: true });
    fs.rmSync(root, { recursive: true, force: true });
  });

  it('5: prepared before it is open, it refuses and does nothing', () => {
    expect(String(early)).toMatch(/not open/);
    expect(wroteEarly).toBe(false);
  });

  it('1, 4: it prepares: the agents are loaded, and this run is open on the record', () => {
    expect([...agents.keys()]).toEqual(['a1']);
    expect(JSON.parse(fs.readFileSync(RUN_STATE_FILE, 'utf8'))).toMatchObject({ appVersion: '3.0.0', cleanExit: false, pid: process.pid });
  });

  it('6: it hands on the last run, and that run\'s samples', () => {
    expect(prepared.previousRun).toMatchObject({ version: '2.9.9', diedInSteps: ['traces-sweep'], working: [{ agentId: 'a1', status: 'running' }] });
    expect(prepared.lastRunSamples).toEqual([lastSample]);
    expect(prepared.healthWords.pages.has('/usage')).toBe(true);
  });

  it('6: the step the last launch died in stays off for the rest of the start, the others run, and the user is told', () => {
    expect(startupNotice()).toBeNull();
    const died = vi.fn();
    const other = vi.fn();
    runStartupStep('traces-sweep', died);
    runStartupStep('claude-stats', other);
    expect(died).not.toHaveBeenCalled();
    expect(other).toHaveBeenCalledTimes(1);
    expect(startupNotice()).toMatchObject({ title: 'Tars: startup step skipped', body: expect.stringContaining('cleaned up old traces') });
    expect(JSON.parse(fs.readFileSync(RUN_STATE_FILE, 'utf8')).skippedSteps).toEqual(['traces-sweep']);
  });

  it('8: each answer of this half, once; the keep-awake\'s comes with the rest of the start', () => {
    const half = ['diagnostic:send', 'endpointProxy:state', 'errorReports:last', 'localApi:retry', 'localApi:state'];
    expect([...host.answers.keys()].sort()).toEqual(half);
    startKeepAwake();
    expect([...host.answers.keys()].sort()).toEqual([...half, 'keepAwake:state'].sort());
  });

  it('7: a setting changed later is followed: the computer kept awake, the reports turned on with the program\'s guards', async () => {
    expect(blocked).toEqual([]);
    expect(sdk.asked).toBe(0);
    setAppSettings({ ...getAppSettings(), keepAwake: 'always', errorReportsEnabled: true });
    expect(blocked).toEqual(['prevent-app-suspension']);
    // No error reports on Windows (platform/error-reports.ts).
    if (process.platform === 'win32') return;
    await vi.waitFor(() => expect(program.guardRenderer).toHaveBeenCalledTimes(1));
    expect(sdk.asked).toBe(1);
    expect(sdk.options?.onFatalError).toBe(program.onFatalError);
  });
});

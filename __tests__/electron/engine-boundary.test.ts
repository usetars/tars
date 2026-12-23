import * as fs from 'node:fs';
import * as path from 'node:path';
import ts from 'typescript';
import { describe, expect, it } from 'vitest';

/**
 * The engine does not know Electron (3.0.0, E1): what runs the agents reaches the app it is in through
 * electron/host/host.ts alone, so that the same code can run without a window.
 *
 * Every file under electron/ is the engine's unless WINDOW_SIDE names it. What can go wrong, written before the code:
 *  1. An engine file reaches Electron: an import, a type import, `export from`, `require`, `import()`, or
 *     `import('electron').X` in a type. electron-updater and @sentry/electron load Electron too.
 *  2. An engine file reaches it through a file of the window's.
 *  3. A new file imports Electron and nobody notices, because no walk starts from it: every file is read.
 *  4. A file still to move takes one more thing from Electron while it waits (ipc-handlers.ts reading `app` again):
 *     STILL_TO_MOVE holds names, not only files.
 *  5. A file has moved and stays on the list, which would let it go back: the list must match what is found.
 *  6. The list grows: STILL_TO_MOVE_AT_MOST only goes down.
 *  7. An engine file reads Electron without importing it: `process.resourcesPath`, ELECTRON_RUN_AS_NODE.
 *  8. The reader itself misses one of the forms above, or takes a comment or a text for one: the last tests give it
 *     each of them.
 */

const ROOT = path.resolve(__dirname, '../../electron');

/** The window's side: the only files that may import Electron. */
const WINDOW_SIDE = new Set([
  'main.ts',
  'preload.ts',
  'uncaught.ts',
  'host/electron-host.ts',
  'host/install.ts',
  'core/agents-load-notice.ts',
  'core/compile-cache.ts',
  'core/desktop-lifecycle.ts',
  'core/devtools-policy.ts',
  'core/edit-context-menu.ts',
  'core/packaged-guard.ts',
  'core/sandbox-guard.ts',
  'core/tray-manager.ts',
  'core/tray-panel-manager.ts',
  'core/window-manager.ts',
  'core/window-permissions.ts',
  'services/error-reports/window-bridge.ts',
  'services/update-checker.ts',
]);

/**
 * Engine files not moved yet, with what each still takes. E1b takes the events and the notifications (BrowserWindow,
 * Notification, getMainWindow); E1c the rest. Never add to it: a new need goes through the host.
 */
const STILL_TO_MOVE: Record<string, string[]> = {
  'core/agent-manager.ts': ['BrowserWindow', 'Notification'],
  'core/agent-remove.ts': ['Notification'],
  'core/installer-pty.ts': ['BrowserWindow'],
  'core/pty-manager.ts': ['BrowserWindow'],
  'handlers/agent-queue-handlers.ts': ['ipcMain'],
  'handlers/bus-handlers.ts': ['ipcMain'],
  'handlers/chat-handlers.ts': ['ipcMain'],
  'handlers/claude-accounts-handlers.ts': ['ipcMain', 'shell'],
  'handlers/cli-paths-handlers.ts': ['ipcMain'],
  'handlers/desktop-shell-handlers.ts': ['BrowserWindow', 'ipcMain'],
  'handlers/diagnostic-handlers.ts': ['ipcMain'],
  'handlers/discord-handlers.ts': ['ipcMain'],
  'handlers/first-run-handlers.ts': ['ipcMain'],
  'handlers/github-handlers.ts': ['ipcMain'],
  'handlers/gws-handlers.ts': ['ipcMain'],
  'handlers/hermes-handlers.ts': ['ipcMain'],
  'handlers/ipc-handlers.ts': ['dialog', 'import(electron)', 'ipcMain', 'services/update-checker.ts'],
  'handlers/lessons-handlers.ts': ['ipcMain'],
  'handlers/load-handlers.ts': ['BrowserWindow', 'IpcMainInvokeEvent', 'ipcMain'],
  'handlers/mcp-config-handlers.ts': ['ipcMain'],
  'handlers/memory-handlers.ts': ['ipcMain'],
  'handlers/obsidian-handlers.ts': ['ipcMain'],
  'handlers/overseer-handlers.ts': ['core/window-manager.ts', 'dialog', 'ipcMain'],
  'handlers/project-setup-handlers.ts': ['ipcMain'],
  'handlers/review-handlers.ts': ['ipcMain'],
  'handlers/team-template-handlers.ts': ['ipcMain'],
  'handlers/template-handlers.ts': ['ipcMain'],
  'handlers/traces-handlers.ts': ['BrowserWindow', 'dialog', 'ipcMain'],
  'handlers/vault-handlers.ts': ['BrowserWindow', 'ipcMain'],
  'handlers/vault-project-files-handlers.ts': ['ipcMain', 'shell'],
  'services/api-routes/types.ts': ['BrowserWindow'],
  'services/api-server.ts': ['BrowserWindow'],
  'services/discord-bot.ts': ['core/window-manager.ts'],
  // Sentry's SDK for Electron, loaded only when the reports are on.
  'services/error-reports/index.ts': ['import(@sentry/electron/main)'],
  'services/mcp-orchestrator.ts': ['ipcMain'],
  'services/secret-handoff.ts': ['BrowserWindow', 'MessageBoxOptions', 'clipboard', 'dialog'],
  'services/slack-bot.ts': ['core/window-manager.ts'],
  'utils/broadcast.ts': ['BrowserWindow'],
  'utils/external-url.ts': ['shell'],
  'utils/index.ts': ['BrowserWindow', 'Notification'],
};

/** How many names STILL_TO_MOVE holds. Lower it with the list; never raise it. */
const STILL_TO_MOVE_AT_MOST = 58;

/**
 * The one engine file whose text may name ELECTRON_RUN_AS_NODE: the two shims it writes set the variable for whatever
 * Node runs them, where a plain Node ignores it.
 */
const RUN_AS_NODE_TEXT = new Set(['services/heavy-slot-cli.ts']);

const ELECTRON = /^(electron(\/.*)?|electron-updater|@sentry\/electron(\/.*)?)$/;

interface Reading {
  /** Each module the file names, with the names it takes from it. */
  modules: { from: string; names: string[] }[];
  resourcesPath: boolean;
  runAsNode: boolean;
}

function read(text: string, name = 'file.ts'): Reading {
  const out: Reading = { modules: [], resourcesPath: false, runAsNode: false };
  const literal = (node: ts.Node | undefined) => (node && ts.isStringLiteralLike(node) ? node.text : undefined);
  const visit = (node: ts.Node): void => {
    if (ts.isImportDeclaration(node)) {
      const from = literal(node.moduleSpecifier)!;
      const clause = node.importClause;
      const bound = clause?.namedBindings;
      const names = [
        ...(clause?.name ? ['default'] : []),
        ...(bound && ts.isNamespaceImport(bound) ? ['*'] : []),
        ...(bound && ts.isNamedImports(bound) ? bound.elements.map(e => (e.propertyName ?? e.name).text) : []),
      ];
      out.modules.push({ from, names: names.length ? names : ['*'] });
    } else if (ts.isExportDeclaration(node) && node.moduleSpecifier) {
      out.modules.push({ from: literal(node.moduleSpecifier)!, names: ['*'] });
    } else if (ts.isImportEqualsDeclaration(node) && ts.isExternalModuleReference(node.moduleReference)) {
      const from = literal(node.moduleReference.expression);
      if (from) out.modules.push({ from, names: ['*'] });
    } else if (ts.isCallExpression(node)) {
      const called = node.expression;
      const loads = called.kind === ts.SyntaxKind.ImportKeyword
        || (ts.isIdentifier(called) && called.text === 'require')
        || (ts.isPropertyAccessExpression(called) && called.name.text === 'require');
      const from = literal(node.arguments[0]);
      if (loads && from) out.modules.push({ from, names: [`import(${from})`] });
    } else if (ts.isImportTypeNode(node) && ts.isLiteralTypeNode(node.argument)) {
      const from = literal(node.argument.literal);
      if (from) out.modules.push({ from, names: [`import(${from})`] });
    }
    if ((ts.isIdentifier(node) || ts.isStringLiteralLike(node)) && node.text === 'resourcesPath'
      && (ts.isPropertyAccessExpression(node.parent) || ts.isElementAccessExpression(node.parent))
      && node.parent.expression.getText().includes('process')) out.resourcesPath = true;
    if ((ts.isIdentifier(node) || ts.isStringLiteralLike(node) || ts.isTemplateHead(node) || ts.isTemplateMiddle(node) || ts.isTemplateTail(node))
      && node.text.includes('ELECTRON_RUN_AS_NODE')) out.runAsNode = true;
    ts.forEachChild(node, visit);
  };
  visit(ts.createSourceFile(name, text, ts.ScriptTarget.Latest, true));
  return out;
}

/** Every source under electron/, by its path from there with forward slashes. */
function sources(dir = ROOT): string[] {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) return ['dist', 'node_modules', '__mocks__'].includes(entry.name) ? [] : sources(full);
    return /\.ts$/.test(entry.name) && !entry.name.endsWith('.d.ts') ? [path.relative(ROOT, full).split(path.sep).join('/')] : [];
  });
}

const files = sources();
const readings = new Map(files.map(f => [f, read(fs.readFileSync(path.join(ROOT, f), 'utf8'), f)]));

/** The file under electron/ a relative import names, or undefined. */
function targetOf(file: string, from: string): string | undefined {
  if (!from.startsWith('.')) return undefined;
  const base = path.posix.join(path.posix.dirname(file), from);
  return [`${base}.ts`, `${base}/index.ts`, base].find(f => readings.has(f));
}

/** What an engine file takes from Electron, directly or from a file of the window's. */
function taken(file: string): string[] {
  const names = readings.get(file)!.modules.flatMap(({ from, names: imported }) => {
    if (ELECTRON.test(from)) return imported;
    const target = targetOf(file, from);
    return target && WINDOW_SIDE.has(target) ? [target] : [];
  });
  return [...new Set(names)].sort();
}

const engine = files.filter(f => !WINDOW_SIDE.has(f));

describe('the engine does not import Electron', () => {
  it('1, 2, 3, 4, 5: only the files still to move do, and each takes exactly what the list says', () => {
    const found = Object.fromEntries(engine.map(f => [f, taken(f)] as const).filter(([, names]) => names.length));
    const listed = Object.fromEntries(Object.entries(STILL_TO_MOVE).map(([f, names]) => [f, [...names].sort()]));
    expect(found).toEqual(listed);
  });

  it('6: the list only gets shorter', () => {
    expect(Object.values(STILL_TO_MOVE).flat().length).toBeLessThanOrEqual(STILL_TO_MOVE_AT_MOST);
  });

  it('7: no engine file reads process.resourcesPath, or runs the app as Node by itself', () => {
    expect(engine.filter(f => readings.get(f)!.resourcesPath)).toEqual([]);
    expect(engine.filter(f => readings.get(f)!.runAsNode && !RUN_AS_NODE_TEXT.has(f))).toEqual([]);
  });

  it('3: the window side names files that exist, and the scan read the engine', () => {
    expect([...WINDOW_SIDE].filter(f => !readings.has(f))).toEqual([]);
    expect(engine).toEqual(expect.arrayContaining(['core/agent-manager.ts', 'services/api-server.ts', 'host/host.ts', 'host/engine-host.ts']));
  });
});

describe('8: the reader', () => {
  const electronOf = (text: string) => read(text).modules.filter(m => ELECTRON.test(m.from)).flatMap(m => m.names);

  it.each([
    ["import { app, type BrowserWindow as W } from 'electron';", ['app', 'BrowserWindow']],
    ["import type { Session } from 'electron';", ['Session']],
    ["import * as electron from 'electron';", ['*']],
    ["import electron from 'electron';", ['default']],
    ["import 'electron';", ['*']],
    ["import { app } from 'electron/main';", ['app']],
    ["export { app } from 'electron';", ['*']],
    ["import electron = require('electron');", ['*']],
    ["const { app } = require('electron');", ['import(electron)']],
    ["const { app } = module.require('electron');", ['import(electron)']],
    ["const { app } = await import('electron');", ['import(electron)']],
    ["let w: import('electron').BrowserWindow;", ['import(electron)']],
    ["import { autoUpdater } from 'electron-updater';", ['autoUpdater']],
    ["await import('@sentry/electron/main');", ['import(@sentry/electron/main)']],
  ])('sees %s', (text, names) => {
    expect(electronOf(text)).toEqual(names);
  });

  it('takes no comment and no text for an import', () => {
    expect(electronOf("// import { app } from 'electron';\n/** require('electron') */\nconst s = \"import('electron')\";")).toEqual([]);
  });

  it('sees process.resourcesPath and ELECTRON_RUN_AS_NODE, and not a parameter of the same name', () => {
    expect(read('const p = process.resourcesPath;').resourcesPath).toBe(true);
    expect(read("const p = process['resourcesPath'];").resourcesPath).toBe(true);
    expect(read('const p = (process as NodeJS.Process).resourcesPath;').resourcesPath).toBe(true);
    expect(read('const f = (resourcesPath: string, deps: D) => deps.resourcesPath + resourcesPath;').resourcesPath).toBe(false);
    expect(read("const env = { ELECTRON_RUN_AS_NODE: '1' };").runAsNode).toBe(true);
    expect(read('const line = `ELECTRON_RUN_AS_NODE=1 ${app}`;').runAsNode).toBe(true);
    expect(read('// ELECTRON_RUN_AS_NODE\nconst a = 1;').runAsNode).toBe(false);
  });
});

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
 *  4. The window's side grows without anyone deciding it: how many files it holds is written here too.
 *  5. The window's list names a file that is gone, or one that takes nothing from Electron and so is the engine's.
 *  6. An engine file names one of Electron's types through the global `Electron` namespace, with no import to show.
 *  7. An engine file reads Electron without importing it: `process.resourcesPath`, ELECTRON_RUN_AS_NODE.
 *  8. An engine file sends to a window it was handed, with no import to show for it: what happens is announced through
 *     host/events.ts, which every client hears, and never sent to one window.
 *  9. A file is not read for its extension: a `.js`, a `.cjs`, a `.tsx` of the engine's (the Audit, 2026-12-23).
 * 10. A module is named by something worked out as the app runs, which no reading can follow: `require(name)`,
 *     `import(name)`, or a `require` made by `createRequire`. The engine has none, and a new one is refused here.
 * 11. The reader itself misses one of the forms above, or takes a comment or a text for one: the last tests give it
 *     each of them.
 *
 * What this does not cover, and what does. Code made from a text (`eval`, `new Function`), a native module, or a
 * package of node_modules that loads Electron by itself: host/engine-start.test.ts runs the engine's half of the start
 * over an Electron that refuses every name, and only what that start reaches is proven there. And what Electron adds to
 * `process` other than resourcesPath (`process.getSystemVersion`, `process.versions.electron`): a plain Node has none
 * of it, so each use has its answer for when it is absent.
 */

const ROOT = path.resolve(__dirname, '../../electron');

/** The window's side: the only files that may import Electron. eslint.config.mjs reads the same list. */
const WINDOW_SIDE = new Set(JSON.parse(fs.readFileSync(path.join(ROOT, 'host/window-side.json'), 'utf8')) as string[]);

/**
 * The two engine files whose text may name ELECTRON_RUN_AS_NODE. The shims heavy-slot-cli.ts writes set the variable
 * for whatever Node runs them, where a plain Node ignores it; and what they run takes it off again before it starts the
 * user's command.
 */
const RUN_AS_NODE_TEXT = new Set(['services/heavy-slot-cli.ts', 'resources/tars-slot.cjs']);

/**
 * The one exception, named in eslint.config.mjs too, and removed once BAC-990 is in: the vault's routes still send
 * through the window's shape their context has, which api-server.ts turns into emit.
 */
const SENDS_TO_A_WINDOW = ['services/api-routes/vault-routes.ts'];

const ELECTRON = /^(electron(\/.*)?|electron-updater|@sentry\/electron(\/.*)?)$/;

interface Reading {
  /** Each module the file names, with the names it takes from it. */
  modules: { from: string; names: string[] }[];
  resourcesPath: boolean;
  runAsNode: boolean;
  /** A module named by anything but a text written there: what it loads cannot be read. */
  computed: boolean;
  /** `x.webContents.send(…)`, or a request's `event.sender.send(…)`. */
  sendsToWindow: boolean;
}

function read(text: string, name = 'file.ts'): Reading {
  const out: Reading = { modules: [], resourcesPath: false, runAsNode: false, computed: false, sendsToWindow: false };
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
        || (ts.isPropertyAccessExpression(called) && called.name.text === 'require')
        || (ts.isPropertyAccessExpression(called) && called.name.text === 'resolve' && called.expression.getText() === 'require');
      const from = literal(node.arguments[0]);
      if ((loads && from === undefined) || /(^|\.)createRequire$/.test(called.getText())) out.computed = true;
      if (loads && from) out.modules.push({ from, names: [`import(${from})`] });
    } else if (ts.isQualifiedName(node) && ts.isIdentifier(node.left) && node.left.text === 'Electron') {
      out.modules.push({ from: 'electron', names: [`Electron.${node.right.text}`] });
    } else if (ts.isImportTypeNode(node) && ts.isLiteralTypeNode(node.argument)) {
      const from = literal(node.argument.literal);
      if (from) out.modules.push({ from, names: [`import(${from})`] });
    }
    if (ts.isPropertyAccessExpression(node) && node.name.text === 'send' && ts.isPropertyAccessExpression(node.expression)
      && ['webContents', 'sender'].includes(node.expression.name.text)) out.sendsToWindow = true;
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

const SOURCE = /\.[cm]?[jt]sx?$/;

/** Every source under electron/, by its path from there with forward slashes. */
function sources(dir = ROOT): string[] {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) return ['dist', 'node_modules', '__mocks__'].includes(entry.name) ? [] : sources(full);
    return SOURCE.test(entry.name) && !/\.d\.[cm]?ts$/.test(entry.name) ? [path.relative(ROOT, full).split(path.sep).join('/')] : [];
  });
}

const files = sources();
const readings = new Map(files.map(f => [f, read(fs.readFileSync(path.join(ROOT, f), 'utf8'), f)]));

/** The file under electron/ a relative import names, or undefined. */
function targetOf(file: string, from: string): string | undefined {
  if (!from.startsWith('.')) return undefined;
  const base = path.posix.join(path.posix.dirname(file), from);
  const extensions = ['.ts', '.tsx', '.mts', '.cts', '.js', '.jsx', '.mjs', '.cjs'];
  return [base, ...extensions.map(e => base + e), ...extensions.map(e => `${base}/index${e}`)].find(f => readings.has(f));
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
  it('1, 2, 3, 6: no engine file takes anything from it, directly or through a file of the window\'s', () => {
    const found = Object.fromEntries(engine.map(f => [f, taken(f)] as const).filter(([, names]) => names.length));
    expect(found).toEqual({});
  });

  it('4, 5: the window\'s side is the files it was, each of them there and taking something from Electron', () => {
    expect(WINDOW_SIDE.size).toBe(20);
    expect([...WINDOW_SIDE].filter(f => !readings.has(f))).toEqual([]);
    // Or, for install.ts, from the file that does.
    const reaches = (f: string) => readings.get(f)!.modules.some(({ from }) => ELECTRON.test(from) || WINDOW_SIDE.has(targetOf(f, from) ?? ''));
    expect([...WINDOW_SIDE].filter(f => !reaches(f))).toEqual([]);
  });

  it('7: no engine file reads process.resourcesPath, or runs the app as Node by itself', () => {
    expect(engine.filter(f => readings.get(f)!.resourcesPath)).toEqual([]);
    expect(engine.filter(f => readings.get(f)!.runAsNode && !RUN_AS_NODE_TEXT.has(f))).toEqual([]);
  });

  it('8: no engine file sends to a window: what happens goes through host/events.ts', () => {
    expect(engine.filter(f => readings.get(f)!.sendsToWindow)).toEqual(SENDS_TO_A_WINDOW);
  });

  it('10: no engine file loads a module this cannot name', () => {
    expect(engine.filter(f => readings.get(f)!.computed)).toEqual([]);
  });

  it('3, 9: the scan read the engine, whatever a file\'s extension', () => {
    expect(engine).toEqual(expect.arrayContaining(['resources/local-agent-runner.js', 'resources/tars-slot.cjs', 'host/engine.ts']));
    expect(engine).toEqual(expect.arrayContaining(['core/agent-manager.ts', 'services/api-server.ts', 'host/host.ts', 'host/engine-host.ts', 'host/events.ts']));
  });
});

describe('11: the reader', () => {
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
    ["let w: Electron.BrowserWindow | null;", ['Electron.BrowserWindow']],
    ["import { autoUpdater } from 'electron-updater';", ['autoUpdater']],
    ["await import('@sentry/electron/main');", ['import(@sentry/electron/main)']],
    ["await import(`electron`);", ['import(electron)']],
    ["const binary = require.resolve('electron');", ['import(electron)']],
  ])('sees %s', (text, names) => {
    expect(electronOf(text)).toEqual(names);
  });

  it('takes no comment and no text for an import', () => {
    expect(electronOf("// import { app } from 'electron';\n/** require('electron') */\nconst s = \"import('electron')\";")).toEqual([]);
  });

  it.each([
    'const e = require(name);', "const e = require('elec' + 'tron');", 'const e = await import(`${name}`);', 'const e = module.require(name);',
    "const load = createRequire(__filename); load('electron');", "const load = nodeModule.createRequire(__filename);", 'require.resolve(name);',
  ])('sees that it cannot read %s', (text) => {
    expect(read(text).computed).toBe(true);
  });

  it('takes a module named in full, and another resolve, for what they are', () => {
    expect(read("require('fs'); import('./a'); require.resolve('node-pty'); path.resolve(dir); Promise.resolve(x);").computed).toBe(false);
  });

  it('sees what is sent to a window, and not the shape of one or another send', () => {
    expect(read("getMainWindow()?.webContents.send('a', 1);").sendsToWindow).toBe(true);
    expect(read("w.webContents.send('a');").sendsToWindow).toBe(true);
    expect(read("event.sender.send('a');").sendsToWindow).toBe(true);
    expect(read("const w = { webContents: { send: () => {} } }; channel.send('a');").sendsToWindow).toBe(false);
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

import * as fs from 'node:fs';
import * as path from 'node:path';
import { ESLint } from 'eslint';
import { describe, expect, it, vi } from 'vitest';

/**
 * `npm run lint` keeps Electron out of the engine (eslint.config.mjs), so that whoever writes the import reads why in
 * their editor, before the suite runs. engine-boundary.test.ts holds the rule on the files as they are; this one gives
 * the lint each way back in.
 *
 * What can go wrong, written before the code:
 *  1. One of the ways to reach Electron passes: an import, a type, `export from`, `require`, `import()`, the global
 *     `Electron` namespace, `process.resourcesPath`, ELECTRON_RUN_AS_NODE, a send to a window.
 *  2. A new engine file is not covered, because the rule names the engine's files instead of the window's.
 *  3. The window's own files are refused what they are for.
 *  4. An exception is wider than its reason: a file allowed one thing is allowed the others.
 *  5. What only looks like it is refused: a relative path with `electron` in it, `import type` from the host.
 */

const ROOT = path.resolve(__dirname, '../..');
vi.setConfig({ testTimeout: 60_000 });
const eslint = new ESLint({ cwd: ROOT });
const RULES = ['@typescript-eslint/no-restricted-imports', 'no-restricted-syntax'];

/** What the boundary's two rules say of `text`, were it the file at `file`. */
async function refused(text: string, file: string): Promise<string[]> {
  const [result] = await eslint.lintText(`${text}\n`, { filePath: path.join(ROOT, file) });
  expect(result.messages.filter(m => m.fatal), text).toEqual([]);
  return result.messages.filter(m => RULES.includes(m.ruleId ?? '')).map(m => m.message);
}

const NEW_FILE = 'electron/services/a-file-nobody-wrote-yet.ts';
const IMPORTS = [
  "import { app } from 'electron'; app.quit();",
  "import type { BrowserWindow } from 'electron'; export type W = BrowserWindow;",
  "import * as electron from 'electron/main'; electron.app.quit();",
  "export { app } from 'electron';",
  "import electron = require('electron'); electron.app.quit();",
  "import { autoUpdater } from 'electron-updater'; autoUpdater.checkForUpdates();",
  "import * as sentry from '@sentry/electron/main'; sentry.init({});",
];
const SYNTAX = [
  "export const e = require('electron');",
  "export const e = module.require('electron');",
  "export const e = () => import('electron');",
  "export const e = () => import('@sentry/electron/main');",
  "export let w: import('electron').BrowserWindow;",
  'export let w: Electron.BrowserWindow;',
  'export const p = process.resourcesPath;',
  "export const p = process['resourcesPath'];",
  "export const env = { ELECTRON_RUN_AS_NODE: '1' };",
  "export const env = { 'ELECTRON_RUN_AS_NODE': '1' };",
  'export const line = `ELECTRON_RUN_AS_NODE=1 tars`;',
];
const SENDS = [
  "export const f = (w: { webContents: { send(c: string): void } }) => w.webContents.send('a');",
  "export const f = (e: { sender: { send(c: string): void } }) => e.sender.send('a');",
];

describe('the lint of electron/', () => {
  it.each([...IMPORTS, ...SYNTAX, ...SENDS])('1, 2: a new engine file is refused %s', async (text) => {
    expect(await refused(text, NEW_FILE)).not.toEqual([]);
  });

  it('1: it says where to go instead', async () => {
    for (const text of [IMPORTS[0], SYNTAX[0]]) expect((await refused(text, NEW_FILE)).join()).toContain('electron/host/');
    expect((await refused(SENDS[0], NEW_FILE)).join()).toContain('host/events.ts');
  });

  it('3: every file of the window\'s side may do all of it', async () => {
    const side = JSON.parse(fs.readFileSync(path.join(ROOT, 'electron/host/window-side.json'), 'utf8')) as string[];
    // In one text, each name with its number: a lint per file.
    const all = [...IMPORTS.slice(0, 2), ...[...SYNTAX, ...SENDS].map((t, i) => t.replace(/^export (const|let) (\w+)/, `export $1 $2${i}`))].join('\n');
    expect((await refused(all, NEW_FILE)).length).toBeGreaterThanOrEqual(SYNTAX.length + SENDS.length + 2);
    for (const file of side) expect(await refused(all, `electron/${file}`), file).toEqual([]);
  });

  it('4: each exception is for its one reason', async () => {
    const vault = 'electron/services/api-routes/vault-routes.ts';
    expect(await refused(SENDS[0], vault)).toEqual([]);
    for (const text of [IMPORTS[0], SYNTAX[0], SYNTAX[5], SYNTAX[6], SYNTAX[8]]) expect(await refused(text, vault), text).not.toEqual([]);
    const shims = 'electron/services/heavy-slot-cli.ts';
    expect(await refused(SYNTAX[10], shims)).toEqual([]);
    for (const text of [IMPORTS[0], SYNTAX[0], SYNTAX[5], SYNTAX[6], SENDS[0]]) expect(await refused(text, shims), text).not.toEqual([]);
  });

  it('5: what only looks like it passes', async () => {
    for (const text of [
      "import type { EngineHost } from '../host/engine-host'; export type H = EngineHost;",
      "import { x } from '../electron/thing'; export const y = x;",
      'export const f = (deps: { resourcesPath: string }) => deps.resourcesPath;',
      "export const f = (channel: { send(c: string): void }) => channel.send('a');",
      '// ELECTRON_RUN_AS_NODE, require(\'electron\')\nexport const a = 1;',
    ]) expect(await refused(text, NEW_FILE), text).toEqual([]);
  });
});

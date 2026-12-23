import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * What the engine asks of the window and of the person at it (electron/host/engine-host.ts): the requests it answers,
 * the dialogs, the browser, the clipboard, the Trash. On the desktop, electron-host.ts does it; with no window, the host
 * says nobody is there.
 *
 * What can go wrong, written before the code:
 *  1. A dialog changes: its title, its filters, one file or several; or it is no longer over the main window, and opens
 *     behind it or leaves the page usable under it. With no window left it throws instead of opening alone.
 *  2. A dialog that is cancelled is taken for a choice, or a choice for a cancel.
 *  3. A request loses its arguments, its answer or its error on the way, or no longer goes through Electron's own
 *     `ipcMain.handle`, which the health samples time and the E2E specs reach.
 *  4. fromOwner says yes to another window, to a frame inside the main one, or before the main window is known.
 *  5. With nobody there: a request throws where a cancel was answered, or says it did what nobody did (a folder shown,
 *     a secret copied, an account's folder in the Trash); or the engine waits for ever on an answer.
 *  6. A secret is copied though the user closed the message, or is not when they pressed Copy.
 *  7. main.ts never gives the window, or gives it after the first request can come: each approval is then refused.
 */

const electron = vi.hoisted(() => ({
  handlers: new Map<string, (...args: unknown[]) => unknown>(),
  asked: [] as unknown[][],
  open: { canceled: false, filePaths: ['/picked/a.txt', '/picked/b.txt'] },
  save: { canceled: false, filePath: '/picked/out.jsonl' } as { canceled: boolean; filePath?: string },
  response: 1,
  copied: [] as string[],
  system: [] as unknown[][],
}));

vi.mock('electron', () => ({
  app: { isPackaged: false },
  ipcMain: { handle: (channel: string, fn: (...args: unknown[]) => unknown) => { electron.handlers.set(channel, fn); } },
  dialog: {
    showOpenDialog: async (...args: unknown[]) => { electron.asked.push(args); return electron.open; },
    showSaveDialog: async (...args: unknown[]) => { electron.asked.push(args); return electron.save; },
    showMessageBox: async (...args: unknown[]) => { electron.asked.push(args); return { response: electron.response }; },
  },
  clipboard: { writeText: (text: string) => { electron.copied.push(text); } },
  shell: {
    openExternal: async (url: string) => { electron.system.push(['openExternal', url]); },
    openPath: async (p: string) => { electron.system.push(['openPath', p]); return p === '/refused' ? 'no application' : ''; },
    showItemInFolder: (p: string) => { electron.system.push(['showItemInFolder', p]); },
    trashItem: async (p: string) => { electron.system.push(['trashItem', p]); },
  },
}));
vi.mock('../../../electron/services/hermes-config', () => ({ usableHermesConnection: () => ({ url: 'http://hermes.test', token: 't' }) }));

import { electronHost, setMainWindow } from '../../../electron/host/electron-host';
import type { Caller } from '../../../electron/host/engine-host';
import { setHost } from '../../../electron/host/host';
import { registerOverseerHandlers } from '../../../electron/handlers/overseer-handlers';
import { copySecret, showSecretOnce } from '../../../electron/services/secret-handoff';
import { openExternalUrl, OPENS_HTTPS } from '../../../electron/utils/external-url';
import { TestHost } from '../../setup/test-host';

const page = { mainFrame: { url: 'app://-/index.html' } };
const main = { webContents: page, isDestroyed: () => false };
const caller = (event: unknown) => event as Caller;
let dir: string;

beforeEach(() => {
  electron.handlers.clear();
  Object.assign(electron, {
    asked: [], copied: [], system: [], response: 1,
    open: { canceled: false, filePaths: ['/picked/a.txt', '/picked/b.txt'] }, save: { canceled: false, filePath: '/picked/out.jsonl' },
  });
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tars-client-'));
  setHost(electronHost);
  setMainWindow(() => main as never);
});
afterEach(() => {
  setMainWindow(() => null);
  fs.rmSync(dir, { recursive: true, force: true });
  vi.restoreAllMocks();
});

describe('the desktop app', () => {
  it('1, 2: a file dialog over the main window, as asked, answers what was picked', async () => {
    const filters = [{ name: 'JSON', extensions: ['json'] }];
    expect(await electronHost.pickFiles({ title: 'Attach', several: true, filters })).toEqual(['/picked/a.txt', '/picked/b.txt']);
    await electronHost.pickFiles({});
    await electronHost.pickFiles({ folder: true });
    expect(electron.asked).toEqual([
      [main, { title: 'Attach', properties: ['openFile', 'multiSelections'], filters }],
      [main, { properties: ['openFile'] }],
      [main, { properties: ['openDirectory'] }],
    ]);
  });

  it('2: a dialog closed without a choice answers null', async () => {
    electron.open = { canceled: true, filePaths: [] };
    electron.save = { canceled: true, filePath: '' };
    expect(await electronHost.pickFiles({})).toBeNull();
    expect(await electronHost.pickSaveFile('traces.jsonl')).toBeNull();
    electron.open = { canceled: false, filePaths: [] };
    expect(await electronHost.pickFiles({})).toBeNull();
  });

  it('1: the file to save to, and a message, over the main window too', async () => {
    expect(await electronHost.pickSaveFile('traces.jsonl')).toBe('/picked/out.jsonl');
    expect(await electronHost.showMessage({ message: 'm', detail: 'd', buttons: ['Copy', 'Close'] })).toBe(1);
    expect(electron.asked).toEqual([
      [main, { defaultPath: 'traces.jsonl' }],
      [main, { type: 'info', message: 'm', detail: 'd', buttons: ['Copy', 'Close'], defaultId: 0, cancelId: 1, noLink: true }],
    ]);
  });

  it('1: with the main window closed or destroyed, each opens alone', async () => {
    for (const gone of [null, { ...main, isDestroyed: () => true }]) {
      electron.asked = [];
      setMainWindow(() => gone as never);
      await electronHost.pickFiles({});
      await electronHost.pickSaveFile('t');
      await electronHost.showMessage({ message: 'm', detail: 'd', buttons: ['Close'] });
      expect(electron.asked.map(args => args.length)).toEqual([1, 1, 1]);
    }
  });

  it('3: a request keeps its arguments, its answer and its error, on Electron\'s own handle', async () => {
    const event = { sender: page };
    electronHost.handle('t:echo', (who, a: string, b: number) => ({ who, a, b }));
    electronHost.handle('t:fails', () => { throw new Error('as it was'); });
    expect(await electron.handlers.get('t:echo')!(event, 'x', 2)).toEqual({ who: event, a: 'x', b: 2 });
    expect(() => electron.handlers.get('t:fails')!(event)).toThrow('as it was');
  });

  it('4: fromOwner is the main window\'s own page, and nothing else', () => {
    expect(electronHost.fromOwner(caller({ sender: page, senderFrame: page.mainFrame }))).toBe(true);
    expect(electronHost.fromOwner(caller({ sender: page, senderFrame: { url: 'about:blank' } }))).toBe(false);
    expect(electronHost.fromOwner(caller({ sender: page, senderFrame: null }))).toBe(false);
    expect(electronHost.fromOwner(caller({ sender: { mainFrame: page.mainFrame }, senderFrame: page.mainFrame }))).toBe(false);
    setMainWindow(() => ({ ...main, isDestroyed: () => true }) as never);
    expect(electronHost.fromOwner(caller({ sender: page, senderFrame: page.mainFrame }))).toBe(false);
    setMainWindow(() => null);
    expect(electronHost.fromOwner(caller({ sender: page, senderFrame: page.mainFrame }))).toBe(false);
  });

  it('opens, shows and throws away through the system, with the system\'s own refusal', async () => {
    await electronHost.openInBrowser('https://example.com/');
    expect(await electronHost.openPath('/a')).toBe('');
    expect(await electronHost.openPath('/refused')).toBe('no application');
    expect(await electronHost.showInFolder('/a/b.txt')).toBe('');
    await electronHost.trash('/a');
    expect(electron.system).toEqual([
      ['openExternal', 'https://example.com/'], ['openPath', '/a'], ['openPath', '/refused'], ['showItemInFolder', '/a/b.txt'], ['trashItem', '/a'],
    ]);
  });

  it('6: a secret shown once is copied on Copy, and only then', async () => {
    await showSecretOnce('The secret', 's3cret', 'Paste it there.');
    expect(electron.copied).toEqual([]);
    electron.response = 0;
    await showSecretOnce('The secret', 's3cret', 'Paste it there.');
    expect(electron.copied).toEqual(['s3cret']);
    expect(electron.asked[0][1]).toMatchObject({ message: 'The secret', detail: 's3cret\n\nPaste it there.', buttons: ['Copy', 'Close'], cancelId: 1 });
    expect(copySecret('other')).toBe(true);
    expect(copySecret(undefined)).toBe(false);
    expect(electron.copied).toEqual(['s3cret', 'other']);
  });

  it('7: main.ts gives its window once, as it loads, before it can open one', () => {
    const text = fs.readFileSync(path.resolve(__dirname, '../../../electron/main.ts'), 'utf8');
    expect(text.match(/setMainWindow\(/g)).toHaveLength(1);
    expect(text).toMatch(/^setMainWindow\(getMainWindow\);$/m);
    expect(text.indexOf('setMainWindow(getMainWindow)')).toBeLessThan(text.indexOf('createWindow();'));
  });
});

describe('with nobody there', () => {
  let nobody: TestHost;
  beforeEach(() => { nobody = new TestHost(dir); setHost(nobody); });

  it('5: a file to attach is a cancelled choice', async () => {
    registerOverseerHandlers();
    expect(await nobody.request('overseer:attachFiles')).toEqual({ success: true, attachments: [], canceled: true });
  });

  it('5: a secret is neither shown nor copied, and nobody is told it was', async () => {
    await showSecretOnce('The secret', 's3cret', 'Paste it there.');
    expect(copySecret('s3cret')).toBe(false);
    expect(electron.asked).toEqual([]);
    expect(electron.copied).toEqual([]);
  });

  it('5: a page to open is logged as not opened, and throws nothing', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    expect(openExternalUrl('https://example.com/', OPENS_HTTPS, 'a test')).toBe(true);
    await vi.waitFor(() => expect(warn).toHaveBeenCalledTimes(1));
    expect(String(warn.mock.calls[0][0])).toContain('did not open it');
  });
});

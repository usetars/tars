import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * The engine's host (electron/host/): what the engine asks instead of Electron, and the desktop app's answers.
 *
 * What can go wrong, written before the code (the numbers are E1-DESIGN.md §5's):
 *  3a. A path changes for the installed app: the window's files, which stay inside app.asar; the instructions and the
 *      hooks, which the CLIs read and so are unpacked; the MCP servers and the state mod, in the resources folder.
 *  3b. A path changes for a development run, whose MCP servers are looked for in Electron's own resources folder, not in
 *      the repository: naming the repository there would register its bundles in every CLI of the machine.
 *  3c. A path, the version or isPackaged is read once and kept: the E2E specs move process.resourcesPath while Tars runs.
 *  3d. A child process that runs on the app's binary is not told to run as Node, and opens a second Tars.
 *  5a. Work registered with onQuit is not waited for: the terminals' exits reach a Node already torn down (pty-kill.ts).
 *  5b. The quit is held when nothing has to be waited for, or for ever when that work fails, or it ends at the first of
 *      two that are done.
 *  6a. seal or unseal changes on the desktop: another text sealed, a store's refusal swallowed, a request to seal again
 *      lost.
 *  6b. A host with no store to seal with writes the key in clear, or makes one it cannot keep.
 *  8.  host() read before setHost answers undefined, and the engine goes on with it.
 *  9.  A Windows path keeps `app.asar` where a program outside the app reads it.
 * 10a. A file is asked for on the web with the window's cookies or a saved sign-in, or is kept in the browser's cache.
 * 10b. A redirect is followed before the engine saw it, or although it refused; or the refusal's own error is lost.
 * 10c. Stopped, the request goes on, or the body being read waits for ever; or a body nobody reads ends the app.
 *      Electron's request says `close` once it is sent, long before its answer, whatever its types say.
 * 10d. No answer at all: the promise never settles.
 */

const fake = vi.hoisted(() => ({
  appPath: '',
  packaged: false,
  version: '3.0.0',
  willQuit: [] as ((event: { preventDefault(): void }) => void)[],
  exits: [] as number[],
  quits: 0,
  store: { refuses: false, rotate: false, sealed: [] as string[] },
  /** What `net.request` answers. */
  net: { request: undefined as unknown as (options: Record<string, unknown>) => unknown },
}));

vi.mock('electron', () => ({
  app: {
    getAppPath: () => fake.appPath,
    getPath: (name: string) => `/profile/${name}`,
    getVersion: () => fake.version,
    get isPackaged() { return fake.packaged; },
    once: (event: string, listener: (event: { preventDefault(): void }) => void) => {
      if (event === 'will-quit') fake.willQuit.push(listener);
    },
    exit: (code = 0) => { fake.exits.push(code); },
    quit: () => { fake.quits += 1; },
  },
  BrowserWindow: { getAllWindows: () => [] },
  Notification: class {},
  net: { request: (options: Record<string, unknown>) => fake.net.request(options) },
  safeStorage: {
    isAsyncEncryptionAvailable: async () => !fake.store.refuses,
    encryptStringAsync: async (text: string) => {
      if (fake.store.refuses) throw new Error('no store');
      fake.store.sealed.push(text);
      return Buffer.from(`store:${text}`);
    },
    decryptStringAsync: async (sealed: Buffer) => {
      if (fake.store.refuses) throw new Error('no store');
      return { result: sealed.toString().replace('store:', ''), shouldReEncrypt: fake.store.rotate };
    },
  },
}));

import { electronHost } from '../../../electron/host/electron-host';
import { setHost } from '../../../electron/host/host';
import { loadLessonsKey } from '../../../electron/services/lessons-key';
import { getMcpOrchestratorPath } from '../../../electron/services/mcp-orchestrator';
import { getAgentInstructionsPath, getAppBasePath, getSlotScriptPath } from '../../../electron/utils';
import { getHooksPath, hooksPathFor } from '../../../electron/utils/hooks-path';
import { TestHost } from '../../setup/test-host';

const withResources = process as unknown as { resourcesPath?: string };
let resourcesBefore: string | undefined;
let dir: string;

beforeEach(() => {
  resourcesBefore = withResources.resourcesPath;
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tars-host-'));
  Object.assign(fake, { appPath: path.join('/repo'), packaged: false, version: '3.0.0', willQuit: [], exits: [], quits: 0 });
  Object.assign(fake.store, { refuses: false, rotate: false, sealed: [] });
  setHost(electronHost);
});
afterEach(() => {
  withResources.resourcesPath = resourcesBefore;
  fs.rmSync(dir, { recursive: true, force: true });
});

/** Quits as Electron does, and says whether a listener held the quit. */
function willQuit(): boolean {
  let held = false;
  for (const listener of fake.willQuit.splice(0)) listener({ preventDefault() { held = true; } });
  return held;
}
const settled = () => new Promise(resolve => setTimeout(resolve, 0));

describe('the holder', () => {
  it('8: throws until a host is set, then gives that host', async () => {
    const holder = await vi.importActual<typeof import('../../../electron/host/host')>('../../../electron/host/host');
    expect(() => holder.host()).toThrow(/no engine host/i);
    const mine = new TestHost(dir);
    holder.setHost(mine);
    expect(holder.host()).toBe(mine);
  });
});

describe('the paths on the desktop', () => {
  it('3a: the installed app', () => {
    const resources = path.join('/Applications', 'Tars.app', 'Contents', 'Resources');
    const unpacked = path.join(resources, 'app.asar.unpacked');
    fake.packaged = true;
    fake.appPath = path.join(resources, 'app.asar');
    withResources.resourcesPath = resources;

    expect(electronHost.paths).toMatchObject({ app: path.join(resources, 'app.asar'), resources, userData: '/profile/userData' });
    expect(getAppBasePath()).toBe(path.join(resources, 'app.asar', 'out'));
    expect(getHooksPath()).toBe(path.join(unpacked, 'hooks'));
    expect(getAgentInstructionsPath()).toBe(path.join(unpacked, 'electron', 'resources', 'agent-instructions.md'));
    expect(getSlotScriptPath()).toBe(path.join(unpacked, 'electron', 'resources', 'tars-slot.cjs'));
    expect(getMcpOrchestratorPath()).toBe(path.join(resources, 'mcp-orchestrator', 'dist', 'bundle.js'));
  });

  it("3b: a development run looks for the servers in Electron's own resources folder", () => {
    withResources.resourcesPath = path.join('/repo', 'node_modules', 'electron', 'dist', 'resources');
    expect(getAppBasePath()).toBe(path.join('/repo', 'out'));
    expect(getHooksPath()).toBe(path.join('/repo', 'hooks'));
    expect(getMcpOrchestratorPath()).toBe(path.join('/repo', 'node_modules', 'electron', 'dist', 'resources', 'mcp-orchestrator', 'dist', 'bundle.js'));
  });

  it('3c: nothing is kept from an earlier read', () => {
    withResources.resourcesPath = path.join('/one');
    expect(electronHost.paths.resources).toBe(path.join('/one'));
    withResources.resourcesPath = path.join('/two');
    expect(electronHost.paths.resources).toBe(path.join('/two'));
    fake.appPath = path.join('/elsewhere');
    expect(electronHost.paths.app).toBe(path.join('/elsewhere'));
    expect([electronHost.isPackaged, electronHost.version]).toEqual([false, '3.0.0']);
    Object.assign(fake, { packaged: true, version: '3.0.1' });
    expect([electronHost.isPackaged, electronHost.version]).toEqual([true, '3.0.1']);
  });

  it('3d: a child runs on the app, as Node', () => {
    expect(electronHost.nodeForChildren).toEqual({ command: process.execPath, env: { ELECTRON_RUN_AS_NODE: '1' } });
  });

  it('9: the hooks of a Windows install are the unpacked ones', () => {
    expect(hooksPathFor('C:\\Users\\a\\AppData\\Local\\Programs\\Tars\\resources\\app.asar', path.win32))
      .toBe('C:\\Users\\a\\AppData\\Local\\Programs\\Tars\\resources\\app.asar.unpacked\\hooks');
  });
});

describe('the quit on the desktop', () => {
  it('5a: held until the work is done, then the app exits once', async () => {
    let done!: () => void;
    electronHost.onQuit(() => new Promise<void>((resolve) => { done = resolve; }));
    expect(willQuit()).toBe(true);
    await settled();
    expect(fake.exits).toEqual([]);
    done();
    await settled();
    expect(fake.exits).toEqual([0]);
  });

  it('5b: not held for work that is already done', async () => {
    const ran = vi.fn();
    electronHost.onQuit(() => { ran(); });
    expect(willQuit()).toBe(false);
    await settled();
    expect(ran).toHaveBeenCalledTimes(1);
    expect(fake.exits).toEqual([]);
  });

  it('5b: exits when the work fails, and waits for the last of several', async () => {
    let last!: () => void;
    electronHost.onQuit(() => Promise.reject(new Error('it failed')));
    electronHost.onQuit(() => new Promise<void>((resolve) => { last = resolve; }));
    expect(willQuit()).toBe(true);
    await settled();
    expect(fake.exits, 'exited before the second was done').toEqual([]);
    last();
    await settled();
    expect(fake.exits).toEqual([0]);
  });

  it('quit() asks the app to quit', () => {
    electronHost.quit();
    expect(fake.quits).toBe(1);
  });
});

describe('the secrets', () => {
  it("6a: the desktop seals with the system's store, as is", async () => {
    expect(await electronHost.canSeal()).toBe(true);
    const sealed = await electronHost.seal('abc123');
    expect(fake.store.sealed).toEqual(['abc123']);
    expect(await electronHost.unseal(sealed)).toEqual({ plain: 'abc123', sealAgain: false });
    fake.store.rotate = true;
    expect(await electronHost.unseal(sealed)).toEqual({ plain: 'abc123', sealAgain: true });
  });

  it("6a: the store's refusal is the caller's", async () => {
    fake.store.refuses = true;
    expect(await electronHost.canSeal()).toBe(false);
    await expect(electronHost.seal('abc123')).rejects.toThrow('no store');
    await expect(electronHost.unseal(Buffer.from('store:abc123'))).rejects.toThrow('no store');
  });

  it('6b: a host that cannot seal refuses, and no key is made or written', async () => {
    const bare = new TestHost(dir);
    await expect(bare.seal('abc123')).rejects.toThrow();
    setHost(bare);
    const file = path.join(dir, 'lessons-key.sealed');
    expect(await loadLessonsKey(file)).toBeUndefined();
    expect(fs.readdirSync(dir)).toEqual([]);
    expect(fake.store.sealed, "the desktop's store was used").toEqual([]);
  });

  it('6b: the key goes through the host, and is never in clear', async () => {
    setHost(new TestHost(dir, { seals: true }));
    const file = path.join(dir, 'lessons-key.sealed');
    const key = await loadLessonsKey(file);
    expect(key?.length).toBe(32);
    expect(fs.readFileSync(file, 'utf8')).not.toContain(key!.toString('hex'));
    expect((await loadLessonsKey(file))?.equals(key!)).toBe(true);
    expect(fake.store.sealed, "the desktop's store was used").toEqual([]);
  });
});

describe('a file asked for on the web', () => {
  /** Electron's request: it goes on past a redirect only when told to, inside the event. */
  class Request extends EventEmitter {
    followed: string[] = [];
    aborted = false;
    private going = '';
    // Electron's is a Writable that destroys itself once written.
    end = vi.fn(() => { process.nextTick(() => this.emit('close')); });
    followRedirect() { this.followed.push(this.going); }
    abort() { this.aborted = true; }
    redirect(to: string, headers: Record<string, string[]>) { this.going = to; this.emit('redirect', 302, 'GET', to, headers); }
    answer(statusCode: number, headers: Record<string, string | string[]>) {
      const body = Object.assign(new PassThrough(), { statusCode, headers });
      this.emit('response', body);
      return body;
    }
  }
  let request: Request;
  let given: Record<string, unknown>;
  let stop: AbortController;
  const sent = () => new Promise(done => setImmediate(done));
  const ask = (follow: (to: string, headers: Readonly<Record<string, string>>) => void = () => {}) =>
    electronHost.download('https://example.com/model', { headers: { range: 'bytes=5-' }, follow, signal: stop.signal });

  beforeEach(() => {
    request = new Request();
    stop = new AbortController();
    fake.net.request = (options) => { given = options; return request; };
  });

  it('10a: with nothing of the user\'s, and nothing kept', async () => {
    const asked = ask();
    expect(given).toEqual({ url: 'https://example.com/model', redirect: 'manual', credentials: 'omit', cache: 'no-store', headers: { range: 'bytes=5-' } });
    expect(request.end).toHaveBeenCalledOnce();
    request.answer(206, { 'Content-Range': 'bytes 5-9/10', 'X-Two': ['a', 'b'] }).end('hello');
    const { status, headers, body } = await asked;
    expect([status, headers]).toEqual([206, { 'content-range': 'bytes 5-9/10', 'x-two': 'a, b' }]);
    const chunks: Uint8Array[] = [];
    for await (const chunk of body) chunks.push(chunk);
    expect(Buffer.concat(chunks).toString()).toBe('hello');
  });

  it('10b: each redirect is shown first, and one refused is not followed', async () => {
    const seen: unknown[] = [];
    const refusal = new Error('not there');
    const asked = ask((to, headers) => { seen.push([to, headers]); if (to.startsWith('http:')) throw refusal; });
    request.redirect('https://cdn.example.com/x', { 'X-Linked-Etag': ['"abc"'] });
    expect(request.followed).toEqual(['https://cdn.example.com/x']);
    request.redirect('http://example.com/x', {});
    await expect(asked).rejects.toBe(refusal);
    expect(seen).toEqual([['https://cdn.example.com/x', { 'x-linked-etag': '"abc"' }], ['http://example.com/x', {}]]);
    expect(request.followed).toHaveLength(1);
    expect(request.aborted).toBe(true);
  });

  it('10c: stopped, before the answer or in its body', async () => {
    const early = ask();
    await sent();
    stop.abort();
    await expect(early).rejects.toThrow(/stopped/);
    expect(request.aborted).toBe(true);

    request = new Request();
    stop = new AbortController();
    const asked = ask();
    await sent();
    request.answer(200, {}).write('he');
    const { body } = await asked;
    const reading = (async () => { for await (const chunk of body) if (chunk) stop.abort(); })();
    await expect(reading).rejects.toThrow(/stopped/);
    expect(request.aborted).toBe(true);

    request = new Request();
    stop = new AbortController();
    const unread = ask();
    await sent();
    request.answer(404, {});
    await unread;
    // Nobody reads it: an error of its own must not be one nobody hears, which vitest reports as uncaught.
    stop.abort();
    await sent();
    expect(request.aborted).toBe(true);
  });

  it('10c, 10d: already stopped, or with no answer, it rejects', async () => {
    stop.abort();
    await expect(ask()).rejects.toThrow();
    stop = new AbortController();
    const asked = ask();
    request.emit('error', new Error('net::ERR_INTERNET_DISCONNECTED'));
    await expect(asked).rejects.toThrow(/DISCONNECTED/);
  });
});

import * as path from 'node:path';
import type { Answer, Caller, EngineHost } from '../../electron/host/engine-host';

/**
 * An engine host with no Electron at all, for a test that gives the engine its own values:
 *
 *   setHost(new TestHost(tmp, { isPackaged: true }));   // setHost from electron/host/host
 *
 * Everything it names is under `root`. It seals nothing unless told to, and then refuses, as a host must. It has no
 * window: nobody is there to choose a file, read a message or open a page, and each of these says so.
 */
export class TestHost implements EngineHost {
  readonly paths: { userData: string; app: string; resources: string };
  version = '0.0.0-test';
  isPackaged = false;
  nodeForChildren: { command: string; env: Record<string, string> } = { command: process.execPath, env: {} };
  /** Whether this host has a store to seal with. */
  seals = false;
  /** Whether quit() was called. */
  quitAsked = false;
  /** What the engine registered to answer, by channel. */
  readonly answers = new Map<string, Answer>();
  readonly systemVersion = '0.0.0';
  readonly locale = '';
  readonly power = undefined;
  readonly sleepBlocker = {
    start: (): number => { throw new Error('this host cannot keep the computer awake'); },
    stop: () => {},
    isStarted: () => false,
  };
  private readonly quitWaits: (() => void | Promise<void>)[] = [];

  constructor(root: string, values: Partial<Pick<TestHost, 'version' | 'isPackaged' | 'nodeForChildren' | 'seals'>> = {}) {
    this.paths = { userData: path.join(root, 'userData'), app: path.join(root, 'app'), resources: path.join(root, 'resources') };
    Object.assign(this, values);
  }

  /** Nothing leaves a test: one that fetches gives the engine its own. */
  download: EngineHost['download'] = async () => {
    throw new Error('this host has no network');
  };

  async canSeal(): Promise<boolean> {
    return this.seals;
  }

  async seal(plain: string): Promise<Buffer> {
    if (!this.seals) throw new Error('this host has no store to seal with');
    return Buffer.from(`sealed:${Buffer.from(plain).toString('base64')}`);
  }

  async unseal(sealed: Buffer): Promise<{ plain: string; sealAgain: boolean }> {
    const text = sealed.toString();
    if (!this.seals || !text.startsWith('sealed:')) throw new Error('this host cannot unseal it');
    return { plain: Buffer.from(text.slice('sealed:'.length), 'base64').toString(), sealAgain: false };
  }

  onQuit(fn: () => void | Promise<void>): void {
    this.quitWaits.push(fn);
  }

  quit(): void {
    this.quitAsked = true;
  }

  handle(channel: string, answer: Answer): void {
    if (this.answers.has(channel)) throw new Error(`a second answer for ${channel}`);
    this.answers.set(channel, answer);
  }

  /** Sends a request as a client would. */
  async request(channel: string, ...args: unknown[]): Promise<unknown> {
    return (this.answers.get(channel) as (caller: Caller, ...args: unknown[]) => unknown)({} as Caller, ...args);
  }

  fromOwner(): boolean {
    return false;
  }

  shownPage(): undefined {}

  onForeground(): void {}

  async pickFiles(): Promise<null> {
    return null;
  }

  async pickSaveFile(): Promise<null> {
    return null;
  }

  async showMessage(): Promise<null> {
    return null;
  }

  copyText(): boolean {
    return false;
  }

  async openInBrowser(): Promise<void> {
    throw new Error('no desktop to open it on');
  }

  async openPath(): Promise<string> {
    return 'no desktop to open it on';
  }

  async showInFolder(): Promise<string> {
    return 'no desktop to show it on';
  }

  async trash(): Promise<void> {
    throw new Error('no Trash here');
  }

  async errorReportsSdk(): Promise<undefined> {
    return undefined;
  }

  /** Quits as the app would: resolved once everything registered with onQuit is done. */
  async quitNow(): Promise<void> {
    await Promise.all(this.quitWaits.splice(0).map(fn => fn()));
  }
}

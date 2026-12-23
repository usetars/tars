import * as path from 'node:path';
import type { EngineHost } from '../../electron/host/engine-host';

/**
 * An engine host with no Electron at all, for a test that gives the engine its own values:
 *
 *   setHost(new TestHost(tmp, { isPackaged: true }));   // setHost from electron/host/host
 *
 * Everything it names is under `root`. It seals nothing unless told to, and then refuses, as a host must.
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
  private readonly quitWaits: (() => void | Promise<void>)[] = [];

  constructor(root: string, values: Partial<Pick<TestHost, 'version' | 'isPackaged' | 'nodeForChildren' | 'seals'>> = {}) {
    this.paths = { userData: path.join(root, 'userData'), app: path.join(root, 'app'), resources: path.join(root, 'resources') };
    Object.assign(this, values);
  }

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

  /** Quits as the app would: resolved once everything registered with onQuit is done. */
  async quitNow(): Promise<void> {
    await Promise.all(this.quitWaits.splice(0).map(fn => fn()));
  }
}

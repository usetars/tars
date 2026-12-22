import * as fs from 'node:fs';
import * as net from 'node:net';
import * as path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { heldPort } from './held-port';

/**
 * The port of a test that gives it back and wants it free a moment later (held-port.ts). What can go wrong:
 *  1. It is one the system hands out by itself: another test's server takes it in between.
 *  2. Two workers of a run look at the same ports, and one takes the other's in between.
 *  3. It is one an E2E run beside this suite asks for, whatever its offset, or an installed Tars's.
 *  4. It is in use already, or none is left and the answer is a port all the same.
 */

const open: net.Server[] = [];
afterEach(async () => {
  await Promise.all(open.splice(0).map(server => new Promise(resolve => server.close(resolve))));
});

function hold(port: number): Promise<void> {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.once('error', reject);
    server.listen(port, '127.0.0.1', () => { open.push(server); resolve(); });
  });
}

describe('heldPort', () => {
  it('1, 2: below what the system hands out, and in the worker\'s own hundred', async () => {
    for (const worker of [0, 1, 8, 59]) {
      const port = await heldPort(worker);
      expect(port).toBeGreaterThanOrEqual(24_000 + worker * 100);
      expect(port).toBeLessThan(24_000 + (worker + 1) * 100);
    }
  });

  it.runIf(process.platform === 'linux')('1: below this machine\'s own range too', async () => {
    const [lowest] = fs.readFileSync('/proc/sys/net/ipv4/ip_local_port_range', 'utf8').trim().split(/\s+/).map(Number);
    expect(lowest).toBeGreaterThan(29_999);
  });

  it('3: never one of an E2E run, nor of an installed Tars', () => {
    const e2e = path.resolve(__dirname, '../../e2e');
    const offsets = fs.readFileSync(path.join(e2e, 'ports.mjs'), 'utf8').match(/Number\(raw\) > ([\d_]+)/);
    expect(3100 + Number(offsets![1].replace(/_/g, ''))).toBeLessThan(24_000);
    const suites = fs.readdirSync(e2e).filter(f => /\.(ts|mjs)$/.test(f))
      .flatMap(f => [...fs.readFileSync(path.join(e2e, f), 'utf8').matchAll(/apiPort\((\d+)\)/g)].map(m => Number(m[1])));
    expect(suites.length).toBeGreaterThan(0);
    expect(Math.min(...suites, 31415)).toBeGreaterThan(29_999);
  });

  it('4: never one in use, and an error when none is left', async () => {
    // A worker no run of this machine has.
    const taken: number[] = [];
    for (let i = 0; i < 100; i += 1) {
      const port = await heldPort(57).catch(() => undefined);
      if (port === undefined) break;
      expect(taken).not.toContain(port);
      taken.push(port);
      await hold(port);
    }
    expect(taken.length).toBeGreaterThan(90);
    await expect(heldPort(57)).rejects.toThrow('no free port from 29700 to 29799');
  });
});

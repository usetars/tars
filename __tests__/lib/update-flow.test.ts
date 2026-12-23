import { describe, it, expect } from 'vitest';
import { nextUpdate, updateReason, type UpdateEvent, type UpdateFlow } from '../../src/lib/update-flow';

/**
 * Where a Tars update is, for the sidebar's line and Settings' row (frames 4.10 to 4.14 and 4.59). How it can fail:
 * 1. the check that runs every half hour puts a download, a stop or a finished update back to "Update to x";
 * 2. a newer version is not offered over one stopped or ready;
 * 3. a download that stops says no percentage, or its last progress event, come late, puts it back to downloading;
 * 4. a failed check, with nothing downloading, says "Stopped";
 * 5. a progress event of a download started elsewhere is not shown;
 * 6. a retry keeps the old percentage or the old reason;
 * 7. a percentage out of 0 to 100, or not a number, reaches the line;
 * 8. a refused restart is lost, or a restart is refused after the update was put back;
 * 9. a release withdrawn stays offered, or takes away an update already downloaded;
 * 10. the reason is Electron's own wording (its call's name, a net:: code, a stack), or empty.
 */

const V = '3.0.1';
const offered: UpdateEvent = { type: 'offered', version: V };
const run = (...events: UpdateEvent[]): UpdateFlow | null => events.reduce<UpdateFlow | null>(nextUpdate, null);
const at42 = run(offered, { type: 'start' }, { type: 'progress', percent: 42.4 });
const stopped = nextUpdate(at42, { type: 'stopped', reason: 'github.com did not answer' });
const ready = nextUpdate(at42, { type: 'downloaded' });

describe('an update goes from offered to restarting', () => {
  it('is offered, downloads, is ready, restarts', () => {
    expect(run(offered)).toMatchObject({ at: 'available', version: V });
    expect(at42).toMatchObject({ at: 'downloading', version: V, percent: 42 });
    expect(ready).toMatchObject({ at: 'ready', version: V });
    expect(nextUpdate(ready, { type: 'restart' })).toMatchObject({ at: 'restarting', version: V });
  });

  it('shows a download started elsewhere (5), and one that was already on the disk', () => {
    expect(run(offered, { type: 'progress', percent: 3 })).toMatchObject({ at: 'downloading', percent: 3 });
    expect(run(offered, { type: 'downloaded' })).toMatchObject({ at: 'ready' });
  });

  it('keeps the percentage between 0 and 100 (7)', () => {
    const percent = (n: number) => run(offered, { type: 'progress', percent: n })?.percent;
    expect([-3, 0, 99.9, 140, Number.NaN].map(percent)).toEqual([0, 0, 99, 100, 0]);
  });
});

describe('the half-hourly check (1, 2, 9)', () => {
  it('leaves what is under way as it is', () => {
    for (const flow of [at42, stopped, ready, nextUpdate(ready, { type: 'restart' })]) expect(nextUpdate(flow, offered)).toBe(flow);
  });

  it('offers a newer version once nothing is under way', () => {
    const newer: UpdateEvent = { type: 'offered', version: '3.0.2' };
    expect(nextUpdate(at42, newer)).toBe(at42);
    for (const flow of [run(offered), stopped, ready]) expect(nextUpdate(flow, newer)).toEqual({ at: 'available', version: '3.0.2', percent: 0 });
  });

  it('takes a withdrawn release away, and never one already downloaded', () => {
    expect(nextUpdate(run(offered), { type: 'current' })).toBeNull();
    expect(nextUpdate(stopped, { type: 'current' })).toBeNull();
    expect(nextUpdate(ready, { type: 'current' })).toBe(ready);
    expect(nextUpdate(at42, { type: 'current' })).toBe(at42);
  });
});

describe('what stops (3, 4, 6, 8)', () => {
  it('says where the download stopped and why', () => {
    expect(stopped).toEqual({ at: 'stopped', version: V, percent: 42, reason: 'github.com did not answer' });
    expect(nextUpdate(stopped, { type: 'progress', percent: 43 })).toBe(stopped);
  });

  it('starts again from nothing', () => {
    expect(nextUpdate(stopped, { type: 'start' })).toEqual({ at: 'downloading', version: V, percent: 0 });
  });

  it('is not a failed check', () => {
    const failed: UpdateEvent = { type: 'stopped', reason: 'x' };
    expect(nextUpdate(null, failed)).toBeNull();
    expect(nextUpdate(run(offered), failed)).toMatchObject({ at: 'available' });
    expect(nextUpdate(ready, failed)).toBe(ready);
  });

  it('a refused restart can be asked again, and only a restart is refused', () => {
    const refused = nextUpdate(nextUpdate(ready, { type: 'restart' }), { type: 'refused' });
    expect(refused).toMatchObject({ at: 'refused', version: V });
    expect(nextUpdate(refused, offered)).toBe(refused);
    expect(nextUpdate(refused, { type: 'restart' })).toMatchObject({ at: 'restarting' });
    expect(nextUpdate(ready, { type: 'refused' })).toBe(ready);
    expect(nextUpdate(run(offered), { type: 'restart' })).toMatchObject({ at: 'available' });
  });
});

describe('the reason, in words (10)', () => {
  const remote = (message: string) => new Error(`Error invoking remote method 'app:downloadUpdate': Error: ${message}`);

  it('says the network, the disk and a damaged file', () => {
    for (const raw of ['net::ERR_INTERNET_DISCONNECTED', 'net::ERR_NAME_NOT_RESOLVED', 'net::ERR_CONNECTION_RESET', 'getaddrinfo ENOTFOUND github.com', 'connect ETIMEDOUT 140.82.121.3:443', 'read ECONNRESET']) {
      expect(updateReason(remote(raw)), raw).toBe('github.com did not answer');
    }
    expect(updateReason(remote('ENOSPC: no space left on device, write'))).toBe('the disk is full');
    expect(updateReason(remote('sha512 checksum mismatch, expected a, got b'))).toBe('the file arrived damaged');
  });

  it('keeps the first line of any other reason, without the call it came through', () => {
    expect(updateReason(remote('Please check update first\n    at MacUpdater.downloadUpdate'))).toBe('Please check update first');
    expect(updateReason('Cannot find channel')).toBe('Cannot find channel');
  });

  it('is never empty', () => {
    for (const raw of [undefined, null, '', new Error('')]) expect(updateReason(raw)).toBe('the download failed');
  });
});

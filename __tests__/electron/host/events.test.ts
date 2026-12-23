import * as fs from 'node:fs';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * What the engine announces (electron/host/events.ts), and the desktop app that shows it (electron/host/desktop-events.ts).
 *
 * What can go wrong, written before the code:
 *  1. An event is lost: a subscriber misses one, or one announced while another is being handled never leaves.
 *  2. An event is doubled: a subscriber hears it twice, or a window opened again hears it once per opening.
 *  3. Events arrive in another order than they were announced, for one subscriber or between two of them, or after the
 *     call that announced them has returned: a page would read a request's answer before the event that came first.
 *  4. The window is closed: something is thrown into the engine, or what happened meanwhile is sent to the next window,
 *     which reads the state as it opens. Once open again it hears nothing, because the old window was kept.
 *  5. Two subscribers: one leaving takes the other with it, or goes on hearing; one arriving late hears the past.
 *  6. A subscriber that throws, or whose promise rejects, stops the engine, or the others; or it fills the log with one
 *     line per terminal chunk; or the line shows what the event carried (a terminal's text).
 *  7. A subscriber that is slow (its promise takes time) holds the engine or the others back.
 *  8. The tray panel starts to receive what was sent to the main window alone: every byte of every terminal.
 *  9. A notification changes: its text, whether it is silent, or its click, which opens the window on the agent; the
 *     click after the window was closed throws; or one that opened nothing now does. Or one is raised with the
 *     notifications off in Settings.
 * 10. main.ts does not subscribe, and every page stops moving; or does it twice, or once the window is already open.
 */

interface FakeWindow {
  sent: unknown[][];
  destroyed: boolean;
  minimized: boolean;
  calls: string[];
}

const electron = vi.hoisted(() => ({
  windows: [] as unknown[],
  notifications: [] as { options: unknown; shown: boolean; click?: () => void }[],
}));

vi.mock('electron', () => ({
  BrowserWindow: { getAllWindows: () => electron.windows },
  Notification: class {
    private readonly record: { options: unknown; shown: boolean; click?: () => void };
    constructor(options: unknown) {
      this.record = { options, shown: false };
      electron.notifications.push(this.record);
    }
    on(event: string, listener: () => void) { if (event === 'click') this.record.click = listener; }
    show() { this.record.shown = true; }
  },
}));

import { emit, notify, subscribe, type EngineEvent } from '../../../electron/host/events';
import { showEngineEvents } from '../../../electron/host/desktop-events';
import { sendNotification } from '../../../electron/utils';

/** A window as Electron gives it: every use of one that is destroyed throws. */
function fakeWindow(): FakeWindow & Record<string, unknown> {
  const win = { sent: [] as unknown[][], destroyed: false, minimized: false, calls: [] as string[] };
  const alive = () => { if (win.destroyed) throw new TypeError('Object has been destroyed'); };
  return Object.assign(win, {
    isDestroyed: () => win.destroyed,
    isMinimized: () => { alive(); return win.minimized; },
    restore: () => { alive(); win.calls.push('restore'); },
    focus: () => { alive(); win.calls.push('focus'); },
    webContents: { send: (...args: unknown[]) => { alive(); win.sent.push(args); } },
  });
}

let leave: (() => void)[] = [];
const join = (subscriber: Parameters<typeof subscribe>[0]) => {
  const off = subscribe(subscriber);
  leave.push(off);
  return off;
};
const channels = (heard: EngineEvent[]) => heard.map(e => (e.kind === 'event' ? e.channel : e.title));
let errors: ReturnType<typeof vi.spyOn>;

beforeEach(() => {
  electron.windows = [];
  electron.notifications = [];
  errors = vi.spyOn(console, 'error').mockImplementation(() => {});
});

afterEach(() => {
  for (const off of leave) off();
  leave = [];
  vi.restoreAllMocks();
});

describe('what the engine announces', () => {
  it('1, 2, 3: every event, once, in order, before the call returns', () => {
    const heard: EngineEvent[] = [];
    join((e) => { heard.push(e); });
    for (let i = 0; i < 500; i += 1) {
      emit('pty:data', [{ id: 'a', data: i }], i % 2 ? 'main' : 'all');
      expect(heard).toHaveLength(i + 1);
    }
    expect(heard).toEqual(Array.from({ length: 500 }, (_, i) => (
      { kind: 'event', channel: 'pty:data', args: [{ id: 'a', data: i }], to: i % 2 ? 'main' : 'all' })));
  });

  it('1, 3: an event announced while another is handled comes after it, for every subscriber', () => {
    const [first, second]: EngineEvent[][] = [[], []];
    join((e) => {
      first.push(e);
      if (e.kind === 'event' && e.channel === 'one') { emit('two', [], 'all'); emit('three', [], 'main'); }
    });
    join((e) => { second.push(e); });
    emit('one', [], 'all');
    emit('four', [], 'all');
    expect(channels(first)).toEqual(['one', 'two', 'three', 'four']);
    expect(channels(second)).toEqual(['one', 'two', 'three', 'four']);
  });

  it('5: each subscriber hears from its arrival to its leaving, whatever the other does', () => {
    const [stays, leaves, late]: EngineEvent[][] = [[], [], []];
    join((e) => { stays.push(e); });
    const off = join((e) => { leaves.push(e); });
    emit('one', [], 'all');
    off();
    off();
    emit('two', [], 'all');
    join((e) => { late.push(e); });
    emit('three', [], 'all');
    expect(channels(stays)).toEqual(['one', 'two', 'three']);
    expect(channels(leaves)).toEqual(['one']);
    expect(channels(late)).toEqual(['three']);
  });

  it('5: one that leaves while an event is handled hears nothing more, and the next still does', () => {
    const [leaves, stays]: EngineEvent[][] = [[], []];
    join((e) => { if (e.kind === 'event' && e.channel === 'one') offNext(); });
    const offNext = join((e) => { leaves.push(e); });
    join((e) => { stays.push(e); });
    emit('one', [], 'all');
    expect(channels(leaves)).toEqual([]);
    expect(channels(stays)).toEqual(['one']);
  });

  it('6: a subscriber that throws stops neither the engine nor the others, and is reported once, without the text', () => {
    const heard: EngineEvent[] = [];
    let broken = true;
    join(() => { if (broken) throw new Error('no client'); });
    join((e) => { heard.push(e); });
    for (let i = 0; i < 50; i += 1) emit('pty:data', [{ data: 'a secret on the screen' }], 'main');
    expect(heard).toHaveLength(50);
    expect(errors).toHaveBeenCalledTimes(1);
    expect(errors.mock.calls[0].map(String).join(' ')).toContain('pty:data');
    expect(JSON.stringify(errors.mock.calls)).not.toContain('a secret on the screen');
    // Working again, then failing again: said again.
    broken = false;
    emit('pty:data', [{}], 'main');
    broken = true;
    emit('pty:data', [{}], 'main');
    expect(errors).toHaveBeenCalledTimes(2);
  });

  it('6: one whose promise rejects is reported the same way, and rejects into nothing', async () => {
    const heard: EngineEvent[] = [];
    join(async () => { throw new Error('the client is gone'); });
    join((e) => { heard.push(e); });
    emit('one', [], 'all');
    emit('one', [], 'all');
    await new Promise(resolve => setImmediate(resolve));
    expect(heard).toHaveLength(2);
    expect(errors).toHaveBeenCalledTimes(1);
  });

  it('7: one that takes its time holds nobody back', () => {
    const heard: EngineEvent[] = [];
    join(() => new Promise<void>(() => {}));
    join((e) => { heard.push(e); });
    emit('one', [], 'all');
    emit('two', [], 'all');
    expect(channels(heard)).toEqual(['one', 'two']);
  });

  it('with nobody listening, nothing is thrown and nothing is kept', () => {
    emit('one', [], 'all');
    notify({ title: 'Done', body: 'b', silent: false });
    const heard: EngineEvent[] = [];
    join((e) => { heard.push(e); });
    expect(heard).toEqual([]);
  });
});

describe('the desktop app shows it', () => {
  it('8: an event for all reaches every open window; one for the main window, that window alone', () => {
    const [main, tray, gone] = [fakeWindow(), fakeWindow(), fakeWindow()];
    gone.destroyed = true;
    electron.windows = [gone, main, tray];
    leave.push(showEngineEvents(() => main as never));
    vi.spyOn(console, 'log').mockImplementation(() => {});
    emit('agents:tick', [{ n: 1 }, 2], 'all');
    emit('shell:ptyOutput', [{ ptyId: 'p', data: 'x' }], 'main');
    expect(main.sent).toEqual([['agents:tick', { n: 1 }, 2], ['shell:ptyOutput', { ptyId: 'p', data: 'x' }]]);
    expect(tray.sent).toEqual([['agents:tick', { n: 1 }, 2]]);
    expect(errors).not.toHaveBeenCalled();
  });

  it('2, 4: a window closed then opened again: nothing thrown or kept meanwhile, each event once after', () => {
    let main: ReturnType<typeof fakeWindow> | null = fakeWindow();
    const before = main;
    electron.windows = [main];
    leave.push(showEngineEvents(() => main as never));
    emit('one', [], 'main');
    // Destroyed and not yet let go of, then gone.
    main.destroyed = true;
    emit('two', [], 'main');
    emit('two', [], 'all');
    main = null;
    electron.windows = [];
    emit('three', [], 'main');
    emit('three', [], 'all');
    const after = fakeWindow();
    main = after;
    electron.windows = [after];
    emit('four', [], 'main');
    emit('five', [], 'all');
    expect(before.sent).toEqual([['one']]);
    expect(after.sent).toEqual([['four'], ['five']]);
    expect(errors).not.toHaveBeenCalled();
  });

  it('5: beside another subscriber, both hear the same events in the same order', () => {
    const main = fakeWindow();
    electron.windows = [main];
    const heard: EngineEvent[] = [];
    leave.push(showEngineEvents(() => main as never));
    join((e) => { heard.push(e); });
    emit('one', [1], 'main');
    emit('two', [2], 'all');
    expect(main.sent).toEqual([['one', 1], ['two', 2]]);
    expect(heard).toEqual([
      { kind: 'event', channel: 'one', args: [1], to: 'main' },
      { kind: 'event', channel: 'two', args: [2], to: 'all' },
    ]);
  });

  it('9: a notification says what it said, and its click opens the window on the agent', () => {
    const main = fakeWindow();
    main.minimized = true;
    electron.windows = [main];
    leave.push(showEngineEvents(() => main as never));
    notify({ title: 'Ada finished', body: 'the tests pass', agentId: 'a1', silent: true });
    expect(electron.notifications).toMatchObject([{ options: { title: 'Ada finished', body: 'the tests pass', silent: true }, shown: true }]);
    expect(main.sent).toEqual([]);
    electron.notifications[0].click!();
    expect(main.calls).toEqual(['restore', 'focus']);
    expect(main.sent).toEqual([['agent:focus', { agentId: 'a1' }]]);
  });

  it('9: with no agent the click only brings the window; with no window it does nothing', () => {
    let main: ReturnType<typeof fakeWindow> | null = fakeWindow();
    const window = main;
    leave.push(showEngineEvents(() => main as never));
    notify({ title: 'Tars', body: 'b', silent: false });
    electron.notifications[0].click!();
    expect(window.calls).toEqual(['focus']);
    expect(window.sent).toEqual([]);
    main.destroyed = true;
    expect(() => electron.notifications[0].click!()).not.toThrow();
    main = null;
    expect(() => electron.notifications[0].click!()).not.toThrow();
  });

  it('9: one whose click opens nothing leaves the window where it is', () => {
    const main = fakeWindow();
    leave.push(showEngineEvents(() => main as never));
    notify({ title: 'Tars: a worktree was kept', body: 'b', silent: false, opens: false });
    expect(electron.notifications).toMatchObject([{ options: { title: 'Tars: a worktree was kept', body: 'b', silent: false }, shown: true }]);
    electron.notifications[0].click?.();
    expect(main.calls).toEqual([]);
  });

  it('9: sendNotification announces it, with the system\'s sound unless the user has one, and not when they are off', () => {
    vi.spyOn(console, 'log').mockImplementation(() => {});
    const heard: EngineEvent[] = [];
    join((e) => { heard.push(e); });
    sendNotification('Ada finished', 'the tests pass', 'a1', { notificationsEnabled: false });
    sendNotification('Ada finished', 'the tests pass', 'a1');
    expect(heard).toEqual([]);
    sendNotification('Ada finished', 'the tests pass', 'a1', { notificationsEnabled: true, notificationSounds: { stop: '/no/such/sound.aiff' } });
    expect(heard).toEqual([{ kind: 'notification', title: 'Ada finished', body: 'the tests pass', agentId: 'a1', silent: false }]);
  });

  it('10: main.ts subscribes once, as it loads, before it can open a window', () => {
    const main = fs.readFileSync(path.resolve(__dirname, '../../../electron/main.ts'), 'utf8');
    expect(main.match(/showEngineEvents\(/g)).toHaveLength(1);
    expect(main).toMatch(/^showEngineEvents\(getMainWindow\);$/m);
    expect(main.indexOf('showEngineEvents(getMainWindow)')).toBeLessThan(main.indexOf('createWindow();'));
  });
});

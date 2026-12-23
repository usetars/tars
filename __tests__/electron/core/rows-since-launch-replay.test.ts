import { describe, it, expect } from 'vitest';
import { createRequire } from 'node:module';

/**
 * The launch log is replayed into one terminal, a chunk at a time (terminal-mirror.ts, rowsSinceLaunch). sessionStarting
 * reads it every 100 ms while opencode draws its bar (core/agent-launch.ts), and a fresh terminal replaying the whole
 * log on every read cost up to 1 MiB per call (the Audit's 3 on #999).
 *
 * How it fails, written before the code:
 * 1. Each new chunk invalidates the reading and the whole log is written again: the writes grow with the square of the
 *    chunks instead of the chunks.
 * 2. A chunk added after a read is not written to the terminal already replaying the log.
 * 3. A resize keeps the old reading: the rows stay laid out at the old width.
 */

type Core = { writeSync(data: string): void };
type TerminalClass = typeof import('xterm-headless').Terminal;
const nodeRequire = createRequire(import.meta.url);
const navigatorDescriptor = Object.getOwnPropertyDescriptor(globalThis, 'navigator');
if (navigatorDescriptor?.configurable) delete (globalThis as { navigator?: unknown }).navigator;
let xterm: { Terminal: TerminalClass };
try {
  xterm = nodeRequire('xterm-headless') as { Terminal: TerminalClass };
} finally {
  if (navigatorDescriptor) Object.defineProperty(globalThis, 'navigator', navigatorDescriptor);
}
const RealTerminal = xterm.Terminal;
let writes = 0;
class CountingTerminal extends RealTerminal {
  constructor(...args: ConstructorParameters<TerminalClass>) {
    super(...args);
    const core = (this as unknown as { _core: Core })._core;
    const write = core.writeSync.bind(core);
    core.writeSync = (data: string) => { writes++; write(data); };
  }
}
xterm.Terminal = CountingTerminal;

type FakePty = { onData: (l: (d: string) => void) => { dispose(): void }; onExit: () => { dispose(): void }; emit(d: string): void };
function fakePty(): FakePty {
  const listeners: Array<(d: string) => void> = [];
  return {
    onData: (l) => { listeners.push(l); return { dispose() {} }; },
    onExit: () => ({ dispose() {} }),
    emit: (d) => { for (const l of listeners) l(d); },
  };
}

describe('the launch log replayed once (3)', () => {
  it('writes each chunk once, not the whole log on every read', async () => {
    const { attachTerminalMirror, markCliLaunch, rowsSinceLaunch } = await import('../../../electron/core/terminal-mirror');
    const p = fakePty();
    attachTerminalMirror(p as never, { cols: 60, rows: 12, watchRepaint: false, label: 'replay', logLaunch: true });
    markCliLaunch(p as never, true);
    let total = 0;
    for (let i = 0; i < 20; i++) {
      p.emit(`line ${i}\r\n`);
      writes = 0;
      rowsSinceLaunch(p as never);
      expect(writes).toBe(1);
      total += writes;
    }
    expect(total).toBe(20);
    p.emit('LAST LINE\r\n');
    writes = 0;
    expect(rowsSinceLaunch(p as never)).toContain('LAST LINE');
    expect(writes).toBe(1);
  });

  it('replays the log again when the terminal is resized', async () => {
    const { attachTerminalMirror, markCliLaunch, rowsSinceLaunch, resizeTerminalMirror } = await import('../../../electron/core/terminal-mirror');
    const p = fakePty();
    attachTerminalMirror(p as never, { cols: 60, rows: 12, watchRepaint: false, label: 'resize', logLaunch: true });
    markCliLaunch(p as never, true);
    for (let i = 0; i < 20; i++) p.emit(`line ${i}\r\n`);
    rowsSinceLaunch(p as never);
    resizeTerminalMirror(p as never, 40, 12);
    writes = 0;
    rowsSinceLaunch(p as never);
    expect(writes).toBe(20);
  });
});

import * as fs from 'node:fs';
import * as path from 'node:path';
import { describe, expect, it } from 'vitest';

/**
 * Every request the window can send has one answer. The registrations moved from `ipcMain` to `host().handle` in 26
 * files at once (3.0.0, E1c), which is where one is lost.
 *
 * What can go wrong, written before the code:
 *  1. A channel of the preload has no answer: the button behind it rejects with "No handler registered".
 *  2. A channel is answered twice: Electron throws at launch, and what comes after it is never registered.
 *  3. A registration was left on `ipcMain` in an engine file, or its name is worked out as the app runs, which this
 *     reading cannot follow.
 *  4. The reading itself finds nothing and passes.
 */

const ROOT = path.resolve(__dirname, '../../electron');
const WINDOW_SIDE = JSON.parse(fs.readFileSync(path.join(ROOT, 'host/window-side.json'), 'utf8')) as string[];

function sources(dir = ROOT): string[] {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) return ['dist', 'node_modules', '__mocks__'].includes(entry.name) ? [] : sources(full);
    return entry.name.endsWith('.ts') ? [path.relative(ROOT, full).split(path.sep).join('/')] : [];
  });
}
const text = (file: string) => fs.readFileSync(path.join(ROOT, file), 'utf8');

/** In the preload since 1.x with nothing to answer it, and no page that sends it. Remove it with the preload's key. */
const NEVER_ANSWERED = ['hermes:testWebhook'];

const asked = [...text('preload.ts').matchAll(/ipcRenderer\.invoke\(\s*'([^']+)'/g)].map(m => m[1]);
const answered = sources().filter(f => f !== 'preload.ts').flatMap(file => (
  [...text(file).matchAll(/(?:\bipcMain|\bhost\(\)|\bipc)\.handle\(\s*'([^']+)'/g)].map(m => ({ channel: m[1], file }))));

describe('the window\'s requests', () => {
  it('4: the reading finds them, each named in the text', () => {
    expect(asked.length).toBeGreaterThan(300);
    expect(asked).toHaveLength([...text('preload.ts').matchAll(/ipcRenderer\.invoke\(/g)].length);
  });

  it('1: each has an answer', () => {
    const channels = new Set(answered.map(a => a.channel));
    expect([...new Set(asked)].filter(c => !channels.has(c))).toEqual(NEVER_ANSWERED);
  });

  it('2: and one only', () => {
    const channels = answered.map(a => a.channel);
    expect(channels.filter((c, i) => channels.indexOf(c) !== i)).toEqual([]);
  });

  it('3: only the host registers with Electron: every request is timed there', () => {
    expect(sources().filter(f => /\bipcMain\s*\.\s*handle\b/.test(text(f)))).toEqual(['host/electron-host.ts']);
  });

  it('3: an engine file registers through its host, and names the channel there', () => {
    const engine = sources().filter(f => !WINDOW_SIDE.includes(f));
    expect(engine.filter(f => /\bipcMain\s*\./.test(text(f)))).toEqual([]);
    // host/electron-host.ts passes the name on; nothing else may.
    expect(engine.filter(f => /\.handle\(\s*[^'\s)]/.test(text(f)))).toEqual([]);
  });
});

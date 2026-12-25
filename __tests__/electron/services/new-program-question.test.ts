import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

/**
 * Tars asks before it saves a program it has never been told to run (2.1.3). HQ's condition comes first: the question
 * shows only for a program that is really new, never during the agents' normal work.
 *
 * Every way it can fail, written before the code (2026-12-25):
 *  Q0. NORMAL WORK ASKS: a program Tars knows saved again, one it finds itself, an update of one (the same path, another
 *      file behind it), a server renamed or its key changed, a value cleared, one accepted before a restart.
 *  Q1. A new program is saved with no question, or before the answer.
 *  Q2. Cancel, Escape, no answer in 2 minutes, or a question that failed saves all the same.
 *  Q3. An argument, a variable or a folder added goes without a question.
 *  Q4. A new path goes through among other settings, or several new ones are asked about one by one.
 *  Q5. The question opens with no parent window, over a hidden one, or two are open at once.
 *  Q6. Another window or a frame is listened to.
 *  Q7. What is shown is not what is saved: a hidden character, a text cut, a link that hides the real file, a value
 *      that is not text.
 *  Q8. Asked again at once after a Cancel.
 *  Q9. A secret reaches the file of accepted programs, or the question.
 *  Q10. Tars's start, its API or an agent reaches the question: only the window's channels do.
 */

const box = vi.hoisted(() => ({ show: vi.fn() }));
vi.mock('electron', () => ({ dialog: { showMessageBox: (...a: unknown[]) => box.show(...a) } }));

import {
  ACCEPTED_PROGRAMS_FILE, agentProgram, loadAcceptedPrograms, newPaths, newProgramQuestion, newServer, programsKnown,
  resetNewProgramQuestion, type NewProgram,
} from '../../../electron/services/new-program-question';
import type { AppSettings } from '../../../electron/types';

const ALLOW = 1;
const CANCEL = 0;
const mainFrame = {};
const webContents = { mainFrame };
const win = { isDestroyed: () => false, isVisible: () => true, isMinimized: () => false, webContents };
const click = { sender: webContents, senderFrame: mainFrame };
type Options = { message: string; detail: string; buttons: string[]; defaultId: number; cancelId: number; noLink: boolean; signal: AbortSignal };
const options = (n = 0) => box.show.mock.calls[n][1] as Options;
const allow = (event: unknown, programs: NewProgram[], detected: () => Promise<string[]> = async () => [], window: unknown = win) =>
  newProgramQuestion(() => window as never, detected)(event as never, programs);

const cli = (p: string): NewProgram => ({ kind: 'program', use: 'Codex', path: p });
const server = (over: Partial<Extract<NewProgram, { kind: 'mcp' }>> = {}): NewProgram =>
  ({ kind: 'mcp', cli: 'Claude Code', command: 'npx', args: ['-y', 'calendar-mcp'], env: {}, ...over });
const settings = (over: Partial<AppSettings> = {}) => ({
  tasmaniaServerPath: '/srv/tasmania.js', cliPaths: { claude: '/opt/claude', codex: '', additionalPaths: ['/opt/tools'] }, ...over,
}) as AppSettings;

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
  box.show.mockReset().mockResolvedValue({ response: ALLOW, checkboxChecked: false });
  fs.rmSync(ACCEPTED_PROGRAMS_FILE, { force: true });
  resetNewProgramQuestion();
});
afterEach(() => { vi.useRealTimers(); });

describe('Q0. normal work asks nothing', () => {
  const known = () => programsKnown(settings(), [{ cliPath: '/opt/agent-claude' }, {}]);

  it('the settings saved again as they are, whole', () => {
    expect(newPaths(settings(), settings(), known())).toEqual([]);
  });

  it('settings that name no program', () => {
    expect(newPaths({ notificationsEnabled: true, keepAwake: 'always' } as Partial<AppSettings>, settings(), known())).toEqual([]);
  });

  it('a path, a folder or a server cleared', () => {
    expect(newPaths({ tasmaniaServerPath: '', cliPaths: { claude: '', codex: '', additionalPaths: [] } as never }, settings(), known())).toEqual([]);
    expect(newServer('Claude Code', { command: '', args: [], env: {} }, [])).toEqual([]);
  });

  it('an agent on its own CLI, on one Settings names, on another agent\'s, or on none', () => {
    for (const p of ['/opt/agent-claude', '/opt/claude', '', null, undefined]) expect(agentProgram(p, 'Claude Code', known()), String(p)).toEqual([]);
  });

  it('a program Tars finds itself on this computer', async () => {
    expect(await allow(click, [cli('/usr/local/bin/codex')], async () => ['/usr/local/bin/codex'])).toBeNull();
    expect(box.show).not.toHaveBeenCalled();
  });

  it.skipIf(process.platform === 'win32')('an update: the same path, another file behind its link', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tars-program-update-'));
    const link = path.join(dir, 'claude');
    for (const v of ['1', '2']) fs.writeFileSync(path.join(dir, v), v);
    fs.symlinkSync(path.join(dir, '1'), link);
    const saved = settings({ cliPaths: { claude: link, additionalPaths: [] } as never });
    fs.unlinkSync(link);
    fs.symlinkSync(path.join(dir, '2'), link);
    expect(newPaths(saved, saved, programsKnown(saved, []))).toEqual([]);
  });

  it('a server saved again, renamed, or with another value for its key', () => {
    const saved = { command: 'npx', args: ['-y', 'calendar-mcp'], env: { CALENDAR_KEY: 'one' } };
    expect(newServer('Claude Code', saved, [saved])).toEqual([]);
    expect(newServer('Claude Code', { ...saved, env: { CALENDAR_KEY: 'two' } }, [saved])).toEqual([]);
    expect(newServer('Claude Code', { ...saved, env: {} }, [saved])).toEqual([]);
  });

  it('what was accepted once, after a restart of Tars too', async () => {
    const all = [cli('/opt/new-codex'), server(), { kind: 'folder', path: '/opt/more' } as NewProgram];
    expect(await allow(click, all)).toBeNull();
    expect(box.show).toHaveBeenCalledTimes(1);
    resetNewProgramQuestion();
    loadAcceptedPrograms();
    for (const p of all) expect(await allow(click, [p])).toBeNull();
    expect(box.show).toHaveBeenCalledTimes(1);
  });

  it('and nothing to ask about needs no window', async () => {
    expect(await allow({}, [], undefined, null)).toBeNull();
    expect(box.show).not.toHaveBeenCalled();
  });
});

describe('what is new', () => {
  it('Q3. an argument, a variable, a variable that loads code changed, a folder', () => {
    const saved = { command: 'npx', args: ['-y', 'calendar-mcp'], env: { NODE_OPTIONS: '--no-warnings' } };
    const is = (next: Partial<typeof saved> & { env?: Record<string, string> }) => newServer('Claude Code', { ...saved, ...next } as never, [saved]).length;
    expect(is({ args: ['-y', 'calendar-mcp', '--more'] })).toBe(1);
    expect(is({ args: ['calendar-mcp', '-y'] })).toBe(1);
    expect(is({ command: 'node' })).toBe(1);
    expect(is({ env: { NODE_OPTIONS: '--no-warnings', OTHER: 'x' } })).toBe(1);
    expect(is({ env: { NODE_OPTIONS: '--import ./more.mjs' } })).toBe(1);
    expect(newPaths({ cliPaths: { claude: '/opt/claude', additionalPaths: ['/opt/tools', '/opt/more'] } as never }, settings(), ['/opt/claude']))
      .toEqual([{ kind: 'folder', path: '/opt/more' }]);
  });

  it('Q3. the same server accepted with one variable is asked about with two', async () => {
    await allow(click, [server({ env: { A: '1' } })]);
    await allow(click, [server({ env: { A: '2' } })]);
    expect(box.show).toHaveBeenCalledTimes(1);
    await allow(click, [server({ env: { A: '1', B: '1' } })]);
    expect(box.show).toHaveBeenCalledTimes(2);
  });

  it('Q4. every new path of one save, in one question', async () => {
    const found = newPaths({
      notificationsEnabled: true, tasmaniaServerPath: '/srv/other.js', terminalShell: '/opt/shell',
      cliPaths: { claude: '/opt/claude', codex: '/opt/codex', node: '/opt/node', additionalPaths: ['/opt/more'] } as never,
    }, settings(), programsKnown(settings(), []));
    expect(found.map(p => (p.kind === 'mcp' ? p.command : p.path)).sort()).toEqual(['/opt/codex', '/opt/more', '/opt/node', '/opt/shell', '/srv/other.js']);
    expect(await allow(click, found)).toBeNull();
    expect(box.show).toHaveBeenCalledTimes(1);
    for (const p of ['/opt/codex', '/opt/more', '/opt/node', '/opt/shell', '/srv/other.js']) expect(options().detail).toContain(p);
  });

  it.each([
    ['a path', { cliPaths: { claude: ['/opt/x'], additionalPaths: [] } }], ['the folders', { cliPaths: { claude: '', additionalPaths: { 0: '/opt/x' } } }],
    ['a folder', { cliPaths: { claude: '', additionalPaths: [{}] } }], ['a server\'s path', { tasmaniaServerPath: {} }],
  ])('Q7. %s that is not text is refused, not asked', async (_name, sent) => {
    expect(await allow(click, newPaths(sent as never, settings(), []))).toMatch(/^Not saved\./);
    expect(box.show).not.toHaveBeenCalled();
  });

  it('Q7. nor is a server whose command or arguments are not text', async () => {
    for (const sent of [{ command: ['npx'], args: [], env: {} }, { command: 'npx', args: '-y', env: {} }, { command: 'npx', args: [1], env: {} }, { args: [] }]) {
      expect(await allow(click, newServer('Claude Code', sent as never, [])), JSON.stringify(sent)).toMatch(/^Not saved\./);
    }
    expect(box.show).not.toHaveBeenCalled();
  });
});

describe('the question', () => {
  it('Q1, Q5. waits for the answer, on Tars\'s window, Cancel first and by default', async () => {
    let answer!: (a: { response: number }) => void;
    box.show.mockReturnValue(new Promise(r => { answer = r; }));
    let done = false;
    const asked = allow(click, [cli('/opt/new-codex')]).then(r => { done = true; return r; });
    await vi.waitFor(() => expect(box.show).toHaveBeenCalledTimes(1));
    expect(done).toBe(false);
    expect(box.show.mock.calls[0][0]).toBe(win);
    expect(options()).toMatchObject({ message: 'Allow a new program?', buttons: ['Cancel', 'Allow'], defaultId: 0, cancelId: 0, noLink: true });
    expect(options().detail).toBe([
      'Tars was asked to use this program for Codex. Your agents will run it.', '', 'Program: /opt/new-codex', '',
      'If you did not just change this in Settings, choose Cancel.',
    ].join('\n'));
    answer({ response: ALLOW });
    expect(await asked).toBeNull();
  });

  it.each([['Cancel', { response: CANCEL }], ['Escape', { response: 0 }], ['an answer that is no button', { response: 2 }], ['no answer in it', {}]])('Q2. %s saves nothing', async (_name, answer) => {
    box.show.mockResolvedValue(answer);
    expect(await allow(click, [cli('/opt/new-codex')])).toBe('Not saved. You did not allow this program.');
    expect(fs.existsSync(ACCEPTED_PROGRAMS_FILE)).toBe(false);
  });

  it('Q2. a question that failed saves nothing', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    box.show.mockImplementation(() => { throw new Error('no display'); });
    expect(await allow(click, [cli('/opt/new-codex')])).toMatch(/^Not saved\./);
  });

  it('Q2. nobody answers in 2 minutes: closed, nothing saved, a late Allow included', async () => {
    let answer!: (a: { response: number }) => void;
    box.show.mockReturnValue(new Promise(r => { answer = r; }));
    const asked = allow(click, [cli('/opt/new-codex')]);
    await vi.waitFor(() => expect(box.show).toHaveBeenCalledTimes(1));
    await vi.advanceTimersByTimeAsync(119_000);
    expect(options().signal.aborted).toBe(false);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(await asked).toBe('Not saved. Nobody answered within 2 minutes.');
    expect(options().signal.aborted).toBe(true);
    answer({ response: ALLOW });
    await Promise.resolve();
    expect(fs.existsSync(ACCEPTED_PROGRAMS_FILE)).toBe(false);
  });

  it.each([
    ['no window', null], ['a window gone', { ...win, isDestroyed: () => true }],
    ['a hidden one', { ...win, isVisible: () => false }], ['a minimized one', { ...win, isMinimized: () => true }],
  ])('Q5. %s: refused, not asked', async (_name, window) => {
    expect(await allow(click, [cli('/opt/new-codex')], undefined, window)).toMatch(/^Not saved\./);
    expect(box.show).not.toHaveBeenCalled();
  });

  it('Q5. one at a time', async () => {
    let answer!: (a: { response: number }) => void;
    box.show.mockReturnValue(new Promise(r => { answer = r; }));
    const first = allow(click, [cli('/opt/one')]);
    await vi.waitFor(() => expect(box.show).toHaveBeenCalledTimes(1));
    expect(await allow(click, [cli('/opt/two')])).toMatch(/^Not saved\. Tars is already asking/);
    answer({ response: ALLOW });
    expect(await first).toBeNull();
    expect(box.show).toHaveBeenCalledTimes(1);
  });

  it.each([['another window', { sender: { mainFrame }, senderFrame: mainFrame }], ['a frame', { sender: webContents, senderFrame: {} }], ['no sender', {}]])('Q6. %s is refused, not asked', async (_name, event) => {
    expect(await allow(event, [cli('/opt/new-codex')])).toMatch(/^Not saved\./);
    expect(box.show).not.toHaveBeenCalled();
  });

  it('Q7. hidden characters and edges are shown', async () => {
    const rlo = String.fromCodePoint(0x202e);
    const blank = String.fromCodePoint(0x3164);
    await allow(click, [server({ command: `np${rlo}x`, args: ['', ' a', 'b\nVariables: none', blank] })]);
    const { detail } = options();
    expect(detail).toContain('Command: np\\u202Ex\n');
    expect(detail).toContain('Arguments:\n  ""\n  " a"\n  b\\u000AVariables: none\n  \\u3164\n');
    expect(detail).not.toContain(rlo);
  });

  it('Q7. a command too long to show whole is refused, not cut', async () => {
    expect(await allow(click, [server({ args: ['x'.repeat(2_000)] })])).toBe('Not saved. This command is too long to show in full.');
    expect(await allow(click, [server({ args: Array.from({ length: 60 }, () => 'x') })])).toBe('Not saved. This command is too long to show in full.');
    expect(box.show).not.toHaveBeenCalled();
  });

  it.skipIf(process.platform === 'win32')('Q7. a link says the file it opens', async () => {
    const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'tars-program-link-')));
    fs.writeFileSync(path.join(dir, 'real'), '');
    fs.symlinkSync(path.join(dir, 'real'), path.join(dir, 'codex'));
    await allow(click, [cli(path.join(dir, 'codex'))]);
    expect(options().detail).toContain(`Opens: ${path.join(dir, 'real')}`);
  });

  it('Q8. 30 seconds without a question after a Cancel, then asked again', async () => {
    box.show.mockResolvedValueOnce({ response: CANCEL });
    await allow(click, [cli('/opt/one')]);
    expect(await allow(click, [cli('/opt/two')])).toMatch(/^Not saved\..*30 seconds/);
    expect(box.show).toHaveBeenCalledTimes(1);
    vi.setSystemTime(Date.now() + 30_000);
    expect(await allow(click, [cli('/opt/two')])).toBeNull();
    expect(box.show).toHaveBeenCalledTimes(2);
  });

  it('Q9. names variables, shows only what loads code, and keeps a digest and a date', async () => {
    await allow(click, [server({ args: ['--token=arg-secret'], env: { CALENDAR_KEY: 'env-secret', NODE_OPTIONS: '--import ./x.mjs', NPM_CONFIG__AUTHTOKEN: 'npm-secret' } })]);
    const { detail } = options();
    expect(detail).toContain('Variables:\n  CALENDAR_KEY\n  NODE_OPTIONS = --import ./x.mjs\n  NPM_CONFIG__AUTHTOKEN\n');
    expect(detail).not.toMatch(/env-secret|npm-secret/);
    const text = fs.readFileSync(ACCEPTED_PROGRAMS_FILE, 'utf8');
    expect(text).not.toMatch(/secret|npx|calendar/i);
    expect(Object.entries(JSON.parse(text).programs)).toEqual([[expect.stringMatching(/^[0-9a-f]{64}$/), expect.stringMatching(/^\d{4}-/)]]);
    if (process.platform !== 'win32') expect(fs.statSync(ACCEPTED_PROGRAMS_FILE).mode & 0o777).toBe(0o600);
  });

  it('a file of accepted programs that cannot be read accepts nothing', async () => {
    fs.mkdirSync(path.dirname(ACCEPTED_PROGRAMS_FILE), { recursive: true });
    fs.writeFileSync(ACCEPTED_PROGRAMS_FILE, '{"programs": {"');
    loadAcceptedPrograms();
    await allow(click, [cli('/opt/one')]);
    expect(box.show).toHaveBeenCalledTimes(1);
  });
});

describe('Q10. who reaches the question', () => {
  it('the window\'s channels alone, and Tars\'s start for the accepted ones', () => {
    const root = path.resolve('electron');
    const users = (fs.readdirSync(root, { recursive: true }) as string[])
      .filter(f => f.endsWith('.ts') && !f.startsWith('dist') && !f.includes('node_modules'))
      .filter(f => /from '[^']*\/new-program-question'/.test(fs.readFileSync(path.join(root, f), 'utf8')))
      .map(f => f.split(path.sep).join('/')).sort();
    expect(users).toEqual(['handlers/cli-paths-handlers.ts', 'handlers/ipc-handlers.ts', 'handlers/mcp-config-handlers.ts', 'main.ts']);
  });
});

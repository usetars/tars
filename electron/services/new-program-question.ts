import * as crypto from 'crypto';
import * as fs from 'fs';
import * as path from 'path';
import { dialog, type BrowserWindow, type IpcMainInvokeEvent } from 'electron';
import { privatePath } from '../constants';
import { pathKey } from '../platform/path-compare';
import type { AppSettings } from '../types';
import { fromMainWindow } from '../utils/from-window';
import { writeSecretFileSync } from '../utils/secret-file';

/**
 * Tars asks before the window saves a program it has never been told to run (2.1.3): an MCP server's command, a CLI's
 * path, a folder programs are looked for in. The system's own dialog, on Tars's window, Cancel first.
 *
 * Only for a program that is really new (HQ's condition): one already saved, one Tars finds itself on this computer and
 * one accepted before are saved with no question, and nothing that runs asks: a start, a restart, a wake or an agent's
 * call never comes here, only the window's channels that save a program do.
 *
 * What is accepted is kept in ~/.tars-private, which no agent is handed, as a digest and a date. Read once at Tars's
 * start (main.ts), like the owner's switches: a write to the file while Tars runs changes nothing until the next start.
 */

export type NewProgram =
  | { kind: 'mcp'; cli: string; command: string; args: string[]; env: Record<string, unknown> }
  | { kind: 'program'; use: string; path: string }
  | { kind: 'folder'; path: string };

/** Why nothing was saved, or null to go on. */
export type AllowNewPrograms = (event: IpcMainInvokeEvent, programs: NewProgram[]) => Promise<string | null>;

export const ACCEPTED_PROGRAMS_FILE = privatePath('accepted-programs.json');

const ANSWER_WITHIN_MS = 2 * 60_000;
const QUIET_AFTER_CANCEL_MS = 30_000;
/** What the system's dialog can show whole, on the smallest screen Tars runs on. */
const MAX_CHARACTERS = 2_000;
const MAX_LINES = 40;

/** Each accepted program's digest, and when. */
let accepted = new Map<string, string>();
let asking = false;
let quietUntil = 0;

/** Tars's start (main.ts): the one read of the file in a run. A file that cannot be read accepts nothing. */
export function loadAcceptedPrograms(): void {
  accepted = new Map();
  try {
    const { programs } = JSON.parse(fs.readFileSync(ACCEPTED_PROGRAMS_FILE, 'utf-8')) as { programs?: Record<string, unknown> };
    for (const [digest, at] of Object.entries(programs ?? {})) accepted.set(digest, String(at));
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'ENOENT') console.error('[programs] the accepted programs could not be read, each will be asked about again:', err);
  }
}

/** Test seam: Tars just started, nothing read yet. */
export function resetNewProgramQuestion(): void {
  accepted = new Map();
  asking = false;
  quietUntil = 0;
}

// ── What is new ─────────────────────────────────────────────────────

/** A variable whose value chooses the code a program loads: a change of it is a new program. A key's or a token's never is. */
const loadsCode = (name: string): boolean =>
  /^(PATH|HOME|ZDOTDIR|ENV|BASH_ENV|NODE_OPTIONS|NODE_PATH|PYTHON.*|PERL5.*|RUBY.*|_?JAVA_.*OPTIONS|(LD|DYLD|XDG|NPM_CONFIG|UV|PIP|BUN|DENO)_.*)$/i.test(name)
  && !/TOKEN|SECRET|PASSW|AUTH|_KEY$/i.test(name);

/** The programs the settings and the agents already name. */
export function programsKnown(settings: AppSettings, agents: Iterable<{ cliPath?: string | null }>): string[] {
  const { additionalPaths: _folders, ...paths } = settings.cliPaths ?? {};
  return [...Object.values(paths), settings.tasmaniaServerPath, settings.terminalShell, ...[...agents].map(a => a.cliPath)]
    .filter((p): p is string => typeof p === 'string' && p !== '');
}

const isKnown = (known: string[], p: unknown): boolean => typeof p === 'string' && known.some(k => pathKey(k) === pathKey(p));

/** The new programs and folders a save of the settings names. */
export function newPaths(next: Partial<AppSettings>, current: AppSettings, known: string[]): NewProgram[] {
  const { additionalPaths, ...paths } = (next.cliPaths ?? {}) as Record<string, unknown>;
  const folders = Array.isArray(additionalPaths) ? additionalPaths : additionalPaths ? [additionalPaths] : [];
  const programs: [string, unknown][] = [...Object.entries(paths), ['Tasmania', next.tasmaniaServerPath], ['the terminals', next.terminalShell]];
  return [
    ...programs.filter(([, p]) => p && !isKnown(known, p)).map(([use, p]) => ({ kind: 'program' as const, use, path: p as string })),
    ...folders.filter(p => p && !isKnown(current.cliPaths?.additionalPaths ?? [], p)).map(p => ({ kind: 'folder' as const, path: p as string })),
  ];
}

/** The program an agent is given, when it is new. */
export function agentProgram(cliPath: string | null | undefined, use: string, known: string[]): NewProgram[] {
  return cliPath && !isKnown(known, cliPath) ? [{ kind: 'program', use, path: cliPath }] : [];
}

type Server = { command: string; args?: string[]; env?: Record<string, unknown> };

/** An MCP server, when its CLI has none that runs the same command with the same arguments and variables. */
export function newServer(cli: string, server: Server, saved: Server[]): NewProgram[] {
  const { command, args = [], env = {} } = server;
  if (command === '') return [];
  const same = (s: Server) => s.command === command && JSON.stringify(s.args ?? []) === JSON.stringify(args)
    && Object.entries(env).every(([name, value]) => Object.hasOwn(s.env ?? {}, name) && (!loadsCode(name) || s.env![name] === value));
  return saved.some(same) ? [] : [{ kind: 'mcp', cli, command, args, env }];
}

/** What an Allow is kept under: the program, not which CLI it was for, nor a value that is not shown. */
function digestOf(program: NewProgram): string {
  const what = program.kind === 'mcp'
    ? [program.kind, program.command, program.args, Object.keys(program.env).sort().map(name => (loadsCode(name) ? [name, program.env[name]] : [name]))]
    : [program.kind, pathKey(program.path)];
  return crypto.createHash('sha256').update(JSON.stringify(what)).digest('hex');
}

/** Only text can be shown as it will be saved. */
function isText(program: NewProgram): boolean {
  if (program.kind !== 'mcp') return typeof program.path === 'string';
  return typeof program.command === 'string' && Array.isArray(program.args) && program.args.every(a => typeof a === 'string')
    && Object.entries(program.env).every(([name, value]) => !loadsCode(name) || typeof value === 'string');
}

// ── What is shown ───────────────────────────────────────────────────

/** A character that shows as nothing, moves the text around it or passes for a space, as its code. */
const HIDDEN = /[\p{C}\p{Zl}\p{Zp}\p{Default_Ignorable_Code_Point}]|(?! )\p{Zs}|\u2800/gu;

/** A value as it will be saved, its edges and its hidden characters shown. */
function shown(value: string): string {
  const text = value.replace(HIDDEN, c => Array.from({ length: c.length }, (_, i) => `\\u${c.charCodeAt(i).toString(16).toUpperCase().padStart(4, '0')}`).join(''));
  return text === '' || text !== text.trim() ? `"${text}"` : text;
}

/** The real file or folder behind a link, when the path is one. Never asked of another computer (\\server\share). */
function opens(p: string): string[] {
  if (!path.isAbsolute(p) || /^[\\/]{2}/.test(p)) return [];
  try {
    const real = fs.realpathSync(p);
    return pathKey(real) === pathKey(p) ? [] : [`Opens: ${shown(real)}`];
  } catch {
    return [];
  }
}

function describe(program: NewProgram): string[] {
  if (program.kind === 'folder') {
    return ['Tars was asked to look for programs in this folder first. Your agents will run what is in it.', '', `Folder: ${shown(program.path)}`, ...opens(program.path)];
  }
  if (program.kind === 'program') {
    return [`Tars was asked to use this program for ${shown(program.use)}. Your agents will run it.`, '', `Program: ${shown(program.path)}`, ...opens(program.path)];
  }
  const list = (title: string, lines: string[]) => (lines.length > 0 ? [`${title}:`, ...lines.map(l => `  ${l}`)] : [`${title}: none`]);
  return [
    `Tars was asked to save this MCP server for ${shown(program.cli)}. Your agents will run it each time they start.`, '',
    `Command: ${shown(program.command)}`, ...opens(program.command),
    ...list('Arguments', program.args.map(shown)),
    // Names only: a value may be a key. But for the variables that choose the code it runs.
    ...list('Variables', Object.entries(program.env).map(([name, value]) => (loadsCode(name) ? `${shown(name)} = ${shown(value as string)}` : shown(name)))),
  ];
}

// ── The question ────────────────────────────────────────────────────

/** The answer: true for Allow, false for anything else, undefined when nobody answered in time. */
async function ask(win: BrowserWindow, detail: string): Promise<boolean | undefined> {
  const late = new AbortController();
  let timer: NodeJS.Timeout | undefined;
  const nobody = new Promise<undefined>(resolve => {
    timer = setTimeout(() => { resolve(undefined); late.abort(); }, ANSWER_WITHIN_MS);
  });
  try {
    const answer = dialog.showMessageBox(win, {
      type: 'question', title: 'Tars', message: 'Allow a new program?', detail,
      buttons: ['Cancel', 'Allow'], defaultId: 0, cancelId: 0, noLink: true, signal: late.signal,
    }).then(({ response }) => response === 1);
    return await Promise.race([answer, nobody]);
  } finally {
    clearTimeout(timer);
  }
}

/** Keeps what was allowed. Held even when the file cannot be written: it is asked about again after a restart. */
function accept(programs: NewProgram[]): void {
  for (const program of programs) accepted.set(digestOf(program), new Date().toISOString());
  try {
    writeSecretFileSync(ACCEPTED_PROGRAMS_FILE, `${JSON.stringify({ programs: Object.fromEntries(accepted) }, null, 2)}\n`);
  } catch (err) {
    console.error('[programs] what was allowed could not be kept for the next start:', err);
  }
}

/**
 * The question, for the window's channels that save a program. `detected` is what Tars finds itself on this computer,
 * asked only when a program is neither saved nor accepted.
 */
export function newProgramQuestion(getMainWindow: () => BrowserWindow | null, detected: () => Promise<string[]>): AllowNewPrograms {
  return async (event, found) => {
    if (!found.every(isText)) return 'Not saved. A program, its arguments and a folder are text.';
    let programs = found.filter(p => !accepted.has(digestOf(p)));
    if (programs.some(p => p.kind === 'program')) {
      const here = await detected().catch(() => [] as string[]);
      programs = programs.filter(p => p.kind !== 'program' || !isKnown(here, p.path));
    }
    if (programs.length === 0) return null;

    const win = getMainWindow();
    if (!fromMainWindow(event, win)) return 'Not saved. A new program is allowed only from Tars\'s window.';
    if (!win.isVisible() || win.isMinimized()) return 'Not saved. Tars asks before it saves a new program: open its window, then try again.';
    if (asking) return 'Not saved. Tars is already asking about another program.';
    if (Date.now() < quietUntil) return 'Not saved. You just did not allow a program: try again in 30 seconds.';
    const detail = [...programs.flatMap(p => [...describe(p), '']), 'If you did not just change this in Settings, choose Cancel.'].join('\n');
    if (detail.length > MAX_CHARACTERS || detail.split('\n').length > MAX_LINES) return 'Not saved. This command is too long to show in full.';

    asking = true;
    try {
      const allowed = await ask(win, detail);
      if (allowed) {
        accept(programs);
        return null;
      }
      quietUntil = Date.now() + QUIET_AFTER_CANCEL_MS;
      return allowed === undefined ? 'Not saved. Nobody answered within 2 minutes.' : 'Not saved. You did not allow this program.';
    } catch (err) {
      console.error('[programs] the question could not be shown:', err);
      return 'Not saved. Tars could not ask you about this program.';
    } finally {
      asking = false;
    }
  };
}

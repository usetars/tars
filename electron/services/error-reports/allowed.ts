import * as os from 'os';

/**
 * What an error report may hold: the one list, beside the sentences of the privacy page it comes from (2.1.3).
 *
 * Nothing free leaves. No text is searched for what to hide, since nobody knows every name to look for: each value is
 * one of a closed list written here, a number, or a file of Tars's own. A kind of report, a field, an error's name or a
 * message that is not on its list does not leave. To send something more, write it on the page first
 * (landing/src/content/privacy.md), then here: __tests__/electron/services/error-report-announced.test.ts reads both.
 */

/** An error nobody caught, an error Tars caught, a tool call of an agent that Tars refused. */
export type ReportKindName = 'error' | 'handled' | 'agent-tool';

interface Announced {
  /** The page's own words. */
  says: string;
  kinds: readonly ReportKindName[];
  /** The fields they announce, as paths: `exception.values[].type`. */
  fields: readonly string[];
}

const BOTH = ['error', 'handled'] as const;

export const ANNOUNCED: readonly Announced[] = [
  {
    says: 'for an error Tars did not catch, its type and message, and those of up to four errors that caused it',
    kinds: ['error'],
    fields: ['exception.values[].type', 'exception.values[].value'],
  },
  {
    says: "for an error Tars caught, its type and its system codes instead of its message (such as `ENOENT` and the system call that failed, or a program's exit status), and the same for up to four errors that caused it",
    kinds: ['handled'],
    fields: ['exception.values[].type', 'exception.values[].value'],
  },
  {
    says: 'when it happened, how serious it was, and whether Tars caught it',
    kinds: BOTH,
    fields: ['timestamp', 'level', 'exception.values[].mechanism.handled'],
  },
  {
    says: 'where in the code it happened: the names of the files of Tars and of the libraries it ships, function names, line and column numbers, for the 50 places nearest the error',
    kinds: BOTH,
    fields: ['filename', 'function', 'lineno', 'colno', 'in_app'].map(f => `exception.values[].stacktrace.frames[].${f}`),
  },
  {
    says: "Tars's version, whether the error came from the main process or the window, the name and version of your operating system, and the version of Electron",
    kinds: BOTH,
    fields: ['release', 'tags.process', 'contexts.os.name', 'contexts.os.version', 'contexts.runtime.name', 'contexts.runtime.version'],
  },
  {
    says: 'a random id made on your Mac for this installation',
    kinds: BOTH,
    fields: ['user.id'],
  },
  {
    says: "it sends a shorter report: the code of its answer (for example `403 worker_may_not_order`), the name of the Tars tool, the name of the command-line tool the agent runs (such as claude or codex), Tars's version and the random id",
    kinds: ['agent-tool'],
    fields: ['contexts.tars.code', 'contexts.tars.tool', 'contexts.tars.cli', 'release', 'user.id'],
  },
];

/**
 * What a report needs to be read at all, which the page does not name: a random number for the report, and fixed words
 * that say which kind it is. An agent's refused tool call repeats its code, tool and CLI as its title.
 */
export const TECHNICAL_FIELDS: Record<ReportKindName, readonly string[]> = {
  error: ['event_id', 'platform', 'exception.values[].mechanism.type'],
  handled: ['event_id', 'platform', 'exception.values[].mechanism.type'],
  'agent-tool': [
    'event_id', 'platform', 'tags.kind', 'exception.values[].type', 'exception.values[].value',
    'exception.values[].mechanism.type', 'exception.values[].mechanism.handled',
  ],
};

const sentBy = (kind: ReportKindName): ReadonlySet<string> =>
  new Set([...ANNOUNCED.filter(a => a.kinds.includes(kind)).flatMap(a => a.fields), ...TECHNICAL_FIELDS[kind]]);
const SENT: Record<ReportKindName, ReadonlySet<string>> = {
  error: sentBy('error'), handled: sentBy('handled'), 'agent-tool': sentBy('agent-tool'),
};

/** The report with its listed fields only, at any depth: the last step before one leaves. */
export function onlyAnnounced<T>(kind: ReportKindName, report: T): T {
  const keep = (value: unknown, at: string): unknown => {
    if (Array.isArray(value)) {
      const kept = value.map(v => keep(v, `${at}[]`)).filter(v => v !== undefined);
      return kept.length > 0 ? kept : undefined;
    }
    if (value !== null && typeof value === 'object') {
      const kept = Object.entries(value).map(([k, v]) => [k, keep(v, at ? `${at}.${k}` : k)] as const).filter(([, v]) => v !== undefined);
      return kept.length > 0 ? Object.fromEntries(kept) : undefined;
    }
    return SENT[kind].has(at) ? value : undefined;
  };
  return (keep(report, '') ?? {}) as T;
}

/* ── The kinds ── */

/** What main logs, reported by handled.ts. */
export const LOGGED_MECHANISM = 'tars.logged';
export const AGENT_TOOL_MECHANISM = 'tars-agent-tool';

/** What the SDK's integrations Tars starts call an error nobody caught (index.ts, src/lib/error-reports.ts). */
const UNCAUGHT_MECHANISMS: ReadonlySet<string> = new Set([
  'generic', // @sentry/electron's own onUncaughtExceptionIntegration
  'auto.node.onuncaughtexception',
  'auto.node.onunhandledrejection',
  'auto.browser.global_handlers.onerror',
  'auto.browser.global_handlers.onunhandledrejection',
]);

/** The kind a mechanism makes, or null for one that is on no list: its report does not leave. */
export function kindOf(mechanism: { type?: unknown; handled?: unknown } | undefined): ReportKindName | null {
  const { type, handled } = mechanism ?? {};
  if (typeof type !== 'string') return null;
  if (type === LOGGED_MECHANISM && handled === true) return 'handled';
  if (type === AGENT_TOOL_MECHANISM && handled === true) return 'agent-tool';
  return UNCAUGHT_MECHANISMS.has(type) && handled === false ? 'error' : null;
}

/* ── An error's name ── */

/** Said for a name on no list: `error.name` is a plain property, and a program writes what it wants there. */
export const OTHER_ERROR = 'OtherError';

export const ERROR_NAMES: ReadonlySet<string> = new Set([
  // JavaScript's, Node's and the browser's.
  'Error', 'AggregateError', 'EvalError', 'RangeError', 'ReferenceError', 'SyntaxError', 'TypeError', 'URIError',
  'AssertionError', 'SystemError', 'UnhandledRejection', 'DOMException',
  'AbortError', 'DataCloneError', 'InvalidStateError', 'NetworkError', 'NotAllowedError', 'NotFoundError',
  'NotReadableError', 'NotSupportedError', 'QuotaExceededError', 'SecurityError', 'TimeoutError',
  // The libraries Tars ships.
  'ChunkLoadError', 'SqliteError',
  // Tars's own.
  'CliNotRunnableError', 'KillTreeError', 'LaunchError', 'NoTerminalLeft', 'PortNotOurs', 'PosixWordsError', 'WindowsCommandLineError',
]);

export const errorName = (name: unknown): string => (typeof name === 'string' && ERROR_NAMES.has(name) ? name : OTHER_ERROR);

/* ── What an error says ── */

/** Said in place of a message that is on no list. */
export const WITHHELD = '(message not sent)';

/** Texts Tars wrote, whole, each the message of an error of its own code. Compared as they are, never searched for. */
export const FIXED_MESSAGES: ReadonlySet<string> = new Set([
  'Electron API not available',
  'Failed to fetch',
  'Failed to get Claude data from Electron',
  'No JSON found in response',
  'No agent launcher registered: the IPC handlers are not set up yet',
  'Tars is not ready.',
  'Tars is quitting.',
  'Vault database not initialized. Call initVaultDb() first.',
  'catalogue shape not recognised',
  'no time was left before the quit',
  'not a git repository',
  'session not started',
  'the heavy-run slot is not running',
]);

/** The system's error codes and signals, as this Node names them; and the ones Node, its fetch and SQLite add. */
const CODES: ReadonlySet<string> = new Set([
  ...Object.keys(os.constants.errno),
  'EAI_AGAIN', 'EAI_FAIL', 'EFTYPE', 'ENOTFOUND', 'EPIPE', 'EOF', 'UNKNOWN',
  'ABORT_ERR', 'MODULE_NOT_FOUND', 'ERR_ASSERTION', 'ERR_BUFFER_OUT_OF_BOUNDS', 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER',
  'ERR_DLOPEN_FAILED', 'ERR_FS_EISDIR', 'ERR_FS_FILE_TOO_LARGE', 'ERR_HTTP_HEADERS_SENT', 'ERR_INVALID_ARG_TYPE',
  'ERR_INVALID_ARG_VALUE', 'ERR_INVALID_STATE', 'ERR_INVALID_URL', 'ERR_IPC_CHANNEL_CLOSED', 'ERR_MODULE_NOT_FOUND',
  'ERR_OUT_OF_RANGE', 'ERR_SERVER_ALREADY_LISTEN', 'ERR_SERVER_NOT_RUNNING', 'ERR_SOCKET_BAD_PORT', 'ERR_SOCKET_CLOSED',
  'ERR_STREAM_DESTROYED', 'ERR_STREAM_PREMATURE_CLOSE', 'ERR_STREAM_WRITE_AFTER_END', 'ERR_STRING_TOO_LONG',
  'ERR_UNHANDLED_REJECTION', 'ERR_WORKER_OUT_OF_MEMORY',
  'UND_ERR_BODY_TIMEOUT', 'UND_ERR_CONNECT_TIMEOUT', 'UND_ERR_HEADERS_TIMEOUT', 'UND_ERR_SOCKET',
  'SQLITE_BUSY', 'SQLITE_CANTOPEN', 'SQLITE_CORRUPT', 'SQLITE_FULL', 'SQLITE_IOERR', 'SQLITE_LOCKED', 'SQLITE_NOTADB', 'SQLITE_READONLY',
]);
const SIGNALS: ReadonlySet<string> = new Set(Object.keys(os.constants.signals));
const SYSCALLS: ReadonlySet<string> = new Set([
  'accept', 'access', 'bind', 'chmod', 'close', 'connect', 'copyfile', 'fchmod', 'fstat', 'fsync', 'ftruncate', 'getaddrinfo',
  'getnameinfo', 'kill', 'link', 'listen', 'lstat', 'mkdir', 'mkdtemp', 'open', 'opendir', 'read', 'readlink', 'realpath',
  'rename', 'rmdir', 'scandir', 'shutdown', 'spawn', 'stat', 'statfs', 'symlink', 'unlink', 'utime', 'uv_cwd', 'watch', 'write',
]);

/** Said for a code or a system call on no list: both are plain properties, and a library writes what it wants there. */
const OTHER = 'other';

/**
 * The system's code of an error and the call that failed, each from its list or `other`; never what the call was given,
 * which Node writes after it (`spawn /usr/local/bin/x`). With `message`, a word it does not say is `other` too.
 */
export function codeFacts(error: { code?: unknown; syscall?: unknown }, message?: string): string[] {
  const words = message === undefined ? undefined : new Set(message.split(/[^A-Za-z0-9_]+/));
  const said = (word: string, list: ReadonlySet<string>) => (list.has(word) && (!words || words.has(word)) ? word : OTHER);
  const facts: string[] = [];
  if (typeof error.code === 'string') facts.push(`code ${said(error.code, CODES)}`);
  if (typeof error.syscall === 'string') facts.push(`syscall ${said(error.syscall.split(' ')[0], SYSCALLS)}`);
  return facts;
}

/** One thing known of an error for sure: `code ENOENT`, `syscall open`, `exit 128`, `signal SIGTERM`. */
export function isFact(fact: string): boolean {
  if (/^exit -?\d{1,10}$/.test(fact)) return true;
  const [what, word, more] = fact.split(' ');
  if (word === undefined || more !== undefined) return false;
  return (what === 'code' && (CODES.has(word) || word === OTHER)) || (what === 'syscall' && (SYSCALLS.has(word) || word === OTHER))
    || (what === 'signal' && SIGNALS.has(word));
}

/** `code ENOSPC, syscall write`: what an error nobody caught may say of the system, and no more. */
const isSystemCode = (value: string) => value.split(', ').every(fact => /^(?:code|syscall) /.test(fact) && isFact(fact));

/** What an error says when it leaves: one of Tars's own texts or the system's code when nobody caught it, its facts when Tars did. */
export function saidBy(kind: ReportKindName, value: unknown): string {
  if (typeof value !== 'string') return WITHHELD;
  const listed = kind === 'error' ? FIXED_MESSAGES.has(value) || isSystemCode(value) : value.split(', ').every(isFact);
  return listed ? value : WITHHELD;
}

/* ── Where it happened ── */

/** A file of Tars or of a library it ships, from the folder Tars is in: `electron/dist/main.js`. */
const CODE_FILE = /^(?:electron\/dist|node_modules|_next\/static)(?:\/@?[\w~-][\w.~-]*)+\.[cm]?js$/;
/** An address in the window: the packaged app's, or the dev server's. */
const WINDOW_URL = /^(?:app:\/\/-|https?:\/\/(?:localhost|127\.0\.0\.1)(?::\d+)?)(\/[^?#]*)?(?:[?#][\s\S]*)?$/;

/**
 * The files codePlace named in this run. A report is built twice (beforeSend, then the transport), so the second time a
 * file has no folder any more; any other file without one could be of the user's project, and is not taken for Tars's.
 */
const placed = new Set<string>();

/** A path with one kind of slash, and no `file://` before it. */
const plain = (file: string) => file.replace(/^file:\/\/(?:\/(?=[A-Za-z]:))?/, '').replace(/\\/g, '/');

/**
 * Where a frame is, or null when it is in no file of Tars's: the file, without the folder Tars is in (`app`). The SDK
 * gives the address of the page open as the file of an error with no frame: the privacy page does not announce it, so
 * nothing of it leaves, not even the page's name.
 */
export function codePlace(file: string, app: string): string | null {
  const url = WINDOW_URL.exec(file);
  let at = url ? (url[1] ?? '').slice(1) : plain(file);
  const root = plain(app);
  const folder = url || !root ? undefined : [`${root}/`, `${root}.unpacked/`].find(f => at.startsWith(f));
  if (folder) at = at.slice(folder.length);
  if (!CODE_FILE.test(at) || !(url || folder || placed.has(at))) return null;
  placed.add(at);
  return at;
}

/** A function's name as code writes one: `saveAgents`, `async Client.send`, `new Foo`, `Object.<anonymous>`. */
const FUNCTION_NAME = /^(?:(?:async|new|get|set) )?[\w$#.<>]{1,120}(?: \[as [\w$#.<>]{1,60}\])?$/;
export const isFunctionName = (name: string): boolean => FUNCTION_NAME.test(name);

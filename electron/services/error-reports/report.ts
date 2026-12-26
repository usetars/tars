import { createHash } from 'crypto';
import {
  AGENT_TOOL_MECHANISM, codeFacts, codePlace, errorName, isFunctionName, kindOf, onlyAnnounced, saidBy, WITHHELD, type ReportKindName,
} from './allowed';

/**
 * What an error report carries, and nothing else (Sentry, step 1; the
 * design's part B1).
 *
 * The report is built from the SDK's event, field by field, instead of being
 * scrubbed from it: what the SDK or a renderer adds (breadcrumbs, the request,
 * the user, extra, tags, contexts, the host name, source lines, local
 * variables) is never copied, so it cannot leak by being forgotten in a list
 * of things to remove. Since 2.1.3 the same holds inside each field: a value
 * comes from a closed list, or it does not leave (allowed.ts, beside the
 * privacy page's sentences). The fields:
 *
 *   event_id, timestamp, platform, level
 *   release              `tars@<version>`
 *   exception.values[]   at most 5 (an error and its causes):
 *     type               the error's name when it is on the list, else OtherError
 *     value              for an error nobody caught, one of Tars's own fixed texts, or the system's code its message says
 *                        (`code ENOSPC, syscall write`); for one Tars caught, its closed facts; else `(message not sent)`
 *     mechanism          { type, handled }, on the error thrown only
 *     stacktrace.frames  the 50 nearest the throw in Tars's own files: filename from Tars's folder, function, lineno,
 *                        colno, in_app; none when no frame is in one
 *   tags.process         main or renderer
 *   contexts.os          { name, version }
 *   contexts.runtime     { name: Electron, version }
 *   user.id              a random id for the installation, made on this machine
 *
 * An agent's refused tool call (`tags.kind` agent-tool) carries its code, tool and CLI in contexts.tars, the version and
 * the random id, and no more.
 */

export interface ReportFacts {
  /** Random, per installation (budget.ts). */
  installId: string;
  /** `tars@1.9.1` */
  release: string;
  /** The folder Tars's own code is in (app.getAppPath()): taken off a frame's file, never sent. */
  app: string;
  os: { name: string; version: string };
  electron: string;
  /**
   * What an agent tool error may name: Tars's own tools (agent-guide.ts TOOL_TOPIC) and the CLIs it runs. Without it,
   * no agent tool error leaves: one that cannot be checked is not sent.
   */
  agentTools?: { tools: ReadonlySet<string>; clis: ReadonlySet<string> };
}

interface ReportFrame {
  filename: string;
  function?: string;
  lineno?: number;
  colno?: number;
  in_app?: boolean;
}

interface ReportException {
  type: string;
  value: string;
  mechanism?: { type: string; handled: boolean };
  stacktrace?: { frames: ReportFrame[] };
}

export interface ErrorReport {
  event_id?: string;
  timestamp?: number;
  platform?: string;
  level?: string;
  release: string;
  exception: { values: ReportException[] };
  /** None on an agent's refused tool call but its kind. */
  tags: { process?: 'main' | 'renderer'; kind?: 'agent-tool' };
  contexts: { os?: { name: string; version: string }; runtime?: { name: 'Electron'; version: string }; tars?: AgentToolError };
  user: { id: string };
}

const MAX_FRAMES = 50;
const MAX_EXCEPTIONS = 5;
const LEVELS = new Set(['fatal', 'error', 'warning']);

type Loose = Record<string, unknown>;
const record = (v: unknown): Loose | undefined => (v && typeof v === 'object' && !Array.isArray(v) ? v as Loose : undefined);
const text = (v: unknown): string | undefined => (typeof v === 'string' ? v : undefined);
const count = (v: unknown): number | undefined => (typeof v === 'number' && Number.isFinite(v) ? v : undefined);

/** A frame of Tars's own, or null: a file that is not Tars's, or a library's of a user's project, says where they work. */
function toFrame(raw: unknown, app: string): ReportFrame | null {
  const f = record(raw) ?? {};
  const filename = codePlace(text(f.filename) ?? '', app);
  if (filename === null) return null;
  const frame: ReportFrame = { filename };
  const fn = text(f.function);
  if (fn !== undefined && isFunctionName(fn)) frame.function = fn;
  if (count(f.lineno) !== undefined) frame.lineno = count(f.lineno);
  if (count(f.colno) !== undefined) frame.colno = count(f.colno);
  if (typeof f.in_app === 'boolean') frame.in_app = f.in_app;
  return frame;
}

/** A line of a message that reads as a frame: a child process's own stack trace, which its stderr puts there. */
const FRAME_LINE = /^\s*at\s/m;

/** The errors read for their codes: an error, its causes, and the ones an AggregateError holds. */
const MAX_ERRORS_READ = 20;

/** The system's code of the error with this message, among the one nobody caught and its causes; empty when it has none. */
function codeOf(original: unknown, message: string): string {
  try {
    const errors: unknown[] = [original];
    for (let i = 0; i < errors.length && i < MAX_ERRORS_READ; i++) {
      const error = errors[i];
      if (!(error instanceof Error)) continue;
      if (error.message === message) return codeFacts(error as NodeJS.ErrnoException, message).join(', ');
      const { cause, errors: held } = error as { cause?: unknown; errors?: unknown };
      errors.push(cause, ...(Array.isArray(held) ? held.slice(0, MAX_ERRORS_READ) : []));
    }
  } catch { /* an error that cannot be read has no code */ }
  return '';
}

function toException(raw: Loose, kind: ReportKindName, app: string, original: unknown): ReportException {
  const value = text(raw.value);
  let said = saidBy(kind, value);
  if (said === WITHHELD && kind === 'error' && value !== undefined) said = codeOf(original, value) || WITHHELD;
  const out: ReportException = { type: errorName(raw.type), value: said };
  const frames = record(raw.stacktrace)?.frames;
  // The SDK reads the frames from the whole stack, the message included: with such a line in it, they cannot be told apart.
  if (Array.isArray(frames) && !(value !== undefined && FRAME_LINE.test(value))) {
    const own = frames.map(frame => toFrame(frame, app)).filter((frame): frame is ReportFrame => frame !== null).slice(-MAX_FRAMES);
    if (own.length > 0) out.stacktrace = { frames: own };
  }
  return out;
}

/**
 * The report for an SDK event, or null for anything that is not an error of a listed kind: a message, a transaction,
 * an event with no exception, a mechanism nobody listed. `original` is the error the SDK made the event of, which has
 * the system's code; the transport has the report only, its codes in it already.
 */
export function toReport(raw: unknown, facts: ReportFacts, original?: unknown): ErrorReport | null {
  const event = record(raw);
  if (!event || (event.type !== undefined && event.type !== 'event')) return null;
  const values = record(event.exception)?.values;
  if (!Array.isArray(values)) return null;
  const thrown = values.map(record).filter((v): v is Loose => !!v);
  // With causes, the SDK writes the mechanism of an unhandled rejection on the deepest one: it is looked for on each.
  const mechanism = thrown.map(v => record(v.mechanism)).find(m => kindOf(m) !== null);
  const kind = kindOf(mechanism);
  if (!mechanism || !kind) return null;

  const tags = record(event.tags);
  let exceptions: ReportException[];
  let tars: AgentToolError | undefined;
  if (kind === 'agent-tool') {
    // Rebuilt from its three fields alone, each from its closed list, or not sent.
    const error = tags?.kind === 'agent-tool' ? cleanAgentToolError(record(record(event.contexts)?.tars), facts.agentTools) : null;
    if (!error) return null;
    tars = error;
    exceptions = [{ type: AGENT_TOOL_TYPE, value: agentToolValue(error) }];
  } else {
    // Sentry lists the causes first and the error thrown last: the last five are kept.
    exceptions = thrown.slice(-MAX_EXCEPTIONS).map(v => toException(v, kind, facts.app, original));
  }
  exceptions[exceptions.length - 1].mechanism = { type: String(mechanism.type), handled: mechanism.handled === true };

  const process = tags?.process === 'renderer' || tags?.['event.process'] === 'renderer' ? 'renderer' : 'main';
  const report: ErrorReport = {
    release: facts.release,
    exception: { values: exceptions },
    tags: { process, ...(tars ? { kind: 'agent-tool' as const } : {}) },
    contexts: {
      os: { name: facts.os.name, version: facts.os.version },
      runtime: { name: 'Electron', version: facts.electron },
      ...(tars ? { tars } : {}),
    },
    user: { id: facts.installId },
  };
  const id = text(event.event_id);
  if (id && /^[0-9a-f]{32}$/.test(id)) report.event_id = id;
  if (count(event.timestamp) !== undefined) report.timestamp = count(event.timestamp);
  const platform = text(event.platform);
  if (platform === 'node' || platform === 'javascript') report.platform = platform;
  const level = text(event.level);
  if (level && LEVELS.has(level)) report.level = level;
  return onlyAnnounced(kind, report);
}

/** The kinds the budget counts and the window is told: a last answer kept from an older version may name another. */
export const REPORT_KINDS: ReadonlySet<string> = new Set<ReportKindName>(['error', 'handled', 'agent-tool']);

export function reportKind(report: ErrorReport): ReportKindName {
  return kindOf(report.exception.values.at(-1)?.mechanism) ?? 'error';
}

/** The same error, whatever its event id, its time or its process: its types, messages and in-app frames. */
export function reportFingerprint(report: ErrorReport): string {
  const shape = report.exception.values.map(e => [
    e.type, e.value,
    (e.stacktrace?.frames ?? []).filter(f => f.in_app !== false).slice(-5).map(f => `${f.filename}:${f.function}:${f.lineno}`),
  ]);
  return createHash('sha256').update(JSON.stringify(shape)).digest('hex');
}

type EnvelopeItem = [Loose, unknown];
type Envelope = [Loose, EnvelopeItem[]];

/**
 * The envelope as it may reach the network: its error events, rebuilt as
 * reports, and no other item (sessions, attachments, replays, feedback, spans,
 * profiles, logs, client reports). @sentry/electron hands some of a
 * renderer's envelopes straight to the transport, past beforeSend: this is
 * where those are stopped. Null when nothing is left to send.
 */
export function keepErrorsOnly(envelope: Envelope, facts: ReportFacts): Envelope | null {
  const [header, items] = envelope;
  const kept: EnvelopeItem[] = [];
  for (const [itemHeader, payload] of items ?? []) {
    if (itemHeader?.type !== 'event') continue;
    const report = toReport(payload, facts);
    if (report) kept.push([{ type: 'event' }, report]);
  }
  if (kept.length === 0) return null;
  const outHeader: Loose = {};
  const id = text(header?.event_id);
  if (id && /^[0-9a-f]{32}$/.test(id)) outHeader.event_id = id;
  const at = text(header?.sent_at);
  if (at && /^\d{4}-\d\d-\d\dT[\d:.]{8,12}Z$/.test(at)) outHeader.sent_at = at;
  return [outHeader, kept];
}


/* ── The agents' tool errors (2.0.4, F3 of the maintainer's go of 2026-10-18) ── */

/**
 * An agent's tool call that Tars answered with an error, or a task it delivered that never started: its code (the
 * status Tars answered with and the code that answer carries, `403 worker_may_not_order`, or one of Tars's own words,
 * `never-started`), the tool (one of Tars's own, or `unknown`) and the CLI the agent runs. Never the agent's text, a
 * path or a name: nothing else is read from the event.
 */
export interface AgentToolError {
  code: string;
  tool: string;
  cli: string;
}

const AGENT_TOOL_TYPE = 'TarsAgentToolError';
/** A status, with the code Tars's answer carried; or one of Tars's own words. */
const AGENT_TOOL_CODE = /^[1-5]\d\d(?: [a-z][a-z_]{2,40})?$/;
const TARS_CODES: ReadonlySet<string> = new Set(['never-started']);
/** Said when the MCP server named no tool of Tars's, or an older one named none. */
export const UNKNOWN_TOOL = 'unknown';

const agentToolValue = (e: AgentToolError) => `${e.tool} answered ${e.code} (${e.cli})`;

/** The SDK event of an agent tool error. No `type`: the SDK runs beforeSend only for an event without one. */
export function agentToolEvent(error: AgentToolError): Record<string, unknown> {
  return {
    platform: 'node',
    level: 'warning',
    timestamp: Date.now() / 1000,
    exception: { values: [{ type: AGENT_TOOL_TYPE, value: agentToolValue(error), mechanism: { type: AGENT_TOOL_MECHANISM, handled: true } }] },
    tags: { kind: 'agent-tool' },
    contexts: { tars: { code: error.code, tool: error.tool, cli: error.cli } },
  };
}

function cleanAgentToolError(raw: Loose | undefined, vocabulary: ReportFacts['agentTools']): AgentToolError | null {
  if (!vocabulary) return null;
  const code = text(raw?.code);
  const tool = text(raw?.tool);
  const cli = text(raw?.cli);
  if (!code || !(AGENT_TOOL_CODE.test(code) || TARS_CODES.has(code))) return null;
  if (!tool || !(tool === UNKNOWN_TOOL || vocabulary.tools.has(tool))) return null;
  if (!cli || !vocabulary.clis.has(cli)) return null;
  return { code, tool, cli };
}

import { describe, it, expect, beforeEach } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { NodeClient, Scope, createTransport, defaultStackParser, linkedErrorsIntegration } from '@sentry/node';
import { errorReportOptions } from '../../../electron/services/error-reports/options';
import { ReportBudget } from '../../../electron/services/error-reports/budget';
import { agentToolEvent, keepErrorsOnly, reportFingerprint, reportKind, toReport, type ReportFacts } from '../../../electron/services/error-reports/report';
import {
  ANNOUNCED, ERROR_NAMES, FIXED_MESSAGES, OTHER_ERROR, TECHNICAL_FIELDS, WITHHELD, codePlace, isFact, onlyAnnounced,
} from '../../../electron/services/error-reports/allowed';

/**
 * An error report holds what the privacy page says, and nothing else (2.1.3). Nothing free leaves: no text is searched
 * for what to hide, each value comes from a list Tars wrote (allowed.ts), and what is on no list stays.
 *
 * How it fails, written before the code (2026-12-25). In 1 to 5, the three words that must never leave are an email
 * address, a project's name and a path, each put where the world can put it:
 * 1. In an error's message, whoever threw it: main or the window, caught or not.
 * 2. In an error's name (`error.name` is a plain property: a program writes what it wants there).
 * 3. In the cause of an error, its message or its name, at any depth.
 * 4. In the stack: a file that is not Tars's, a function's name, or a line of the message that reads as a frame (a
 *    child process's own stack trace, in its stderr). Or a file named without its folder, `node_modules/x/index.js`,
 *    which any project has: it is not known to be Tars's.
 * 5. In the address of the page open in the window, which the SDK gives as a file name when an error has no frame: the
 *    path a project's page holds after its `?`. The page's name does not leave either: the privacy page does not say it.
 * 6. In a caught error's code, system call or signal, which are plain properties too.
 * 7. One of the six reports the page does not announce leaves: a run that ended without quitting, a diagnostic, a CLI
 *    that exited at its launch, a task that never started, a route's 500, an IPC handler named by its channel.
 * 8. A kind of report nobody listed leaves: a mechanism the list does not hold, or an error with none.
 * 9. A field nobody listed leaves, at any depth, because someone added it to the report.
 * 10. The list and the page part: the list quotes a sentence the page does not have, or the page's list holds a line
 *     the code's list does not quote.
 * 11. A message is taken for one of Tars's own because it looks like one: a word more, another case. Or the list holds
 *     a text Tars never wrote.
 * 12. Over-correction: the report no longer says what failed, where in Tars's code, in which version, on which system.
 *     Or the budget takes two different errors for one.
 * 13. The system's code of an error nobody caught (2.1.3, its own commits): a full disk, a missing file and a refused
 *     access all read the same without it. A code or a call a library made up leaves as it is written, an email address
 *     or a path in it; or the path, the argument or the program the call was given leaves with it; or a code the
 *     error's message does not say leaves, when the page announces the message and nothing more for such an error; or a
 *     message that reads as a frame gives its frames back once the code stands in its place.
 */

const ROOT = path.join(__dirname, '..', '..', '..');
const APP = '/Applications/Tars.app/Contents/Resources/app.asar';
const EMAIL = 'jdoe@acme-merger.example';
const PROJECT = 'acme-merger';
const FOLDER = '/Volumes/Work/clients/acme-merger';
/** Any piece of the three, and of the person. */
const PRIVATE = /jdoe|acme|merger|Volumes|clients/i;
const WORLD = `${EMAIL} could not open ${FOLDER}/notes.md of ${PROJECT}`;
const DSN = 'https://publickey@o1.ingest.example.invalid/42';

const facts: ReportFacts = {
  installId: '3b1f6c2e-5d7a-4e8b-9c0d-1a2b3c4d5e6f',
  release: 'tars@2.1.3',
  app: APP,
  os: { name: 'macOS', version: '26.0' },
  electron: '44.10.0',
  agentTools: { tools: new Set(['delegate_task', 'send_message']), clis: new Set(['claude', 'codex']) },
};

const UNCAUGHT = { type: 'auto.node.onuncaughtexception', handled: false };
const IN_WINDOW = { type: 'auto.browser.global_handlers.onerror', handled: false };
const LOGGED = { type: 'tars.logged', handled: true };
const FRAME = { filename: `${APP}/electron/dist/core/agent-manager.js`, function: 'saveAgents', lineno: 42, colno: 7, in_app: true };

type Values = Array<Record<string, unknown>>;
const event = (values: Values, more: Record<string, unknown> = {}) => ({
  event_id: 'a'.repeat(32), timestamp: 1_790_000_000, platform: 'node', level: 'error', exception: { values }, ...more,
});
const one = (type: string, value: string, mechanism: Record<string, unknown>, frames: unknown[] = [FRAME]) =>
  event([{ type, value, mechanism, stacktrace: { frames } }]);

/** Every field a report holds, as its path: `exception.values[].stacktrace.frames[].lineno`. */
function fieldsOf(value: unknown, at = ''): string[] {
  if (Array.isArray(value)) return value.flatMap(v => fieldsOf(v, `${at}[]`));
  if (value && typeof value === 'object') return Object.entries(value).flatMap(([k, v]) => fieldsOf(v, at ? `${at}.${k}` : k));
  return [at];
}
const fieldSet = (value: unknown) => [...new Set(fieldsOf(value))].sort();

describe('nothing the world wrote leaves (1 to 6)', () => {
  for (const [who, mechanism] of [['main', UNCAUGHT], ['the window', IN_WINDOW], ['a line main logged', LOGGED]] as const) {
    it(`1. in the message of an error met by ${who}`, () => {
      const report = toReport(one('TypeError', WORLD, mechanism), facts)!;
      expect(JSON.stringify(report)).not.toMatch(PRIVATE);
      expect(report.exception.values[0].value).toBe(WITHHELD);
    });

    it(`2. in the name of an error met by ${who}: it leaves under one fixed word`, () => {
      for (const name of [EMAIL, PROJECT, FOLDER, 'AcmeMergerError', 'Error: acme', 'error']) {
        const report = toReport(one(name, 'x', mechanism), facts)!;
        expect(JSON.stringify(report), name).not.toMatch(PRIVATE);
        expect(report.exception.values[0].type, name).toBe(OTHER_ERROR);
      }
    });

    it(`3. in the causes of an error met by ${who}`, () => {
      const chained = (type: string, value: string) => ({ type, value, mechanism: { type: 'chained', handled: true, source: WORLD }, stacktrace: { frames: [FRAME] } });
      const report = toReport(event([
        chained('AcmeMergerError', WORLD), chained('Error', EMAIL), chained('Error', PROJECT), chained('SyntaxError', FOLDER),
        { type: 'Error', value: WORLD, mechanism },
      ]), facts)!;
      expect(JSON.stringify(report)).not.toMatch(PRIVATE);
      expect(report.exception.values.map(v => v.type)).toEqual([OTHER_ERROR, 'Error', 'Error', 'SyntaxError', 'Error']);
      expect(new Set(report.exception.values.map(v => v.value))).toEqual(new Set([WITHHELD]));
    });
  }

  it("4. in the stack: only Tars's own files stay, without the folder Tars is in, and a function that reads as code", () => {
    const report = toReport(one('Error', 'x', UNCAUGHT, [
      { filename: `${FOLDER}/build.js`, function: 'loadTermsheet', lineno: 3 },
      { filename: `file://${FOLDER}/node_modules/x/index.js`, function: 'x', lineno: 4 },
      { filename: `${APP}/../../${PROJECT}/electron/dist/x.js`, function: 'x', lineno: 5 },
      { filename: `${APP}/electron/dist/${EMAIL} and more.js`, function: 'x', lineno: 6 },
      { filename: `${APP}/electron/dist/${EMAIL}.js`, function: 'x', lineno: 6 },
      { filename: `<data:text/javascript;${EMAIL}>`, function: 'x' },
      { ...FRAME, function: `${EMAIL} of ${PROJECT}` },
      { filename: `file://${APP}/node_modules/@scope/lib/index.cjs`, function: 'async Client.send', lineno: 8, colno: 1, in_app: false },
      { ...FRAME, abs_path: `${FOLDER}/x.js`, vars: { a: EMAIL }, context_line: PROJECT, module: FOLDER },
    ]), facts)!;
    expect(JSON.stringify(report)).not.toMatch(PRIVATE);
    expect(report.exception.values[0].stacktrace!.frames).toEqual([
      { filename: 'electron/dist/core/agent-manager.js', lineno: 42, colno: 7, in_app: true },
      { filename: 'node_modules/@scope/lib/index.cjs', function: 'async Client.send', lineno: 8, colno: 1, in_app: false },
      { filename: 'electron/dist/core/agent-manager.js', function: 'saveAgents', lineno: 42, colno: 7, in_app: true },
    ]);
  });

  it('4. a file named without its folder is not taken for one of Tars\'s, unless Tars named it so itself', () => {
    const places = (filename: string) => toReport(one('Error', 'x', UNCAUGHT, [{ ...FRAME, filename }]), facts)!
      .exception.values[0].stacktrace?.frames.map(f => f.filename);
    for (const file of [`node_modules/${PROJECT}/index.js`, `electron/dist/${PROJECT}.js`, `_next/static/chunks/${PROJECT}.js`, 'node_modules/left-out/index.js']) {
      expect(places(file), file).toBeUndefined();
    }
    // The transport builds again what beforeSend built: the name Tars gave the file is kept there.
    expect(places(`${APP}/node_modules/left-in/index.js`)).toEqual(['node_modules/left-in/index.js']);
    expect(places('node_modules/left-in/index.js')).toEqual(['node_modules/left-in/index.js']);
  });

  it('4. a message with a line that reads as a frame: the frames cannot be told from it, so none leaves', () => {
    const stderr = `Command failed: node build.js\n    at acmeMerger (${APP}/electron/dist/main.js:3:9)\n`;
    const report = toReport(one('Error', stderr, UNCAUGHT, [{ ...FRAME, function: 'acmeMerger' }, FRAME]), facts)!;
    expect(JSON.stringify(report)).not.toMatch(PRIVATE);
    expect(report.exception.values[0].stacktrace).toBeUndefined();
  });

  it('5. in the address of the page open: nothing of it leaves, not even the page\'s name', () => {
    const place = (filename: string) => toReport(one('Error', 'x', IN_WINDOW, [{ filename, function: '?', lineno: 1, colno: 1, in_app: true }]), facts)!
      .exception.values[0].stacktrace?.frames[0].filename;
    for (const address of [
      `app://-/project?path=${encodeURIComponent(FOLDER)}`, `app://-/project/index.html?path=${FOLDER}#${EMAIL}`,
      `app://-/project.html?path=${FOLDER}`, `http://localhost:3100/chats?new=1&project=${FOLDER}`, 'app://-/index.html',
      'app://-/', 'app://-', `app://-/${PROJECT}?x=1`, `https://example.com/${PROJECT}`, 'page:project',
      `app://-/project?path=/_next/static/chunks/${PROJECT}.js`, `https://example.com/_next/static/${PROJECT}.js`,
    ]) expect(place(address), address).toBeUndefined();
    // A file of the window's own code is a place, without its `?`.
    expect(place(`app://-/_next/static/chunks/0a1b2c.js?v=${PROJECT}`)).toBe('_next/static/chunks/0a1b2c.js');
  });

  it("6. in a caught error's code, call or signal: only the system's own", () => {
    const said = (value: string) => toReport(one('Error', value, LOGGED), facts)!.exception.values[0].value;
    for (const fact of ['code ENOENT, syscall open', 'code ERR_INVALID_ARG_TYPE', 'exit 128', 'signal SIGTERM', 'exit -2']) expect(said(fact), fact).toBe(fact);
    for (const free of ['code EACME', 'code ERR_ACME_MERGER', 'code acme_merger', 'syscall acme', 'signal SIGACME', 'exit 1 acme', 'code ENOENT, acme', `code ${EMAIL}`, '']) {
      expect(said(free), free).toBe(WITHHELD);
    }
    expect(isFact('code ENOENT')).toBe(true);
    expect(isFact('code worker_may_not_order')).toBe(false);
  });
});

describe('only the kinds of report the page announces leave (7, 8)', () => {
  /** The six, as 2.1.2 built them. */
  const UNANNOUNCED: Array<[string, Record<string, unknown>]> = [
    ['a run that ended without quitting', { ...one('TarsEndedAbruptly', 'Tars ended without quitting', { type: 'tars-health', handled: true }), tags: { kind: 'abrupt-end' }, contexts: { tars: { uptimeMinutes: 3 } } }],
    ['a diagnostic', { ...one('TarsDiagnostic', 'A diagnostic the user sent', { type: 'tars-health', handled: true }), tags: { kind: 'diagnostic' }, contexts: { tars: { samples: [] } } }],
    ['a CLI that exited at its launch', one('CliExitedAtLaunch', 'codex exited with code 2, 0.4 s after its launch', { type: 'tars.handled', handled: true })],
    ['a task that never started', one('TaskNeverStarted', 'claude: the task never started, 600 s after it was sent', { type: 'tars.handled', handled: true })],
    ["a route's 500", one('ApiRouteError', 'POST /api/vault/documents answered 500', { type: 'tars.handled', handled: true })],
    ['an IPC handler, by its channel', one('IpcHandlerError', 'project:search-files', { type: 'tars.handled', handled: true })],
  ];
  for (const [what, raw] of UNANNOUNCED) {
    it(`7. not ${what}`, () => {
      expect(toReport(raw, facts)).toBeNull();
      expect(keepErrorsOnly([{ event_id: 'a'.repeat(32) }, [[{ type: 'event' }, raw]]] as never, facts)).toBeNull();
    });
  }

  it("7. nor their names and words under a kind that does leave", () => {
    for (const [what, raw] of UNANNOUNCED) {
      const [{ type, value }] = (raw.exception as { values: Array<{ type: string; value: string }> }).values;
      for (const mechanism of [UNCAUGHT, LOGGED]) {
        const [sent] = toReport({ ...raw, exception: { values: [{ type, value, mechanism }] } }, facts)!.exception.values;
        expect(sent, what).toMatchObject({ type: OTHER_ERROR, value: WITHHELD });
      }
    }
  });

  it('8. an unknown kind is refused, whatever it says it is', () => {
    for (const mechanism of [
      undefined, {}, { handled: false }, { type: 'generic', handled: true }, { type: 'generic' },
      { type: 'tars-crash', handled: false }, { type: 'tars.new', handled: true }, { type: 'tars.logged', handled: false },
      { type: 'auto.child_process.worker_thread', handled: false }, { type: 'auto.log.pino', handled: true },
    ]) expect(toReport(event([{ type: 'Error', value: 'x', mechanism }]), facts), JSON.stringify(mechanism)).toBeNull();
    // Its tag makes no kind either.
    expect(toReport({ ...one('Error', 'x', { type: 'tars-new', handled: true }), tags: { kind: 'agent-tool' } }, facts)).toBeNull();
  });

  it("8. what the installed SDK calls an error nobody caught is on the list, or those reports would stop unseen", () => {
    const sdk = (file: string) => fs.readFileSync(path.join(ROOT, 'node_modules', '@sentry', file), 'utf8');
    const main = sdk('electron/main/integrations/onuncaughtexception.js');
    expect(main).toMatch(/handled: false,\s*type: 'generic'/);
    expect(sdk('node-core/build/esm/integrations/onunhandledrejection.js')).toContain('type: "auto.node.onunhandledrejection"');
    const window = sdk('browser/build/npm/esm/prod/integrations/globalhandlers.js');
    const named = [...window.matchAll(/type: "(auto\.browser\.[a-z_.]+)"/g)].map(m => m[1]);
    expect(named).toHaveLength(2);
    for (const type of ['generic', 'auto.node.onunhandledrejection', ...named]) {
      const report = toReport(one('Error', 'x', { type, handled: false }), facts);
      expect(report && reportKind(report), type).toBe('error');
    }
  });
});

describe('only the fields the page announces leave (9, 10)', () => {
  /** An event with every field the SDK, or someone, could put in one. */
  const full = (mechanism: Record<string, unknown>) => ({
    ...one('Error', 'code ENOENT, syscall open', { ...mechanism, data: { a: EMAIL }, source: PROJECT, exception_id: 0 }),
    server_name: PROJECT, environment: 'production', dist: '1', message: WORLD, transaction: FOLDER, modules: { a: '1' }, sdk: { name: 'x', version: '1' },
    breadcrumbs: [{ message: WORLD }], request: { url: FOLDER }, user: { id: EMAIL, email: EMAIL }, extra: { a: WORLD }, fingerprint: [PROJECT],
    tags: { 'event.process': 'renderer', project: PROJECT }, contexts: { device: { name: PROJECT }, tars: { code: '409', tool: 'delegate_task', cli: 'claude', agent: PROJECT } },
  });

  /** Written out here on purpose: a field added to a report turns this red until someone has read the page for it. */
  const ERROR_FIELDS = [
    'contexts.os.name', 'contexts.os.version', 'contexts.runtime.name', 'contexts.runtime.version', 'event_id',
    'exception.values[].mechanism.handled', 'exception.values[].mechanism.type',
    'exception.values[].stacktrace.frames[].colno', 'exception.values[].stacktrace.frames[].filename',
    'exception.values[].stacktrace.frames[].function', 'exception.values[].stacktrace.frames[].in_app',
    'exception.values[].stacktrace.frames[].lineno', 'exception.values[].type', 'exception.values[].value',
    'level', 'platform', 'release', 'tags.process', 'timestamp', 'user.id',
  ];
  const TOOL_FIELDS = [
    'contexts.tars.cli', 'contexts.tars.code', 'contexts.tars.tool', 'event_id', 'exception.values[].mechanism.handled',
    'exception.values[].mechanism.type', 'exception.values[].type', 'exception.values[].value', 'platform', 'release', 'tags.kind', 'user.id',
  ];

  it('9. an error, caught or not, holds these and no other', () => {
    for (const mechanism of [UNCAUGHT, IN_WINDOW, LOGGED]) {
      const report = toReport(full(mechanism), facts)!;
      expect(fieldSet(report), mechanism.type).toEqual(ERROR_FIELDS);
      expect(JSON.stringify(report)).not.toMatch(PRIVATE);
    }
  });

  it("9. an agent's refused tool call holds these and no other: the page calls it a shorter report", () => {
    const report = toReport({ ...full(LOGGED), ...agentToolEvent({ code: '403 worker_may_not_order', tool: 'delegate_task', cli: 'codex' }) }, facts)!;
    expect(fieldSet(report)).toEqual(TOOL_FIELDS);
    expect(JSON.stringify(report)).not.toMatch(PRIVATE);
  });

  it('9. a field someone adds to a report is dropped, at any depth, until it is on the list', () => {
    const report = toReport(one('Error', 'x', UNCAUGHT), facts)! as unknown as Record<string, any>;
    const grown = structuredClone(report);
    grown.project = PROJECT;
    grown.contexts.device = { name: PROJECT };
    grown.contexts.os.build = EMAIL;
    grown.tags.agent = PROJECT;
    grown.exception.values[0].module = FOLDER;
    grown.exception.values[0].stacktrace.frames[0].abs_path = FOLDER;
    grown.extra = [{ deep: [EMAIL] }];
    expect(onlyAnnounced('error', grown)).toEqual(report);
  });

  it('9. an envelope carries its id, its time and the report: no sign of the SDK, no other item', () => {
    const kept = keepErrorsOnly([
      { event_id: 'a'.repeat(32), sent_at: '2026-12-25T00:00:00.000Z', sdk: { name: 'x', version: '1' }, trace: { user_segment: PROJECT }, dsn: DSN },
      [[{ type: 'event', extra: PROJECT }, full(UNCAUGHT)], [{ type: 'attachment', filename: FOLDER }, WORLD], [{ type: 'session' }, {}]],
    ] as never, facts)!;
    expect(kept[0]).toEqual({ event_id: 'a'.repeat(32), sent_at: '2026-12-25T00:00:00.000Z' });
    expect(kept[1]).toHaveLength(1);
    expect(kept[1][0][0]).toEqual({ type: 'event' });
  });

  it('10. each field is beside a sentence the privacy page has, word for word, or is one of the few a report needs to be read', () => {
    const page = fs.readFileSync(path.join(ROOT, 'landing', 'src', 'content', 'privacy.md'), 'utf8').replace(/\s+/g, ' ');
    for (const { says } of ANNOUNCED) expect(page.includes(says), says).toBe(true);
    const listed = (kind: 'error' | 'handled' | 'agent-tool') =>
      [...new Set([...ANNOUNCED.filter(a => a.kinds.includes(kind)).flatMap(a => [...a.fields]), ...TECHNICAL_FIELDS[kind]])].sort();
    expect(listed('error')).toEqual(ERROR_FIELDS);
    expect(listed('handled')).toEqual(ERROR_FIELDS);
    expect(listed('agent-tool')).toEqual(TOOL_FIELDS);
    // The ones the page does not name: they say nothing of the person, and this is all of them.
    expect(TECHNICAL_FIELDS.error).toEqual(['event_id', 'platform', 'exception.values[].mechanism.type']);
    expect(TECHNICAL_FIELDS.handled).toEqual(TECHNICAL_FIELDS.error);
    expect([...TECHNICAL_FIELDS['agent-tool']].sort()).toEqual([
      'event_id', 'exception.values[].mechanism.handled', 'exception.values[].mechanism.type',
      'exception.values[].type', 'exception.values[].value', 'platform', 'tags.kind',
    ]);
  });

  it("10. each line of the page's own list is quoted by the code's", () => {
    const page = fs.readFileSync(path.join(ROOT, 'landing', 'src', 'content', 'privacy.md'), 'utf8');
    const from = page.indexOf('a report made from this list and nothing else:');
    const to = page.indexOf('Before a report leaves', from);
    expect(from).toBeGreaterThan(0);
    expect(to).toBeGreaterThan(from);
    const lines = page.slice(from, to).split('\n').filter(l => /^\s+- /.test(l)).map(l => l.trim().slice(2));
    expect(lines.length).toBeGreaterThanOrEqual(5);
    for (const line of lines) expect(ANNOUNCED.some(a => line.includes(a.says)), line).toBe(true);
  });
});

describe("Tars's own words (11)", () => {
  it('11. a fixed text of Tars\'s leaves, exactly as written, for an error nobody caught only', () => {
    const [own] = FIXED_MESSAGES;
    const said = (value: string, mechanism: Record<string, unknown>) => toReport(one('Error', value, mechanism), facts)!.exception.values[0].value;
    expect(said(own, UNCAUGHT)).toBe(own);
    // The page: an error Tars caught sends no message at all.
    expect(said(own, LOGGED)).toBe(WITHHELD);
    for (const near of [`${own} ${PROJECT}`, `${own}\n`, ` ${own}`, own.toUpperCase(), own.slice(1)]) expect(said(near, UNCAUGHT), JSON.stringify(near)).toBe(WITHHELD);
  });

  it('11. every fixed text is written in the code, as the whole message of an error', () => {
    const sources = (dir: string): string[] => fs.readdirSync(path.join(ROOT, dir), { withFileTypes: true }).flatMap(e => {
      const at = `${dir}/${e.name}`;
      if (e.isDirectory()) return e.name === 'dist' || e.name === 'node_modules' ? [] : sources(at);
      return /\.tsx?$/.test(e.name) ? [fs.readFileSync(path.join(ROOT, at), 'utf8')] : [];
    });
    const code = [...sources('electron'), ...sources('src')].join('\n');
    for (const text of FIXED_MESSAGES) expect(code.includes(`new Error('${text}')`), text).toBe(true);
  });

  it('11. no listed name or text could hold anything of the person', () => {
    for (const name of [...ERROR_NAMES, OTHER_ERROR]) expect(name).toMatch(/^[A-Z][A-Za-z]{2,40}$/);
    for (const text of FIXED_MESSAGES) expect(text).not.toMatch(/[@/\\$%{}]/);
  });
});

describe("the system's code of an error nobody caught (13)", () => {
  /** The error as Node makes it, and the event the SDK makes of it. */
  const failed = (message: string, props: Record<string, unknown>, more: Record<string, unknown> = {}) => {
    const error = Object.assign(new Error(message, 'cause' in more ? { cause: more.cause } : undefined), props);
    return { error, said: (mechanism: Record<string, unknown> = UNCAUGHT) => toReport(one('Error', message, mechanism), facts, error)!.exception.values[0].value };
  };

  it('13. says why: a full disk, a missing program, a port taken', () => {
    expect(failed(`ENOSPC: no space left on device, write '${FOLDER}/x'`, { code: 'ENOSPC', syscall: 'write', path: FOLDER }).said()).toBe('code ENOSPC, syscall write');
    expect(failed(`spawn ${FOLDER}/bin/codex ENOENT`, { code: 'ENOENT', syscall: `spawn ${FOLDER}/bin/codex`, path: FOLDER, spawnargs: [EMAIL] }).said()).toBe('code ENOENT, syscall spawn');
    expect(failed('listen EADDRINUSE: address already in use 127.0.0.1:31415', { code: 'EADDRINUSE', syscall: 'listen' }).said()).toBe('code EADDRINUSE, syscall listen');
  });

  it('13. a made-up code or call leaves as one fixed word, whatever it holds', () => {
    for (const code of [EMAIL, FOLDER, PROJECT, `${EMAIL} ${FOLDER}`, 'EACME', 'ERR_ACME_MERGER', 'ENOENT ', 'enoent', '']) {
      const { error, said } = failed(`${code}: ${WORLD}`, { code, syscall: `${PROJECT} ${FOLDER}` });
      expect(said(), code).toBe('code other, syscall other');
      expect(JSON.stringify(toReport(one('Error', error.message, UNCAUGHT), facts, error)), code).not.toMatch(PRIVATE);
    }
    expect(failed(`ENOENT: ${WORLD}`, { code: 'ENOENT', syscall: EMAIL }).said()).toBe('code ENOENT, syscall other');
  });

  it('13. a code the message does not say is not said: the page announces the message', () => {
    expect(failed('something failed', { code: 'ENOENT', syscall: 'open' }).said()).toBe('code other, syscall other');
    // A number is a child process's exit status, or a DOM code: not a system code.
    expect(failed(`Command failed: ${WORLD}`, { code: 128 }).said()).toBe(WITHHELD);
    expect(failed(WORLD, {}).said()).toBe(WITHHELD);
  });

  it("13. each cause says its own, one of Tars's own texts stays, and an error Tars caught gains none", () => {
    const cause = Object.assign(new Error(`EACCES: permission denied, open '${FOLDER}'`), { code: 'EACCES', syscall: 'open' });
    const thrown = new Error('Tars is quitting.', { cause });
    const raw = event([{ type: 'Error', value: cause.message, mechanism: { type: 'chained', handled: true } }, { type: 'Error', value: thrown.message, mechanism: UNCAUGHT }]);
    const report = toReport(raw, facts, thrown)!;
    expect(report.exception.values.map(v => v.value)).toEqual(['code EACCES, syscall open', 'Tars is quitting.']);
    expect(toReport(report, facts), 'the transport, which has the report only').toEqual(report);
    expect(toReport(one('Error', cause.message, LOGGED), facts, cause)!.exception.values[0].value).toBe(WITHHELD);
  });

  it('13. a message that reads as a frame still gives none, its code said or not', () => {
    const error = Object.assign(new Error(`ENOENT: x, open 'x'\n    at acmeMerger (${APP}/electron/dist/main.js:3:9)`), { code: 'ENOENT', syscall: 'open' });
    const [sent] = toReport(one('Error', error.message, UNCAUGHT), facts, error)!.exception.values;
    expect(sent).toEqual({ type: 'Error', value: 'code ENOENT, syscall open', mechanism: UNCAUGHT });
  });

  it('13. an error that throws when it is read, or loops, or is none, gives none and breaks nothing', () => {
    const trap = Object.defineProperty(new Error('x'), 'code', { get() { throw new Error(EMAIL); } });
    const loop = new Error('another');
    (loop as { cause?: unknown }).cause = loop;
    for (const original of [trap, loop, null, 'ENOENT', { code: 'ENOENT' }]) {
      expect(toReport(one('Error', 'x', UNCAUGHT), facts, original)!.exception.values[0].value).toBe(WITHHELD);
    }
  });
});

describe('what is left still says what broke (12)', () => {
  it('12. its type, its place, the version, the system, the install', () => {
    const report = toReport(one('TypeError', "Cannot read properties of undefined (reading 'id')", UNCAUGHT), facts)!;
    expect(report).toEqual({
      event_id: 'a'.repeat(32), timestamp: 1_790_000_000, platform: 'node', level: 'error', release: 'tars@2.1.3',
      exception: { values: [{ type: 'TypeError', value: WITHHELD, mechanism: UNCAUGHT, stacktrace: { frames: [{ ...FRAME, filename: 'electron/dist/core/agent-manager.js' }] } }] },
      tags: { process: 'main' }, contexts: { os: { name: 'macOS', version: '26.0' }, runtime: { name: 'Electron', version: '44.10.0' } }, user: { id: facts.installId },
    });
    expect(toReport(report, facts), 'the transport builds it again from itself').toEqual(report);
  });

  it('12. an error with causes, whose kind the SDK wrote on the deepest one: it still leaves, and the transport keeps it', () => {
    const cause = { type: 'Error', value: 'x', mechanism: { type: 'chained', handled: true } };
    const report = toReport(event([
      { ...cause, mechanism: { type: 'auto.node.onunhandledrejection', handled: false } }, cause, cause, cause, cause,
      { type: 'TypeError', value: 'x', mechanism: { type: 'auto.core.linked_errors', handled: true } },
    ]), facts)!;
    expect(reportKind(report)).toBe('error');
    expect(report.exception.values).toHaveLength(5);
    expect(report.exception.values.at(-1)).toEqual({ type: 'TypeError', value: WITHHELD, mechanism: { type: 'auto.node.onunhandledrejection', handled: false } });
    expect(toReport(report, facts)).toEqual(report);
  });

  it('12. two errors met at two places are two, for the budget', () => {
    const at = (lineno: number) => reportFingerprint(toReport(one('TypeError', 'x', UNCAUGHT, [{ ...FRAME, lineno }]), facts)!);
    expect(at(42)).toBe(at(42));
    expect(at(42)).not.toBe(at(43));
  });

  it('12. a file of Tars is told from its folder, wherever Tars is', () => {
    expect(codePlace(`${APP}/electron/dist/main.js`, APP)).toBe('electron/dist/main.js');
    expect(codePlace(`${APP}.unpacked/node_modules/node-pty/lib/index.js`, APP)).toBe('node_modules/node-pty/lib/index.js');
    expect(codePlace('C:\\Users\\jdoe\\Tars\\resources\\app.asar\\electron\\dist\\main.js', 'C:\\Users\\jdoe\\Tars\\resources\\app.asar')).toBe('electron/dist/main.js');
    expect(codePlace('file:///C:/Users/jdoe/Tars/resources/app.asar/electron/dist/main.js', 'C:\\Users\\jdoe\\Tars\\resources\\app.asar')).toBe('electron/dist/main.js');
    expect(codePlace('/Users/jdoe/Tars/electron/dist/main.js', '')).toBeNull();
    expect(codePlace('node:internal/fs/utils', APP)).toBeNull();
  });
});

describe('through the real client, byte for byte', () => {
  let sent: string[];
  let dir: string;
  beforeEach(() => { sent = []; dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tars-report-announced-')); });

  function client() {
    const options = errorReportOptions({
      dsn: DSN, isEnabled: () => true, facts: () => facts, budget: new ReportBudget(path.join(dir, 'error-reports.json')),
      makeTransport: (o: Parameters<typeof createTransport>[0]) => createTransport(o, async request => {
        sent.push(typeof request.body === 'string' ? request.body : Buffer.from(request.body).toString('utf-8'));
        return { statusCode: 200 };
      }),
    } as Parameters<typeof errorReportOptions>[0]);
    const c = new NodeClient({ ...options, integrations: [linkedErrorsIntegration()], stackParser: defaultStackParser });
    const scope = new Scope();
    scope.setClient(c);
    c.init();
    scope.setUser({ email: EMAIL });
    scope.setTag('project', PROJECT);
    scope.setExtra('folder', FOLDER);
    scope.addBreadcrumb({ message: WORLD });
    scope.addAttachment({ filename: `${PROJECT}.txt`, data: WORLD });
    return { c, scope };
  }

  it('1 to 4. an error nobody caught, private in its message, its name, its cause and its stack: none of it in the bytes', async () => {
    const { c, scope } = client();
    const cause = Object.assign(new Error(`${WORLD} (cause)`), { name: 'AcmeMergerError' });
    const error = Object.assign(new Error(WORLD, { cause }), { name: `${PROJECT} failed` });
    error.stack = `Error: ${WORLD}\n    at build (${FOLDER}/build.js:1:1)\n    at saveAgents (${APP}/electron/dist/core/agent-manager.js:42:7)`;
    scope.captureException(error, { mechanism: { type: 'generic', handled: false } } as never);
    await c.flush(2_000);
    expect(sent).toHaveLength(1);
    // The header's DSN is not of the person: it is not sent (9), so nothing of it is looked for.
    expect(sent[0]).not.toMatch(PRIVATE);
    const report = JSON.parse(sent[0].trim().split('\n')[2]);
    expect(report.exception.values.map((v: { type: string }) => v.type)).toEqual([OTHER_ERROR, OTHER_ERROR]);
    expect(report.exception.values.at(-1).stacktrace.frames).toEqual([{ filename: 'electron/dist/core/agent-manager.js', function: 'saveAgents', lineno: 42, colno: 7, in_app: true }]);
  });

  it("13. the system's code reaches the bytes, for the error and its cause, and nothing it was given", async () => {
    const { c, scope } = client();
    const cause = Object.assign(new Error(`${EMAIL}: refused ${FOLDER}`), { code: `${EMAIL} ${FOLDER}`, syscall: FOLDER });
    const error = Object.assign(new Error(`ENOSPC: no space left on device, write '${FOLDER}/x'`, { cause }), { code: 'ENOSPC', syscall: 'write', path: FOLDER });
    scope.captureException(error, { mechanism: { type: 'auto.node.onunhandledrejection', handled: false } } as never);
    await c.flush(2_000);
    expect(sent).toHaveLength(1);
    expect(sent[0]).not.toMatch(PRIVATE);
    const report = JSON.parse(sent[0].trim().split('\n')[2]);
    expect(report.exception.values.map((v: { value: string }) => v.value)).toEqual(['code other, syscall other', 'code ENOSPC, syscall write']);
  });

  it('8. an error captured with no kind of its own does not leave', async () => {
    const { c, scope } = client();
    scope.captureException(new Error('x'));
    await c.flush(2_000);
    expect(sent).toEqual([]);
  });
});

import { describe, expect, it, beforeEach, afterEach } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { spawnSync } from 'node:child_process';

/**
 * What is published in words (a pull request's or a ticket's title, description and comments) is read before it leaves
 * (BAC-1129): scripts/gh-guarded.mjs in front of `gh`, scripts/ticket-guard.mjs in front of the ticket tools. Every
 * name here is made up. How it can fail, written before the code:
 *
 *  1. A private name, a path of this machine or a session link goes out in a title, a body, a comment or a field.
 *  2. It goes out because of how the text was given: `--body=x`, `-bx`, `-db x`, a file, stdin, `-F key=@file`, a JSON
 *     body, or an escape in that JSON.
 *  3. The refusal says the name, the path or the words around them, or gives the wrong line.
 *  4. A clean text is refused, or reaches gh changed: its arguments, its stdin, its answer or its exit code.
 *  5. The path of a body file, which nobody publishes, is taken for text: every `--body-file /home/...` is refused.
 *  6. A command that only reads is refused for what it looks for.
 *  7. A text nobody could read goes out: an editor, a web page, `--fill`, a file that is not there.
 *  8. Without the private list, or with one that cannot be read, the names pass unread and nothing says so.
 *  9. A name the list marks "warn until <ticket>" goes out: that mark is for the repository's files.
 * 10. The guarded gh finds itself on PATH instead of the real one, and never ends.
 * 11. A ticket's text goes out through the tools of an MCP server, which never run gh.
 * 12. An agent's shell keeps the unguarded gh first on its PATH, and nothing says so.
 * 13. The guard knows the commands it reads, and a text goes out by another one: a flag before the verb, a command or a
 *     flag it does not know, a label, a field's own name.
 * 14. A name of two words, or the session line, passes because of a line's end or of what Markdown puts before it.
 */

const ROOT = path.resolve(__dirname, '..', '..');
const GUARD = path.join(ROOT, 'scripts', 'gh-guarded.mjs');
const TICKETS = path.join(ROOT, 'scripts', 'ticket-guard.mjs');
const posix = process.platform !== 'win32';

let dir: string;
let home: string;
let list: string;
let sent: string;
let env: NodeJS.ProcessEnv;

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'public-text-'));
  home = path.join(dir, 'home', 'zorvath');
  list = path.join(dir, 'names.txt');
  sent = path.join(dir, 'sent.json');
  fs.mkdirSync(home, { recursive: true });
  fs.writeFileSync(list, 'Zorvath\nQuillon Bay\n[warn until BAC-1] Marblewick\n');
  // The real gh, for these tests: writes down what it was given, answers, and exits with 7.
  const bin = path.join(dir, 'bin');
  fs.mkdirSync(bin);
  fs.writeFileSync(path.join(bin, 'gh.mjs'), `
import { readFileSync, writeFileSync } from 'node:fs';
let input = null;
try { input = process.env.GH_READS ? readFileSync(0, 'utf8') : null; } catch {}
writeFileSync(${JSON.stringify(sent)}, JSON.stringify({ args: process.argv.slice(2), input }));
console.log('the answer of gh');
process.exit(7);
`);
  fs.writeFileSync(path.join(bin, 'gh'), `#!/bin/sh\nexec "${process.execPath}" "${path.join(bin, 'gh.mjs')}" "$@"\n`, { mode: 0o755 });
  env = {
    ...process.env, HOME: home, USERPROFILE: home, TARS_PRIVATE_NAMES: list, TARS_NO_PRIVATE_LIST: '',
    PATH: [path.join(ROOT, 'scripts', 'guarded-bin'), bin, process.env.PATH].join(path.delimiter),
  };
});

afterEach(() => { fs.rmSync(dir, { recursive: true, force: true }); });

const gh = (args: string[], input?: string, more: NodeJS.ProcessEnv = {}) =>
  spawnSync(process.execPath, [GUARD, ...args], { env: { ...env, ...(input === undefined ? {} : { GH_READS: '1' }), ...more }, input, encoding: 'utf8', timeout: 20_000 });
const file = (name: string, text: string): string => {
  const p = path.join(home, name);
  fs.writeFileSync(p, text);
  return p;
};
const went = () => (fs.existsSync(sent) ? JSON.parse(fs.readFileSync(sent, 'utf8')) as { args: string[]; input: string | null } : null);
const LINK = 'https://claude.ai/code/' + 'session_01AbCdEf';

/** Refused: nothing sent, exit 1, the words expected, and nothing of what was found. */
function refused(r: ReturnType<typeof gh>, says: string): void {
  expect(went(), 'gh was never run').toBeNull();
  expect(r.status).toBe(1);
  expect(r.stderr).toContain(says);
  expect(r.stdout + r.stderr).not.toMatch(/zorvath|quillon|marblewick|session_01/i);
}

describe.runIf(posix)('gh, with every text read first', () => {
  it('1, 3: refuses a private name, a path of this machine and a session link, each by its line', () => {
    refused(gh(['pr', 'create', '--title', 'fix: the list', '--body', 'One.\nTwo, for Zorvath.']), 'a private name, line 2');
    refused(gh(['issue', 'comment', '4', '--body', `Seen in\n\n${home}/runs/a.log`]), 'a path of this machine, line 3');
    refused(gh(['pr', 'edit', '4', '--body', `Done.\n${LINK}`]), 'a session link, line 2');
    refused(gh(['pr', 'edit', '4', '--body', 'Done.\n\nClaude-Session: 01AbCdEf']), 'a session link, line 3');
    refused(gh(['pr', 'edit', '4', '--title', 'fix: quillon-bay opens']), 'a private name, line 1');
  });

  it('1: the folder name Claude Code makes of this home is a path of this machine too', () => {
    refused(gh(['issue', 'create', '-t', 'x', '-b', `in projects/${home.replace(/[^a-zA-Z0-9]/g, '-')}-app/`]), 'a path of this machine, line 1');
  });

  it('2: reads the text however it is given', () => {
    const body = file('body.md', 'Clean.\nClean.\nFor Zorvath.');
    refused(gh(['pr', 'create', '--title=x', '--body=for Zorvath']), 'a private name, line 1');
    refused(gh(['pr', 'create', '-tx', '-bfor Zorvath']), 'a private name, line 1');
    refused(gh(['pr', 'create', '-t', 'x', '-db', 'for Zorvath']), 'a private name, line 1');
    refused(gh(['-R', 'usetars/tars', 'pr', 'comment', '4', '-b', 'for Zorvath']), 'a private name, line 1');
    refused(gh(['pr', 'create', '-t', 'x', '--body-file', body]), 'a private name, line 3');
    refused(gh(['pr', 'create', '-t', 'x', `-F${body}`]), 'a private name, line 3');
    refused(gh(['pr', 'edit', '4', '-F', '-'], 'Clean.\nFor Zorvath.'), 'a private name, line 2');
    refused(gh(['release', 'create', 'v1', '--notes-file', body]), 'a private name, line 3');
    refused(gh(['pr', 'close', '4', '-c', 'for Zorvath']), 'a private name, line 1');
    refused(gh(['pr', 'review', '4', '-ab', 'for Zorvath']), 'a private name, line 1');
    refused(gh(['pr', 'merge', '4', '-st', 'for Zorvath']), 'a private name, line 1');
  });

  it('2: reads the fields, the files and the JSON of gh api', () => {
    const body = file('body.md', 'Clean.\nFor Zorvath.');
    refused(gh(['api', 'repos/a/b/issues', '-f', 'title=for Zorvath']), 'a private name, line 1');
    refused(gh(['api', 'repos/a/b/issues', '-F', `body=@${body}`]), 'a private name, line 2');
    refused(gh(['api', '-X', 'PATCH', 'repos/a/b/pulls/4', '--input', '-'], JSON.stringify({ title: 'x', body: 'One.\nTwo.\nFor Zorvath.' })), 'a private name, line 3');
    refused(gh(['api', '-X', 'PATCH', 'repos/a/b/pulls/4', '--input', file('in.json', '{"body":"for \\u005aorvath"}')]), 'a private name, line 1');
    refused(gh(['api', 'graphql', '-f', 'query=mutation { x(body: "for Zorvath") }']), 'a private name, line 1');
  });

  it('4: a clean text goes out as it was, and gh answers as it would', () => {
    const args = ['pr', 'create', '--draft', '--title', 'fix: "quoted" $HOME', '--body', 'One.\n\nTwo & three.'];
    const r = gh(args);
    expect(went()!.args).toEqual(args);
    expect(r.status).toBe(7);
    expect(r.stdout).toBe('the answer of gh\n');
    expect(r.stderr).toBe('');
    fs.rmSync(sent);
    const text = 'Line one.\nÉté, 日本.\n';
    gh(['pr', 'edit', '4', '--body-file', '-'], text);
    expect(went()!.input).toBe(text);
  });

  it('4, 5: a body file under this home, a mention of a session link with no id and a longer word go out', () => {
    const body = file('body.md', 'No claude.ai/code/session_ link, and zorvathian is another word.');
    expect(gh(['pr', 'create', '-t', 'x', '--body-file', body]).status).toBe(7);
    expect(went()!.args.at(-1)).toBe(body);
  });

  it('2, 4: a text piped as a file is read, and still reaches gh', () => {
    refused(gh(['pr', 'edit', '4', '--body-file', '/dev/stdin'], 'for Zorvath'), 'a private name, line 1');
    gh(['pr', 'edit', '4', '--body-file', '/dev/stdin'], 'A clean text.');
    expect(went()).toEqual({ args: ['pr', 'edit', '4', '--body-file', '-'], input: 'A clean text.' });
    fs.rmSync(sent);
    refused(gh(['pr', 'edit', '4', '--body-file', dir]), 'could not be read');
  });

  it('5: a file attached to a release goes by its name and its label, not its folder', () => {
    const built = file('Tars.zip', 'x');
    expect(gh(['release', 'create', 'v1', '-n', 'x', built, `${built}#For a Mac`]).status).toBe(7);
    fs.rmSync(sent);
    refused(gh(['release', 'create', 'v1', '-n', 'x', `${built}#for Zorvath`]), 'a private name, line 1');
    refused(gh(['release', 'upload', 'v1', file('zorvath.zip', 'x')]), 'a private name, line 1');
  });

  it('13, 3: whatever the command, its flag or their order, every word it is given is read', () => {
    for (const args of [
      ['pr', '--title', 'for Zorvath', 'create', '--body', 'x'], ['pr', '-b', 'for Zorvath', 'comment', '4'],
      ['-X', 'POST', 'api', 'repos/a/b/issues', '-f', 'title=for Zorvath'], ['pr', 'revert', '4', '-t', 'for Zorvath'],
      ['pr', 'merge', '4', '-s', '-A', 'zorvath@vexal.example'], ['pr', 'create', '-t', 'x', '-b', 'x', '-H', 'feat/zorvath'],
      ['label', 'create', 'x', '-d', 'for Zorvath'], ['repo', 'edit', '-d', 'for Zorvath'], ['later', 'verb', '--words', 'for Zorvath'],
      ['api', 'gists', '-f', 'files[zorvath.md][content]=hello'], ['api', 'repos/a/b/issues', '-f', 'title=for Zorvath', '--jq', 'graphql'],
    ]) refused(gh(args), 'a private name, line 1');
    refused(gh(['api', 'gists', '--input', '-'], '{"files":{"zorvath.md":{"content":"hello"}}}'), 'a private name, line 1');
    refused(gh(['release', 'create', 'v1', '--notes-from-tag']), 'could not be read');
  });

  it('14: a name cut by a line\'s end, and a session line behind a dash or a quote, are found', () => {
    refused(gh(['pr', 'comment', '4', '-b', 'One.\nfor Quillon\nBay']), 'a private name, line 2');
    refused(gh(['pr', 'comment', '4', '-b', '- Claude-Session: 01AbCdEf']), 'a session link, line 1');
    refused(gh(['pr', 'comment', '4', '-b', '> **Claude-Session:** 01AbCdEf']), 'a session link, line 1');
  });

  it('6: a command that only reads is left alone', () => {
    for (const args of [['pr', 'list', '--search', 'Zorvath'], ['search', 'issues', 'Zorvath'], ['pr', 'view', '4', '-q', '.body', '--json', 'body'], ['api', 'repos/a/b/pulls/4', '-q', '.body'], ['api', '-X', 'GET', 'search/issues', '-f', 'q=Zorvath'], ['api', 'graphql', '-f', 'query=query { x(q: "Zorvath") }'], ['pr', 'checkout', 'feat/zorvath'], ['pr', 'create', '--help'], ['--version']]) {
      fs.rmSync(sent, { force: true });
      expect(gh(args).status, args.join(' ')).toBe(7);
      expect(went()!.args).toEqual(args);
    }
  });

  it('7: a text nobody can read here is refused', () => {
    for (const args of [['pr', 'create', '--fill'], ['pr', 'create', '-f'], ['pr', 'create', '--web'], ['pr', 'comment', '4', '--editor'], ['pr', 'create', '-t', 'x', '--body-file', path.join(home, 'gone.md')]]) {
      refused(gh(args), 'could not be read');
    }
  });

  it('8: without the list nothing goes out unless it is said, and one that cannot be read refuses all', () => {
    const none = { TARS_PRIVATE_NAMES: path.join(dir, 'none.txt') };
    refused(gh(['pr', 'comment', '4', '-b', 'hello'], undefined, none), 'no private list');
    refused(gh(['pr', 'comment', '4', '-b', `in ${home}/x`], undefined, { ...none, TARS_NO_PRIVATE_LIST: '1' }), 'a path of this machine');
    const said = gh(['pr', 'comment', '4', '-b', 'hello'], undefined, { ...none, TARS_NO_PRIVATE_LIST: '1' });
    expect(said.status).toBe(7);
    expect(said.stderr).toContain('NOT CHECKED');
    fs.rmSync(sent);
    fs.writeFileSync(list, '[someday] Zorvath\n');
    const unread = gh(['pr', 'comment', '4', '-b', 'hello']);
    refused(unread, 'list line 1');
    expect(unread.stderr, 'nor where the list is').not.toContain(dir);
  });

  it('9: a name marked "warn until" does not go out in a text', () => {
    refused(gh(['pr', 'comment', '4', '-b', 'for Marblewick']), 'a private name, line 1');
  });

  it('10: `gh` itself, found on PATH, is the guarded one, and it runs the real one', () => {
    const run = (body: string) => spawnSync('gh', ['pr', 'comment', '4', '-b', body], { env, encoding: 'utf8', timeout: 20_000 });
    refused(run('for Zorvath'), 'a private name, line 1');
    expect(run('hello').status).toBe(7);
    expect(went()!.args).toEqual(['pr', 'comment', '4', '-b', 'hello']);
    const alone = spawnSync(process.execPath, [GUARD, 'pr', 'list'], { env: { ...env, PATH: path.join(ROOT, 'scripts', 'guarded-bin') }, encoding: 'utf8', timeout: 20_000 });
    expect(alone.status).toBe(127);
    expect(alone.stderr).toContain('gh is not installed');
  });
});

describe('the ticket tools, with every text read first', () => {
  const call = (tool_name: string, tool_input: unknown, more: NodeJS.ProcessEnv = {}) =>
    spawnSync(process.execPath, [TICKETS], { env: { ...env, ...more }, input: JSON.stringify({ hook_event_name: 'PreToolUse', tool_name, tool_input }), encoding: 'utf8', timeout: 20_000 });

  it('11, 3: refuses a ticket, a comment and an update holding what stays here, by its field and line', () => {
    const cases: [string, unknown, string][] = [
      ['mcp__linear__CreateIssue', { teamId: 'a', title: 'x', description: 'One.\nFor Zorvath.' }, 'a private name, line 2 of description'],
      ['mcp__linear__PostComment', { body: `see ${home}/x` }, 'a path of this machine, line 1 of body'],
      ['mcp__read_github__create_issue', { title: 'for Zorvath' }, 'a private name, line 1 of title'],
      ['mcp__github__checkout_and_comment', { body: 'for Zorvath' }, 'a private name, line 1 of body'],
      ['mcp__linear__UpdateIssue', { labels: { zorvath: 'x' } }, 'a private name, line 1'],
      ['mcp__claude_ai_Linear__save_issue', { issues: [{ title: 'x' }, { title: LINK }] }, 'a session link, line 1 of title'],
    ];
    for (const [tool, input, says] of cases) {
      const r = call(tool, input);
      expect(r.status, tool).toBe(2);
      expect(r.stderr).toContain(says);
      expect(r.stdout + r.stderr).not.toMatch(/zorvath|session_01/i);
    }
  });

  it('6: a clean ticket, and a search for a name, go through in silence', () => {
    for (const [tool, input] of [['mcp__linear__CreateIssue', { title: 'x', description: 'One.' }], ['mcp__linear__SearchEntities', { query: 'Zorvath' }], ['mcp__linear__RetrieveEntities', { ids: ['Zorvath'] }], ['mcp__github__issue_read', { q: 'Zorvath' }]] as const) {
      expect(call(tool, input)).toMatchObject({ status: 0, stdout: '', stderr: '' });
    }
  });

  it('11: any other CLI reads a ticket\'s text from a file, by the same three rules', () => {
    const read = (text: string) => spawnSync(process.execPath, [TICKETS, '--text', file('ticket.md', text)], { env, encoding: 'utf8' });
    for (const [text, says] of [['a\nfor Marblewick', 'a private name, line 2'], [`${home}/x`, 'a path of this machine, line 1'], [LINK, 'a session link, line 1']]) {
      expect(read(text)).toMatchObject({ status: 2 });
      expect(read(text).stderr).toContain(says);
    }
    expect(read('One.')).toMatchObject({ status: 0, stderr: '' });
    expect(spawnSync(process.execPath, [TICKETS, '--text'], { env, encoding: 'utf8' }).status).toBe(2);
  });

  it('12: a session whose PATH could not be set says that its gh is not guarded', () => {
    const start = spawnSync(process.execPath, [TICKETS, '--session'], { env: { ...env, CLAUDE_ENV_FILE: path.join(dir, 'gone', 'env.sh') }, encoding: 'utf8' });
    expect(start.status).toBe(0);
    expect(start.stdout).toContain('not guarded');
  });

  it('8: what cannot be read is refused', () => {
    expect(call('mcp__linear__CreateIssue', { title: 'x' }, { TARS_PRIVATE_NAMES: path.join(dir, 'none.txt') }).status).toBe(2);
    expect(spawnSync(process.execPath, [TICKETS], { env, input: 'not json', encoding: 'utf8' }).status).toBe(2);
  });

  it('11, 12: the repository\'s own settings put both guards in place', () => {
    const { hooks } = JSON.parse(fs.readFileSync(path.join(ROOT, '.claude', 'settings.json'), 'utf8'));
    const [pre] = hooks.PreToolUse;
    expect(pre.hooks[0].command).toContain('scripts/ticket-guard.mjs');
    for (const tool of ['mcp__linear__CreateIssue', 'mcp__claude_ai_Linear__save_comment']) expect(tool).toMatch(new RegExp(`^(?:${pre.matcher})$`));
    expect('Bash').not.toMatch(new RegExp(`^(?:${pre.matcher})$`));
    const envFile = path.join(dir, 'env.sh');
    fs.writeFileSync(envFile, 'export A=1\n');
    const start = spawnSync(process.execPath, [TICKETS, '--session'], { env: { ...env, CLAUDE_ENV_FILE: envFile }, input: '{}', encoding: 'utf8' });
    expect(start).toMatchObject({ status: 0, stdout: '' });
    expect(hooks.SessionStart[0].hooks[0].command).toMatch(/ticket-guard\.mjs" --session$/);
    if (!posix) return;
    const first = spawnSync('sh', ['-c', `. "${envFile}"; command -v gh; echo $A`], { env: { ...env, PATH: process.env.PATH }, encoding: 'utf8' });
    expect(first.stdout).toBe(`${path.join(ROOT, 'scripts', 'guarded-bin', 'gh')}\n1\n`);
  });
});

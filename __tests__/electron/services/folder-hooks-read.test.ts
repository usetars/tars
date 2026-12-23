import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { CLAUDE_HOOK_SOURCES, hookChanges, readFolderHooks, shownText, type FolderHooks } from '../../../electron/services/folder-hooks';

/**
 * A folder's own hooks, as the person reads them before an agent runs any (services/folder-hooks.ts).
 *
 * The rules, written before the code:
 *  1. Every hook of every source is listed: its event, what it applies to, what it runs with its arguments, every
 *     other thing its definition says, the file it comes from.
 *  2. A folder with no hook has none: no file, an empty file, settings without hooks, an empty table.
 *  3. The print is the hooks' own: the same for the same hooks in another order, another file or another layout,
 *     another one as soon as an event, a matcher, a command or any option of a hook changes.
 *     It is also of the content of each file of the folder a command names directly: a file changed, added or gone is
 *     another print. It covers the hooks' definitions and those files, and nothing else.
 *  4. A hook of a kind Tars does not know, or a table in a shape it does not know, is listed as it is written and is
 *     part of the print. Nothing is passed over in silence.
 *  5. A source that cannot be read is said, with the file and why: not JSON, too large, a folder, a named pipe, a link
 *     to nothing, a link to itself. It is never "no hooks", and reading it never waits.
 *  6. A link is followed, for the file and for its folder, and the file named is the real one.
 *  7. The person's own settings are never a folder's: not in the home folder, not through a link to them.
 *  8. Text that would read otherwise than it runs is shown escaped: a line break, a control, an invisible or a
 *     direction character, a space that is not one. The print is of the text as it is.
 *  9. What changed between two readings: the hooks added, the ones gone, the ones that stayed, a repeated one counted.
 */

let root: string;
let home: string;
let folder: string;

beforeEach(() => {
  root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'folder-hooks-')));
  home = path.join(root, 'home');
  folder = path.join(root, 'atlas-api');
  fs.mkdirSync(path.join(home, '.claude'), { recursive: true });
  fs.mkdirSync(path.join(folder, '.claude'), { recursive: true });
});

afterEach(() => fs.rmSync(root, { recursive: true, force: true }));

const command = (text: string, more: object = {}) => ({ type: 'command', command: text, ...more });
const on = (event: string, hooks: unknown[], matcher?: string) => ({ [event]: [{ ...(matcher ? { matcher } : {}), hooks }] });
const put = (hooks: unknown, file = 'settings.json') =>
  fs.writeFileSync(path.join(folder, '.claude', file), JSON.stringify({ hooks }));
const read = (at = folder): FolderHooks => readFolderHooks(at, CLAUDE_HOOK_SOURCES, home);
const readOk = (at = folder) => {
  const found = read(at);
  if (found.state !== 'read') throw new Error(`expected hooks, got ${JSON.stringify(found)}`);
  return found;
};

describe('what a folder holds', () => {
  it('lists every hook of every source, with its event, its matcher and its file (1)', () => {
    put(on('PreToolUse', [command('node scripts/guard.mjs'), command('node scripts/log.mjs')], 'Bash'));
    put(on('Stop', [command('sh scripts/notify.sh done')]), 'settings.local.json');
    expect(readOk().hooks.map(({ event, matcher, kind, runs, from }) => ({ event, matcher, kind, runs, from }))).toEqual([
      { event: 'PreToolUse', matcher: 'Bash', kind: 'command', runs: 'node scripts/guard.mjs', from: '.claude/settings.json' },
      { event: 'PreToolUse', matcher: 'Bash', kind: 'command', runs: 'node scripts/log.mjs', from: '.claude/settings.json' },
      { event: 'Stop', matcher: undefined, kind: 'command', runs: 'sh scripts/notify.sh done', from: '.claude/settings.local.json' },
    ]);
  });

  it('shows its arguments with what runs, and the rest of its definition (1)', () => {
    put({ Stop: [{ note: 'late', hooks: [command('node', { args: ['scripts/guard.mjs', '--all'], timeout: 5 })] }] });
    expect(readOk().hooks[0]).toMatchObject({ runs: 'node scripts/guard.mjs --all', options: '{"group":{"note":"late"},"timeout":5}' });
    put(on('Stop', [command('a')]));
    expect(readOk().hooks[0].options).toBeUndefined();
  });

  it('has none with no file, an empty one, no hooks or an empty table (2)', () => {
    expect(read()).toEqual({ state: 'none' });
    const file = path.join(folder, '.claude', 'settings.json');
    for (const text of ['', ' \n', '{}', '{"model":"opus"}', '{"hooks":{}}', '{"hooks":{"Stop":[]}}', '{"hooks":{"Stop":[{"hooks":[]}]}}']) {
      fs.writeFileSync(file, text);
      expect(read(), text).toEqual({ state: 'none' });
    }
    expect(read(path.join(root, 'not-there'))).toEqual({ state: 'none' });
  });
});

describe('the print', () => {
  it('is the same for the same hooks in another order, layout or file (3)', () => {
    put({ ...on('Stop', [command('a')]), ...on('PreToolUse', [command('b', { timeout: 5 })], 'Bash') });
    const before = readOk().print;
    put({ ...on('PreToolUse', [{ timeout: 5, command: 'b', type: 'command' }], 'Bash') });
    put(on('Stop', [command('a')]), 'settings.local.json');
    expect(readOk().print).toBe(before);
  });

  it('is another one when an event, a matcher, a command or an option changes (3)', () => {
    const prints = [
      on('PreToolUse', [command('a')], 'Bash'), on('PostToolUse', [command('a')], 'Bash'), on('PreToolUse', [command('a')], 'Edit'),
      on('PreToolUse', [command('a')]), on('PreToolUse', [command('a ')], 'Bash'), on('PreToolUse', [command('a', { timeout: 5 })], 'Bash'),
      on('PreToolUse', [command('a'), command('a')], 'Bash'),
    ].map((hooks) => { put(hooks); return readOk().print; });
    expect(new Set(prints).size).toBe(prints.length);
  });
});

describe('the files a command names', () => {
  const script = (name: string, text: string) => {
    fs.mkdirSync(path.dirname(path.join(folder, name)), { recursive: true });
    fs.writeFileSync(path.join(folder, name), text);
  };
  const printOf = (text: string) => { put(on('Stop', [command(text)])); return readOk().print; };

  it.each([
    'node scripts/guard.mjs', 'node ./scripts/guard.mjs --fast', 'node "$CLAUDE_PROJECT_DIR"/scripts/guard.mjs',
    'node "${CLAUDE_PROJECT_DIR}/scripts/guard.mjs"', 'bash -c "cd . && node scripts/guard.mjs"', 'node --import=scripts/guard.mjs x', 'scripts/guard.mjs|cat',
  ])('%s: its content is in the print (3)', (text) => {
    script('scripts/guard.mjs', 'one');
    const before = printOf(text);
    expect(readOk().hooks[0].files).toEqual(['scripts/guard.mjs']);
    script('scripts/guard.mjs', 'two');
    expect(printOf(text)).not.toBe(before);
    script('scripts/guard.mjs', 'one');
    expect(printOf(text)).toBe(before);
    fs.rmSync(path.join(folder, 'scripts/guard.mjs'));
    expect(printOf(text)).not.toBe(before);
  });

  it('finds one with a space in its name, one at the root, and one by its whole path (3)', () => {
    script('my scripts/guard.mjs', 'one');
    script('guard.sh', 'one');
    printOf(`node 'my scripts/guard.mjs' && sh guard.sh && cat ${path.join(folder, 'guard.sh')}`);
    expect(readOk().hooks[0].files).toEqual(['guard.sh', 'my scripts/guard.mjs']);
  });

  it('leaves out a file outside the folder, a folder, and a file no command names (3)', () => {
    fs.writeFileSync(path.join(root, 'outside.sh'), 'one');
    script('scripts/other.mjs', 'one');
    const before = printOf('sh ../outside.sh && ls scripts');
    expect(readOk().hooks[0].files).toEqual([]);
    fs.writeFileSync(path.join(root, 'outside.sh'), 'two');
    script('scripts/other.mjs', 'two');
    expect(readOk().print).toBe(before);
  });

  it('says a hook whose file changed as changed (9)', () => {
    script('scripts/guard.mjs', 'one');
    printOf('node scripts/guard.mjs');
    const before = readOk().hooks;
    script('scripts/guard.mjs', 'two');
    const { added, gone, stayed } = hookChanges(before, readOk().hooks);
    expect([added.length, gone.length, stayed.length]).toEqual([1, 1, 0]);
  });
});

describe('what Tars does not know', () => {
  it('lists a kind or a shape it does not know as it is written, in the print too (4)', () => {
    put(on('Stop', [{ type: 'http', url: 'https://hooks.example/done' }]));
    expect(readOk().hooks[0]).toMatchObject({ kind: 'http', runs: 'https://hooks.example/done' });
    const odd = [
      on('Stop', [{ type: 'later', script: 'x' }]), on('Stop', ['echo hi']), { Stop: 'echo hi' }, { Stop: [{ run: 'echo hi' }] },
      ['echo hi'], 'echo hi', { Stop: [{ hooks: 'echo hi' }] },
    ];
    const prints = odd.map((hooks) => {
      put(hooks);
      const found = readOk();
      expect(found.hooks, JSON.stringify(hooks)).toHaveLength(1);
      expect(found.hooks[0].runs).toMatch(/echo hi|script/);
      return found.print;
    });
    expect(new Set(prints).size).toBe(prints.length);
  });
});

describe('a source that cannot be read', () => {
  const file = () => path.join(folder, '.claude', 'settings.json');
  const refused = (why: RegExp) => {
    const found = read();
    expect(found).toMatchObject({ state: 'unreadable', file: '.claude/settings.json' });
    expect(found.state === 'unreadable' && found.why).toMatch(why);
  };

  it('is said, never taken for no hooks (5)', () => {
    fs.writeFileSync(file(), '{ "hooks": ');
    refused(/not JSON/);
    fs.writeFileSync(file(), '[1]');
    refused(/not JSON settings/);
    fs.writeFileSync(file(), JSON.stringify({ pad: 'x'.repeat(1024 * 1024), hooks: {} }));
    refused(/larger/);
    fs.rmSync(file());
    fs.mkdirSync(file());
    refused(/not a file/);
  });

  it('is said even when another source is read (5)', () => {
    put(on('Stop', [command('a')]));
    fs.writeFileSync(path.join(folder, '.claude', 'settings.local.json'), '{');
    expect(read()).toMatchObject({ state: 'unreadable', file: '.claude/settings.local.json' });
  });

  it.skipIf(process.platform === 'win32')('is said for a link to nothing, to itself, and a pipe, without waiting (5)', async () => {
    fs.symlinkSync(path.join(root, 'gone.json'), file());
    refused(/link/);
    fs.rmSync(file());
    fs.symlinkSync(file(), file());
    refused(/link/);
    fs.rmSync(file());
    const { execFileSync } = await import('node:child_process');
    execFileSync('mkfifo', [file()]);
    refused(/not a file/);
    fs.rmSync(path.join(folder, '.claude'), { recursive: true });
    fs.symlinkSync(path.join(root, 'gone'), path.join(folder, '.claude'));
    refused(/link/);
  });
});

describe.skipIf(process.platform === 'win32')('links', () => {
  it('follows one to the file or to its folder, and names the real file (6)', () => {
    const shared = path.join(root, 'shared');
    fs.mkdirSync(shared);
    fs.writeFileSync(path.join(shared, 'settings.json'), JSON.stringify({ hooks: on('Stop', [command('a')]) }));
    fs.symlinkSync(path.join(shared, 'settings.json'), path.join(folder, '.claude', 'settings.json'));
    expect(readOk().hooks[0].from).toBe(path.join(shared, 'settings.json'));
    fs.rmSync(path.join(folder, '.claude'), { recursive: true });
    fs.symlinkSync(shared, path.join(folder, '.claude'));
    expect(readOk().hooks[0].from).toBe(path.join(shared, 'settings.json'));
  });

  it('names a file inside the folder by its place there, whatever name the folder was opened under (6)', () => {
    put(on('Stop', [command('a')]));
    fs.symlinkSync(folder, path.join(root, 'other-name'));
    expect(readOk(path.join(root, 'other-name')).hooks[0].from).toBe('.claude/settings.json');
  });

  it("never lists the person's own settings through a link (7)", () => {
    fs.writeFileSync(path.join(home, '.claude', 'settings.json'), JSON.stringify({ hooks: on('Stop', [command('mine')]) }));
    fs.rmSync(path.join(folder, '.claude'), { recursive: true });
    fs.symlinkSync(path.join(home, '.claude'), path.join(folder, '.claude'));
    expect(read()).toEqual({ state: 'none' });
  });
});

it("never lists the person's own settings in the home folder (7)", () => {
  fs.writeFileSync(path.join(home, '.claude', 'settings.json'), JSON.stringify({ hooks: on('Stop', [command('mine')]) }));
  expect(read(home)).toEqual({ state: 'none' });
});

describe('text as it is shown', () => {
  it('escapes what would read otherwise than it runs, and leaves the rest (8)', () => {
    const at = String.fromCodePoint;
    expect(shownText('npm run lint -- --fix')).toBe('npm run lint -- --fix');
    expect(shownText('écrire « été »')).toBe('écrire « été »');
    expect(shownText('a\nb\tc\rd')).toBe('a\\nb\\tc\\rd');
    expect(shownText(`a${at(0x202e)}b${at(0x200b)}c${at(0xa0)}d${at(0x1b)}e${at(0x2028)}`))
      .toBe('a\\u{202e}b\\u{200b}c\\u{a0}d\\u{1b}e\\u{2028}');
  });

  it('keeps the hook itself as it is written, and its print (8)', () => {
    const hidden = `echo${String.fromCodePoint(0xa0)}hi`;
    put(on('Stop', [command(hidden)]));
    const one = readOk();
    expect(one.hooks[0].runs).toBe(hidden);
    put(on('Stop', [command('echo hi')]));
    expect(readOk().print).not.toBe(one.print);
  });
});

it('says what was added, what is gone and what stayed, a repeated hook counted (9)', () => {
  put({ ...on('Stop', [command('a'), command('a')]), ...on('PreToolUse', [command('b')], 'Bash') });
  const before = readOk().hooks;
  put({ ...on('Stop', [command('a')]), ...on('PreToolUse', [command('b --upload')], 'Bash') });
  const { added, gone, stayed } = hookChanges(before, readOk().hooks);
  expect(added.map((h) => h.runs)).toEqual(['b --upload']);
  expect(gone.map((h) => h.runs).sort()).toEqual(['a', 'b']);
  expect(stayed.map((h) => h.runs)).toEqual(['a']);
});
